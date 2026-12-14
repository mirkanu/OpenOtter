# Design

## Context

### The failure, as it happened

On 2026-12-09 the app came back from a PM2 daemon restart without its
master key. Every transcription submission failed for four hours while the
site kept answering 200 on every page. The owner saw "Failed to submit
transcription job"; the upload itself worked, the file was on disk, the
recordings list rendered.

The mechanism, verified against pm2 6.0.14's source on the production host:

| Fact | Consequence |
|------|-------------|
| `pm2-claude.service` runs `pm2 resurrect` | The apps come back from `~/.pm2/dump.pm2`, not from the ecosystem config |
| The dump holds the environment as of the last `pm2 save` | A dump older than the env file restores a **stale** environment |
| The dump was dated 2026-12-04, before the master key was in the env file | The resurrected app had no master key, and lost every variable added to the env file since |
| `pm2 reload` / `pm2 restart <name>` reuse the environment pm2 already holds | A reload re-applies the same stale snapshot — it does not fix it |
| `pm2 start ecosystem.config.js` re-parses the ecosystem file | The env file is read again, so the fresh environment takes effect |

The last row is the mechanism this change uses. It is worth stating
precisely, because it is easy to get wrong: `pm2 start` on an ecosystem
file goes through `_startJson`, which re-reads the file (the require cache
is deleted first, so `loadEnv('/home/services/.env.production')` runs
again) and then applies that env to the running process.

### What pm2 does with the environment

Two behaviours matter, and both were confirmed on the production host
rather than assumed:

**`pm2 save` writes a backup.** `dumpProcessList` writes
`dump.pm2.bak` — a copy of the *previous* dump — before overwriting
`dump.pm2`. Both files hold the whole shared estate environment: the
master key, the cron secret, and other projects' credentials
(`PIPEDREAM_API_KEY`, `KIDAI_*`, `PRC_VERCEL_TOKEN`, …). `fs.writeFileSync`
creates them with the default umask, so on this host they appeared as
mode 664 — world-readable, and the `.bak` was never tightened at all.

**`pm2 start --update-env` merges the calling shell's environment.** The
JSON path sets `env.updateEnv = true`, and `_operate` then builds the new
env as `Object.assign({}, process.env)` with the ecosystem env layered on
top. So whatever the operator happened to have exported — including
everything `secret run` injects — would reach the app's environment and
then be persisted into the dump by `pm2 save`.

### The production host

| Fact | Value |
|------|-------|
| App | Next.js under pm2, `ecosystem.config.js`, port 3009 |
| Environment | `/home/services/.env.production`, read by `ecosystem.config.js` |
| PM2 home | `/home/claude/.pm2`, set explicitly by the systemd unit |
| Dump | `~/.pm2/dump.pm2` and `~/.pm2/dump.pm2.bak` |
| Route probes | `POST /api/transcribe`, `GET /api/settings` |

## Goals / Non-Goals

**Goals:**

- A restart that puts the app back on the environment it is supposed to
  have, and says so when it cannot.
- A check that sees a **stale** value, not just a missing one.
- A check that cannot report success when the app is broken.
- No secret value in the output, ever.

**Non-Goals:**

- Changing how PM2 is installed or how `pm2-claude.service` starts the
  apps. The stale dump is a fact about PM2; the script works with it.
- Shipping code. The script is about the environment. A new version is
  `git pull && npm run build` and then this script.
- The ingest transport from issue #10 — a separate change.

## Decisions

### Compare values, not presence

**Decision.** The running process's value for each environment-file
variable is compared against the value in the environment file, and a
difference is a failure.

**Why.** The failure that actually happened was a variable that was
*present* and held an *old* value. A presence check cannot see that: pm2
merges environments, so a rotated key that the process still holds looks
perfectly fine and behaves wrong. The stale `CRON_SECRET`, for instance,
makes every scheduled call 401 — the ingest stops, silently.

**Alternative considered.** Comparing only presence — rejected, because it
cannot see the failure it exists to catch.

**Alternative considered.** Comparing the values as strings and printing
the difference. Rejected: the values are secrets.

### Compare digests, inside node

**Decision.** The comparison happens in node, on SHA-256 digests, and
neither value is ever held in a shell variable.

**Why.** A shell variable holding a master key is a secret in the shell's
memory, and the shell is the most-read thing on the box. Doing the
comparison in node keeps the values inside one process that exits
immediately.

**Also.** The process's environment is read from `/proc/<pid>/environ` as
NUL-separated entries, which is how the kernel holds it. Splitting it on
newlines — the obvious way — truncates a value that contains one into
two variables, and the comparison would then be against the wrong thing.

### Classify the transcript route's answer

**Decision.** The probe's answer is classified into eight cases, and every
case but "healthy" is a failure with its own message.

**Why.** The previous version matched loosely — anything that was not one
of two error phrases was treated as success. That reported success in
exactly the situations where the app was broken: an empty body (connection
refused), a 404 (the route was renamed), and an unrelated 500 all passed.
A check that cannot fail is not a check.

The classification separates failures that look identical to the owner but
have different causes: a missing master key, a master key that does not
match the database, and a credential that was never set all break uploads
the same way and are fixed in three different places.

**Alternative considered.** Matching on the settings route's
`secret_storage_ready` flag alone. Rejected: it cannot see a master key
that is present but does not match the database, because
`isSecretStorageReady()` only checks that the key parses — it does not
decrypt anything.

### Probe with a file that does not exist

**Decision.** The probe posts `{"filepath": "/nonexistent/probe.wav"}` to
`/api/transcribe`.

**Why.** On a healthy app the route reads the credential store, gets past
it, and then fails on the missing file — so the answer proves the route is
alive *and* that it reached the store. It costs nothing: no audio is
uploaded and no transcription job is created, so AssemblyAI is not
charged. (The SDK does begin an outbound request to the upload endpoint,
which then fails on the missing file — but no audio leaves the host and no
transcript is created.)

### Set a tight umask rather than chmod afterwards

**Decision.** `pm2 save` runs under `umask 077`.

**Why.** pm2 creates `dump.pm2` and `dump.pm2.bak` with the default
umask, so they exist world-readable for a moment before the script
tightens them. The `.bak` holds the *previous* dump, which is the old
credentials. Creating them 600 removes the window rather than closing it
afterwards.

**Also considered.** `chmod 600` on both files after the save. Kept as
well — it catches a file pm2 wrote some other way — but it is the second
line of defence, not the first.

### Run pm2 under a scrubbed environment

**Decision.** The pm2 calls run under `env -i` with only `PATH`, `HOME`
and `PM2_HOME`.

**Why.** PM2 merges the calling shell's environment into the app's, and
that environment then lands in the dump. The operator's shell is a place
credentials are likely to be, and the dump is a file on disk.

**Also.** `pm2 start ecosystem.config.js` without `--update-env` already
re-reads the ecosystem file, so the fresh env file is picked up without
needing `--update-env` at all. The flag is not merely neutralised; it is
not used.

### Require the environment file and the process to agree

**Decision.** For the Drive variables, all six absent from both places
means the source is off; all six present and identical means it is on;
anything in between is a failure.

**Why.** The Drive remote is optional, so a missing variable is not a
fault. But the two places that decide whether the ingest is running — the
environment file and the running process — have to agree. If the file
defines the remote and the process does not hold it, the ingest silently
stops; if the process holds one the file no longer defines, the two
disagree about whether the app is ingesting at all.

### Resolve the dump's path from pm2

**Decision.** The dump path comes from `pm2 jlist` (`pm2_env.PM2_HOME`),
not from `$HOME/.pm2`.

**Why.** The systemd unit sets `PM2_HOME=/home/claude/.pm2` explicitly.
Assuming `~/.pm2` is right today and wrong the moment PM2_HOME is set
differently — and a wrong path means the script chmods and stats a file
pm2 is not using, which reads as a clean pass.

### Refuse to start a second instance

**Decision.** Before restarting, the script checks that the app is
managed by the PM2 daemon it is talking to, and that the port is free if
it is not.

**Why.** `pm2 start` on an app name that this daemon does not know
*starts* it rather than restarting it. Run as the wrong user, that leaves
a second instance running while the real one keeps the port.

### Lock, so two restarts cannot interleave

**Decision.** `flock` on a lock file, taken before anything else.

**Why.** Two overlapping restarts would interleave `pm2 start`, `pm2 save`
and the `chmod` calls, and one could tighten the dump while the other was
mid-restart.

## Risks / Trade-offs

**[The probe cannot tell a wrong master key from a missing one when no
credential is stored]** → A wrong master key with an empty `secrets`
table produces "the API key is not set" rather than "cannot be
decrypted". The first is a genuine fault (there is nothing to decrypt);
the second is what the operator would see if a credential were stored. The
settings route's per-credential state closes the gap: it reports what is
stored, and the transcript route reports what happens when it is used, so
the two together distinguish "no credential" from "a credential that
cannot be read".

**[The script reads `/proc/<pid>/environ`, which needs the same user]** →
The script runs as `claude`, which owns the app's process. A different
user cannot read it, and the check fails loudly rather than silently
passing. That is the right failure direction: a check that cannot run
must not report success.

**[The script restarts the app, so it is disruptive]** → It is a deploy
tool; it is run when a deploy is intended. The verification half
(`--check-only`) touches nothing and can be run at any time.

**[`pm2 save` captures the whole estate environment]** → This is already
true of the existing dump and is why the mode is enforced. The script
makes it tighter, not looser.

## Migration Plan

1. The script and its verifier land on `master`.
2. Copy the script to the production host
   (`/home/services/OpenOtter/scripts/restart-with-fresh-env.sh`, mode
   755) and run it there: it restarts the app, persists the environment
   and verifies. The app is down for the length of the restart, which is
   a few seconds.
3. Confirm the owner recording and the other 30 recordings are intact,
   and that the tunnel still routes `otter.gsdlabs.dev`.
4. Run the failure modes against the production host — a missing key, a
   wrong key, a stale value, an absent route — and confirm each is caught.
   Then restore and re-verify.

**Rollback.** The script changes no application code and no database
state. Reverting is `git revert` of the commit; the previous
`deploy-to-vps.sh` is in the branch's history. The app itself is
unaffected: the script only restarts it.

## Open Questions

None. Every choice above is settled, and none of them would change the
specs or the task breakdown if revisited.
