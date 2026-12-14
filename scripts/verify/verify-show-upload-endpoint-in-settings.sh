#!/usr/bin/env bash
# verify-show-upload-endpoint-in-settings — proves the
# show-upload-endpoint-in-settings change: the settings screen shows, at the
# top, the address a recording can be pushed to from the owner's phone,
# whole and copyable — and the secret in it is nowhere else.
#
# Everything runs against a throwaway database and the development server.
# The live database, the live uploads and the production host are never
# touched.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

WORK="${VERIFY_WORKDIR:-/home/gsd/.cache/scratch/opencode/verify-show-upload-endpoint-in-settings}"
PORT="${VERIFY_PORT:-3125}"
DB="$WORK/db.db"
KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"
UPLOAD_BASE="https://upload.gsdlabs.dev"
UPLOAD_TOKEN="verify-upload-token-0123456789"
CRON_SECRET="verify-cron-secret-0123456789"
DRIVE_SECRET="verify-drive-secret-0123456789"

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

pkill -f "bin/next dev -H 127.0.0.1 -p $PORT" 2>/dev/null
sleep 1

rm -rf "$WORK"
mkdir -p "$WORK/uploads"

echo "verify-show-upload-endpoint-in-settings: work dir $WORK"

echo "--- static checks ---"

if [ -f src/lib/upload-endpoint.ts ]; then
  pass "the module that composes the address exists"
else
  fail "the module that composes the address exists"
  exit 1
fi

# The address is composed from the environment, never from the database.
if grep -q "UPLOAD_ENDPOINT_URL" src/lib/upload-endpoint.ts &&
   grep -q "VRP_UPLOAD_TOKEN" src/lib/upload-endpoint.ts; then
  pass "the address is composed from the environment"
else
  fail "the address is composed from the environment"
fi

if grep -rq "getDatabase\|readSetting" src/lib/upload-endpoint.ts; then
  fail "the address does not come from the database"
else
  pass "the address does not come from the database"
fi

# The card is at the top: it is rendered before the settings form.
CARD_LINE="$(grep -n "UploadEndpointCard url=" src/app/settings/page.tsx | cut -d: -f1)"
FORM_LINE="$(grep -n "<SettingsForm" src/app/settings/page.tsx | head -1 | cut -d: -f1)"
if [ -n "$CARD_LINE" ] && [ -n "$FORM_LINE" ] && [ "$CARD_LINE" -lt "$FORM_LINE" ]; then
  pass "the card is rendered above the settings form"
else
  fail "the card is rendered above the settings form" "card=$CARD_LINE form=$FORM_LINE"
fi

# The process definition names the public address, and holds no secret.
if grep -q "UPLOAD_ENDPOINT_URL" ecosystem.config.js; then
  pass "the process definition names the public address"
else
  fail "the process definition names the public address"
fi

if grep -nE "(TOKEN|SECRET|PASSWORD|API_KEY)[A-Z_]*[[:space:]]*[:=][[:space:]]*['\"][^'\"]+['\"]" ecosystem.config.js >/dev/null; then
  fail "the process definition holds no credential of its own"
else
  pass "the process definition holds no credential of its own"
fi

# The Drive credential stays in the environment, as the api-credentials
# capability says.
if grep -rn "RCLONE_CONFIG_GDRIVE_CLIENT_SECRET" src/app/settings src/components 2>/dev/null >/dev/null; then
  fail "the Drive credential is not on the settings screen"
else
  pass "the Drive credential is not on the settings screen"
fi

echo "--- unit level: the address is composed, or it is not ---"
if UPLOAD_ENDPOINT_URL="$UPLOAD_BASE" VRP_UPLOAD_TOKEN="$UPLOAD_TOKEN" \
   EXPECTED="$UPLOAD_BASE/$UPLOAD_TOKEN/" node --experimental-strip-types -e '
  import("./src/lib/upload-endpoint.ts").then((m) => {
    const url = m.uploadEndpointUrl();
    if (url !== process.env.EXPECTED) {
      console.error("got", url);
      process.exit(1);
    }
  });
' 2>/dev/null; then
  pass "the module composes the address from the environment"
else
  fail "the module composes the address from the environment"
fi

if node --experimental-strip-types -e '
  import("./src/lib/upload-endpoint.ts").then((m) => {
    if (m.uploadEndpointUrl() !== null) process.exit(1);
  });
' 2>/dev/null; then
  pass "an endpoint that is not configured has no address"
else
  fail "an endpoint that is not configured has no address"
fi

echo "--- server ---"
DATABASE_PATH="$DB" \
OPENOTTER_SETTINGS_KEY="$KEY" \
UPLOAD_DIR="$WORK/uploads" \
INGEST_INBOX_DIR="$WORK/inbox" \
CRON_SECRET="$CRON_SECRET" \
UPLOAD_ENDPOINT_URL="$UPLOAD_BASE" \
VRP_UPLOAD_TOKEN="$UPLOAD_TOKEN" \
RCLONE_CONFIG_GDRIVE_CLIENT_SECRET="$DRIVE_SECRET" \
OPENOTTER_APP_URL="http://127.0.0.1:$PORT" \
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
  tail -30 "$WORK/server.log"
  exit 1
fi

echo "--- integration ---"
if BASE_URL="http://127.0.0.1:$PORT" DATABASE_PATH="$DB" \
   VERIFY_UPLOAD_TOKEN="$UPLOAD_TOKEN" VERIFY_UPLOAD_BASE="$UPLOAD_BASE" \
   VERIFY_CRON_SECRET="$CRON_SECRET" VERIFY_DRIVE_SECRET="$DRIVE_SECRET" \
   node scripts/verify/show-upload-endpoint-in-settings.mjs; then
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
  echo "verify-show-upload-endpoint-in-settings: all checks passed"
  exit 0
fi
echo "verify-show-upload-endpoint-in-settings: $failures check(s) failed"
exit 1
