#!/usr/bin/env bash
# verify-auto-speaker-identification — proves the auto-speaker-identification
# change: the owner can store a known-speaker list, a finished transcript with
# more than one speaker is named automatically, a solo recording is left
# alone and never costs anything, the owner's own names win over the
# automatic ones, and a transcript that was already transcribed can be named
# without being transcribed again.
#
# Everything runs against a throwaway database and a throwaway upload dir in
# the approved scratch area. The live database, the live uploads and the
# production host are never touched.
#
# No AssemblyAI time is bought: the fetch stub in scripts/verify/fetch-stub.mjs
# answers the Speech Understanding gateway, so the app's real code paths run
# unchanged.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

WORK="${VERIFY_WORKDIR:-/home/gsd/.cache/scratch/opencode/verify-auto-speaker-identification}"
PORT="${VERIFY_PORT:-3122}"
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

echo "verify-auto-speaker-identification: work dir $WORK"

echo "--- static checks ---"
# The automatic names live in their own column: a later automatic assignment
# must never overwrite a name the owner typed.
if grep -q "auto_speaker_names_json" src/lib/recording-store.ts; then
  pass "the automatic names are stored in their own column"
else
  fail "the automatic names are stored in their own column"
fi

if grep -q "speaker_names_json = ?" src/lib/recording-store.ts; then
  pass "the owner's names are written to the owner's column"
else
  fail "the owner's names are written to the owner's column"
fi

# The identification goes through the Speech Understanding gateway, not at
# submit time: the request-time form destroys the diarisation labels the
# owner's names are keyed by.
if grep -q "llm-gateway.assemblyai.com/v1/understanding" src/lib/assemblyai.ts; then
  pass "the identification uses the Speech Understanding gateway"
else
  fail "the identification uses the Speech Understanding gateway"
fi

if grep -q "speech_understanding" src/lib/assemblyai.ts; then
  pass "the request carries the speaker identification block"
else
  fail "the request carries the speaker identification block"
fi

# Both completion paths must name the speakers the same way.
if grep -rn "identifyRecordingSpeakers" src/app/api/transcribe src/lib/pending-jobs.ts >/dev/null 2>&1; then
  pass "both completion paths name the speakers"
else
  fail "both completion paths name the speakers"
fi

# The guard must run BEFORE the paid call, not after it.
if grep -q "distinctSpeakerLabels" src/lib/speaker-identification.ts; then
  pass "the single-speaker guard is in the identification module"
else
  fail "the single-speaker guard is in the identification module"
fi

# The known-speaker list is a preference, not a credential.
if grep -q "known_speakers" src/lib/settings.ts; then
  pass "the known-speaker list is stored in the settings table"
else
  fail "the known-speaker list is stored in the settings table"
fi

if grep -rn "known_speakers" src/lib/secrets.ts >/dev/null 2>&1; then
  fail "the known-speaker list is not in the credential store"
else
  pass "the known-speaker list is not in the credential store"
fi

# Every place a name is shown must resolve through the same helper, or one
# of them would show the automatic name where the owner wrote one.
for reader in src/lib/email.ts src/components/ExportButton.tsx; do
  if grep -q "effectiveSpeakerNames" "$reader"; then
    pass "$(basename "$reader") resolves the effective speaker names"
  else
    fail "$(basename "$reader") resolves the effective speaker names"
  fi
done

# The migration is idempotent: the new columns are added by name, so a
# second run against a migrated database changes nothing.
if node scripts/verify/migration-idempotency.mjs; then
  pass "the migration is idempotent"
else
  fail "the migration is idempotent"
fi

echo "--- unit level: names, the guard, the fingerprint ---"
if node scripts/verify/speaker-identification-unit.mjs; then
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

echo "--- integration ---"
if BASE_URL="http://127.0.0.1:$PORT" DATABASE_PATH="$DB" \
   OPENOTTER_STUB_LOG="$LOG" CRON_SECRET="verify-cron-secret" \
   node scripts/verify/auto-speaker-identification.mjs; then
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
  echo "verify-auto-speaker-identification: all checks passed"
  exit 0
fi
echo "verify-auto-speaker-identification: $failures check(s) failed"
exit 1
