#!/usr/bin/env bash
# restart-with-fresh-env — restart the app on the production host and make
# sure it comes back with the environment it needs.
#
# What it does, and what it does not
# ----------------------------------
# It RESTARTS the app and REFRESHES its environment. It does not ship code:
# a new version is `git pull && npm run build`, and then this script, so the
# new process is started from the ecosystem config rather than from the
# environment pm2 already holds.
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
# So the restart does four things, in order:
#
#   1. `pm2 start ecosystem.config.js` — restarts the app from the ecosystem
#      config, which re-reads .env.production. This is what makes the NEW
#      environment take effect. A bare `pm2 reload openotter` does NOT: it
#      reuses the environment pm2 already holds.
#   2. `pm2 save` — rewrites the dump so the next resurrect restores the
#      same environment, not a stale one.
#   3. locks the dump down — the dump holds the whole shared estate
#      environment, secrets included, so it must not be readable by anyone
#      but its owner.
#   4. verifies the running process actually HAS the environment it needs,
#      and fails loudly if it does not. A restart that reports success while
#      the app cannot read its own secrets is the failure this script exists
#      to stop.
#
# Usage:
#   bash scripts/restart-with-fresh-env.sh                # restart and verify
#   bash scripts/restart-with-fresh-env.sh --check-only   # verify only
#
# It runs on the production host as the `claude` user. It never prints a
# secret value — not the master key, not the cron secret, not a credential.
# The comparisons it makes are between SHA-256 digests.
set -uo pipefail

APP_DIR="${APP_DIR:-/home/services/OpenOtter}"
ENV_FILE="${ENV_FILE:-/home/services/.env.production}"
APP_NAME="${APP_NAME:-openotter}"
APP_PORT="${APP_PORT:-3009}"
PM2_BIN="${PM2_BIN:-pm2}"
LOCK_FILE="${LOCK_FILE:-/tmp/openotter-restart.lock}"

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
#
# These are also compared against the RUNNING process by digest, because a
# variable that is present but STALE is the failure this script exists to
# catch, and presence alone cannot see it.
REQUIRED_ENV_FILE_VARS=(
  OPENOTTER_SETTINGS_KEY
  CRON_SECRET
)

# The Drive remote is optional: a missing variable means the Drive source
# is switched off, not that something is broken. But if the env file defines
# them, they have to have reached the running process too.
DRIVE_VARS=(
  RCLONE_CONFIG_GDRIVE_TYPE
  RCLONE_CONFIG_GDRIVE_CLIENT_ID
  RCLONE_CONFIG_GDRIVE_CLIENT_SECRET
  RCLONE_CONFIG_GDRIVE_TOKEN
  RCLONE_CONFIG_GDRIVE_SCOPE
  RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID
)

failures=0
warns=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; failures=$((failures + 1)); }
warn() { echo "  WARN  $1"; warns=$((warns + 1)); }

# The pid of the running app. The checks below read its environment from
# /proc, which is the environment the process actually holds.
PROC_PID=""

# ---------------------------------------------------------------- helpers ---

# The state of one variable, in the running process and in the environment
# file together. Prints ONE word, and never a value:
#
#   same      — in both, and identical
#   stale     — in both, but DIFFERENT (the process is on an old value)
#   file-only — in the environment file, not in the process
#   proc-only — in the process, not in the environment file
#   absent    — in neither, or empty in either
#
# The comparison is made on SHA-256 digests, inside node, so that neither
# value is ever held in a shell variable or written to the output. A value
# that is present but DIFFERENT is "stale": that is the failure this whole
# script exists to catch, and presence alone cannot see it.
#
# The process's environment is read as NUL-separated entries, which is how
# the kernel holds it, so a value containing a newline is not truncated.
var_state() {
  local var="$1"
  node -e '
    const fs = require("fs");
    const crypto = require("crypto");
    const [pid, envFile, name] = process.argv.slice(1);

    // The environment file, parsed the way the ecosystem config parses it.
    const fileEnv = {};
    let raw = "";
    try { raw = fs.readFileSync(envFile, "utf8"); } catch (e) { raw = ""; }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx === -1) continue;
      const key = trimmed.slice(0, idx).trim();
      let val = trimmed.slice(idx + 1);
      if ((val.startsWith("\"") && val.endsWith("\"")) || (val.startsWith("\x27") && val.endsWith("\x27"))) {
        val = val.slice(1, -1);
      }
      fileEnv[key] = val;
    }

    // The environment of the running process: NUL-separated, as the kernel holds it.
    const procEnv = {};
    try {
      const blob = fs.readFileSync("/proc/" + pid + "/environ");
      for (const entry of blob.toString("binary").split("\0")) {
        if (!entry) continue;
        const idx = entry.indexOf("=");
        if (idx === -1) continue;
        procEnv[entry.slice(0, idx)] = entry.slice(idx + 1);
      }
    } catch (e) {
      process.stdout.write("absent");
      process.exit(0);
    }

    const fileValue = fileEnv[name];
    const procValue = procEnv[name];
    const inFile = fileValue !== undefined && fileValue !== "";
    const inProc = procValue !== undefined && procValue !== "";
    if (!inFile && !inProc) {
      process.stdout.write("absent");
    } else if (inFile && !inProc) {
      process.stdout.write("file-only");
    } else if (!inFile && inProc) {
      process.stdout.write("proc-only");
    } else {
      const digest = (v) => crypto.createHash("sha256").update(v, "utf8").digest("hex");
      process.stdout.write(digest(fileValue) === digest(procValue) ? "same" : "stale");
    }
  ' "$PROC_PID" "$ENV_FILE" "$var" 2>/dev/null
}

# ------------------------------------------------------------------ main ---

main() {
  local arg
  CHECK_ONLY=0
  for arg in "$@"; do
    case "$arg" in
      --check-only) CHECK_ONLY=1 ;;
      *) echo "unknown option: $arg" >&2; exit 2 ;;
    esac
  done

  if [ ! -d "$APP_DIR" ]; then
    echo "  FAIL  $APP_DIR does not exist — is this the production host?"
    exit 1
  fi
  if [ ! -f "$ENV_FILE" ]; then
    echo "  FAIL  $ENV_FILE does not exist"
    exit 1
  fi

  # One restart at a time: two overlapping restarts would interleave the
  # pm2 calls and the dump handling.
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "  FAIL  another restart is already running (lock: $LOCK_FILE)"
    exit 1
  fi

  local pm_home
  pm_home="$(pm2_home)"

  if [ "$CHECK_ONLY" -eq 0 ]; then
    restart_app "$pm_home"
    persist_environment "$pm_home"
  fi

  verify_app "$pm_home"
}

# The pm2 home the daemon we are talking to actually uses. pm2 writes the
# dump there, so the path is taken from pm2 rather than assumed to be
# $HOME/.pm2 — the service sets PM2_HOME explicitly.
pm2_home() {
  local home
  home="$("$PM2_BIN" jlist 2>/dev/null | node -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c));
    process.stdin.on("end", () => {
      try {
        const apps = JSON.parse(raw);
        const env = apps[0] && apps[0].pm2_env ? apps[0].pm2_env : {};
        process.stdout.write(env.PM2_HOME || process.env.PM2_HOME || "");
      } catch (e) {
        process.stdout.write(process.env.PM2_HOME || "");
      }
    });
  ')"
  if [ -z "$home" ]; then
    home="${PM2_HOME:-}"
  fi
  if [ -z "$home" ]; then
    home="$HOME/.pm2"
  fi
  printf '%s' "$home"
}

# --------------------------------------------------------------- restart ---

restart_app() {
  local pm_home="$1"
  echo "-- restarting $APP_NAME from its ecosystem config (re-reads the env file)"

  # A second instance would be started, not a restart, if the app were not
  # already managed by this daemon. Refuse rather than create a duplicate.
  local managed
  managed="$("$PM2_BIN" jlist 2>/dev/null | node -e '
    let raw = "";
    process.stdin.on("data", (c) => (raw += c));
    process.stdin.on("end", () => {
      try {
        const apps = JSON.parse(raw);
        const hit = apps.find((a) => a.name === process.argv[1]);
        process.stdout.write(hit ? "managed" : "not-managed");
      } catch (e) {
        process.stdout.write("unknown");
      }
    });
  ' "$APP_NAME")"

  if [ "$managed" != "managed" ]; then
    if [ -n "$(pid_of_app)" ]; then
      echo "  FAIL  $APP_NAME is running but is not managed by this pm2 daemon —"
      echo "        starting it here would leave a second instance running."
      exit 1
    fi
    if port_in_use "$APP_PORT"; then
      echo "  FAIL  something else is already listening on port $APP_PORT —"
      echo "        starting the app here would leave two servers on that port."
      exit 1
    fi
  fi

  cd "$APP_DIR" || exit 1

  # The pm2 calls run under a scrubbed environment. pm2 merges the calling
  # shell's environment into the app's, and that environment then ends up in
  # ~/.pm2/dump.pm2 — so anything the operator happened to export (or that
  # `secret run` injected) would be persisted to disk. Only the variables
  # pm2 needs to find its own daemon are kept.
  #
  # `pm2 start ecosystem.config.js` (without --update-env) re-reads the
  # ecosystem file, so the fresh env file is picked up, and the shell's
  # environment is not.
  pm2_scrubbed "$pm_home" start ecosystem.config.js >/dev/null 2>&1
  local rc=$?
  if [ $rc -ne 0 ]; then
    echo "  FAIL  pm2 start ecosystem.config.js exited $rc"
    exit 1
  fi
  pass "pm2 start ecosystem.config.js (the ecosystem config is re-read)"
}

# Runs pm2 with only the variables it needs to find its own daemon, so the
# calling shell's environment cannot reach the app or the dump.
pm2_scrubbed() {
  local pm_home="$1"
  shift
  env -i "PATH=$PATH" "HOME=$HOME" "PM2_HOME=$pm_home" "$PM2_BIN" "$@"
}

# Persist the environment into the pm2 dump, and lock the dump down.
persist_environment() {
  local pm_home="$1"

  echo "-- persisting the environment to the pm2 dump"

  # The dump holds the WHOLE shared estate environment, secrets included —
  # the master key, the cron secret and other projects' credentials. It must
  # not be readable by anyone but its owner.
  #
  # pm2 writes the dump with the default umask and keeps a backup copy
  # (.bak) of the previous dump. A tight umask makes BOTH files 600 as they
  # are written, rather than creating them world-readable and tightening
  # them afterwards — otherwise there is a window in which the previous
  # dump's secrets are readable by anyone on the host.
  local old_umask
  old_umask="$(umask)"
  umask 077
  pm2_scrubbed "$pm_home" save >/dev/null 2>&1
  local rc=$?
  umask "$old_umask"

  if [ $rc -ne 0 ]; then
    echo "  FAIL  pm2 save failed"
    exit 1
  fi
  pass "pm2 save"

  # Tighten anything pm2 left wide, and check the result. A wrong mode is a
  # failure, not a warning: a world-readable dump is a credential leak.
  local dump="${pm_home}/dump.pm2" bak="${pm_home}/dump.pm2.bak"
  chmod 600 "$dump" 2>/dev/null
  chmod 600 "$bak" 2>/dev/null
  if [ ! -f "$dump" ]; then
    fail "the pm2 dump is missing at $dump"
    return
  fi
  local perms
  perms="$(stat -c '%a' "$dump" 2>/dev/null)"
  if [ "$perms" = "600" ]; then
    pass "the pm2 dump is mode 600"
  else
    fail "the pm2 dump is mode ${perms:-unknown}, not 600 — it holds secrets"
  fi
  if [ -f "$bak" ]; then
    local bakperms
    bakperms="$(stat -c '%a' "$bak" 2>/dev/null)"
    if [ "$bakperms" = "600" ]; then
      pass "the pm2 dump backup is mode 600"
    else
      fail "the pm2 dump backup is mode ${bakperms:-unknown}, not 600 — it holds secrets"
    fi
  fi
}

# --------------------------------------------------------------- verify ---

pid_of_app() {
  local pid
  pid="$("$PM2_BIN" pid "$APP_NAME" 2>/dev/null | tr -d '[:space:]')"
  [ -n "$pid" ] && [ "$pid" != "0" ] || return 1
  printf '%s' "$pid"
}

# Whether something is already listening on a local port.
port_in_use() {
  local port="$1"
  (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null && return 0
  return 1
}

verify_app() {
  local pm_home="$1"

  echo "-- verifying the running app"

  local pid
  if ! pid="$(pid_of_app)" || [ ! -d "/proc/$pid" ]; then
    fail "$APP_NAME is not running"
    exit 1
  fi
  pass "$APP_NAME is running (pid $pid)"

  # The checks below read the RUNNING process's environment, not the one in
  # the env file. This is the distinction that matters: the env file can be
  # correct while the process is running on a stale snapshot.
  PROC_PID="$pid"

  check_required_vars
  check_env_file_vars
  check_drive_vars
  check_app_answers
  check_transcript_route
  check_settings_route
}

# Every required variable must be present in the running process AND
# non-empty. An empty value is as broken as a missing one.
#
# The process's environment is read as NUL-separated entries — as the kernel
# holds it — so a value containing a newline is not truncated into two
# variables.
check_required_vars() {
  local var state missing=() stale=()

  for var in "${REQUIRED_VARS[@]}"; do
    state="$(var_state "$var")"
    case "$state" in
      same|proc-only) ;;
      stale) stale+=("$var") ;;
      *) missing+=("$var") ;;
    esac
  done

  if [ ${#missing[@]} -eq 0 ] && [ ${#stale[@]} -eq 0 ]; then
    pass "the running process has all ${#REQUIRED_VARS[@]} required variables, none empty"
    return
  fi

  if [ ${#missing[@]} -gt 0 ]; then
    fail "the running process is missing: ${missing[*]}"
  fi
  if [ ${#stale[@]} -gt 0 ]; then
    fail "the running process holds a STALE value for: ${stale[*]}"
  fi
  echo "        The app is running on a stale environment."
  echo "        Restart it from the ecosystem config: pm2 start ecosystem.config.js"
  echo "        (a bare 'pm2 reload' reuses the environment pm2 already holds)"
}

# The variables that live in the env file must be there, and the RUNNING
# process must hold the SAME value. Presence alone cannot see a stale value,
# and a stale value is the failure this script exists to catch: pm2 merges
# environments, so a rotated key that the process still holds looks present
# and behaves wrong.
check_env_file_vars() {
  local var state stale=() absent=()

  for var in "${REQUIRED_ENV_FILE_VARS[@]}"; do
    state="$(var_state "$var")"
    case "$state" in
      same) ;;
      stale) stale+=("$var") ;;
      *) absent+=("$var") ;;
    esac
  done

  if [ ${#absent[@]} -gt 0 ]; then
    fail "$ENV_FILE does not define, or the process does not hold: ${absent[*]}"
  fi
  if [ ${#stale[@]} -gt 0 ]; then
    fail "the running process holds a STALE value for: ${stale[*]}"
    echo "        The value in $ENV_FILE and the value in the process differ."
    echo "        The process is running on an old environment."
  fi
  if [ ${#absent[@]} -eq 0 ] && [ ${#stale[@]} -eq 0 ]; then
    pass "the running process holds the same values as $ENV_FILE"
  fi
}

# The Drive remote is optional: a missing variable means the Drive source is
# switched off, not that something is broken. But the two places that
# decide whether it is on — the environment file and the running process —
# have to AGREE, or the app and the operator disagree about whether the
# ingest is running.
#
# All six absent from both: the source is off. All six present and
# identical: the source is on. Anything in between is a failure.
check_drive_vars() {
  local var state on=0 off=0 bad=()
  local bad_detail=""

  for var in "${DRIVE_VARS[@]}"; do
    state="$(var_state "$var")"
    case "$state" in
      same) on=$((on + 1)) ;;
      absent) off=$((off + 1)) ;;
      *)
        bad+=("$var")
        bad_detail="$bad_detail $var=$state"
        ;;
    esac
  done

  if [ ${#bad[@]} -eq 0 ] && [ "$on" -eq 0 ]; then
    pass "the Drive remote is switched off (no Drive variables in either place)"
    return
  fi
  if [ ${#bad[@]} -eq 0 ]; then
    pass "the running process holds the Drive variables the environment file defines"
    return
  fi
  fail "the Drive variables disagree between the environment file and the running process:${bad_detail}"
  echo "        'stale' means the two hold different values; 'file-only' means the"
  echo "        variable never reached the process; 'proc-only' means the process"
  echo "        still holds one the environment file no longer defines."
}

# The app answers on its port. A cold Next.js start can take a while, so the
# port is polled rather than slept on.
check_app_answers() {
  local code="" i
  for i in $(seq 1 30); do
    code="$(curl -sS -o /dev/null -m 5 -w '%{http_code}' "http://127.0.0.1:${APP_PORT}/" 2>/dev/null)"
    [ "$code" = "200" ] && break
    sleep 1
  done
  if [ "$code" = "200" ]; then
    pass "the app answers on port $APP_PORT"
  else
    fail "the app did not answer on port $APP_PORT (got '${code:-no answer}')"
  fi
}

# The transcript route is the one the owner's browser calls after every
# upload, and the one that breaks when the credential store cannot be read.
#
# The probe posts a file that does not exist. On a healthy app the route
# reads the credential store, gets past it, and then fails on the missing
# file — so the answer proves the route is alive AND that it reached the
# secret store. No audio is uploaded and no transcription job is created,
# so this costs nothing.
#
# The answer is classified, not pattern-matched loosely: a route that is
# missing entirely, a connection that fails, or an answer that is not the
# expected JSON all have to FAIL, or the check would report success in
# exactly the situations where the app is broken.
classify_transcript_body() {
  node -e '
    const fs = require("fs");
    const body = fs.readFileSync(process.argv[1], "utf8");
    const status = process.argv[2] || "";
    if (status === "" || status === "000") {
      process.stdout.write("no-answer");
      process.exit(0);
    }
    if (status === "404" || status === "405") {
      process.stdout.write("no-route");
      process.exit(0);
    }
    let parsed = null;
    try { parsed = JSON.parse(body); } catch (e) { parsed = null; }
    if (!parsed || typeof parsed !== "object" || typeof parsed.error !== "string") {
      process.stdout.write("unexpected");
      process.exit(0);
    }
    const message = parsed.error;
    if (message.includes("Secret storage is not initialised")) {
      process.stdout.write("no-secret-store");
    } else if (message.includes("cannot be decrypted")) {
      process.stdout.write("wrong-master-key");
    } else if (message.includes("API key is not set")) {
      process.stdout.write("no-credential");
    } else if (status === "400") {
      // The request was rejected before the credential store was consulted.
      process.stdout.write("rejected");
    } else if (status === "500") {
      // The store was read and the failure came later — on the missing probe
      // file, which is what a probe file is for.
      process.stdout.write("ok");
    } else {
      process.stdout.write("unexpected");
    }
  ' "$1" "$2"
}

check_transcript_route() {
  local body status kind
  body="$(mktemp)"
  status="$(curl -sS -m 20 -o "$body" -w '%{http_code}' \
    -X POST -H 'Content-Type: application/json' \
    -d '{"filepath":"/nonexistent/probe.wav","filename":"probe.wav"}' \
    "http://127.0.0.1:${APP_PORT}/api/transcribe" 2>/dev/null)"

  kind="$(classify_transcript_body "$body" "$status")"
  rm -f "$body"

  case "$kind" in
    ok)
      pass "the transcript route reaches the credential store"
      ;;
    no-secret-store)
      fail "the transcript route cannot read the credential store (HTTP ${status:-none})"
      ;;
    wrong-master-key)
      fail "the transcript route cannot DECRYPT the stored credential — the master key does not match"
      ;;
    no-credential)
      fail "the transcript route found no AssemblyAI credential — set it in Settings → API keys"
      ;;
    no-route)
      fail "the transcript route is not there (HTTP ${status:-none})"
      ;;
    rejected)
      fail "the transcript route rejected the probe before reading the credential store"
      ;;
    no-answer)
      fail "the transcript route did not answer (HTTP ${status:-none})"
      ;;
    *)
      fail "the transcript route answered unexpectedly (HTTP ${status:-none})"
      ;;
  esac
}

# The settings route reports the credential store's own state, so the check
# does not depend on the wording of an error message. It returns whether the
# master key is present and usable, and whether each credential is stored —
# never a credential value.
classify_settings_body() {
  node -e '
    const fs = require("fs");
    const status = process.argv[2] || "";
    let parsed = null;
    try { parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) { parsed = null; }
    if (!parsed || typeof parsed !== "object") {
      process.stdout.write("unexpected");
      process.exit(0);
    }
    if (parsed.secret_storage_ready !== true) {
      process.stdout.write("not-ready");
      process.exit(0);
    }
    const secrets = Array.isArray(parsed.secrets) ? parsed.secrets : [];
    const find = (name) => secrets.find((s) => s && s.name === name);
    const aai = find("assemblyai_api_key");
    const resend = find("resend_api_key");
    process.stdout.write("ready");
    process.stdout.write("|aai=" + (aai && aai.isSet ? "set" : "missing"));
    process.stdout.write("|resend=" + (resend && resend.isSet ? "set" : "missing"));
  ' "$1" "$2"
}

check_settings_route() {
  local body status kind
  body="$(mktemp)"
  status="$(curl -sS -m 20 -o "$body" -w '%{http_code}' \
    "http://127.0.0.1:${APP_PORT}/api/settings" 2>/dev/null)"

  kind="$(classify_settings_body "$body" "$status")"
  rm -f "$body"

  local aai resend
  aai="${kind#*|aai=}"
  aai="${aai%%|*}"
  resend="${kind##*|resend=}"

  case "$kind" in
    ready*)
      pass "the settings route reports the credential store as ready"
      if [ "$aai" = "set" ]; then
        pass "the AssemblyAI credential is stored"
      else
        fail "the AssemblyAI credential is not stored — transcription cannot run"
      fi
      if [ "$resend" = "set" ]; then
        pass "the Resend credential is stored"
      else
        warn "the Resend credential is not stored — transcripts will finish without an email"
      fi
      ;;
    not-ready)
      fail "the settings route does not report the credential store as ready"
      ;;
    *)
      fail "the settings route answered unexpectedly (HTTP ${status:-none})"
      ;;
  esac
}

# Sourcing this file defines the functions without running anything, so the
# checks can be exercised against a stub. Running it does the work.
if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
  main "$@"
fi
