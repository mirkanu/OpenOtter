import Database from 'better-sqlite3';

let db: Database.Database | null = null;

// Returns a singleton better-sqlite3 Database instance.
// Opens the database at DATABASE_PATH (default: /home/services/openotter/openotter.db).
// Sets WAL journal mode for concurrent reads.
// Creates the recordings table if it does not exist.
// filepath column stores a LOCAL filesystem path (not a URL).
export function getDatabase(): Database.Database {
  if (db) return db;

  const dbPath = process.env.DATABASE_PATH || '/home/services/openotter/openotter.db';
  db = new Database(dbPath);

  // WAL mode: better performance for concurrent reads, single-user write
  db.pragma('journal_mode = WAL');

  db.exec(`
    CREATE TABLE IF NOT EXISTS recordings (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      filepath TEXT NOT NULL,
      status TEXT NOT NULL,
      audio_duration INTEGER,
      confidence REAL,
      speaker_count INTEGER,
      utterances_json TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);

  runMigrations(db);

  return db;
}

// Idempotent migration: adds columns / indexes / tables if they don't already exist.
// SQLite ALTER TABLE ADD COLUMN is O(1) and safe on tables with existing rows
// as long as columns are nullable (no NOT NULL without a DEFAULT).
function runMigrations(db: Database.Database): void {
  const columns = db.pragma('table_info(recordings)') as Array<{ name: string }>;
  const names = new Set(columns.map((c) => c.name));
  if (!names.has('file_created_at')) {
    db.exec('ALTER TABLE recordings ADD COLUMN file_created_at TEXT');
  }
  if (!names.has('recorded_at')) {
    db.exec('ALTER TABLE recordings ADD COLUMN recorded_at TEXT');
  }
  if (!names.has('transcribed_at')) {
    db.exec('ALTER TABLE recordings ADD COLUMN transcribed_at TEXT');
  }
  if (!names.has('speaker_names_json')) {
    db.exec('ALTER TABLE recordings ADD COLUMN speaker_names_json TEXT');
  }

  // --- Transcript text (added by auto-send-transcript-emails) ---
  // The flat AssemblyAI transcript text, stored alongside utterances_json.
  // A transcript with no speaker passages has no utterances to build an
  // email body from, so the flat text is what the email falls back to — and
  // the nightly retry reads the body from the row, so it has to be stored
  // rather than passed in.
  if (!names.has('transcript_text')) {
    db.exec('ALTER TABLE recordings ADD COLUMN transcript_text TEXT');
  }

  // --- Transcript email delivery (added by auto-send-transcript-emails) ---
  // email_sent_at: set when the transcript email went out. Its presence is
  // the "already emailed" marker, so no transcript is ever mailed twice.
  // email_claimed_at: set BEFORE the send is attempted, by whichever caller
  // won the claim. Claiming first means a process death between the claim and
  // the send loses one email rather than sending two.
  // email_attempted_at: set the FIRST time the app observes a transcript as
  // completed, whether or not an email went out. This is what separates a
  // transcript the feature was ever asked to deliver from one that predates
  // it — the nightly retry uses it, so the backlog is excluded by
  // construction rather than by whichever day of the month it falls on.
  // email_error: the reason the last send failed. Cleared on success.
  if (!names.has('email_sent_at')) {
    db.exec('ALTER TABLE recordings ADD COLUMN email_sent_at TEXT');
  }
  if (!names.has('email_claimed_at')) {
    db.exec('ALTER TABLE recordings ADD COLUMN email_claimed_at TEXT');
  }
  if (!names.has('email_attempted_at')) {
    db.exec('ALTER TABLE recordings ADD COLUMN email_attempted_at TEXT');
  }
  if (!names.has('email_error')) {
    db.exec('ALTER TABLE recordings ADD COLUMN email_error TEXT');
  }

  // --- Speaker identification (added by auto-speaker-identification) ---
  // auto_speaker_names_json: the names AssemblyAI assigned to the speakers,
  // keyed by the transcript's own diarisation labels. Kept in a column of
  // its own so that an automatic assignment can never overwrite a name the
  // owner typed by hand (speaker_names_json).
  //
  // assemblyai_transcript_id: the transcript this recording came from. It is
  // what lets a transcript that was already transcribed be named afterwards,
  // without the audio being transcribed again.
  if (!names.has('auto_speaker_names_json')) {
    db.exec('ALTER TABLE recordings ADD COLUMN auto_speaker_names_json TEXT');
  }
  if (!names.has('assemblyai_transcript_id')) {
    db.exec('ALTER TABLE recordings ADD COLUMN assemblyai_transcript_id TEXT');
  }

  // --- Retention columns (added by 261021-d8r) ---
  if (!names.has('pinned')) {
    db.exec('ALTER TABLE recordings ADD COLUMN pinned INTEGER DEFAULT 0');
  }
  if (!names.has('pinned_until')) {
    db.exec('ALTER TABLE recordings ADD COLUMN pinned_until TEXT');
  }
  if (!names.has('delete_after')) {
    db.exec('ALTER TABLE recordings ADD COLUMN delete_after TEXT');
  }
  if (!names.has('kept_at')) {
    db.exec('ALTER TABLE recordings ADD COLUMN kept_at TEXT');
  }
  if (!names.has('audio_expired')) {
    // Set by /api/cron/cleanup after it unlinks the audio file; preserved so
    // the UI can show an "Audio expired" state and route /api/audio/<id>
    // straight to 404 without retrying the filesystem. Idempotent ALTER.
    db.exec('ALTER TABLE recordings ADD COLUMN audio_expired INTEGER DEFAULT 0');
  }

  // Dedup existing rows BEFORE adding the partial unique index; idempotent.
  // The live DB accumulated duplicate (filepath, status IN ('completed',
  // 'error')) rows before the partial unique index existed (chunk assembly
  // + double-poll created dupes). CREATE UNIQUE INDEX throws
  // SQLITE_CONSTRAINT_UNIQUE on pre-existing duplicates, so collapse to
  // the oldest row per filepath first. Naturally idempotent: when no
  // duplicates remain, the DELETE is a no-op.
  //
  // The survivor is the earliest created_at, with rowid breaking ties.
  // An earlier version used MIN(id), but id is a nanoid — random, not
  // time-ordered — so that picked the lexicographically smallest id, which is
  // only coincidentally the oldest row. ROW_NUMBER keeps the whole thing to a
  // single pass instead of the O(n^2) correlated-subquery form.
  //
  // PARTITION BY filepath (not filepath, status) is deliberate and required:
  // the index below is UNIQUE on filepath alone across both statuses, so the
  // dedup must collapse to one row per filepath or CREATE UNIQUE INDEX throws
  // on the second surviving row. Rows whose created_at is NULL sort first in
  // SQLite and are therefore treated as the oldest; created_at carries a
  // DEFAULT of datetime('now') so this does not arise in practice.
  db.exec(
    `DELETE FROM recordings
     WHERE rowid IN (
       SELECT rowid FROM (
         SELECT rowid,
                ROW_NUMBER() OVER (
                  PARTITION BY filepath
                  ORDER BY created_at ASC, rowid ASC
                ) AS rn
         FROM recordings
         WHERE filepath IS NOT NULL
           AND status IN ('completed', 'error')
       ) WHERE rn > 1
     )`
  );

  // Partial unique index covering BOTH completed (successful transcript)
  // and error (failed job) rows. saveRecording() persists both paths —
  // /api/transcribe/[jobId] writes error rows too when a job fails — so
  // the index must cover both, otherwise repeated polls of a failed
  // transcript create duplicate DB rows. Combines with content-addressed
  // sha256 filenames to collapse duplicate uploads to a single row.
  // Drop the older completed-only index first; it is a partial index
  // with a different WHERE clause so it has to go by name (no
  // IF NOT EXISTS equivalent applies).
  db.exec(`DROP INDEX IF EXISTS recordings_filepath_completed_uniq`);
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS recordings_filepath_uniq
     ON recordings(filepath)
     WHERE status IN ('completed', 'error') AND filepath IS NOT NULL`
  );

  // --- Settings table + default_retention_days seed ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(
    `INSERT OR IGNORE INTO settings (key, value) VALUES ('default_retention_days', '7')`
  );

  // --- Secrets table (added by settings-api-key-management) ---
  // Third-party API credentials, encrypted at rest with AES-256-GCM. The
  // encryption key lives in the environment (OPENOTTER_SETTINGS_KEY), never in
  // this database. `fingerprint` is the first 8 hex chars of the SHA-256 of
  // the plaintext and is the only hint the UI ever shows.
  db.exec(`
    CREATE TABLE IF NOT EXISTS secrets (
      name        TEXT PRIMARY KEY,
      ciphertext  TEXT NOT NULL,
      iv          TEXT NOT NULL,
      auth_tag    TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // --- Pending transcription jobs (added by 261021-mlt) ---
  // Written by POST /api/transcribe at submit time so the server remembers a
  // job exists even if the client-side poll is abandoned. Reconcile pass in
  // /api/cron/cleanup reads it to recover transcripts. Deliberately a
  // separate table: pending_jobs holds local filesystem paths and is swept
  // on its own schedule, while recordings rows are permanent.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_jobs (
      job_id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      filepath TEXT NOT NULL,
      file_created_at TEXT,
      recorded_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      checked_at TEXT
    )
  `);

  // --- Ingested files (added by auto-ingest-from-cloud-folder) ---
  // One row per file the ingest has taken in, so a file is never taken in
  // twice.
  //
  //   drive_id    the Google Drive file id — the CHEAP check ("have I seen
  //               this file before?"). Null for a file that reached the
  //               inbox by some other route.
  //   sha256      the hash of the file's BYTES — the AUTHORITATIVE check
  //               ("have I transcribed these bytes before?"). Null between
  //               the transfer and the transcription.
  //   local_path  where the file was placed, in the inbox.
  //   status      how far the file has got: 'transferring' (claimed by a
  //               transport, not yet fetched), 'copied' (in the inbox, not
  //               yet transcribed) or 'ingested' (submitted for
  //               transcription).
  //   ingested_at when the file was transcribed. Null while it is still
  //               queued.
  //
  // A row is written when a transport hands a file over, and completed when
  // the ingest has transcribed it. The intermediate states are what let a
  // repeated Drive export (a second file id, the same bytes) cost one
  // transcription, and what lets an interrupted run be retried rather than
  // leaving a file that looks brand new every time.
  db.exec(`
    CREATE TABLE IF NOT EXISTS ingested_files (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      drive_id    TEXT,
      sha256      TEXT,
      source_path TEXT,
      local_path  TEXT,
      filename    TEXT,
      status      TEXT NOT NULL DEFAULT 'ingested',
      ingested_at TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // The Drive id is unique: a file id identifies one file in one Drive, and
  // it is the key the transport's skip check uses. A partial index, because
  // rows without a Drive id (files dropped into the inbox by hand) would
  // otherwise collide on NULL.
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS ingested_files_drive_id_uniq
     ON ingested_files(drive_id) WHERE drive_id IS NOT NULL`
  );

  // The hash is not unique: two Drive files can hold the same bytes, and
  // both rows are wanted — the second is the proof that the re-export was
  // seen and does not need transcribing again.
  db.exec(
    `CREATE INDEX IF NOT EXISTS ingested_files_sha256_idx
     ON ingested_files(sha256)`
  );

  db.exec(
    `CREATE INDEX IF NOT EXISTS ingested_files_local_path_idx
     ON ingested_files(local_path)`
  );

  // --- Inbox metadata (added by vrp-post-upload) ---
  // What a transport knows about a file in the inbox that the audio does
  // not say. The phone transport reads the recording time out of the file
  // name the recorder sends — VRP's M4A carries no usable date of its own
  // — and leaves it here for the ingest to pick up.
  //
  // One row per inbox file name. The transport writes the row before the
  // file is renamed into place, so the ingest can never see a file whose
  // metadata is missing, and the ingest deletes the row once the recording
  // has been taken in.
  //
  // The receiver has the same table in its own code (scripts/vrp-receiver.mjs
  // is plain JavaScript and cannot import this module); the two definitions
  // must stay the same.
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbox_metadata (
      filename    TEXT PRIMARY KEY,
      recorded_at TEXT NOT NULL,
      created_at  TEXT DEFAULT (datetime('now')),
      updated_at  TEXT DEFAULT (datetime('now'))
    )
  `);

  // --- One-time backfill — populate delete_after for existing rows using the
  // seeded default_retention_days so the first cleanup sweep clears most of
  // the backlog. Safe to re-run: WHERE delete_after IS NULL guard skips already-set rows.
  const backfillDays = (db
    .prepare(`SELECT value FROM settings WHERE key='default_retention_days'`)
    .get() as { value: string } | undefined)?.value ?? '7';
  // Escape single quotes inside the literal (the value can only contain
  // digits after migration parsing, but be safe), then wrap in single quotes
  // — SQLite rejects double-quoted strings as unknown column names.
  const backfillLiteral = "'" + String(backfillDays).replace(/'/g, "''") + "'";
  db.exec(
    `UPDATE recordings
     SET delete_after = datetime(created_at, '+' || ${backfillLiteral} || ' days')
     WHERE delete_after IS NULL AND created_at IS NOT NULL`
  );
}
