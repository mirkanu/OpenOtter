# Tasks

## 1. Inbox and ingest table

- [x] 1.1 Add the watched inbox directory to `src/lib/upload-paths.ts`, defaulting it to a path beside `UPLOAD_DIR`, and verify the resolved path is used by the ingest scan
- [x] 1.2 Add a table recording each ingested file's Drive id, its SHA-256, its source path and its ingest time, created idempotently alongside the other migrations in `src/lib/database.ts`, and verify it exists after the migration runs twice
- [x] 1.3 Add lookups for "has this Drive id already been ingested" and "have these bytes already been ingested", and verify a known id and a known hash read back as ingested and an unknown one does not
- [x] 1.4 Add the environment-variable names the Drive remote needs, with no default that points at a real credential, and verify the app starts with none of them set

## 2. Ingest core

- [x] 2.1 Implement the inbox scan in `src/lib/ingest.ts`: list the watched directory, accept only the supported audio formats, and ignore everything else, and verify a non-audio file in the inbox is not submitted
- [x] 2.2 Compute the SHA-256 of each candidate file, skip files whose bytes have already been ingested, and verify the same bytes placed in the inbox twice are submitted once
- [x] 2.3 Write the file into `UPLOAD_DIR` under its content hash, submit it to AssemblyAI through `submitTranscription`, and record the pending job through `recordPendingJob`, and verify the pending job references the file on disk
- [x] 2.4 Verify a recording that arrives twice under two different names is submitted once and produces one recordings row

## 3. Google Drive source

- [ ] 3.1 Create the Google Cloud project for this app, enable the Drive API, and create a desktop-type OAuth client requesting `drive.readonly` — verified by the client id and secret being present in the project's console
- [ ] 3.2 Set the OAuth consent screen's publishing status to In production (or use a personal-mode project), and verify the app's own status page shows it as production rather than testing
- [ ] 3.3 Obtain a refresh token for that client and scope the remote to the VRP export folder via `root_folder_id`, and verify `rclone lsjson gdrive:<folder>` lists the owner's files and only that folder
- [ ] 3.4 Define the remote on the production host entirely through `RCLONE_CONFIG_GDRIVE_*` environment variables in `/home/services/.env.production`, and verify no credential appears in `rclone.conf`, in the database or in any API response
- [x] 3.5 List the Drive folder from the ingest with `rclone lsjson`, keep only the supported audio extensions, and verify the metadata file VRP writes beside a recording is not listed as a candidate
- [x] 3.6 Skip every file whose Drive id is already recorded as ingested, and verify a second run over an unchanged folder transfers nothing
- [x] 3.7 Copy each new file into the watched inbox with `rclone copyto`, passing the paths as argv rather than through a shell, and verify a file whose name contains spaces, parentheses and an ampersand is transferred correctly
- [x] 3.8 Pass `--drive-acknowledge-abuse` on the transfer, and verify the flag is accepted by the installed rclone
- [x] 3.9 Record the Drive id, the SHA-256 and the source path for each ingested file, and verify the mapping is readable afterwards
- [ ] 3.10 Verify a recording too large to upload through the app's own public address — the 4-hour recording in the production database is 117.5 MB — is carried by the Drive route and ingested, since it never passes through the edge
- [ ] 3.11 Verify the Drive credential is read-only: no file in the owner's Drive is created, changed or deleted by a full ingest cycle

## 4. Scheduler and completion

- [x] 4.1 Add the ingest route gated by the existing cron secret, following the pattern of `/api/cron/cleanup`, and verify an unauthenticated call is refused and an authenticated call reports what it processed
- [x] 4.2 Add the crontab entry that calls the ingest route on the short interval, following the existing cleanup entry, and verify the route is reached
- [x] 4.3 Verify an ingested recording completes without a browser: its transcript is stored, it appears in the recordings list, and its transcript email is sent — and verify it completes in minutes rather than at the next daily cleanup
- [x] 4.4 Verify a failed ingested transcription sends no email and shows the failure on the recording
- [x] 4.5 Verify an authentication failure against Drive is reported distinctly from "no new files", so a revoked refresh token is visible rather than silent

## 5. Verification

- [x] 5.1 Write `scripts/verify/verify-auto-ingest-from-cloud-folder.sh` following the pattern of the existing verifiers, covering the inbox scan, the hash de-duplication, the format filter and the ingest route's authentication, and verify it passes
- [x] 5.2 Document the ingest path, the Drive remote's environment variables, the folder it reads, and the scheduler entry in `README.md` and `CRON_DOC.md`, and verify the documented commands match what the scripts run

## Outstanding

Tasks 3.1–3.4, 3.10 and 3.11 need the owner's own Google account and cannot be
done from this box: they need a Google Cloud project, an OAuth client, a
consent screen and a refresh token for the VRP export folder. The code that
consumes the credential is finished and verified; the credential itself is a
human action in a browser.

`scripts/check-drive-remote.sh` verifies the result on the production host
once the credential exists: the remote is defined by the environment alone,
the credential reads and is scoped to reading only, the remote is pinned to
one folder, and rclone wrote nothing to disk.

## What is live

Deployed to production on 2026-12-08:

- The route answers on `http://localhost:3009/api/cron/ingest`, refuses a
  call without the cron secret with a `403`, and reports what it processed.
- The crontab calls it every five minutes. The run at 18:00 is in
  `logs/cron-ingest.log`.
- The `ingested_files` table exists in the production database, with the
  partial unique index on the Drive id.
- The inbox is `/home/services/OpenOtter/inbox`, beside the upload
  directory and on the same filesystem, so a recording is moved rather than
  copied. The app creates it.
- The Drive source is switched off, because no credential exists yet. The
  route says so, and names the variables that are missing.

The reconcile half is live regardless: an uploaded recording now finishes in
minutes rather than at the next daily cleanup.

## The live end-to-end run

A three-second WAV and a copy of an existing recording were dropped into
the production inbox, and the crontab did the rest:

- `18:15:02` — the ingest run found both files. The copy of the existing
  recording was recognised by the SHA-256 of its bytes and **not**
  transcribed again (`skippedDuplicate: 1`); the new one was submitted
  (`submitted: 1`).
- `18:30:02` — the reconcile pass completed it. `reconciled: 1`, and the
  recording had `status: completed`, a `transcribed_at` and an
  `email_sent_at`. **Fifteen minutes, with no browser involved.**
- It appeared in the recordings list at `GET /api/recordings`.

The test artefacts were removed afterwards: the recording row, the audio
file and the two `ingested_files` rows. The owner received one transcript
email for the test recording, which cannot be unsent.

## What the owner has to do

1. A Google Cloud project with the Drive API enabled, and a desktop OAuth
   client with the `drive.readonly` scope.
2. The consent screen set to **In production**. A testing-status app issues
   refresh tokens that expire after seven days, and a recording that
   silently stops arriving is worse than one that never arrives.
3. A refresh token for the client, and the VRP export folder's id.
4. The six `RCLONE_CONFIG_GDRIVE_*` variables in `/home/services/.env.production`,
   beside `CRON_SECRET`, and then **restart with
   `bash scripts/restart-with-fresh-env.sh`** — not `pm2 reload openotter`.

   A bare `pm2 reload` reuses the environment pm2 already holds, so it can
   leave the app running without the master key that decrypts the stored
   credentials, and every transcription then fails while the site keeps
   answering 200. The restart script restarts from the ecosystem config
   (which re-reads the env file), persists the environment with `pm2 save`,
   and verifies the running process actually holds what it needs.
   See issue #15 and the `fix-stale-pm2-environment` change.

`bash scripts/check-drive-remote.sh` on the production host then says
whether the Drive remote itself is right; the restart script says whether
the app came back with the environment it needs.

