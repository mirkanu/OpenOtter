# OpenOtter Scheduled Jobs

This project runs two scheduled jobs via **local Hetzner crontab entries** that
hit `POST http://localhost:3009/api/cron/<route>` with the `x-cron-secret`
header. The routes are gated by that header so any caller without the secret
gets a `403`.

| Job | Route | Interval | Why |
|-----|-------|----------|-----|
| Retention cleanup | `/api/cron/cleanup` | daily at 04:00 | Deletes recordings past their retention date. Once a day is plenty. |
| Drive ingest | `/api/cron/ingest` | every 5 minutes | Fetches new recordings from Google Drive and completes their transcripts. A recording should finish in minutes, not at the next daily cleanup. |

Both use the same `CRON_SECRET`, the same source-the-env-file shell form, and
the same log-file shape.

## Why local cron, not Cloudflare Trigger

Earlier drafts of this doc described a Cloudflare Cron Trigger with a
Cloudflare Access service token. Local cron is simpler because the
route is already served on `localhost:3009` by PM2 (`ecosystem.config.js`
— `args: 'start -p 3009'`). A `curl` from `crontab` reaches the Next.js
server directly, bypassing Cloudflare Access entirely — no service
tokens, no Access policy edits, no Cron Trigger dashboard config. The
application's `x-cron-secret` header is the only auth needed.

## One-time setup

### 1. Confirm `CRON_SECRET` is set

The shared env file at `/home/services/.env.production` must contain a
non-empty `CRON_SECRET=...` line. OpenOtter's `ecosystem.config.js`
loads this file at startup via `loadEnv()` and exposes the value to
the Node process.

```sh
grep '^CRON_SECRET=' /home/services/.env.production
```

If the line is missing, add one (any high-entropy random token) and run
`pm2 reload openotter` so the value is picked up.

### 2. Install the cron entries

The cleanup runs at `04:00` host-local time, every day. The ingest runs
every five minutes. Both are in the `claude` user's crontab:

```cron
0 4 * * * /bin/bash -c ". /home/services/.env.production 2>/dev/null && curl -sS -X POST -H \"x-cron-secret: \$CRON_SECRET\" http://localhost:3009/api/cron/cleanup" >> /home/services/OpenOtter/logs/cron-cleanup.log 2>&1
*/5 * * * * /bin/bash -c ". /home/services/.env.production 2>/dev/null && curl -sS -X POST -H \"x-cron-secret: \$CRON_SECRET\" http://localhost:3009/api/cron/ingest" >> /home/services/OpenOtter/logs/cron-ingest.log 2>&1
```

Why this form:

- `bash -c '...'` because cron itself runs as `sh` and the inline
  shell-fu here (source-the-env-file, then expand `$CRON_SECRET`)
  wants bash to avoid quoting surprises.
- `. env` plus the in-line expansion of `$CRON_SECRET` is the
  pattern used by the project's other shell scripts (`gsd-sdk`,
  `kidai-crons.sh`, etc.).
- `>> …log 2>&1` matches the shape of the existing entries already
  in the user's crontab (`prune-old-data.js`, `backup.sh`).

To inspect: `crontab -l | grep cron-` (or `crontab -l` for the
full crontab).

To install (idempotent — appends only if missing):

```sh
CLEANUP_LINE='0 4 * * * /bin/bash -c ". /home/services/.env.production 2>/dev/null && curl -sS -X POST -H \"x-cron-secret: \$CRON_SECRET\" http://localhost:3009/api/cron/cleanup" >> /home/services/OpenOtter/logs/cron-cleanup.log 2>&1'
INGEST_LINE='*/5 * * * * /bin/bash -c ". /home/services/.env.production 2>/dev/null && curl -sS -X POST -H \"x-cron-secret: \$CRON_SECRET\" http://localhost:3009/api/cron/ingest" >> /home/services/OpenOtter/logs/cron-ingest.log 2>&1'
( crontab -l 2>/dev/null | grep -v cron-cleanup | grep -v cron-ingest; echo "$CLEANUP_LINE"; echo "$INGEST_LINE" ) | crontab -
```

### 3. Verify

Trigger a manual run against localhost to confirm the route answers,
the secret matches, and PM2 is up:

```sh
. /home/services/.env.production
curl -i -X POST \
  -H "x-cron-secret: $CRON_SECRET" \
  http://localhost:3009/api/cron/cleanup
```

Expected response: `HTTP/1.1 200` with body
`{"ok":true,"deletedRows":N,"deletedFiles":M,"durationMs":D}`. Zeros
are normal on a freshly-migrated DB with nothing past `delete_after`.
A `403` means `x-cron-secret` did not match — re-check `CRON_SECRET`
in the env file and that the same value is loaded in the running PM2
process (verify with `cat /proc/$(pgrep -f 'next-server' | head -1)/environ | tr '\0' '\n' | grep ^CRON_SECRET=`).

The full cleanup output also lands in
`logs/cron-cleanup.log` (one line per cron invocation).

The ingest route answers the same way:

```sh
curl -i -X POST \
  -H "x-cron-secret: $CRON_SECRET" \
  http://localhost:3009/api/cron/ingest
```

Expected response: `HTTP/1.1 200` with a body like

```json
{
  "ok": true,
  "drive": {
    "configured": true,
    "listed": 12,
    "skippedNotAudio": 6,
    "skippedAlreadyTakenIn": 10,
    "transferred": ["New recording.m4a"],
    "failed": []
  },
  "ingest": {
    "candidates": 1,
    "skippedNotAudio": 0,
    "skippedDuplicate": 0,
    "submitted": 1,
    "errors": []
  },
  "reconcile": { "reconciled": 1, "stillRunning": 0, "errors": 0, "pruned": 0 },
  "partialsRemoved": 0,
  "durationMs": 8421
}
```

`HTTP/1.1 502` with `"error":"drive_auth_failed"` means the Drive
credential was refused — a revoked or expired refresh token. It is
reported distinctly from "there was nothing new" on purpose: a run that
quietly found nothing would leave the owner believing their recordings
were still arriving when they had not been for a week.

Three other responses are worth recognising:

- `HTTP/1.1 200` with `{"ok": true, "busy": true, ...}` — another run
  holds the lock, so this one did nothing. The scheduler calls the route
  every five minutes and a large fetch can take longer than that; the
  lock is what stops the two from overlapping. This is a normal outcome,
  not a failure.
- `HTTP/1.1 502` with `"error":"drive_not_configured"` — a credential is
  half set up. The `message` names the variable that is missing. The
  transport does not run in this state: a remote with no folder pinned
  would read the whole Drive, and a credential that can write is not one
  this app is allowed to hold.
- `HTTP/1.1 200` with `drive.configured` false and no `error` — no Drive
  credential exists at all. The Drive half is switched off and the inbox
  scan and the reconcile pass still run.

## What the route does

Two passes, in this order (see `src/app/api/cron/cleanup/route.ts`):

1. **DB-driven.** `SELECT id, filepath FROM recordings WHERE
   (pinned_until IS NULL OR pinned_until < datetime('now')) AND
   delete_after IS NOT NULL AND delete_after < datetime('now')` —
   for each row, `unlink` the audio file (best-effort), then
   `DELETE FROM recordings WHERE id=?`.
2. **Orphan sweep.** Read `UPLOAD_DIR`, compute `referenced = new
   Set(... FROM recordings)`. For each file NOT in `referenced`
   AND with mtime older than `retentionDays*86400000` ago, `unlink`.
   Catches uploads that never produced a DB row (rare since the
   content-address migration, but still possible from interrupted
   retries).

Returns:

```json
{
  "ok": true,
  "deletedRows": 0,
  "deletedFiles": 0,
  "durationMs": 12
}
```

Logs each deletion via `console.log('[cleanup] <context>')` (visible in
PM2's `openotter.log` rotation) and an aggregate summary line per cron
hit.

## What the ingest route does

Three passes, in this order (see `src/app/api/cron/ingest/route.ts`):

0. **The lock.** The route takes a lock file in the inbox before it does
   anything, and releases it afterwards. The scheduler calls the route
   every five minutes and a large fetch can take longer than that, so two
   runs must not overlap: they would fetch the same file twice and race
   each other into the same inbox path. A run that finds the lock held
   does nothing and says so with `"busy": true`. The holder refreshes the
   lock's timestamp every two minutes, so a lock left behind by a killed
   run is taken over after an hour of silence — a run that is merely slow
   keeps its lock.

1. **Drive transport** (`src/lib/drive-source.ts`). Lists the pinned Drive
   folder with `rclone lsjson`, keeps the audio files, skips the ones whose
   Drive id is already recorded as ingested, and copies each new one into
   the inbox with `rclone copyto`. The transfer goes to a hidden
   `.partial-<uuid>` name and is renamed into place afterwards, so an
   interrupted fetch never leaves a truncated file that looks like a
   recording.
2. **Inbox scan** (`src/lib/ingest.ts`). Reads the inbox directory,
   accepts only the supported audio extensions, hashes each candidate with
   SHA-256, skips any whose bytes have already been transcribed, moves the
   file into `UPLOAD_DIR` under its content hash, submits it to AssemblyAI
   and records the pending job.
3. **Reconcile** (`src/lib/pending-jobs.ts`). The same pass the cleanup
   route runs, on a five-minute interval instead of a daily one. This is
   what completes an ingested recording without a browser: nothing else
   polls AssemblyAI for the result, so without this pass the transcript
   would sit unfinished until the next daily cleanup.

The inbox is `/home/services/OpenOtter/inbox`, beside the upload
directory and on the same filesystem, so a recording is moved rather than
copied. The app creates it if it is not there.

The Drive credential is defined entirely by `RCLONE_CONFIG_GDRIVE_*`
environment variables — there is no rclone configuration file and no
credential in the database. rclone is invoked with `RCLONE_CONFIG=/dev/null`
so that the token it refreshes is never written to a file.

The Drive pass is skipped entirely when the credential is not configured,
and the inbox pass still runs: a file already fetched must not be stranded
because the credential expired.

## Do NOT

- Edit `/etc/crontab` — the user-level crontab is the right home for
  this. Use `crontab -e` as the user that owns PM2 (`claude`).
- Hardcode `CRON_SECRET` in any committed file. The value lives in
  `/home/services/.env.production` and is loaded via `loadEnv()` in
  `ecosystem.config.js`.
- Put the Drive credential in an rclone configuration file, in the
  database, or in the settings screen. It is an environment variable and
  nothing else.
- Run the ingest on the daily cleanup's schedule. A recording should
  finish in minutes; the daily pass is for retention, not for ingesting.
- Re-introduce a `pm2 cron`-style entry in `ecosystem.config.js` —
  PM2's `cron_restart` runs as a separate dedicated process and is
  worse-tooled than system cron for this. System crontab is fine.
- Switch back to a Cloudflare Cron Trigger. The earlier draft of
  this doc required a Cloudflare Access service token; that path
  still works if you want to migrate, but local cron is the
  active approach.
