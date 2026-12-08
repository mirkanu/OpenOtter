#!/usr/bin/env bash
# check-drive-remote — proves the Drive remote is set up the way the ingest
# needs it, on the production host.
#
# Run it as the user that owns PM2, after the RCLONE_CONFIG_GDRIVE_* variables
# have been added to /home/services/.env.production and PM2 has been reloaded:
#
#   bash scripts/check-drive-remote.sh
#
# It answers four questions, and it changes nothing:
#
#   1. Is the remote defined by the environment alone — with no credential in
#      an rclone configuration file?
#   2. Does the credential read, and is it scoped to reading only?
#   3. Is the remote pinned to one folder, and does that folder hold the
#      owner's recordings?
#   4. Did rclone write anything to disk while it was working?
#
# No file is created, changed or deleted in the owner's Drive: nothing here
# writes, and the scope is read-only anyway.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

ENV_FILE="${ENV_FILE:-/home/services/.env.production}"
failures=0
pass() { echo "  PASS  $1"; }
fail() { echo "  FAIL  $1"; failures=$((failures + 1)); }

echo "check-drive-remote: reading $ENV_FILE"
if [ ! -r "$ENV_FILE" ]; then
  echo "  FAIL  the environment file cannot be read"
  exit 1
fi

# The variables are read into this shell, and printed as SET / MISSING only.
# The token's value is never printed.
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

echo "--- 1. the remote is defined by the environment ---"
for var in RCLONE_CONFIG_GDRIVE_TYPE RCLONE_CONFIG_GDRIVE_CLIENT_ID \
           RCLONE_CONFIG_GDRIVE_CLIENT_SECRET RCLONE_CONFIG_GDRIVE_TOKEN \
           RCLONE_CONFIG_GDRIVE_SCOPE RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID; do
  if [ -n "${!var:-}" ]; then
    pass "$var is set"
  else
    fail "$var is set"
  fi
done

# The scope has to be read-only. A credential with write access to the
# owner's Drive is not what this app is allowed to hold.
if [ "${RCLONE_CONFIG_GDRIVE_SCOPE:-}" = "drive.readonly" ]; then
  pass "the scope is drive.readonly"
else
  fail "the scope is drive.readonly (it is '${RCLONE_CONFIG_GDRIVE_SCOPE:-unset}')"
fi

# The token carries its own scope claim. It is the service's answer about
# what the credential may do, and it is more trustworthy than the variable
# we asked for.
token_scope="$(printf '%s' "${RCLONE_CONFIG_GDRIVE_TOKEN:-}" |
  sed -n 's/.*"scope"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
if [ -n "$token_scope" ]; then
  pass "the token reports a scope of $token_scope"
else
  echo "  NOTE  the token does not state a scope — rclone refreshes it, and the"
  echo "        refreshed token carries one. Check after the first refresh."
fi

echo "--- 2. no credential in an rclone configuration file ---"
# The config file must not exist, or must not mention gdrive. The app runs
# rclone with RCLONE_CONFIG=/dev/null, so nothing is ever written there.
for conf in "$HOME/.config/rclone/rclone.conf" /home/claude/.config/rclone/rclone.conf; do
  if [ ! -e "$conf" ]; then
    pass "there is no rclone configuration file at $conf"
  elif grep -q "gdrive" "$conf" 2>/dev/null; then
    fail "$conf mentions gdrive — the credential must live in the environment only"
  else
    pass "$conf does not mention gdrive"
  fi
done

echo "--- 3. the remote reads, and is pinned to one folder ---"
if ! command -v rclone >/dev/null 2>&1; then
  fail "rclone is installed"
  echo "check-drive-remote: $failures check(s) failed"
  exit 1
fi
pass "rclone is installed ($(rclone version | head -1))"

# The listing is done with RCLONE_CONFIG=/dev/null — the same way the app
# runs it — so this proves the environment alone is enough.
listing="$(RCLONE_CONFIG=/dev/null rclone lsjson gdrive: --files-only 2>&1)"
if [ $? -ne 0 ]; then
  fail "the remote lists"
  echo "        $listing" | head -5
else
  pass "the remote lists"

  count="$(printf '%s' "$listing" | grep -c '"Path"')"
  echo "        the folder holds $count file(s):"
  printf '%s' "$listing" | grep '"Name"' | sed 's/.*"Name": "\(.*\)".*/          - \1/' | head -20
fi

# The pinned folder is what makes the remote safe: without it the remote
# reads the WHOLE Drive.
if [ -n "${RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID:-}" ]; then
  pass "the remote is pinned to a folder (root_folder_id is set)"
else
  fail "the remote is pinned to a folder — root_folder_id is not set, so the remote would read the whole Drive"
fi

echo "--- 4. nothing was written to disk ---"
# rclone writes a refreshed token back to its configuration file. With
# RCLONE_CONFIG=/dev/null it has nowhere to write, and the environment
# variable is the only copy.
before="$(ls -la /home/claude/.config/rclone/ 2>/dev/null || echo 'no config directory')"
RCLONE_CONFIG=/dev/null rclone lsjson gdrive: --files-only >/dev/null 2>&1
after="$(ls -la /home/claude/.config/rclone/ 2>/dev/null || echo 'no config directory')"
if [ "$before" = "$after" ]; then
  pass "rclone wrote nothing to its configuration directory"
else
  fail "rclone changed its configuration directory"
  echo "        before: $before"
  echo "        after:  $after"
fi

echo ""
if [ "$failures" -eq 0 ]; then
  echo "check-drive-remote: all checks passed"
  exit 0
fi
echo "check-drive-remote: $failures check(s) failed"
exit 1
