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

  // INSERT OR IGNORE relies on the partial unique index
  // `recordings_filepath_completed_uniq` created by runMigrations — it only
  // enforces uniqueness on rows where status='completed'. A second INSERT
  // with the same filepath + 'completed' status is dropped; the function
  // then returns the id of the existing completed row instead of creating
  // a duplicate. Combines with content-addressed sha256 filenames to collapse
  // duplicate uploads to a single row.
  //
  // delete_after is computed from the configured default_retention_days so
  // retention applies to every NEW upload, not just the one-shot backfilled
  // backlog. Computed inline via subquery against the settings table so a
  // single prepared statement handles it (no separate read).
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO recordings (
      id, filename, filepath, status,
      audio_duration, confidence, speaker_count, utterances_json,
      file_created_at, recorded_at,
      created_at, updated_at,
      delete_after
    ) VALUES (
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?,
      datetime('now'), datetime('now'),
      datetime('now', '+' || (SELECT value FROM settings WHERE key='default_retention_days') || ' days')
    )
  `);

  stmt.run(
    recordingId,
    filename,
    filepath,
    transcript.status,
    transcript.audio_duration ?? null,
    transcript.confidence ?? null,
    speakerCount,
    transcript.utterances ? JSON.stringify(transcript.utterances) : null,
    fileCreatedAt ?? null,
    recordedAt ?? null
  );

  // Return the existing canonical id if a completed row already exists for
  // this filepath (race or duplicate call). Otherwise return the freshly
  // generated id we tried to insert.
  const existing = db
    .prepare(`SELECT id FROM recordings WHERE filepath = ? AND status = 'completed' LIMIT 1`)
    .get(filepath) as { id: string } | undefined;
  return existing?.id ?? recordingId;
}

export function updateTranscribedAt(id: string, transcribedAt: string): void {
  const db = getDatabase();
  db.prepare(`UPDATE recordings SET transcribed_at = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(transcribedAt, id);
}

export function getAllRecordings(): RecordingMetadata[] {
  const db = getDatabase();

  const rows = db.prepare(`
    SELECT id, filename, filepath, status, audio_duration, confidence, speaker_count,
           utterances_json, created_at, updated_at, file_created_at, recorded_at, transcribed_at,
           speaker_names_json,
           pinned, pinned_until, delete_after, kept_at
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
    pinned: row.pinned as number | undefined,
    pinned_until: row.pinned_until as string | null | undefined,
    delete_after: row.delete_after as string | null | undefined,
    kept_at: row.kept_at as string | null | undefined,
  }));
}

export function getRecordingById(id: string): RecordingMetadata | null {
  const db = getDatabase();

  const row = db.prepare(`
    SELECT id, filename, filepath, status, audio_duration, confidence, speaker_count,
           utterances_json, created_at, updated_at, file_created_at, recorded_at, transcribed_at,
           speaker_names_json,
           pinned, pinned_until, delete_after, kept_at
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
    pinned: row.pinned as number | undefined,
    pinned_until: row.pinned_until as string | null | undefined,
    delete_after: row.delete_after as string | null | undefined,
    kept_at: row.kept_at as string | null | undefined,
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
