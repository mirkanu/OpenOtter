---
quick: 261021-mlt
plan: 01
status: complete
subsystem: transcription-recovery
tags: [sqlite, pending-jobs, assemblyai, cron, idempotent, reconcile]

# Dependency graph
requires:
  - plan: 261021-h5f
    provides: "recordings_filepath_uniq partial unique index; saveRecording INSERT OR IGNORE -> SELECT-and-return-existing branch; /api/cron/cleanup route split into Pass 1 (audio_expired=1 row-preserving) and Pass 2 (orphan sweep)"
provides:
  - "pending_jobs table (job_id PK, filename, filepath, file_created_at, recorded_at, created_at, checked_at) created idempotently inside runMigrations"
  - "src/lib/pending-jobs.ts: recordPendingJob / clearPendingJob / reconcilePendingJobs + exported CLEAR_RESOLVED_SQL / RECONCILE_SQL / PRUNE_SQL constants"
  - "POST /api/transcribe writes a pending_jobs row immediately after submitTranscription (in a try/catch so bookkeeping failure cannot block the upload) carrying filename/fileCreatedAt/recordedAt"
  - "GET /api/transcribe/[jobId] calls clearPendingJob after saveRecording/updateTranscribedAt so the fast path leaves no row behind"
  - "/api/cron/cleanup runs reconcilePendingJobs as Pass 0 (before Pass 1 and Pass 2), wrapped in try/catch so a reconcile outage cannot delay audio expiry; response gains reconciled/stillRunning/errors/pruned counters"
  - "scripts/smoke-pending-jobs.mjs: offline smoke test that extracts the three SQL constants from source via regex and runs six reconcile-selection cases + idempotency checks against /tmp/openotter-mlt-smoke.db"
affects: [transcription, recordings, cron, recovery]

# Tech tracking
tech-stack:
  added: []
  patterns:
    - "Pending-jobs table next to permanent recordings: bookkeeping for in-flight work is separate from permanent history, swept on its own schedule"
    - "INSIDE try/catch around assemble-of-effects: a failed bookkeeping call degrades to pre-recovery behaviour (client poll still works) rather than blocking the upload"
    - "LIMIT 50 + 10-minute age floor + 7-day prune: bound per-run API call count, not a correctness guard (cron runs daily so worst-case recovery latency is ~24h10m regardless)"
    - "CLEAR_RESOLVED_SQL as idempotency backstop: pending rows whose filepath already has a completed/error recording are dropped before any AssemblyAI call is made"
    - "Reconcile pass positioned before Pass 1 and Pass 2: a recovered recording's filepath is in Pass 2's `referenced` set in the same run; Pass 1 cannot touch it because delete_after is now + retention"

key-files:
  created:
    - src/lib/pending-jobs.ts
    - scripts/smoke-pending-jobs.mjs
  modified:
    - src/lib/database.ts
    - src/lib/types.ts
    - src/app/api/transcribe/route.ts
    - src/app/api/transcribe/[jobId]/route.ts
    - src/components/AudioUploader.tsx
    - src/app/api/cron/cleanup/route.ts

key-decisions:
  - "Use relative imports (./database, ./assemblyai, ./recording-store) inside src/lib/pending-jobs.ts to match how recording-store.ts imports its siblings; avoid creating a new convention in a new file."
  - "job_id as PRIMARY KEY + INSERT OR REPLACE: a re-submitted AssemblyAI job overwrites its own row instead of accumulating duplicates."
  - "Do not invent a new dedup mechanism for the double-write (client poll + reconcile racing on the same filepath). The recordings_filepath_uniq partial unique index + saveRecording's INSERT OR IGNORE -> SELECT-and-return-existing branch is already the contract. The new defence is only efficiency: CLEAR_RESOLVED_SQL excludes pending rows whose filepath is already resolved."
  - "recordPendingJob failure is logged but NOT rethrown at the submit route: degrading to pre-recovery behaviour is strictly better than failing a user upload because bookkeeping could not write."
  - "Reconcile wrapped in try/catch inside the cron route (not inside reconcilePendingJobs only): a sync-only failure in reconcile would still escape to the handler and abort Pass 1 + Pass 2, delaying audio expiry. The wrapper around the awaited call is what guarantees Pass 1 and Pass 2 always run."
  - "Pass 1 audio_expired logic (h5f invariant) was not touched: byte-identical query, raw fs.unlink + existsSync loop, same UPDATE statement. Only additive: import + reconcile block + ...reconcile spread in response."
  - "PRUNE_SQL horizon = 7 days, matching the Pass 2 audio-retention cutoff: a pending row past 7 days cannot be reconciled (AssemblyAI jobs do not survive that long) AND its audio file is past the Pass 2 orphan cutoff in the same horizon, so the two converge on one terminal state."

requirements-completed: []

# Metrics
duration: ~10 min (3 atomic commits + offline smoke test)
started: 2026-10-21T16:25Z
completed: 2026-10-21T16:35Z
---

# 261021-mlt: Pending transcription jobs survive a user who navigates away from the transcript page

## What shipped

`saveRecording` was only ever called from `GET /api/transcribe/[jobId]`, which only runs while the client-side 3s poll in `src/app/transcript/[jobId]/page.tsx` is alive. The effect cleanup at `page.tsx:71-74` just clears the interval, so any result that landed after the user left was discarded permanently: no DB row, the upload became an orphan for Pass 2 to delete, and the user got nothing for their trip to /transcript. AssemblyAI did the work; OpenOtter dropped it on the floor. This plan makes the server the source of truth for "a job was submitted" and adds a recovery pass in the existing daily cron that closes the gap.

Three atomic commits land the changes end-to-end:

| Commit  | Hash    | Scope |
|---------|---------|-------|
| feat 1  | b1dddae | pending_jobs table + src/lib/pending-jobs.ts (3 SQL constants + 3 functions) |
| feat 2  | 2fab0bf | write pending row at POST, clear it on the poll-side save |
| feat 3  | 6ec0f18 | wire reconcile into /api/cron/cleanup as Pass 0 + scripts/smoke-pending-jobs.mjs |

## How it closes the gap

1. `POST /api/transcribe` calls `recordPendingJob(jobId, filename, filepath, fileCreatedAt, recordedAt)` immediately after `submitTranscription` resolves, in a try/catch so a bookkeeping failure cannot block the upload. The new `TranscribeRequest` type carries the same dates the existing GET route already accepts as query params; AudioUploader forwards them on the POST body.
2. `GET /api/transcribe/[jobId]` calls `clearPendingJob(jobId)` after `saveRecording` + `updateTranscribedAt` succeed, removing the row from the primary (poll) path so the daily reconcile never spends an AssemblyAI GET on a job that already finished.
3. `reconcilePendingJobs` in src/lib/pending-jobs.ts runs three SQL constants in order, then returns counters:
   - `CLEAR_RESOLVED_SQL` drops pending rows whose filepath already has a `completed` or `error` recording (idempotency backstop — primary path is the GET route's clearPendingJob, but if that ever failed we still do not re-fetch from AssemblyAI).
   - `RECONCILE_SQL` selects pending rows older than 10 minutes (cost guard, not correctness — AssemblyAI's real-time tier needs < 10 minutes for diarization on a typical voice memo) with `LIMIT 50` (per-run API-call cap). For each candidate the function `await`s `getTranscriptionResult(job_id)`: completed and error both call `saveRecording` (the partial unique index makes the double-write a no-op), error rows become visible failed cards matching the GET route's existing behaviour, still-running rows get `checked_at = now` and stay for the next run, per-job failures log a warning and leave the row recoverable.
   - `PRUNE_SQL` removes pending rows past the 7-day horizon, matching the Pass 2 audio-orphan cutoff so the two converge on one terminal state.
4. `/api/cron/cleanup` runs `reconcilePendingJobs` as Pass 0, immediately before Pass 1 and Pass 2, wrapped in try/catch so an AssemblyAI outage or transient error cannot delay audio expiry. Pass 2 then sees the recovered recording's filepath in its `referenced` set during the same run, so the recovered audio file cannot be misclassified as an orphan. Pass 1 cannot touch the row Pass 0 created because `delete_after = now + default_retention_days`.

## Verification (no live HTTP)

Per the h5f post-mortem, no HTTP request was made to `http://localhost:3009` (or any other port) during this plan. Verification was strictly:

1. `npm run type-check` -> exits 0 (run after every commit; final run after Task 3).
2. `node scripts/smoke-pending-jobs.mjs` -> 16 assertions pass: regex-extracted shipped SQL is run against /tmp/openotter-mlt-smoke.db. Asserts `LIMIT 50` and `-10 minutes` are present in the RECONCILE_SQL we ship, `-7 days` is present in the PRUNE_SQL we ship, and the six reconcile-selection cases (10-minute floor, JOIN filter, queued ≠ resolved, shared-filepath CLEAR_RESOLVED_SQL behaviour, PRUNE_SQL removing the 8-day-old row, idempotency of CLEAR_RESOLVED_SQL + PRUNE_SQL on a re-run) all behave correctly.
3. `grep -c "DELETE FROM recordings" src/app/api/cron/cleanup/route.ts` -> prints `0`. The h5f invariant is intact.

## Deviation: stale worktree base on spawn

The worktree branch HEAD was at `ff40d60` (the 260717 quick-task worktree merge) when this plan was dispatched, while the expected base was `b5c786af` (the master tip that includes the h5f and d8r fixes). Per the worktree_branch_check protocol, the agent hard-reset to `b5c786af` before any commits. The cron route's `runMigrations` DELETE — the h5f-loaded dedup collapse at `src/lib/database.ts:99` — was load-bearing for the partial unique index and was NOT touched, exactly as constraint 3 required.

## Manual smoke test for the user (after PM2 restarts with the new code)

The fix only matters end-to-end when the new code is live in PM2. Run these after `pm2 restart openotter`:

1. Upload an audio file and copy the URL of `/transcript/<jobId>`.
2. Navigate to any other page (or close the tab) **before** the transcript finishes — specifically, before the 3s client poll reports `recordingId`.
3. Wait for the next `0 4 * * *` cron to fire (or trigger the cron manually via the path documented in CRON_DOC.md; *do not* curl `http://localhost:3009/api/cron/cleanup` against a PM2 process that is still serving older code — the h5f post-mortem documents that test as the cause of a real 25-minute transcript loss).
4. Reload `/recordings` — the abandoned transcript must appear as a normal card (or, if AssemblyAI errored, as a failed card matching what the GET route's error branch produces).

A second manual check: in the cron log file (`/home/services/OpenOtter/logs/cron-cleanup.log`), the response now includes `reconciled`/`stillRunning`/`errors`/`pruned` fields next to the existing `expiredRows`/`deletedFiles`/`durationMs`. A run that recovered anything logs `[cleanup] reconcile: {"reconciled":N,...}` at the start of its summary line.

## Key files

- src/lib/pending-jobs.ts (new, 155 lines): pending-jobs store + the three SQL constants
- scripts/smoke-pending-jobs.mjs (new, 277 lines): offline smoke test
- src/lib/database.ts: pending_jobs CREATE TABLE inside runMigrations (18-line addition between the settings seed and the one-time backfill block; existing DELETE FROM recordings at line 99 untouched)
- src/lib/types.ts: TranscribeRequest extended with filename/fileCreatedAt/recordedAt
- src/app/api/transcribe/route.ts: optional schema fields, recordPendingJob try/catch
- src/app/api/transcribe/[jobId]/route.ts: clearPendingJob after saveRecording/updateTranscribedAt
- src/components/AudioUploader.tsx: POST body adds fileCreatedAt/recordedAt
- src/app/api/cron/cleanup/route.ts: import + reconcile block before Pass 1 + reconcile counters in response (Pass 1 audio_expired logic byte-identical to h5f)
