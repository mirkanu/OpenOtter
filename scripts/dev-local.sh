#!/usr/bin/env bash
# dev-local — run OpenOtter on this box with its credentials.
#
# The project's credentials live in Doppler, not in a file on disk. The
# `secret` wrapper injects them into exactly one command and prints nothing,
# so no key ever reaches a transcript, a log or a shell history.
#
# Usage:
#   scripts/dev-local              # dev server on :3009
#   scripts/dev-local build        # production build
#   scripts/dev-local start        # production server on :3009
#
# Anything after the script name is passed to the npm script.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

TARGET="${1:-dev}"
shift || true

case "$TARGET" in
  dev|build|start) ;;
  *) echo "dev-local: unknown target '$TARGET' (dev|build|start)" >&2; exit 1 ;;
esac

command -v secret >/dev/null 2>&1 || {
  echo "dev-local: the 'secret' wrapper is not on PATH" >&2
  exit 1
}

exec secret run -- npm run "$TARGET" "$@"
