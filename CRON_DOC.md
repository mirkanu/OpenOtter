# OpenOtter Audio Retention Cron

This project runs the daily retention cleanup via a **local Hetzner crontab
entry** that hits `POST http://localhost:3009/api/cron/cleanup` with the
`x-cron-secret` header. The route is gated by that header so any caller
without the secret gets a `403`.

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

### 2. Install the cron entry

The cleanup runs at `04:00` host-local time, every day. The entry is
in the `claude` user's crontab:

```cron
0 4 * * * /bin/bash -c '. /home/services/.env.production && curl -sS -X POST -H "x-cron-secret: $CRON_SECRET" http://localhost:3009/api/cron/cleanup' >> /home/services/OpenOtter/logs/cron-cleanup.log 2>&1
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

To inspect: `crontab -l | grep cron-cleanup` (or `crontab -l` for the
full crontab).

To install (idempotent — appends only if missing):

```sh
CRON_LINE='0 4 * * * /bin/bash -c ". /home/services/.env.production && curl -sS -X POST -H \"x-cron-secret: \$CRON_SECRET\" http://localhost:3009/api/cron/cleanup" >> /home/services/OpenOtter/logs/cron-cleanup.log 2>&1'
( crontab -l 2>/dev/null | grep -v cron-cleanup; echo "$CRON_LINE" ) | crontab -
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

## Do NOT

- Edit `/etc/crontab` — the user-level crontab is the right home for
  this. Use `crontab -e` as the user that owns PM2 (`claude`).
- Hardcode `CRON_SECRET` in any committed file. The value lives in
  `/home/services/.env.production` and is loaded via `loadEnv()` in
  `ecosystem.config.js`.
- Re-introduce a `pm2 cron`-style entry in `ecosystem.config.js` —
  PM2's `cron_restart` runs as a separate dedicated process and is
  worse-tooled than system cron for this. System crontab is fine.
- Switch back to a Cloudflare Cron Trigger. The earlier draft of
  this doc required a Cloudflare Access service token; that path
  still works if you want to migrate, but local cron is the
  active approach.
