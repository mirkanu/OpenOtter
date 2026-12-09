#!/usr/bin/env bash
# verify-fix-stale-pm2-environment — proves the fix-stale-pm2-environment
# change: that the restart script restarts the app from its ecosystem config,
# that it detects a STALE environment (a variable that is present but holds
# an old value), and that it cannot report success when the transcript route
# is missing, unreachable or answering with a credential-store failure.
#
# Everything runs locally against fixtures and a throwaway database. The
# production host, the live database and the live uploads are never touched,
# and no paid AssemblyAI call is made.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

WORK="${VERIFY_WORKDIR:-/home/gsd/.cache/scratch/opencode/verify-stale-pm2-env}"
SCRIPT="scripts/restart-with-fresh-env.sh"

failures=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; failures=$((failures + 1)); }

mkdir -p "$WORK"

echo "verify-fix-stale-pm2-environment: checking $SCRIPT"

if [ ! -f "$SCRIPT" ]; then
  echo "  FAIL  $SCRIPT does not exist"
  exit 1
fi

# ------------------------------------------------------------------ syntax ---

if bash -n "$SCRIPT" 2>/dev/null; then
  pass "the script parses"
else
  fail "the script parses"
  bash -n "$SCRIPT" 2>&1 | head -5
  exit 1
fi

# The script must be sourceable without running anything, so the checks below
# can be exercised against fixtures.
if grep -qF 'BASH_SOURCE[0]}" = "${0}"' "$SCRIPT"; then
  pass "the script is sourceable without side effects"
else
  fail "the script is sourceable without side effects"
fi

# ------------------------------------------------------- the key behaviour ---
#
# The script must not RUN `pm2 reload` or `pm2 restart` on the app: those
# reuse the environment pm2 already holds, which is the whole failure. A
# comment explaining why not to use them is fine — only the commands count.

# The commands in the script, with comments stripped.
commands="$(sed 's/#.*$//' "$SCRIPT")"

# The lines that actually INVOKE pm2 — not the ones that mention it in a
# message to the operator.
pm2_calls="$(printf '%s\n' "$commands" | grep -vE '^\s*(echo|printf|pass|fail|warn|#)' | grep -E 'pm2_scrubbed|"\$PM2_BIN"|\bpm2\b')"

if printf '%s\n' "$pm2_calls" | grep -qE '(reload|restart)'; then
  fail "the script does not use pm2 reload or pm2 restart"
else
  pass "the script does not use pm2 reload or pm2 restart"
fi

if printf '%s\n' "$commands" | grep -q 'start ecosystem.config.js'; then
  pass "the script restarts from the ecosystem config"
else
  fail "the script restarts from the ecosystem config"
fi

if printf '%s\n' "$commands" | grep -qE '(^| )save( |$)|"save"'; then
  pass "the script persists the environment with pm2 save"
else
  fail "the script persists the environment with pm2 save"
fi

# The dump holds the whole shared estate environment, secrets included.
if grep -q 'dump\.pm2' "$SCRIPT" && grep -q '600' "$SCRIPT"; then
  pass "the script tightens the pm2 dump's permissions"
else
  fail "the script tightens the pm2 dump's permissions"
fi

# The environment check must compare VALUES, not just presence. A stale
# variable is present, so presence alone cannot see it.
if grep -q 'digest_of\|sha256' "$SCRIPT"; then
  pass "the script compares variable values by digest"
else
  fail "the script compares variable values by digest"
fi

# The script must never print a secret value.
if printf '%s\n' "$commands" | grep -qE 'echo .*\$file_value|echo .*\$proc_value|echo .*\$api_key|echo .*settings_key'; then
  fail "the script prints no secret value"
else
  pass "the script prints no secret value"
fi

# The pm2 calls must not run under the operator's own environment, or it
# would be merged into the app's and then persisted into the dump.
if printf '%s\n' "$commands" | grep -q 'env -i'; then
  pass "the pm2 calls run under a scrubbed environment"
else
  fail "the pm2 calls run under a scrubbed environment"
fi

# ----------------------------------------------------- the classifications ---
#
# The transcript route's answer is what the script judges the app by. Every
# case has to be classified correctly, and in particular the cases where the
# route is missing or unreachable must NOT be reported as healthy.

# shellcheck disable=SC1090
. "$SCRIPT"

classify() {
  # $1 = body, $2 = status
  local body="$WORK/body.json"
  printf '%s' "$1" >"$body"
  classify_transcript_body "$body" "$2"
}

expect() {
  # $1 = what we expect, $2 = body, $3 = status, $4 = description
  local got
  got="$(classify "$2" "$3")"
  if [ "$got" = "$1" ]; then
    pass "$4 -> $got"
  else
    fail "$4 -> $got (expected $1)"
  fi
}

echo "--- the transcript route's answer is classified correctly ---"

# A healthy app: the route read the store and then failed on the missing
# probe file. The SDK's own error for a file that cannot be read.
expect ok '{"error":"fetch failed"}' 500 \
  "a healthy app that reached the store"

# A missing master key.
expect no-secret-store \
  '{"error":"Secret storage is not initialised. Set OPENOTTER_SETTINGS_KEY in the server environment."}' 500 \
  "a missing master key"

# A master key that does not match the database.
expect wrong-master-key \
  '{"error":"The stored AssemblyAI API key cannot be decrypted — the server'"'"'s OPENOTTER_SETTINGS_KEY does not match the database. Restore the correct master key."}' 500 \
  "a master key that does not match"

# A credential that was never set.
expect no-credential \
  '{"error":"The AssemblyAI API key is not set. Add it in Settings → API keys."}' 500 \
  "no AssemblyAI credential stored"

# The route is not there.
expect no-route '<!DOCTYPE html><html><body>404</body></html>' 404 \
  "a route that is not there"

# The route answers with something that is not the expected JSON.
expect unexpected 'not json at all' 500 \
  "an answer that is not the expected JSON"

# The request was rejected before the store was read.
expect rejected '{"error":"filepath must be a non-empty local path"}' 400 \
  "a request rejected before the store was read"

# Nothing answered at all.
expect no-answer '' 000 \
  "no answer at all"

# The settings route's answer is classified the same way.
classify_settings() {
  local body="$WORK/settings.json"
  printf '%s' "$1" >"$body"
  classify_settings_body "$body" "${2:-200}"
}

echo "--- the settings route's answer is classified correctly ---"

settings_expect() {
  # $1 = expected prefix, $2 = body, $3 = description
  local got
  got="$(classify_settings "$2")"
  case "$got" in
    "$1"*) pass "$3 -> $got" ;;
    *) fail "$3 -> $got (expected $1*)" ;;
  esac
}

settings_expect ready \
  '{"secret_storage_ready":true,"secrets":[{"name":"assemblyai_api_key","isSet":true},{"name":"resend_api_key","isSet":true}]}' \
  "a ready store with both credentials set"

settings_expect ready \
  '{"secret_storage_ready":true,"secrets":[{"name":"assemblyai_api_key","isSet":true},{"name":"resend_api_key","isSet":false}]}' \
  "a ready store with the Resend credential missing"

settings_expect not-ready '{"secret_storage_ready":false}' \
  "a store that is not ready"

settings_expect unexpected '<html>not json</html>' \
  "an answer that is not the expected JSON"

# Runs one of the script's checks and reports whether it FAILED, without
# letting the check's own failure count leak into this script's total.
#
# $1 = the check to run, $2 = what to report if it failed, $3 = what to
# report if it passed, $4 = "expect-fail" to invert the expectation.
probe_fails() {
  local check="$1" on_fail="$2" on_pass="$3" expect="${4:-expect-pass}"
  local before after
  before=$failures
  "$check" >/dev/null 2>&1
  after=$failures
  # Put the counter back: these probes deliberately make the check fail.
  failures=$before
  if [ "$after" -gt "$before" ]; then
    if [ "$expect" = "expect-fail" ]; then
      pass "$on_fail"
    else
      fail "$on_fail"
    fi
  else
    if [ "$expect" = "expect-fail" ]; then
      fail "$on_pass"
    else
      pass "$on_pass"
    fi
  fi
}

# --------------------------------------------------- the stale environment ---
#
# The check that matters most: a variable that is PRESENT but holds an old
# value must be reported as stale. Presence alone cannot see this.

echo "--- a stale value is detected, not just a missing one ---"

STALE_ENV_FILE="$WORK/env.production"
STALE_ENV_PROC=""

cat >"$STALE_ENV_FILE" <<'EOF'
# a throwaway environment file
OPENOTTER_SETTINGS_KEY="the-new-master-key-value"
CRON_SECRET=the-new-cron-secret
EOF

# Point the script's helpers at the throwaway file.
ENV_FILE="$STALE_ENV_FILE"

file_value="$(env_file_value OPENOTTER_SETTINGS_KEY)"
if [ "$file_value" = "the-new-master-key-value" ]; then
  pass "the env file's value is read with one layer of quotes stripped"
else
  fail "the env file's value is read with one layer of quotes stripped (got '$file_value')"
fi

# A value that is present in the process but is the OLD one.
PROC_ENV="OPENOTTER_SETTINGS_KEY=the-old-master-key-value
CRON_SECRET=the-new-cron-secret"

proc_value="$(proc_env_value OPENOTTER_SETTINGS_KEY)"
if [ "$proc_value" = "the-old-master-key-value" ]; then
  pass "the process's value is read"
else
  fail "the process's value is read (got '$proc_value')"
fi

if [ "$(digest_of "$file_value")" != "$(digest_of "$proc_value")" ]; then
  pass "a stale value is seen to differ from the env file's value"
else
  fail "a stale value is seen to differ from the env file's value"
fi

# And the check itself must fail on it.
probe_fails check_env_file_vars \
  "the environment check FAILS on a stale value" \
  "the environment check fails on a stale value" \
  expect-fail

# With the process holding the SAME values, the check must pass.
PROC_ENV="OPENOTTER_SETTINGS_KEY=the-new-master-key-value
CRON_SECRET=the-new-cron-secret"
probe_fails check_env_file_vars \
  "the environment check FAILS when the values match" \
  "the environment check passes when the values match"

# A missing variable must fail too.
PROC_ENV="CRON_SECRET=the-new-cron-secret"
probe_fails check_env_file_vars \
  "the environment check FAILS on a missing variable" \
  "the environment check fails on a missing variable" \
  expect-fail

# An EMPTY value is as broken as a missing one.
PROC_ENV="OPENOTTER_SETTINGS_KEY=
CRON_SECRET=the-new-cron-secret"
probe_fails check_env_file_vars \
  "the environment check FAILS on an empty value" \
  "the environment check fails on an empty value" \
  expect-fail

# The required-variable check must reject an empty value too.
PROC_ENV="OPENOTTER_SETTINGS_KEY=
OPENOTTER_APP_URL=https://otter.gsdlabs.dev
CRON_SECRET=x
UPLOAD_DIR=/tmp
DATABASE_PATH=/tmp/x.db"
probe_fails check_required_vars \
  "the required-variable check FAILS on an empty value" \
  "the required-variable check fails on an empty value" \
  expect-fail

# --------------------------------------------------------------- the Drive ---
#
# The Drive remote is optional: absent variables mean the source is switched
# off, which is not a failure. But a variable that the env file defines and
# the process does not hold IS a failure — the ingest would silently stop.

echo "--- the optional Drive variables are handled correctly ---"

cat >"$STALE_ENV_FILE" <<'EOF'
OPENOTTER_SETTINGS_KEY=the-new-master-key-value
CRON_SECRET=the-new-cron-secret
EOF

PROC_ENV="OPENOTTER_SETTINGS_KEY=the-new-master-key-value
CRON_SECRET=the-new-cron-secret"
probe_fails check_drive_vars \
  "a Drive source that is switched off IS a failure" \
  "a Drive source that is switched off is not a failure"

cat >>"$STALE_ENV_FILE" <<'EOF'
RCLONE_CONFIG_GDRIVE_TYPE=drive
RCLONE_CONFIG_GDRIVE_CLIENT_ID=an-id
RCLONE_CONFIG_GDRIVE_CLIENT_SECRET=a-secret
RCLONE_CONFIG_GDRIVE_TOKEN=a-token
RCLONE_CONFIG_GDRIVE_SCOPE=drive.readonly
RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID=a-folder
EOF

PROC_ENV="OPENOTTER_SETTINGS_KEY=the-new-master-key-value
CRON_SECRET=the-new-cron-secret
RCLONE_CONFIG_GDRIVE_TYPE=drive
RCLONE_CONFIG_GDRIVE_CLIENT_ID=an-id
RCLONE_CONFIG_GDRIVE_CLIENT_SECRET=a-secret
RCLONE_CONFIG_GDRIVE_TOKEN=a-token
RCLONE_CONFIG_GDRIVE_SCOPE=drive.readonly"
probe_fails check_drive_vars \
  "a Drive variable the process does not hold is not a failure" \
  "a Drive variable the process does not hold IS a failure" \
  expect-fail

# ------------------------------------------------------------------ result ---

echo
if [ "$failures" -eq 0 ]; then
  echo "verify-fix-stale-pm2-environment: OK"
  exit 0
fi
echo "verify-fix-stale-pm2-environment: $failures check(s) failed"
exit 1
