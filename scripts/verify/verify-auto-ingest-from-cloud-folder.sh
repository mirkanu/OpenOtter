#!/usr/bin/env bash
# verify-auto-ingest-from-cloud-folder — proves the auto-ingest-from-cloud-folder
# change: a recording exported to the owner's Google Drive reaches the app
# without a browser, it is transcribed once however many times it arrives, a
# file that is not audio is left alone, and the Drive credential never
# reaches the settings screen or the browser.
#
# Everything runs against a throwaway database, a throwaway upload dir and a
# throwaway inbox in the approved scratch area. The live database, the live
# uploads and the production host are never touched.
#
# No AssemblyAI time is bought: the fetch stub in scripts/verify/fetch-stub.mjs
# answers the AssemblyAI endpoints, so the app's real code paths run unchanged.
#
# The Drive side is stubbed too: a small script stands in for rclone, so the
# transport's listing, filtering, skipping and copying are exercised without a
# Google account and without touching the owner's Drive.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

WORK="${VERIFY_WORKDIR:-/home/gsd/.cache/scratch/opencode/verify-auto-ingest-from-cloud-folder}"
PORT="${VERIFY_PORT:-3123}"
DB="$WORK/db.db"
LOG="$WORK/stub.log"
RCLONE_LOG="$WORK/rclone-calls.log"
DRIVE_DIR="$WORK/stub-drive"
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
# The inbox is deliberately NOT created here: the app creates it, and the
# verifier proves that it does.
mkdir -p "$WORK/uploads" "$DRIVE_DIR"
: >"$LOG"
: >"$RCLONE_LOG"

# One recording whose transcription is meant to FAIL. The bytes live here,
# in one place, and the hash of them goes to the server's environment so
# the stub knows which upload to report as an error. The test copies these
# bytes into the stub Drive folder when it wants that case.
printf 'broken-recording-bytes' >"$WORK/broken.bin"
BROKEN_SHA="$(sha256sum "$WORK/broken.bin" | cut -d' ' -f1)"

# And one recording whose SUBMISSION is refused once, to prove that a
# failed submission does not lose the file.
printf 'unreachable-recording-bytes' >"$WORK/unreachable.bin"
UNREACHABLE_SHA="$(sha256sum "$WORK/unreachable.bin" | cut -d' ' -f1)"

echo "verify-auto-ingest-from-cloud-folder: work dir $WORK"

echo "--- static checks ---"
# The credential is an environment secret, not a stored credential.
if grep -rn "RCLONE_CONFIG" src/lib/secrets.ts >/dev/null 2>&1; then
  fail "the Drive credential is not in the credential store"
else
  pass "the Drive credential is not in the credential store"
fi

if grep -rn "RCLONE_CONFIG" src/lib/settings.ts >/dev/null 2>&1; then
  fail "the Drive credential is not in the settings table"
else
  pass "the Drive credential is not in the settings table"
fi

# The credential must never have a default that points at a real one.
if grep -rn "RCLONE_CONFIG_GDRIVE_CLIENT_SECRET\s*=\|RCLONE_CONFIG_GDRIVE_TOKEN\s*=" src/ >/dev/null 2>&1; then
  fail "no Drive credential is defaulted in the source"
else
  pass "no Drive credential is defaulted in the source"
fi

# The scope is read-only: the credential can read files and cannot change
# anything in the owner's Drive.
if grep -q "drive.readonly" src/lib/drive-config.ts; then
  pass "the Drive scope is read-only"
else
  fail "the Drive scope is read-only"
fi

# rclone writes a refreshed token back to its configuration file after each
# refresh. Pointing it at a null device keeps the credential in the
# environment and out of every file on disk.
if grep -q 'RCLONE_CONFIG: "/dev/null"' src/lib/drive-config.ts; then
  pass "rclone is pointed at a null device so it writes no credential"
else
  fail "rclone is pointed at a null device so it writes no credential"
fi

# The transport must not use a shell: a recording called
# "Interview (final) & notes.m4a" would not survive one.
if grep -q "execFile" src/lib/drive-source.ts; then
  pass "the transport passes its paths as argv, not through a shell"
else
  fail "the transport passes its paths as argv, not through a shell"
fi

if grep -q "shell: true" src/lib/drive-source.ts; then
  fail "the transport does not run rclone through a shell"
else
  pass "the transport does not run rclone through a shell"
fi

# Google's abuse check has to be acknowledged on the transfer.
if grep -q "drive-acknowledge-abuse" src/lib/drive-source.ts; then
  pass "the transfer acknowledges Google's abuse check"
else
  fail "the transfer acknowledges Google's abuse check"
fi

# The listing comes before the copy: a plain copy would re-download the whole
# folder on every run.
if grep -q "lsjson" src/lib/drive-source.ts && grep -q "copyto" src/lib/drive-source.ts; then
  pass "the transport lists before it copies"
else
  fail "the transport lists before it copies"
fi

# The Drive source refuses to run without the folder pin. A remote with
# no folder pinned reads the WHOLE Drive, and the spec says the system
# reads one folder.
if grep -q "RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID" src/lib/drive-config.ts; then
  pass "the Drive configuration requires the folder pin"
else
  fail "the Drive configuration requires the folder pin"
fi

# The scope has to be read-only, and the code has to check it rather than
# trust the owner to have set it.
if grep -q "drive.readonly" src/lib/drive-config.ts; then
  pass "the Drive scope is read-only"
else
  fail "the Drive scope is read-only"
fi

# A half-configured Drive is reported, not silently ignored.
if grep -q "drive_not_configured" src/app/api/cron/ingest/route.ts; then
  pass "a misconfigured Drive source is reported distinctly"
else
  fail "a misconfigured Drive source is reported distinctly"
fi

# Two runs must not overlap: the scheduler calls the route every five
# minutes and a large fetch takes longer than that.
if grep -q "acquireIngestLock" src/app/api/cron/ingest/route.ts; then
  pass "the ingest route takes a lock, so two runs cannot overlap"
else
  fail "the ingest route takes a lock, so two runs cannot overlap"
fi

# The ingest route is gated by the same secret as the cleanup route.
if grep -q 'x-cron-secret' src/app/api/cron/ingest/route.ts; then
  pass "the ingest route is gated by the cron secret"
else
  fail "the ingest route is gated by the cron secret"
fi

# The completion path is the same one the browser upload uses, so an
# ingested recording is stored, named and emailed exactly as an uploaded one.
if grep -q "reconcilePendingJobs" src/app/api/cron/ingest/route.ts; then
  pass "the ingest route runs the same reconcile pass the cleanup route runs"
else
  fail "the ingest route runs the same reconcile pass the cleanup route runs"
fi

# The inbox is the only ingest interface: the ingest core must not depend
# on the Drive transport, or a second transport could not be added later
# without a second implementation.
if grep -q "from \"\./drive-source\"\|from \"\./drive-config\"\|require(.*drive-" src/lib/ingest.ts; then
  fail "the ingest core does not depend on the Drive transport"
else
  pass "the ingest core does not depend on the Drive transport"
fi

echo "--- unit level: the format filter, the hash, the table ---"
if node scripts/verify/ingest-unit.mjs; then
  pass "the unit-level checks pass"
else
  fail "the unit-level checks pass"
fi

echo "--- server ---"
DATABASE_PATH="$DB" \
OPENOTTER_SETTINGS_KEY="$KEY" \
UPLOAD_DIR="$WORK/uploads" \
INGEST_INBOX_DIR="$WORK/inbox" \
CRON_SECRET="verify-cron-secret" \
OPENOTTER_APP_URL="http://127.0.0.1:$PORT" \
OPENOTTER_RESEND_FROM="OpenOtter <noreply@example.com>" \
OPENOTTER_STUB_LOG="$LOG" \
RCLONE_BIN="$PWD/scripts/verify/rclone-stub.mjs" \
RCLONE_CONFIG_GDRIVE_TYPE="drive" \
RCLONE_CONFIG_GDRIVE_CLIENT_ID="verify-client-id" \
RCLONE_CONFIG_GDRIVE_CLIENT_SECRET="verify-client-secret" \
RCLONE_CONFIG_GDRIVE_TOKEN='{"access_token":"verify","refresh_token":"verify","token_type":"Bearer","expiry":"2099-01-01T00:00:00Z"}' \
RCLONE_CONFIG_GDRIVE_SCOPE="drive.readonly" \
RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID="verify-folder-id" \
STUB_DRIVE_DIR="$DRIVE_DIR" \
STUB_RCLONE_CALLS="$RCLONE_LOG" \
STUB_ERROR_SHA256="$BROKEN_SHA" \
STUB_SUBMIT_FAIL_ONCE_SHA256="$UNREACHABLE_SHA" \
STUB_RCLONE_SLEEP_MS="3000" \
INGEST_LOCK_HEARTBEAT_MS="1000" \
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

echo "--- integration ---"
if BASE_URL="http://127.0.0.1:$PORT" DATABASE_PATH="$DB" \
   OPENOTTER_STUB_LOG="$LOG" CRON_SECRET="verify-cron-secret" \
   VERIFY_WORKDIR="$WORK" \
   node scripts/verify/auto-ingest-from-cloud-folder.mjs; then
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
  echo "verify-auto-ingest-from-cloud-folder: all checks passed"
  exit 0
fi
echo "verify-auto-ingest-from-cloud-folder: $failures check(s) failed"
exit 1
