import { getDatabase } from './database';
import { nanoid } from 'nanoid';
import type { TranscriptResult } from './types';
import type { RecordingMetadata } from './types';

export function saveRecording(
  transcript: TranscriptResult,
  filename: string,
  filepath: string,  // local filesystem path
  fileCreatedAt?: string,
  recordedAt?: string | null
): string {
  const db = getDatabase();

  const speakerCount = transcript.utterances
    ? new Set(transcript.utterances.map(u => u.speaker)).size
    : 0;

  const recordingId = nanoid();
  const status = transcript.status;
  const utterancesJson = transcript.utterances ? JSON.stringify(transcript.utterances) : null;

  // INSERT OR IGNORE relies on the partial unique index
  // `recordings_filepath_uniq` created by runMigrations — it enforces
  // uniqueness on rows where status IN ('completed', 'error'). A second
  // INSERT for the same filepath in those statuses is dropped; the function
  // then reconciles with the existing row instead of creating a duplicate.
  // Combines with content-addressed sha256 filenames to collapse duplicate
  // uploads to a single row.
  //
  // delete_after is computed from the configured default_retention_days so
  // retention applies to every NEW upload, not just the one-shot backfilled
  // backlog. Computed inline via subquery against the settings table so a
  // single prepared statement handles it (no separate read). COALESCE falls
  // back to 7 days: without it a missing settings row makes the whole
  // expression NULL, which silently disables retention for that row.
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO recordings (
      id, filename, filepath, status,
      audio_duration, confidence, speaker_count, utterances_json,
      file_created_at, recorded_at, transcript_text,
      assemblyai_transcript_id,
      created_at, updated_at,
      delete_after
    ) VALUES (
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?,
      datetime('now'), datetime('now'),
      datetime('now', '+' || COALESCE((SELECT value FROM settings WHERE key='default_retention_days'), '7') || ' days')
    )
  `);

  const result = stmt.run(
    recordingId,
    filename,
    filepath,
    status,
    transcript.audio_duration ?? null,
    transcript.confidence ?? null,
    speakerCount,
    utterancesJson,
    fileCreatedAt ?? null,
    recordedAt ?? null,
    transcript.text ?? null,
    // The AssemblyAI transcript this row came from. It is what lets the
    // recording be named later without the audio being transcribed again.
    transcript.id ?? null
  );

  // Row was inserted — it is new, we own the id.
  if (result.changes > 0) return recordingId;

  // 0 changes: the partial unique index rejected the INSERT because a row for
  // this filepath already exists in status IN ('completed','error'). The status
  // list MUST mirror the index predicate exactly, otherwise a bare
  // `WHERE filepath = ?` cannot use the partial index (SQLite only applies a
  // partial index when the query predicate implies the index's WHERE clause)
  // and would miss the conflicting row entirely.
  const existing = db
    .prepare(
      `SELECT id, status FROM recordings
       WHERE filepath = ? AND status IN ('completed', 'error') LIMIT 1`
    )
    .get(filepath) as { id: string; status: string } | undefined;

  if (!existing) {
    // Should be unreachable: the only constraint that can make INSERT OR
    // IGNORE report 0 changes here is the partial unique index we just
    // matched. Fail loudly rather than return a dangling id.
    throw new Error(
      `saveRecording: filepath ${filepath} reported 0 changes but no existing row was found`
    );
  }

  // Status transition error -> completed. Because uploads are content-addressed
  // by sha256, a retry of the same file reuses the identical filepath, so the
  // index swallows this successful INSERT. Without promoting the existing row
  // the transcript would never be persisted and the route would return an id
  // that resolves to nothing. Refresh the transcript-derived columns and give
  // the now-live recording a fresh retention horizon.
  //
  // speaker_names_json is deliberately NOT touched — it is user-entered data
  // and never derived from the transcript, so a promotion must not clobber it.
  // created_at is preserved so the row keeps its original ordering.
  if (existing.status === 'error' && status === 'completed') {
    // transcribed_at is deliberately NOT set here. The caller stamps it with
    // updateTranscribedAt(), which only fills a NULL value and reports
    // whether it did — that report is how the caller knows this transcript
    // has just become available and should be emailed. Setting it here
    // would consume that signal, and the promoted transcript would never be
    // delivered.
    db.prepare(
      `UPDATE recordings SET
         filename = ?, status = ?, updated_at = datetime('now'),
         audio_duration = ?, confidence = ?, speaker_count = ?,
         utterances_json = ?, file_created_at = ?, recorded_at = ?,
         transcript_text = ?, assemblyai_transcript_id = ?,
         delete_after = datetime('now', '+' || COALESCE((SELECT value FROM settings WHERE key='default_retention_days'), '7') || ' days')
       WHERE id = ?`
    ).run(
      filename,
      status,
      transcript.audio_duration ?? null,
      transcript.confidence ?? null,
      speakerCount,
      utterancesJson,
      fileCreatedAt ?? null,
      recordedAt ?? null,
      transcript.text ?? null,
      transcript.id ?? null,
      existing.id
    );
  }

  // Otherwise the existing row wins: a completed row is never downgraded to
  // error, and an identical status is a no-op (idempotent duplicate poll).
  return existing.id;
}

/**
 * Stamps the moment a transcript was obtained.
 *
 * Only fills a NULL value, and reports whether it did. `transcribed_at`
 * records WHEN THE TRANSCRIPT WAS OBTAINED, and a recording can be observed
 * more than once: uploads are content-addressed by sha256, so re-uploading
 * the same memo yields the same filepath, and `saveRecording` then returns
 * the EXISTING row rather than inserting a new one. Overwriting the
 * timestamp on every observation would make an old recording look freshly
 * transcribed.
 *
 * The return value is therefore also the answer to "is this the first time
 * this transcript completed?". True means the transcript just became
 * available and should be delivered; false means it was already known, so
 * the caller must not treat the observation as a new completion.
 */
export function updateTranscribedAt(id: string, transcribedAt: string): boolean {
  const db = getDatabase();
  const result = db
    .prepare(
      `UPDATE recordings SET transcribed_at = ?, updated_at = datetime('now')
        WHERE id = ? AND transcribed_at IS NULL`
    )
    .run(transcribedAt, id);
  return result.changes === 1;
}

export function getAllRecordings(): RecordingMetadata[] {
  const db = getDatabase();

  const rows = db.prepare(`
    SELECT id, filename, filepath, status, audio_duration, confidence, speaker_count,
           utterances_json, created_at, updated_at, file_created_at, recorded_at, transcribed_at,
           speaker_names_json, auto_speaker_names_json, assemblyai_transcript_id, transcript_text,
           pinned, pinned_until, delete_after, kept_at, audio_expired,
           email_sent_at, email_claimed_at
    FROM recordings
    ORDER BY created_at DESC
  `).all() as any[];

  return rows.map(row => ({
    id: row.id as string,
    filename: row.filename as string,
    filepath: row.filepath as string,  // local filesystem path
    status: row.status as RecordingMetadata['status'],
    audio_duration: row.audio_duration as number | undefined,
    confidence: row.confidence as number | undefined,
    speaker_count: row.speaker_count as number | undefined,
    utterances: row.utterances_json ? JSON.parse(row.utterances_json as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    file_created_at: row.file_created_at as string | undefined,
    recorded_at: row.recorded_at as string | undefined,
    transcribed_at: row.transcribed_at as string | undefined,
    speaker_names: row.speaker_names_json ? JSON.parse(row.speaker_names_json as string) : undefined,
    auto_speaker_names: row.auto_speaker_names_json ? JSON.parse(row.auto_speaker_names_json as string) : undefined,
    assemblyai_transcript_id: row.assemblyai_transcript_id as string | undefined,
    transcript_text: row.transcript_text as string | undefined,
    pinned: row.pinned as number | undefined,
    pinned_until: row.pinned_until as string | null | undefined,
    delete_after: row.delete_after as string | null | undefined,
    kept_at: row.kept_at as string | null | undefined,
    audio_expired: row.audio_expired as number | undefined,
    email_sent_at: row.email_sent_at as string | null | undefined,
    email_claimed_at: row.email_claimed_at as string | null | undefined,
  }));
}

export function getRecordingById(id: string): RecordingMetadata | null {
  const db = getDatabase();

  const row = db.prepare(`
    SELECT id, filename, filepath, status, audio_duration, confidence, speaker_count,
           utterances_json, created_at, updated_at, file_created_at, recorded_at, transcribed_at,
           speaker_names_json, auto_speaker_names_json, assemblyai_transcript_id, transcript_text,
           pinned, pinned_until, delete_after, kept_at, audio_expired,
           email_sent_at, email_claimed_at
    FROM recordings
    WHERE id = ?
  `).get(id) as any;

  if (!row) return null;

  return {
    id: row.id as string,
    filename: row.filename as string,
    filepath: row.filepath as string,  // local filesystem path
    status: row.status as RecordingMetadata['status'],
    audio_duration: row.audio_duration as number | undefined,
    confidence: row.confidence as number | undefined,
    speaker_count: row.speaker_count as number | undefined,
    utterances: row.utterances_json ? JSON.parse(row.utterances_json as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    file_created_at: row.file_created_at as string | undefined,
    recorded_at: row.recorded_at as string | undefined,
    transcribed_at: row.transcribed_at as string | undefined,
    speaker_names: row.speaker_names_json ? JSON.parse(row.speaker_names_json as string) : undefined,
    auto_speaker_names: row.auto_speaker_names_json ? JSON.parse(row.auto_speaker_names_json as string) : undefined,
    assemblyai_transcript_id: row.assemblyai_transcript_id as string | undefined,
    transcript_text: row.transcript_text as string | undefined,
    pinned: row.pinned as number | undefined,
    pinned_until: row.pinned_until as string | null | undefined,
    delete_after: row.delete_after as string | null | undefined,
    kept_at: row.kept_at as string | null | undefined,
    audio_expired: row.audio_expired as number | undefined,
    email_sent_at: row.email_sent_at as string | null | undefined,
    email_claimed_at: row.email_claimed_at as string | null | undefined,
  };
}

export function deleteRecording(id: string): boolean {
  const db = getDatabase();
  const info = db.prepare('DELETE FROM recordings WHERE id = ?').run(id);
  return info.changes > 0;
}

export function updateSpeakerNames(id: string, names: Record<string, string>): boolean {
  const db = getDatabase();
  const info = db.prepare(
    `UPDATE recordings SET speaker_names_json = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(JSON.stringify(names), id);
  return info.changes > 0;
}

/**
 * Stores the names AssemblyAI assigned to a recording's speakers.
 *
 * These go in their OWN column, never in speaker_names_json. The manual map
 * holds names the owner typed; mixing an automatic assignment into it would
 * make the two indistinguishable and the next automatic assignment would
 * overwrite the owner's own correction.
 *
 * The map is keyed by the transcript's diarisation labels, so it composes
 * with the manual map without any translation.
 */
export function updateAutoSpeakerNames(
  id: string,
  names: Record<string, string>
): boolean {
  const db = getDatabase();
  const info = db.prepare(
    `UPDATE recordings SET auto_speaker_names_json = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(JSON.stringify(names), id);
  return info.changes > 0;
}

/**
 * Records the AssemblyAI transcript a recording came from.
 *
 * It is what lets a transcript that was already transcribed be named without
 * the audio being transcribed again. Rows that predate the column are
 * backfilled by matching the stored utterances against the account's
 * transcripts.
 */
export function updateAssemblyAITranscriptId(
  id: string,
  transcriptId: string
): boolean {
  const db = getDatabase();
  const info = db.prepare(
    `UPDATE recordings SET assemblyai_transcript_id = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(transcriptId, id);
  return info.changes > 0;
}
