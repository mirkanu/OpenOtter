#!/usr/bin/env bash
# verify-vrp-post-upload — proves the vrp-post-upload change: a recording
# pushed from the phone reaches the app without a browser, it is listed under
# the name the owner gave it, it keeps the time it was made, it is
# transcribed once however many times it arrives, and the endpoint is closed
# to anyone who does not have the secret.
#
# Everything runs against a throwaway database, a throwaway upload dir and a
# throwaway inbox in the approved scratch area. The live database, the live
# uploads and the production host are never touched.
#
# No AssemblyAI time is bought: the fetch stub in scripts/verify/fetch-stub.mjs
# answers the AssemblyAI endpoints, so the app's real code paths run
# unchanged.
#
# The request bodies are built the way Voice Recorder Pro builds them: the
# same three parts, and the same quirk in the content type — `charset=utf-8`
# comes before `boundary`, so a parser that assumes the boundary is the last
# parameter finds nothing. When the capture of the real request is on this
# box it is replayed as well.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

WORK="${VERIFY_WORKDIR:-/home/gsd/.cache/scratch/opencode/verify-vrp-post-upload}"
APP_PORT="${VERIFY_APP_PORT:-3124}"
RECEIVER_PORT="${VERIFY_RECEIVER_PORT:-3141}"
DB="$WORK/app.db"
LOG="$WORK/stub.log"
KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"
TOKEN="verify-vrp-secret-0123456789"

failures=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; failures=$((failures + 1)); }

cleanup() {
  [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null
  wait 2>/dev/null
  pkill -f "bin/next dev -H 127.0.0.1 -p $APP_PORT" 2>/dev/null
  sleep 1
}
trap cleanup EXIT

# A previous run may have left a dev server holding this port.
pkill -f "bin/next dev -H 127.0.0.1 -p $APP_PORT" 2>/dev/null
sleep 1

rm -rf "$WORK"
mkdir -p "$WORK/uploads" "$WORK/inbox"
: >"$LOG"

echo "verify-vrp-post-upload: work dir $WORK"

echo "--- static checks ---"

if [ -f scripts/vrp-receiver.mjs ]; then
  pass "the receiver exists"
else
  fail "the receiver exists"
  exit 1
fi

# The secret must have no default. A receiver with a default secret is an
# open door.
if grep -qE 'VRP_UPLOAD_TOKEN[[:space:]]*\|\|[[:space:]]*"[^"]+"' scripts/vrp-receiver.mjs; then
  fail "the receiver has no default secret"
else
  pass "the receiver has no default secret"
fi

# pm2 starts the program through its own wrapper, so the receiver cannot
# find itself by its first argument alone.
if grep -q "pm_exec_path" scripts/vrp-receiver.mjs; then
  pass "the receiver finds itself when pm2 starts it"
else
  fail "the receiver finds itself when pm2 starts it"
fi

# The receiver must fail closed: with no secret in its environment it
# refuses every request.
if grep -q 'if (!CONFIG.token)' scripts/vrp-receiver.mjs; then
  pass "the receiver refuses everything without a secret"
else
  fail "the receiver refuses everything without a secret"
fi

# The receiver is a door, not a transcription service: the app decides what
# has been transcribed before.
if grep -qE "api\.assemblyai|submitTranscription|saveRecording" scripts/vrp-receiver.mjs; then
  fail "the receiver does not transcribe anything"
else
  pass "the receiver does not transcribe anything"
fi

# The receiver must not write into the app's upload directory: the inbox is
# the only interface the ingest has.
if grep -q "UPLOAD_DIR" scripts/vrp-receiver.mjs; then
  fail "the receiver writes into the inbox and nowhere else"
else
  pass "the receiver writes into the inbox and nowhere else"
fi

# The receiver's working files are hidden, so the inbox scan ignores them.
if grep -q '"\.vrp-tmp"' scripts/vrp-receiver.mjs; then
  pass "the receiver's working files are hidden from the inbox scan"
else
  fail "the receiver's working files are hidden from the inbox scan"
fi

# The ingest must use what the transport knows, not only the audio.
if grep -q "readInboxMetadata" src/lib/ingest.ts; then
  pass "the ingest reads what the transport knows about the file"
else
  fail "the ingest reads what the transport knows about the file"
fi

if grep -q "deleteInboxMetadata" src/lib/ingest.ts; then
  pass "the ingest cleans up the metadata once the recording is stored"
else
  fail "the ingest cleans up the metadata once the recording is stored"
fi

# The receiver and the app must agree on the table. The receiver is plain
# JavaScript and cannot import the app's module, so the definition is
# written twice — and the two must not drift apart.
if grep -q "CREATE TABLE IF NOT EXISTS inbox_metadata" src/lib/database.ts &&
   grep -q "CREATE TABLE IF NOT EXISTS inbox_metadata" scripts/vrp-receiver.mjs; then
  pass "the receiver and the app create the same table"
else
  fail "the receiver and the app create the same table"
fi

# The ecosystem config is the production process definition and must stay
# free of secrets.
# A credential in this file would be a credential in the repository. The
# check looks for a value, not for the word: a comment may say "secret".
if grep -nE "(TOKEN|SECRET|PASSWORD|API_KEY)[A-Z_]*[[:space:]]*[:=][[:space:]]*['\"][^'\"]+['\"]" ecosystem.config.js >/dev/null; then
  fail "the ecosystem config holds no credential of its own"
else
  pass "the ecosystem config holds no credential of its own"
fi

if grep -q "vrp-receiver" ecosystem.config.js; then
  pass "the ecosystem config runs the receiver"
else
  fail "the ecosystem config runs the receiver"
fi

# The endpoint streams: a recording is not spooled by nginx on its way in.
if [ -f deploy/nginx/upload.gsdlabs.dev.conf ]; then
  if grep -q "proxy_request_buffering off" deploy/nginx/upload.gsdlabs.dev.conf; then
    pass "the endpoint streams the body instead of spooling it"
  else
    fail "the endpoint streams the body instead of spooling it"
  fi
  if grep -q "client_max_body_size 0" deploy/nginx/upload.gsdlabs.dev.conf; then
    pass "the endpoint has no body size cap of its own"
  else
    fail "the endpoint has no body size cap of its own"
  fi
  # The secret lives in the request line when the owner puts it in the
  # path, so the request line must not be logged.
  if grep -qE "log_format[^;]*\$request[^_]" deploy/nginx/upload.gsdlabs.dev.conf; then
    fail "the endpoint does not log the request line"
  else
    pass "the endpoint does not log the request line"
  fi
else
  fail "the endpoint's nginx configuration is versioned"
fi

echo "--- the receiver ---"
if VERIFY_WORKDIR="$WORK" VERIFY_RECEIVER_PORT="$RECEIVER_PORT" \
   VERIFY_TOKEN="$TOKEN" node scripts/verify/vrp-post-upload.mjs; then
  pass "the receiver checks pass"
else
  fail "the receiver checks pass"
fi

echo "--- server ---"
DATABASE_PATH="$DB" \
OPENOTTER_SETTINGS_KEY="$KEY" \
UPLOAD_DIR="$WORK/uploads" \
INGEST_INBOX_DIR="$WORK/inbox" \
CRON_SECRET="verify-cron-secret" \
OPENOTTER_APP_URL="http://127.0.0.1:$APP_PORT" \
OPENOTTER_RESEND_FROM="OpenOtter <noreply@example.com>" \
OPENOTTER_STUB_LOG="$LOG" \
NODE_OPTIONS="--import $PWD/scripts/verify/fetch-stub.mjs" \
  node_modules/.bin/next dev -H 127.0.0.1 -p "$APP_PORT" >"$WORK/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 90); do
  curl -fsS "http://127.0.0.1:$APP_PORT/api/settings" >/dev/null 2>&1 && break
  sleep 1
done

if curl -fsS "http://127.0.0.1:$APP_PORT/api/settings" >/dev/null 2>&1; then
  pass "the dev server started on port $APP_PORT"
else
  fail "the dev server started on port $APP_PORT"
  tail -30 "$WORK/server.log"
  exit 1
fi

echo "--- integration ---"
if BASE_URL="http://127.0.0.1:$APP_PORT" DATABASE_PATH="$DB" \
   INGEST_INBOX_DIR="$WORK/inbox" UPLOAD_DIR="$WORK/uploads" \
   OPENOTTER_STUB_LOG="$LOG" CRON_SECRET="verify-cron-secret" \
   VERIFY_WORKDIR="$WORK" VERIFY_RECEIVER_PORT="$RECEIVER_PORT" \
   VERIFY_TOKEN="$TOKEN" \
   node scripts/verify/vrp-post-upload-app.mjs; then
  pass "the integration checks pass"
else
  fail "the integration checks pass"
fi

echo "--- type check ---"
if npm run type-check >"$WORK/type-check.log" 2>&1; then
  pass "npm run type-check passes"
else
  fail "npm run type-check passes"
  tail -20 "$WORK/type-check.log"
fi

echo ""
if [ "$failures" -eq 0 ]; then
  echo "verify-vrp-post-upload: all checks passed"
  exit 0
fi
echo "verify-vrp-post-upload: $failures check(s) failed"
exit 1
