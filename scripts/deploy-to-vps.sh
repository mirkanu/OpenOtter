#!/usr/bin/env bash
# deploy-to-vps — restart the app on the production host and make sure it
# comes back with the environment it needs.
#
# Why this exists
# ---------------
# The app's master key (OPENOTTER_SETTINGS_KEY) lives in
# /home/services/.env.production, which the pm2 ecosystem config reads at
# start time. That works — until the pm2 daemon is restarted.
#
# `pm2 resurrect` (what pm2-claude.service runs) restores the apps from
# ~/.pm2/dump.pm2, and the dump holds the environment as it was when
# `pm2 save` last ran. If the dump is older than the env file, a restart
# silently brings the app back with a STALE environment: no master key, and
# every transcription submission fails with
# "Secret storage is not initialised" while the app still answers 200 on
# every page.
#
# That is not hypothetical. On 2026-12-09 the app was restarted against a
# dump that predated the key, and uploads failed at the transcription step
# for four hours before it was noticed.
#
# So the deploy does three things, in order:
#
#   1. `pm2 start ecosystem.config.js --update-env` — restarts the app from
#      the ecosystem config, which re-reads .env.production. This is what
#      makes the NEW environment take effect. A bare `pm2 reload openotter`
#      does NOT: it reuses the environment pm2 already holds.
#   2. `pm2 save` — rewrites the dump so the next resurrect restores the
#      same environment, not a stale one.
#   3. verifies the running process actually HAS the variables, and fails
#      loudly if it does not. A deploy that reports success while the app
#      cannot read its own secrets is the failure this script exists to stop.
#
# Usage:
#   bash scripts/deploy-to-vps.sh              # deploy and verify
#   bash scripts/deploy-to-vps.sh --check-only  # verify the running app only
#
# It runs on the production host as the `claude` user. It never prints a
# secret value — only whether each required variable is present.
set -uo pipefail

APP_DIR="${APP_DIR:-/home/services/OpenOtter}"
ENV_FILE="${ENV_FILE:-/home/services/.env.production}"
APP_NAME="${APP_NAME:-openotter}"
APP_PORT="${APP_PORT:-3009}"

# The variables the app cannot run without. OPENOTTER_SETTINGS_KEY decrypts
# the credential store (AssemblyAI, Resend); without it every transcription
# submission fails. CRON_SECRET gates the scheduled ingest and cleanup.
#
# These must be present in the RUNNING process. They are not all in the env
# file — some come from the ecosystem config — so the check is against the
# process, and the env-file check below is separate.
REQUIRED_VARS=(
  OPENOTTER_SETTINGS_KEY
  OPENOTTER_APP_URL
  CRON_SECRET
  UPLOAD_DIR
  DATABASE_PATH
)

# The variables that must be in the env file itself, because the ecosystem
# config reads that file and the app needs them from there. The master key
# is the important one: it is what the credential store is encrypted with.
REQUIRED_ENV_FILE_VARS=(
  OPENOTTER_SETTINGS_KEY
  CRON_SECRET
)

failures=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; failures=$((failures + 1)); }

echo "== OpenOtter deploy =="

if [ ! -d "$APP_DIR" ]; then
  echo "  FAIL  $APP_DIR does not exist — is this the production host?"
  exit 1
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "  FAIL  $ENV_FILE does not exist"
  exit 1
fi

# ---------------------------------------------------------------- restart ---

CHECK_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --check-only) CHECK_ONLY=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

if [ "$CHECK_ONLY" -eq 0 ]; then
  echo "-- restarting $APP_NAME from its ecosystem config (re-reads the env file)"
  cd "$APP_DIR" || exit 1
  pm2 start ecosystem.config.js --update-env >/dev/null 2>&1
  rc=$?
  if [ $rc -ne 0 ]; then
    echo "  FAIL  pm2 start ecosystem.config.js --update-env exited $rc"
    exit 1
  fi
  pass "pm2 start ecosystem.config.js --update-env"

  # The dump is what the next `pm2 resurrect` restores from. Without this the
  # next daemon restart puts the app back on a stale environment.
  echo "-- persisting the environment to the pm2 dump"
  pm2 save >/dev/null 2>&1
  if [ $? -ne 0 ]; then
    echo "  FAIL  pm2 save failed"
    exit 1
  fi
  pass "pm2 save"

  # The dump holds the environment, secrets included. It must not be
  # world-readable, and a later `pm2 save` must not loosen it.
  chmod 600 "$HOME/.pm2/dump.pm2" 2>/dev/null
  perms=$(stat -c '%a' "$HOME/.pm2/dump.pm2" 2>/dev/null)
  if [ "$perms" = "600" ]; then
    pass "pm2 dump is mode 600"
  else
    echo "  WARN  pm2 dump is mode $perms (expected 600)"
  fi

  # Give the process a moment to bind its port.
  sleep 3
fi

# ---------------------------------------------------------------- verify ---

echo "-- verifying the running app"

pid=$(pm2 pid "$APP_NAME" 2>/dev/null | tr -d '[:space:]')
if [ -z "$pid" ] || [ "$pid" = "0" ] || [ ! -d "/proc/$pid" ]; then
  fail "$APP_NAME is not running"
  exit 1
fi
pass "$APP_NAME is running (pid $pid)"

# The environment the RUNNING process holds, not the one in the env file.
# This is the distinction that matters: the env file can be correct while the
# process is running on a stale snapshot.
proc_env=$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null)

missing=()
for var in "${REQUIRED_VARS[@]}"; do
  if ! printf '%s\n' "$proc_env" | grep -q "^${var}="; then
    missing+=("$var")
  fi
done

if [ ${#missing[@]} -eq 0 ]; then
  pass "the running process has all ${#REQUIRED_VARS[@]} required variables"
else
  fail "the running process is missing: ${missing[*]}"
  echo "        The app is running on a stale environment."
  echo "        Restart it from the ecosystem config: pm2 start ecosystem.config.js --update-env"
  echo "        (a bare 'pm2 reload' reuses the environment pm2 already holds)"
fi

# The env file must hold the key too, or the next start has the same problem.
for var in "${REQUIRED_ENV_FILE_VARS[@]}"; do
  if ! grep -q "^${var}=" "$ENV_FILE" 2>/dev/null; then
    fail "$ENV_FILE does not define $var"
  fi
done

# The app answers on its port.
code=$(curl -sS -o /dev/null -m 10 -w '%{http_code}' "http://127.0.0.1:${APP_PORT}/" 2>/dev/null)
if [ "$code" = "200" ]; then
  pass "the app answers on port $APP_PORT"
else
  fail "the app did not answer on port $APP_PORT (got '$code')"
fi

# The secret store is the thing that breaks, and the transcript route is the
# one the owner's browser calls after every upload. A bad request here proves
# the route is alive and that it reached the secret store — it does NOT
# submit anything to AssemblyAI, so it costs nothing.
#
# The response is matched on the SECRET-STORE failures specifically, not on
# "the request failed". A wrong master key produces a different message from
# a missing one ("cannot be decrypted" against "not initialised"), and both
# break uploads the same way, so both have to fail the check. Matching on a
# generic error would let one of them through.
probe=$(curl -sS -m 20 -X POST -H 'Content-Type: application/json' \
  -d '{"filepath":"/nonexistent/probe.wav","filename":"probe.wav"}' \
  "http://127.0.0.1:${APP_PORT}/api/transcribe" 2>/dev/null)
case "$probe" in
  *"Secret storage is not initialised"*|*"cannot be decrypted"*)
    fail "the transcript route cannot read the secret store: ${probe:0:160}"
    ;;
  *)
    # Any other answer means the route got past the secret store and failed
    # on the missing probe file, which is what a probe file is for.
    pass "the transcript route reaches the secret store"
    ;;
esac

# The settings route reports the secret store's own state, so the check does
# not depend on the wording of an error message. It returns whether the
# master key is present and usable — never a credential value.
store_state=$(curl -sS -m 20 "http://127.0.0.1:${APP_PORT}/api/settings" 2>/dev/null)
if printf '%s' "$store_state" | grep -q '"secret_storage_ready":true'; then
  pass "the settings route reports the secret store as ready"
else
  fail "the settings route does not report the secret store as ready: ${store_state:0:160}"
fi

echo
if [ $failures -eq 0 ]; then
  echo "deploy OK"
  exit 0
fi
echo "deploy FAILED ($failures check(s))"
exit 1
