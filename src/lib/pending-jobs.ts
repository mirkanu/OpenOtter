import { getDatabase } from './database';
import { getTranscriptionResult } from './assemblyai';
import { saveRecording, updateTranscribedAt } from './recording-store';
import { sendTranscriptEmail } from './email';
import { identifyRecordingSpeakers } from './speaker-identification';

/**
 * Pending transcription jobs that the server has submitted to AssemblyAI but
 * may not yet have written a recordings row for. Without this table the only
 * signal that a job existed was the client-side 3s poll in
 * src/app/transcript/[jobId]/page.tsx — if the user navigated away before the
 * transcript finished, the result was discarded permanently (no DB row, audio
 * became a Pass 2 orphan). The reconcile pass in /api/cron/cleanup reads this
 * table to recover abandoned jobs.
 *
 * Written by POST /api/transcribe at submit time (when the AssemblyAI job
 * is created). Cleared by GET /api/transcribe/[jobId] once a recordings row
 * is persisted, and by reconcile once a recovered recording is saved.
 *
 * The 10-minute floor in RECONCILE_SQL is a cost guard, not a correctness
 * guard. The cron fires once a day at 0 4 * * *, so an abandoned job is
 * recovered within at most ~24h10m regardless of the threshold; the
 * threshold only decides how many pointless API calls we make on jobs that
 * are still legitimately in flight. 10 minutes is comfortably longer than
 * AssemblyAI's real-time tier needs for diarization on a typical voice memo,
 * and the worst case of setting it too low is one wasted GET per fresh job
 * per day.
 */

export interface PendingJobRow {
  job_id: string;
  filename: string;
  filepath: string;
  file_created_at: string | null;
  recorded_at: string | null;
}

// Drop pending rows whose filepath already has a completed/error recording.
// Idempotency backstop for rows the client poll already wrote (and cleared,
// or for any reason did not). No network. status list MUST mirror the
// `recordings_filepath_uniq` partial index predicate exactly, otherwise
// SQLite cannot use the partial index and the JOIN misses the matching row.
export const CLEAR_RESOLVED_SQL = `
  DELETE FROM pending_jobs WHERE job_id IN (
    SELECT p.job_id FROM pending_jobs p
    JOIN recordings r ON r.filepath = p.filepath AND r.status IN ('completed', 'error')
  )
`;

// Candidates for the reconcile pass: pending rows with no resolved recording,
// at least 10 minutes old, capped at LIMIT 50 to bound per-run API calls.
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

// The same candidates without the age floor.
//
// The floor keeps the scheduled pass from polling a job that was
// submitted a moment ago and cannot be ready yet. A recording that has
// just been handed over is a different case: the caller is waiting for
// it, and it is worth asking straight away whether the transcript is
// there. Nothing else about the pass changes.
export const RECONCILE_SQL_NO_FLOOR = `
  SELECT p.job_id, p.filename, p.filepath, p.file_created_at, p.recorded_at
  FROM pending_jobs p
  LEFT JOIN recordings r
    ON r.filepath = p.filepath AND r.status IN ('completed', 'error')
  WHERE r.id IS NULL
  ORDER BY p.created_at ASC
  LIMIT 50
`;

// Prune pending rows older than 7 days. AssemblyAI jobs do not survive
// that long, and the same 7-day horizon is the Pass 2 audio orphan sweep
// cutoff, so the two converge on a single terminal state.
export const PRUNE_SQL = `
  DELETE FROM pending_jobs WHERE created_at <= datetime('now', '-7 days')
`;

export function recordPendingJob(
  jobId: string,
  filename: string,
  filepath: string,
  fileCreatedAt?: string,
  recordedAt?: string | null
): void {
  const db = getDatabase();
  // INSERT OR REPLACE so a re-submitted job overwrites its own row instead
  // of accumulating duplicates. job_id is the PRIMARY KEY.
  db.prepare(
    `INSERT OR REPLACE INTO pending_jobs
       (job_id, filename, filepath, file_created_at, recorded_at)
     VALUES (?, ?, ?, ?, ?)`
  ).run(jobId, filename, filepath, fileCreatedAt ?? null, recordedAt ?? null);
}

export function clearPendingJob(jobId: string): void {
  const db = getDatabase();
  db.prepare(`DELETE FROM pending_jobs WHERE job_id = ?`).run(jobId);
}

export interface ReconcileResult {
  reconciled: number;
  stillRunning: number;
  errors: number;
  pruned: number;
}

export async function reconcilePendingJobs(
  options: { ignoreAgeFloor?: boolean } = {},
): Promise<ReconcileResult> {
  const db = getDatabase();

  // 1. Drop pending rows already resolved by the client poll (idempotency
  //    backstop — the primary path is clearPendingJob() in the GET route,
  //    but if that ever failed we still do not call AssemblyAI again).
  db.prepare(CLEAR_RESOLVED_SQL).run();

  // 2. Walk the candidates, fetching each from AssemblyAI.
  const rows = db.prepare(
    options.ignoreAgeFloor ? RECONCILE_SQL_NO_FLOOR : RECONCILE_SQL,
  ).all() as PendingJobRow[];

  let reconciled = 0;
  let stillRunning = 0;
  let errors = 0;

  for (const row of rows) {
    try {
      const result = await getTranscriptionResult(row.job_id);

      if (result.status === 'completed' || result.status === 'error') {
        // saveRecording is safe to call twice for the same filepath: the
        // partial unique index swallows duplicate INSERTs and the function
        // returns the existing id. Promise that a double-write from the
        // client poll and reconcile simultaneously turns into a no-op.
        const id = saveRecording(
          result,
          row.filename,
          row.filepath,
          row.file_created_at ?? undefined,
          row.recorded_at ?? null
        );
        if (result.status === 'completed') {
          // Reports whether the transcript JUST completed. A job the client
          // poll already completed is not a new transcript, so it is not
          // delivered twice.
          const justCompleted = updateTranscribedAt(id, new Date().toISOString());

          if (justCompleted) {
            // Name the speakers BEFORE the email is built, so the email
            // carries the names rather than the anonymous labels. Same
            // function the client poll uses, so the two completion paths
            // cannot drift apart.
            try {
              await identifyRecordingSpeakers(id);
            } catch (e) {
              console.warn(`[reconcile] speaker identification failed for ${id}:`, e);
            }

            // A job the client never saw completed still gets its transcript
            // emailed. The send claims the recording, so if the client poll
            // and this pass both observe the completion, only one email goes
            // out. A failure is recorded on the recording and does not stop
            // the reconcile.
            try {
              await sendTranscriptEmail(id);
            } catch (e) {
              console.warn(`[reconcile] email send failed for ${id}:`, e);
            }
          }
        }
        clearPendingJob(row.job_id);
        reconciled++;
      } else {
        // queued / processing — record that we polled, leave the row for
        // the next run so a still-in-flight job is not deleted.
        db.prepare(
          `UPDATE pending_jobs SET checked_at = datetime('now') WHERE job_id = ?`
        ).run(row.job_id);
        stillRunning++;
      }
    } catch (e) {
      console.warn(`[reconcile] ${row.job_id} fetch failed: ${e instanceof Error ? e.message : e}`);
      errors++;
      // Leave the row — a transient network failure must not destroy a
      // recoverable job. Do NOT abort the loop; one bad job stops the
      // others only when explicitly thrown here.
    }
  }

  // 3. Prune rows past the 7-day horizon (no AssemblyAI work possible).
  const pruneResult = db.prepare(PRUNE_SQL).run();
  const pruned = pruneResult.changes;

  return { reconciled, stillRunning, errors, pruned };
}
