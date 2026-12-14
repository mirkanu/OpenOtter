# Proposal

## Why

On 2026-12-09 the app came back from a PM2 daemon restart without its
master key, and every transcription submission failed for four hours while
the site itself kept answering 200. The owner's browser said "Failed to
submit transcription job"; the upload itself worked, the file was on disk,
the recordings list rendered. Only the last step failed, which is why it
read as a broken site rather than a broken process.

The cause was not a bug in the app. `pm2-claude.service` runs
`pm2 resurrect`, which restores the apps from `~/.pm2/dump.pm2` — the
environment as of whenever `pm2 save` last ran. The dump was dated
2026-12-04, before the master key was in the environment file, so the
restart brought the app back on a **stale** environment. Every variable
added to the environment file since that dump was silently lost.

A `pm2 reload` does not fix it either. It reuses the environment PM2
already holds, so it re-applies the same stale snapshot. And nothing in the
deploy path noticed: the app started, bound its port, and answered every
request it was given.

## What Changes

- **A restart script that restarts from the ecosystem config.**
  `scripts/restart-with-fresh-env.sh` runs `pm2 start ecosystem.config.js`
  (which re-reads the environment file), then `pm2 save` (so the next
  resurrect restores the same environment rather than a stale one), then
  verifies the running process.
- **The verification compares values, not just presence.** A variable that
  is present but holds an *old* value is the failure that actually
  happened, and presence alone cannot see it. The script compares the
  running process's values against the environment file's by SHA-256
  digest, and never prints either value.
- **The verification distinguishes the ways the app can be broken.** The
  transcript route's answer is classified: a missing master key, a master
  key that does not match the database, a credential that was never set, a
  route that is not there, a connection that fails, and a request rejected
  before the credential store was read are all failures, each with its own
  message. A route that is missing entirely used to be reported as healthy.
- **The dump is locked down.** `pm2 save` writes `dump.pm2` with the
  default umask and keeps a `.bak` copy of the previous dump. Both hold
  the whole shared estate environment — the master key, the cron secret and
  other projects' credentials — so both are set to mode 600, and a wrong
  mode is a failure rather than a warning.
- **The PM2 calls run under a scrubbed environment.** PM2 merges the
  calling shell's environment into the app's, and that environment then
  lands in the dump. Only the variables PM2 needs to find its own daemon
  are kept.
- **Out of scope, deliberately:**
  - Changing how PM2 is installed or how `pm2-claude.service` starts the
    apps. The stale dump is a fact about PM2, and the script works with
    it rather than against it.
  - A code deploy. The script is about the environment; shipping a new
    version is `git pull && npm run build` and then this script.
  - The ingest transport from issue #10. That is a separate change.

## Capabilities

### New Capabilities

- `deployment-environment`: Restarting the app so that it comes back with
  the environment it is supposed to have — restarting from the ecosystem
  config, persisting that environment into the PM2 dump, and verifying
  that the running process actually holds it.

### Modified Capabilities

None. No archived capability's requirements change; the app's behaviour at
runtime is untouched.

## Impact

- **Code:** new `scripts/restart-with-fresh-env.sh`; new
  `scripts/verify/verify-fix-stale-pm2-environment.sh`.
- **Operations:** the script runs on the production host as the `claude`
  user. It reads `/home/services/.env.production` and the running
  process's environment, and writes the PM2 dump (through `pm2 save`).
- **Secrets:** the script never prints a secret value, and the checks it
  makes are between SHA-256 digests. The dump it writes is mode 600.
