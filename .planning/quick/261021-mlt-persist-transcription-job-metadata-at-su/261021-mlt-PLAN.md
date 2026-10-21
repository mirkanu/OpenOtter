---
quick: 261021-mlt
title: Persist transcription job metadata at submit time so transcripts survive the user leaving the transcript page
plan: 01
type: execute
wave: 1
depends_on: []
files_modified:
  - src/lib/database.ts
  - src/lib/pending-jobs.ts
  - src/app/api/transcribe/route.ts
  - src/app/api/transcribe/[jobId]/route.ts
  - src/components/AudioUploader.tsx
  - src/lib/types.ts
  - src/app/api/cron/cleanup/route.ts
  - scripts/smoke-pending-jobs.mjs
autonomous: true
requirements: []

must_haves:
  truths:
    - "POST /api/transcribe persists the AssemblyAI jobId with filename, filepath, fileCreatedAt and recordedAt in a new pending_jobs table at submit time — before any user navigation can happen."
    - "If the user abandons the transcript page before completion, the next daily cron run recovers the transcript: it calls saveRecording from the pending metadata and the recording appears on /recordings."
    - "An abandoned AssemblyAI job that ends in error still produces a recordings row, so the user sees a failed card rather than silence."
    - "The client-side 3s poll keeps working exactly as before — no change to perceived latency for the fast path."
    - "A pending row is removed once a recordings row exists for its filepath, so the poll path and the reconcile path never both write."
    - "Reconcile never spends an AssemblyAI API call on a job younger than 10 minutes old."
    - "Reconcile runs before the Pass 2 orphan sweep, so a recovered transcript's audio is in the `referenced` set in the same run."
    - "Reconcile is idempotent: running the cron twice with no new uploads writes nothing and deletes nothing."
    - "Cleanup route still contains zero destructive statements against the recordings table (261021-h5f invariant intact)."
    - "npm run type-check is clean."
  artifacts:
    - path: "src/lib/database.ts"
      provides: "Idempotent CREATE TABLE IF NOT EXISTS pending_jobs inside runMigrations (same style as the existing settings table)."
      contains: "CREATE TABLE IF NOT EXISTS pending_jobs"
    - path: "src/lib/pending-jobs.ts"
      provides: "recordPendingJob / clearPendingJob / reconcilePendingJobs plus the three exported SQL constants CLEAR_RESOLVED_SQL, RECONCILE_SQL, PRUNE_SQL."
    - path: "src/app/api/transcribe/route.ts"
      provides: "Zod schema accepts optional fileCreatedAt/recordedAt; writes the pending_jobs row right after submitTranscription resolves."
    - path: "src/app/api/transcribe/[jobId]/route.ts"
      provides: "Calls clearPendingJob(jobId) after a successful saveRecording."
    - path: "src/app/api/cron/cleanup/route.ts"
      provides: "Reconcile pass runs first, wrapped in try/catch, before Pass 1 and Pass 2. Response gains reconciled/stillRunning/reconcileErrors/pruned counters."
    - path: "scripts/smoke-pending-jobs.mjs"
      provides: "Offline smoke test that extracts the three SQL constants from the TS source and runs them against a temp SQLite DB."
  key_links:
    - from: "src/components/AudioUploader.tsx"
      to: "src/app/api/transcribe/route.ts"
      via: "fetch POST body carries uploadData.fileCreatedAt and uploadData.recordedAt"
      pattern: "fileCreatedAt.*recordedAt"
    - from: "src/app/api/transcribe/route.ts"
      to: "src/lib/pending-jobs.ts"
      via: "recordPendingJob(jobId, filename, filepath, fileCreatedAt, recordedAt) immediately after submitTranscription"
      pattern: "recordPendingJob"
    - from: "src/app/api/cron/cleanup/route.ts"
      to: "src/lib/pending-jobs.ts"
      via: "reconcilePendingJobs() awaited before Pass 1"
      pattern: "reconcilePendingJobs"
    - from: "src/lib/pending-jobs.ts"
      to: "src/lib/recording-store.ts"
      via: "saveRecording — the INSERT OR IGNORE + partial unique index is what makes a double-write a no-op"
      pattern: "saveRecording"

---

<objective>
Persist transcription job metadata at submit time and reconcile it on the daily cron, so a transcript is never lost because the user navigated away from the transcript page.

Purpose: `saveRecording()` is currently called from exactly one place — the `GET /api/transcribe/[jobId]` status route — which in practice only runs while the client-side `setInterval` poll in `src/app/transcript/[jobId]/page.tsx` is alive. The effect cleanup at `page.tsx:71-74` just clears the interval, so a result that lands after the user leaves is discarded permanently: no DB row, no transcript, and the uploaded audio becomes an orphan that Pass 2 eventually deletes. AssemblyAI completes the work on their side; OpenOtter drops it on the floor. This plan makes the server the source of truth for "a job was submitted and what it was submitted for", and adds a recovery pass that closes the gap.

Output: A `pending_jobs` table, a `src/lib/pending-jobs.ts` store module, a write at submit time, a clear-on-success in the poll route, and a reconcile pass inside the existing daily cron.
</objective>

<execution_context>
@$HOME/.claude/get-shit-done/workflows/execute-plan.md
@$HOME/.claude/get-shit-done/templates/summary.md
</execution_context>

<context>
@.planning/STATE.md
@src/lib/recording-store.ts
@src/lib/database.ts
@src/app/api/cron/cleanup/route.ts
@src/lib/assemblyai.ts
@src/app/api/transcribe/route.ts
@src/app/api/transcribe/[jobId]/route.ts
@src/components/AudioUploader.tsx
@.planning/quick/261021-h5f-fix-retention-cleanup-so-it-only-deletes/261021-h5f-01-SUMMARY.md
</context>

<interfaces>
The executor needs these existing contracts. Do not re-derive them.

From `src/lib/assemblyai.ts`:
```typescript
export async function submitTranscription(filepath: string): Promise<string>;   // returns transcript.id
export async function getTranscriptionResult(transcriptId: string): Promise<TranscriptResult>;
// status is one of: 'queued' | 'processing' | 'completed' | 'error'
// AssemblyAI 'cancelled' is already mapped to 'error' by this function.
```

From `src/lib/recording-store.ts` (lines 6-126):
```typescript
export function saveRecording(
  transcript: TranscriptResult,
  filename: string,
  filepath: string,          // local filesystem path
  fileCreatedAt?: string,
  recordedAt?: string | null
): string;                   // returns a recording id; safe to call twice

export function updateTranscribedAt(id: string, transcribedAt: string): void;
```

**The double-write answer (read this before writing Task 1).** `saveRecording` is already safe to call concurrently for the same filepath. It runs `INSERT OR IGNORE INTO recordings (...)`. The `recordings_filepath_uniq` partial unique index — `UNIQUE ON recordings(filepath) WHERE status IN ('completed','error') AND filepath IS NOT NULL` (created in `src/lib/database.ts:124-128`) — causes the second INSERT to report `result.changes === 0`. `saveRecording` then SELECTs the existing row with `WHERE filepath = ? AND status IN ('completed','error')` (the status list must mirror the index predicate exactly or SQLite cannot use the partial index) and returns `existing.id`. If both statuses match it is a pure no-op; if the existing row is `error` and the new one is `completed` it promotes the row in place. **So the partial unique index plus saveRecording's reconcile-with-existing branch is the mechanism that prevents the double-write. Do not invent new dedup logic — do not add a new unique index, do not add a "has this filepath already been saved" pre-check, do not add a claim/lease column.** The new defence layered on top is only an *efficiency* one: the reconcile SQL excludes pending rows whose filepath already has a completed/error recording, so it never even calls AssemblyAI for an already-saved file.

From `src/lib/database.ts`:
```typescript
export function getDatabase(): Database.Database;  // singleton, WAL, runs runMigrations() on cold start
```

From `src/lib/types.ts`:
```typescript
export interface TranscribeRequest { filepath: string; }          // extend with the two optional fields
export interface UploadResponse {
  filepath: string; filename: string;
  fileCreatedAt?: string; recordedAt?: string | null;
}
```
</interfaces>

<critical_constraints>

**1. NEVER curl the live cron endpoint.** The h5f summary documents a real transcript loss caused by exactly this: `curl -X POST -H "x-cron-secret: $CRON_SECRET" http://localhost:3009/api/cron/cleanup` was run against a PM2 process still serving the pre-h5f code, and Pass 1 dropped a DB row. This plan has no test that touches `http://localhost:3009`. Verification is `npm run type-check` plus the offline `scripts/smoke-pending-jobs.mjs` smoke test against a temp SQLite file. Do not add one. If the user wants an end-to-end check, that is a manual step for them after PM2 restarts — say so in the SUMMARY, do not run it.

**2. The 261021-h5f invariant is hard.** `grep -c "DELETE FROM recordings" src/app/api/cron/cleanup/route.ts` must stay `0`. When adding comments to that file, do not write the phrase `DELETE FROM recordings` inside a comment — it would trip its own guard.

**3. `runMigrations` in `src/lib/database.ts` also contains a `DELETE FROM recordings`** (the pre-index duplicate collapse at line 98-112). That is a different file and is untouched by this plan. Do not "clean it up" — it is load-bearing for `CREATE UNIQUE INDEX`.

**4. Reconcile must never block the existing passes.** A throw inside reconcile that escapes to the cron handler would abort Pass 1 and Pass 2 entirely, delaying audio expiry. Wrap the whole reconcile call in try/catch inside the route.

</critical_constraints>

<tasks>

<task type="auto" tdd="false">
  <name>Task 1: Add the pending_jobs table and the pending-jobs store module</name>
  <files>src/lib/database.ts, src/lib/pending-jobs.ts</files>
  <action>
**Step 1 — schema.** In `src/lib/database.ts`, inside `runMigrations(db)`, add a `pending_jobs` table immediately after the existing settings-table block (after line 141, before the backfill block). Use the same `CREATE TABLE IF NOT EXISTS` style already used for `settings` — idempotent, no re-touching of the `recordings` CREATE TABLE:

```sql
-- --- Pending transcription jobs (added by 261021-mlt) ---
-- Written by POST /api/transcribe at submit time so the server remembers a
-- job exists even if the client-side poll is abandoned. Reconcile pass in
-- /api/cron/cleanup reads it to recover transcripts. Deliberately a
-- separate table: pending_jobs holds local filesystem paths and is swept
-- on its own schedule, while recordings rows are permanent.
CREATE TABLE IF NOT EXISTS pending_jobs (
  job_id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  filepath TEXT NOT NULL,
  file_created_at TEXT,
  recorded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  checked_at TEXT
)
```

Note `job_id` is the PRIMARY KEY, so `INSERT OR REPLACE` is the natural idempotent write — a re-submitted job overwrites its own row instead of accumulating.

**Step 2 — the store module.** Create `src/lib/pending-jobs.ts` using **relative imports only** (`./database`, `./assemblyai`, `./recording-store`) — matching how `recording-store.ts` imports its siblings. Do not use the `@/` alias in this file.

Export exactly these three SQL constants, as plain exported template literals, so the smoke test in Task 3 can extract them from source and execute them for real:

```ts
export const CLEAR_RESOLVED_SQL = `
  DELETE FROM pending_jobs WHERE job_id IN (
    SELECT p.job_id FROM pending_jobs p
    JOIN recordings r ON r.filepath = p.filepath AND r.status IN ('completed', 'error')
  )
`;

export const RECONCILE_SQL = `
  SELECT p.job_id, p.filename, p.filepath, p.file_created_at, p.recorded_at
  FROM pending_jobs p
  LEFT JOIN recordings r
    ON r.filepath = p.filepath AND r.status IN ('completed', 'error')
  WHERE r.id IS NULL
    AND p.created_at <= datetime('now', '-10 minutes')
  ORDER BY p.created_at ASC
  LIMIT 50
`;

export const PRUNE_SQL = `
  DELETE FROM pending_jobs WHERE created_at <= datetime('now', '-7 days')
`;
```

Then the three functions:

- `recordPendingJob(jobId, filename, filepath, fileCreatedAt?, recordedAt?): void` — `INSERT OR REPLACE INTO pending_jobs (job_id, filename, filepath, file_created_at, recorded_at) VALUES (?, ?, ?, ?, ?)` using `datetime('now')` implicitly via the column default. Omit `checked_at`.

- `clearPendingJob(jobId): void` — `DELETE FROM pending_jobs WHERE job_id = ?`.

- `reconcilePendingJobs(): Promise<{ reconciled: number; stillRunning: number; errors: number; pruned: number }>` — runs three steps in this order, then returns the counters:
  1. `db.prepare(CLEAR_RESOLVED_SQL).run()` — drop pending rows whose filepath already has a completed/error recording. No network. This is the idempotency backstop for rows the client poll already wrote and (for any reason) did not clear.
  2. `const rows = db.prepare(RECONCILE_SQL).all()`. For each row, in a `try/catch`, `await getTranscriptionResult(row.job_id)`:
     - `status === 'completed' || status === 'error'` → `const id = saveRecording(result, row.filename, row.filepath, row.file_created_at ?? undefined, row.recorded_at ?? null)`, then if completed `updateTranscribedAt(id, new Date().toISOString())`, then `clearPendingJob(row.job_id)` and `reconciled++`. The `error` branch must save a row too — that is what turns a silent failure into a visible failed card, matching what the GET route does at lines 31-52.
     - `status === 'queued' || status === 'processing'` → leave the row for the next run, `stillRunning++`. Also `UPDATE pending_jobs SET checked_at = datetime('now') WHERE job_id = ?` so the row records that it was polled.
     - catch → `console.warn(\`[reconcile] ${row.job_id} fetch failed: ...\`)`, `errors++`, **leave the row** so a transient network failure does not destroy a recoverable job. Do not abort the loop — one bad job must not stop the others.
  3. `db.prepare(PRUNE_SQL).run()` → `pruned = result.changes`. A pending row older than 7 days can no longer be reconciled (AssemblyAI jobs do not survive that long) and its audio file's mtime is past the Pass 2 orphan cutoff at exactly the same horizon, so the prune and the orphan sweep converge on the same terminal state. This bounds table growth.

Add a header comment to the file explaining why the 10-minute floor is there: it is a cost guard, not a correctness guard. The cron fires once a day at `0 4 * * *`, so an abandoned job is recovered within at most ~24h10m regardless of the threshold; the threshold only decides how many pointless API calls we make on jobs that are still legitimately in flight. 10 minutes is comfortably longer than AssemblyAI's real-time tier needs for diarization on a typical voice memo, and the worst case of setting it too low is one wasted GET per fresh job per day.
  </action>
  <verify>
    <automated>npm run type-check</automated>
    <verify-manual>grep -n "CREATE TABLE IF NOT EXISTS pending_jobs" src/lib/database.ts | head -1 && grep -c "@/lib" src/lib/pending-jobs.ts</verify-manual>
    <expect>First grep prints one line; the second count is 0 (relative imports only).</expect>
  </verify>
  <done>
    `pending_jobs` table exists via an idempotent migration; `src/lib/pending-jobs.ts` exports the three SQL constants and the three functions; `npm run type-check` exits 0.
  </done>
</task>

<task type="auto" tdd="false">
  <name>Task 2: Write the pending row at submit time and clear it when the poll writes a recording</name>
  <files>src/app/api/transcribe/route.ts, src/app/api/transcribe/[jobId]/route.ts, src/components/AudioUploader.tsx, src/lib/types.ts</files>
  <action>
**Step 1 — types.** In `src/lib/types.ts`, extend `TranscribeRequest` (around line 47) to mirror what the route actually accepts:

```typescript
export interface TranscribeRequest {
  filepath: string;
  filename: string;
  fileCreatedAt?: string;
  recordedAt?: string | null;
}
```

(`TranscribeResponse` already gets `filename` and `filepath` added inline at the call site — leave that alone.)

**Step 2 — client sends the dates.** In `src/components/AudioUploader.tsx` at line 166, the POST body currently sends only `{ filepath, filename }`. Change it to send `uploadData.fileCreatedAt` and `uploadData.recordedAt` as well — both are already on `uploadData` (they are used two lines later at 178-179). Without this the pending row has no recording date and a recovered transcript loses its metadata. Do not change anything else in the component.

**Step 3 — the submit route.** In `src/app/api/transcribe/route.ts`:
- Extend `TranscribeRequestSchema` with `fileCreatedAt: z.string().optional()` and `recordedAt: z.string().nullable().optional()`. Both optional so an older client keeps working.
- Destructure the two new fields alongside `filepath`/`filename`.
- After `const jobId = await submitTranscription(filepath)` succeeds, insert the pending row:

```ts
try {
  recordPendingJob(jobId, filename, filepath, fileCreatedAt, recordedAt);
} catch (e) {
  // Never fail the upload because bookkeeping failed — the client poll
  // path still works, we just lose the recovery guarantee for this job.
  console.error("Failed to record pending job:", e);
}
```

Deliberately not rethrown: a failed insert degrades to today's behaviour rather than blocking a user's upload. Import `recordPendingJob` from `@/lib/pending-jobs` (this route is an API route, so the `@/` alias is consistent with its neighbours).

**Step 4 — clear on success in the poll route.** In `src/app/api/transcribe/[jobId]/route.ts`, inside the existing `if (filename && filepath)` block after `recordingId = saveRecording(...)` and the `updateTranscribedAt` call, add `clearPendingJob(jobId)`. This is the primary path by which a fast-path job leaves the pending table. Import `clearPendingJob` from `@/lib/pending-jobs`. Leave the response shape and all other logic untouched — the client poll keeps its current behaviour and latency.
  </action>
  <verify>
    <automated>npm run type-check</automated>
    <verify-manual>grep -n "recordPendingJob" src/app/api/transcribe/route.ts && grep -n "clearPendingJob" "src/app/api/transcribe/[jobId]/route.ts" && grep -n "fileCreatedAt" src/components/AudioUploader.tsx | sed -n '1,10p'</verify-manual>
    <expect>Each grep returns at least one hit; type-check exits 0.</expect>
  </verify>
  <done>
    A successful POST writes a pending_jobs row carrying jobId, filename, filepath, fileCreatedAt, recordedAt; the GET route clears it after a successful save; `npm run type-check` exits 0; the client poll interval and query-param handling are unchanged.
  </done>
</task>

<task type="auto" tdd="false">
  <name>Task 3: Run the reconcile pass from the daily cron and add an offline smoke test</name>
  <files>src/app/api/cron/cleanup/route.ts, scripts/smoke-pending-jobs.mjs</files>
  <action>
**Step 1 — wire reconcile into the cron route.** In `src/app/api/cron/cleanup/route.ts`, add
`import { reconcilePendingJobs } from "@/lib/pending-jobs";` and, immediately after
`const db = getDatabase();` (line 24) and **before** the `--- Pass 1 ---` block, insert:

```ts
// --- Pass 0: reconcile abandoned transcription jobs (261021-mlt). ---
// MUST run before Pass 1 and Pass 2:
//   - Pass 2 builds its `referenced` set from recordings. Reconciling first
//     means a recovered transcript's audio file is in that set in the same
//     run and can never be misclassified as an orphan.
//   - Pass 1 cannot touch a row reconcile just created: saveRecording sets
//     delete_after to now + default_retention_days, so a fresh row is never
//     past its retention horizon.
// Wrapped because an uncaught throw here would abort Pass 1 and Pass 2
// entirely and silently delay audio expiry.
let reconcile = { reconciled: 0, stillRunning: 0, errors: 0, pruned: 0 };
try {
  reconcile = await reconcilePendingJobs();
  if (reconcile.reconciled > 0 || reconcile.errors > 0 || reconcile.pruned > 0) {
    console.log(`[cleanup] reconcile: ${JSON.stringify(reconcile)}`);
  }
} catch (e) {
  console.warn("[cleanup] reconcile pass failed, continuing to Pass 1:", e);
}
```

Add `...reconcile` to the `NextResponse.json({...})` payload. The cron response is only written to `/home/services/OpenOtter/logs/cron-cleanup.log`, so the additive fields are safe.

Do not otherwise touch this route. In particular, do not add, alter or reword any statement that drops rows from the `recordings` table, and do not write that phrase in a comment (see critical constraint 2). The Pass 1 `audio_expired` behaviour from 261021-h5f stays byte-for-byte identical.

**Step 2 — offline smoke test.** Create `scripts/smoke-pending-jobs.mjs`. There is no TS test runner in this project and no `tsx`/`vitest` in `node_modules`, so do not try to import the TypeScript modules — instead extract the SQL straight out of the source and run it against a throwaway database. That way the test exercises the *shipped* query rather than a copy.

The script must:
1. Read `src/lib/pending-jobs.ts` as text and pull out each exported template literal by name with a regex like `/export const RECONCILE_SQL = \`([\s\S]*?)\`;/`. Fail loudly with a clear message if any of the three constants is not found — that guard is what makes the test meaningful rather than vacuous.
2. `import Database from 'better-sqlite3'` and open `/tmp/openotter-mlt-smoke.db`, deleting it first so runs are repeatable.
3. Create the same `pending_jobs` DDL and a minimal `recordings` table carrying the real partial unique index (`UNIQUE ON recordings(filepath) WHERE status IN ('completed','error')`).
4. Seed six rows and assert the reconcile query picks exactly the right subset:
   - a pending job 30 minutes old with no recording → **selected**
   - a pending job 2 minutes old with no recording → **not selected** (10-minute floor)
   - a pending job 30 minutes old whose filepath already has a `completed` recording → **not selected** (JOIN filter)
   - a pending job 30 minutes old whose filepath has a `queued` recording → **selected** (only completed/error count as resolved)
   - a pending job 8 days old → **selected** by `RECONCILE_SQL`, then removed by `PRUNE_SQL`
   - a pending job 30 minutes old, second pending row sharing the *same* filepath as another pending row → both selected; after inserting a `completed` recording for that filepath, `CLEAR_RESOLVED_SQL` removes both
5. Assert the `LIMIT 50` clause is present in the extracted SQL (a silent removal would turn the pass into an unbounded API-call storm).
6. Print a summary and `process.exit(1)` on the first failed assertion. Never touch the live database and never make a network call.

Run it and confirm it passes. Delete the temp DB afterwards.
  </action>
  <verify>
    <automated>npm run type-check && node scripts/smoke-pending-jobs.mjs && test "$(grep -c "DELETE FROM recordings" src/app/api/cron/cleanup/route.ts)" -eq "0" && echo "INVARIANT OK: cleanup route has 0 destructive statements on recordings"</automated>
    <expect>All three commands exit 0. The smoke test prints a per-case pass line and a final count. The final echo confirms the h5f guard.</expect>
    <expect-manual>grep -n "reconcilePendingJobs" src/app/api/cron/cleanup/route.ts</expect-manual>
  </verify>
  <done>
    The cron route reconciles pending jobs before Pass 1 and Pass 2, wrapped in try/catch, with reconcile counters in the response; the offline smoke test passes all six cases and the SQL constants it runs are the ones actually shipped; `npm run type-check` exits 0; the cleanup route still has zero destructive statements against `recordings`; no request was made to `http://localhost:3009`.
  </done>
</task>

</tasks>

<threat_model>
## Trust Boundaries

| Boundary | Description |
|----------|-------------|
| cron route → reconcile pass | The reconcile pass makes outbound AssemblyAI API calls. Anything that can trigger `POST /api/cron/cleanup` can trigger network calls and DB writes. |
| AssemblyAI API → reconcile pass | `getTranscriptionResult` returns third-party JSON. Its `status` and `utterances` shape drive what gets written into the user's permanent transcript table. |
| SQLite → user-visible recordings | Whatever reconcile writes becomes a permanent row the user will trust and export. |

## STRIDE Threat Register

| Threat ID | Category | Component | Disposition | Mitigation Plan |
|-----------|----------|-----------|-------------|-----------------|
| T-261021-mlt-01 | Spoofing | `POST /api/cron/cleanup` `x-cron-secret` check (line 19) | accept | Pre-existing gate, unchanged by this plan. Do not add a second, unauthenticated trigger path for reconcile (no separate `/api/cron/reconcile` route) — that would be a new unauthenticated surface. Reconcile is reachable only through the already-secret-gated handler. |
| T-261021-mlt-02 | Tampering | AssemblyAI response consumed by `reconcilePendingJobs` | mitigate | Reconcile keys all lookups on the `job_id` **we stored**, never on a value from the response. `saveRecording` ignores `transcript.id` and mints its own nanoid, so a mismatched/hostile response id cannot redirect the write. Work set is bounded by `LIMIT 50` in `RECONCILE_SQL`. |
| T-261021-mlt-03 | Information disclosure | `pending_jobs` table (filenames + absolute local paths) | accept | Local SQLite file on a single-user VPS holding the same paths already stored in `recordings`. No new route reads `pending_jobs`; it is only ever written by the submit route and read/deleted by reconcile. No network exposure added. |
| T-261021-mlt-04 | Denial of service | Cron → AssemblyAI API | mitigate | 10-minute age floor in `RECONCILE_SQL` keeps fresh jobs out; `LIMIT 50` caps the per-run call count; the 7-day `PRUNE_SQL` bounds table growth; per-job try/catch means one failing job cannot abort the pass or the cleanup passes. |
| T-261021-mlt-05 | Denial of service (data integrity) | Uncaught throw inside the cron handler | mitigate | The reconcile call is wrapped in try/catch inside the route (Task 3, Step 1). A reconcile failure logs a warning and Pass 1/Pass 2 still run — retention and expiry are never hostage to the new feature. |
| T-261021-mlt-06 | Elevation of privilege / double-write | Two writers racing on the same filepath (client poll + reconcile) | mitigate | The `recordings_filepath_uniq` partial unique index plus `saveRecording`'s `INSERT OR IGNORE` → `changes === 0` → return-existing-id branch. Second writer is a no-op. No new dedup mechanism is introduced. |
</threat_model>

<verification>
Run all of these. **Do not** curl `http://localhost:3009/api/cron/cleanup` with the valid secret — that exact test destroyed a live transcript during 261021-h5f by hitting a PM2 process still running older code.

1. `npm run type-check` — exits 0.
2. `node scripts/smoke-pending-jobs.mjs` — all six reconcile-selection cases pass, `LIMIT 50` present.
3. `grep -c "DELETE FROM recordings" src/app/api/cron/cleanup/route.ts` — prints `0`.
4. `grep -n "reconcilePendingJobs" src/app/api/cron/cleanup/route.ts` — appears before the Pass 1 block.
5. Read back `src/app/api/cron/cleanup/route.ts` Pass 1 and confirm the `audio_expired` logic is byte-identical to what shipped in h5f.
</verification>

<success_criteria>
- [ ] `pending_jobs` row written on every successful POST /api/transcribe, carrying jobId, filename, filepath, fileCreatedAt, recordedAt
- [ ] Pending row cleared on the client-poll success path and on the reconcile success path
- [ ] A transcript abandoned by the user is recovered by the next `0 4 * * *` cron run and appears on /recordings
- [ ] An abandoned job ending in `error` produces a visible failed card, matching the GET route's behaviour
- [ ] No AssemblyAI API call is made for a pending job younger than 10 minutes; at most 50 per run
- [ ] Running the cron twice with no new uploads writes nothing and deletes nothing (idempotent)
- [ ] Client poll interval, query params and perceived latency unchanged
- [ ] `grep -c "DELETE FROM recordings" src/app/api/cron/cleanup/route.ts` == 0
- [ ] `npm run type-check` exits 0
- [ ] No HTTP request was made to the running app during verification
</success_criteria>

<output>
After completion, create `.planning/quick/261021-mlt-persist-transcription-job-metadata-at-su/261021-mlt-01-SUMMARY.md`

In the SUMMARY, record the manual smoke test the user can run **after PM2 restarts with the new code** (do not run it yourself): upload an audio file, navigate away from `/transcript/<jobId>` before it finishes, then either wait for the next cron or run the curl themselves and confirm a new card appears on `/recordings`.
</output>