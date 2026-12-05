#!/usr/bin/env bash
# verify-settings-api-key-management — proves the settings-api-key-management
# change: credential storage is encrypted at rest, the settings API never
# returns a value, and the runtime reads the stored credential instead of the
# environment.
#
# Everything runs against a throwaway database and a throwaway upload dir in
# the approved scratch area. The live database, the live uploads and the
# production host are never touched, and no paid AssemblyAI call is made.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

WORK="${VERIFY_WORKDIR:-/home/gsd/.cache/scratch/opencode/verify-settings-api-key}"
PORT_A="${VERIFY_PORT:-3111}"
PORT_B="${VERIFY_PORT_B:-3112}"
PORT_C="${VERIFY_PORT_C:-3113}"
DB_A="$WORK/db-with-key.db"
DB_B="$WORK/db-without-key.db"
DB_C="$WORK/db-with-bad-key.db"
KEY="$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")"

failures=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; failures=$((failures + 1)); }

cleanup() {
  [ -n "${SERVER_A_PID:-}" ] && kill "$SERVER_A_PID" 2>/dev/null
  [ -n "${SERVER_B_PID:-}" ] && kill "$SERVER_B_PID" 2>/dev/null
  wait 2>/dev/null
  # npx spawns a child; make sure no dev server survives this run.
  pkill -f "bin/next dev -H 127.0.0.1 -p $PORT_A" 2>/dev/null
  pkill -f "bin/next dev -H 127.0.0.1 -p $PORT_B" 2>/dev/null
  pkill -f "bin/next dev -H 127.0.0.1 -p $PORT_C" 2>/dev/null
  sleep 1
}
trap cleanup EXIT

# A previous run may have left a dev server holding these ports.
pkill -f "bin/next dev -H 127.0.0.1 -p $PORT_A" 2>/dev/null
pkill -f "bin/next dev -H 127.0.0.1 -p $PORT_B" 2>/dev/null
pkill -f "bin/next dev -H 127.0.0.1 -p $PORT_C" 2>/dev/null
sleep 1

start_server() {
  # $1 port, $2 db path, $3 master key ("" means: do not set it)
  local port="$1" db="$2" key="$3"
  if [ -n "$key" ]; then
    DATABASE_PATH="$db" OPENOTTER_SETTINGS_KEY="$key" UPLOAD_DIR="$WORK/uploads" \
      node_modules/.bin/next dev -H 127.0.0.1 -p "$port" >"$WORK/server-$port.log" 2>&1 &
  else
    DATABASE_PATH="$db" UPLOAD_DIR="$WORK/uploads" \
      node_modules/.bin/next dev -H 127.0.0.1 -p "$port" >"$WORK/server-$port.log" 2>&1 &
  fi
  echo $!
}

wait_for_server() {
  local port="$1"
  for _ in $(seq 1 90); do
    if curl -fsS "http://127.0.0.1:$port/api/settings" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  return 1
}

rm -rf "$WORK"
mkdir -p "$WORK/uploads"

echo "verify-settings-api-key-management: work dir $WORK"

echo "--- static checks ---"
if grep -rn "ASSEMBLYAI_API_KEY" src/ >/dev/null 2>&1; then
  fail "the environment variable ASSEMBLYAI_API_KEY is no longer read in src/"
else
  pass "the environment variable ASSEMBLYAI_API_KEY is no longer read in src/"
fi

if grep -rn "OPENOTTER_SETTINGS_KEY" src/lib/secrets.ts >/dev/null 2>&1; then
  pass "the master key is read from the environment in src/lib/secrets.ts"
else
  fail "the master key is read from the environment in src/lib/secrets.ts"
fi

if [ -f src/app/api/settings/secret/route.ts ]; then
  pass "the secret route handler exists"
else
  fail "the secret route handler exists"
fi

if grep -q "cached.keyHash !== keyHash" src/lib/assemblyai.ts; then
  pass "the AssemblyAI client is cached against a hash of the key it was built with"
else
  fail "the AssemblyAI client is cached against a hash of the key it was built with"
fi

if grep -rn "ASSEMBLYAI_API_KEY" src/ >/dev/null 2>&1; then
  fail "no source file reads ASSEMBLYAI_API_KEY from the environment"
else
  pass "no source file reads ASSEMBLYAI_API_KEY from the environment"
fi

if grep -n "ASSEMBLYAI_API_KEY" ecosystem.config.js >/dev/null 2>&1; then
  fail "the production process definition does not carry ASSEMBLYAI_API_KEY"
else
  pass "the production process definition does not carry ASSEMBLYAI_API_KEY"
fi

if grep -rn "ASSEMBLYAI_API_KEY" README.md .env.local.example >/dev/null 2>&1; then
  fail "the documentation no longer tells the reader to set ASSEMBLYAI_API_KEY"
else
  pass "the documentation no longer tells the reader to set ASSEMBLYAI_API_KEY"
fi

echo "--- unit level: crypto round trip, master key handling, client cache ---"
if node scripts/verify/secrets-unit.mjs; then
  pass "the unit-level checks pass"
else
  fail "the unit-level checks pass"
fi

echo "--- server with a master key ---"
SERVER_A_PID="$(start_server "$PORT_A" "$DB_A" "$KEY")"
if ! wait_for_server "$PORT_A"; then
  fail "the dev server started on port $PORT_A"
  cat "$WORK/server-$PORT_A.log"
  exit 1
fi
pass "the dev server started on port $PORT_A"

if BASE_URL="http://127.0.0.1:$PORT_A" DATABASE_PATH="$DB_A" \
   node scripts/verify/settings-api-key-management.mjs; then
  pass "the integration checks pass with a master key"
else
  fail "the integration checks pass with a master key"
fi

echo "--- server without a master key ---"
SERVER_B_PID="$(start_server "$PORT_B" "$DB_B" "")"
if ! wait_for_server "$PORT_B"; then
  fail "the dev server started on port $PORT_B"
  cat "$WORK/server-$PORT_B.log"
  exit 1
fi
pass "the dev server started on port $PORT_B"

if BASE_URL="http://127.0.0.1:$PORT_B" DATABASE_PATH="$DB_B" \
   node scripts/verify/settings-api-key-management.mjs --no-key; then
  pass "the integration checks pass without a master key"
else
  fail "the integration checks pass without a master key"
fi

echo "--- server with a malformed master key ---"
SERVER_C_PID="$(start_server "$PORT_C" "$DB_C" "not-a-valid-master-key")"
if ! wait_for_server "$PORT_C"; then
  fail "the dev server started on port $PORT_C"
  cat "$WORK/server-$PORT_C.log"
  exit 1
fi
pass "the dev server started on port $PORT_C"

if BASE_URL="http://127.0.0.1:$PORT_C" DATABASE_PATH="$DB_C" \
   node scripts/verify/settings-api-key-management.mjs --bad-key; then
  pass "a malformed master key disables secret storage"
else
  fail "a malformed master key disables secret storage"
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
  echo "verify-settings-api-key-management: all checks passed"
  exit 0
fi
echo "verify-settings-api-key-management: $failures check(s) failed"
exit 1
