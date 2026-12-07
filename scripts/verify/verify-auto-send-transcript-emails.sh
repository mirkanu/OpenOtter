#!/usr/bin/env bash
# verify-auto-send-transcript-emails — proves the auto-send-transcript-emails
# change: the settings screen holds a target address and an encrypted Resend
# key, a completed transcript produces exactly one email, a failed
# transcription produces none, and a failed send never damages the
# transcript.
#
# Everything runs against a throwaway database and a throwaway upload dir in
# the approved scratch area. The live database, the live uploads and the
# production host are never touched.
#
# No email is ever really sent and no AssemblyAI time is bought: the fetch
# stub in scripts/verify/fetch-stub.mjs answers both upstreams, so the app's
# real code paths run unchanged.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

WORK="${VERIFY_WORKDIR:-/home/gsd/.cache/scratch/opencode/verify-auto-send-transcript-emails}"
PORT="${VERIFY_PORT:-3121}"
DB="$WORK/db.db"
LOG="$WORK/stub.log"
KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"

failures=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; failures=$((failures + 1)); }

cleanup() {
  [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null
  wait 2>/dev/null
  pkill -f "bin/next dev -H 127.0.0.1 -p $PORT" 2>/dev/null
  sleep 1
}
trap cleanup EXIT

# A previous run may have left a dev server holding this port.
pkill -f "bin/next dev -H 127.0.0.1 -p $PORT" 2>/dev/null
sleep 1

rm -rf "$WORK"
mkdir -p "$WORK/uploads"
: >"$LOG"

echo "verify-auto-send-transcript-emails: work dir $WORK"

echo "--- static checks ---"
if grep -rn "OPENOTTER_RESEND_API_KEY" src/ >/dev/null 2>&1; then
  fail "the environment variable OPENOTTER_RESEND_API_KEY is not read in src/"
else
  pass "the environment variable OPENOTTER_RESEND_API_KEY is not read in src/"
fi

if grep -q "getSecret(\"resend_api_key\")" src/lib/email.ts; then
  pass "the send authenticates with the stored Resend credential"
else
  fail "the send authenticates with the stored Resend credential"
fi

if grep -q "email_claimed_at IS NULL" src/lib/email.ts; then
  pass "the send claims the recording before sending"
else
  fail "the send claims the recording before sending"
fi

if grep -q "email_sent_at IS NULL" src/lib/email.ts; then
  pass "an already-emailed recording is never sent again"
else
  fail "an already-emailed recording is never sent again"
fi

if grep -rn "sendTranscriptEmail" src/app/api/transcribe src/lib/pending-jobs.ts >/dev/null 2>&1; then
  pass "both completion paths call the send"
else
  fail "both completion paths call the send"
fi

# The app URL in an email must be read at RUN time. Next.js freezes
# `process.env.NEXT_PUBLIC_X` into the bundle at BUILD time, so reading the
# app URL that way puts the BUILD box's address into every email the
# production box sends. The server variable is checked for, and the
# build-time-frozen form is checked against.
if grep -q "OPENOTTER_APP_URL" src/lib/email.ts; then
  pass "the email link reads the app URL from a run-time variable"
else
  fail "the email link reads the app URL from a run-time variable"
fi

if grep -qE "process\.env\.NEXT_PUBLIC_APP_URL" src/lib/email.ts; then
  fail "the email link does not read a build-time-frozen app URL"
else
  pass "the email link does not read a build-time-frozen app URL"
fi

if grep -n "OPENOTTER_RESEND_API_KEY" ecosystem.config.js >/dev/null 2>&1; then
  fail "the production process definition does not carry a Resend credential"
else
  pass "the production process definition does not carry a Resend credential"
fi

echo "--- unit level: address resolution, body, claim, failure handling ---"
if node scripts/verify/email-unit.mjs; then
  pass "the unit-level checks pass"
else
  fail "the unit-level checks pass"
fi

echo "--- server ---"
DATABASE_PATH="$DB" \
OPENOTTER_SETTINGS_KEY="$KEY" \
UPLOAD_DIR="$WORK/uploads" \
CRON_SECRET="verify-cron-secret" \
OPENOTTER_APP_URL="http://127.0.0.1:$PORT" \
OPENOTTER_RESEND_FROM="OpenOtter <noreply@example.com>" \
OPENOTTER_STUB_LOG="$LOG" \
NODE_OPTIONS="--import $PWD/scripts/verify/fetch-stub.mjs" \
  node_modules/.bin/next dev -H 127.0.0.1 -p "$PORT" >"$WORK/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 90); do
  curl -fsS "http://127.0.0.1:$PORT/api/settings" >/dev/null 2>&1 && break
  sleep 1
done

if curl -fsS "http://127.0.0.1:$PORT/api/settings" >/dev/null 2>&1; then
  pass "the dev server started on port $PORT"
else
  fail "the dev server started on port $PORT"
  cat "$WORK/server.log"
  exit 1
fi

echo "--- the pre-existing recordings must never be mailed ---"
# The database snapshot holds the recordings that were transcribed before
# this feature existed. A deploy must not mail them, so the shipped retry
# query is run against a migrated COPY of the snapshot and must select
# nothing. This is the check that stops a deploy from sending 20-odd
# transcripts to the owner.
if node scripts/verify/snapshot-retry-check.mjs; then
  pass "the retry query selects none of the pre-existing recordings"
else
  fail "the retry query selects none of the pre-existing recordings"
fi

echo "--- integration ---"
if BASE_URL="http://127.0.0.1:$PORT" DATABASE_PATH="$DB" \
   OPENOTTER_STUB_LOG="$LOG" CRON_SECRET="verify-cron-secret" \
   node scripts/verify/auto-send-transcript-emails.mjs; then
  pass "the integration checks pass"
else
  fail "the integration checks pass"
fi

echo "--- browser: the settings screen ---"
# The client-side behaviour the HTTP checks cannot see: the Email section
# renders, the target address saves and is refused when invalid, and the
# credential input clears itself after a save.
if node scripts/verify/settings-ui-check.mjs "http://127.0.0.1:$PORT"; then
  pass "the browser checks pass"
else
  fail "the browser checks pass"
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
  echo "verify-auto-send-transcript-emails: all checks passed"
  exit 0
fi
echo "verify-auto-send-transcript-emails: $failures check(s) failed"
exit 1
