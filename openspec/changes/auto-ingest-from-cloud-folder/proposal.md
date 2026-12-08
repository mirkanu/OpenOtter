# Proposal

## Why

Recording on the phone and then getting the file into Otter is two apps and a
file picker: record in Voice Recorder Pro (VRP), export to Google Drive, then
open Otter in Safari, choose the file, upload it, and wait. The owner asked
for the middle of that to disappear — record, and the transcript arrives on its
own.

Two facts make it worth doing now. VRP can already push to Google Drive
(confirmed working), and VRP's export is a **per-recording tap**, so the
"automatic" win is real but partial: one tap on the phone replaces the Drive
round-trip, the browser and the file picker.

The missing piece is the receiving side. Otter has no ingest path that watches
anything — the only way in is a browser POST.

## What Changes

- **A Google Drive source.** The production host reads a nominated folder in
  the owner's own Google Drive with the `rclone` binary that is already
  installed, and lands new recordings in a watched inbox. The credential is
  **read-only** (`drive.readonly`) and the app never sees it.
- **A watched inbox**: a directory the app scans for new audio files. The
  Drive source writes into it, so the ingest logic has one input and one
  implementation — a second transport later is a configuration change, not a
  second implementation.
- **Server-side ingest**: files found in the inbox are hashed, de-duplicated,
  submitted to AssemblyAI, and recorded as pending jobs — the same pipeline
  the browser upload uses.
- **Server-side completion**: the pending-job reconcile runs on a short
  interval instead of once a day, so an ingested recording produces its
  transcript and its email in minutes rather than the next morning.
- **Content-addressed naming**, so the same recording arriving twice — exported
  twice, or renamed in Drive — is one file and one transcription, not two.
- **An access scope of one folder.** The Drive credential is scoped to the
  folder VRP exports into, and nothing in the owner's Drive is read outside it.

**Not in this change:** anything that changes how a transcript is *read* — the
recording list, the detail page, the export and the email all keep working
exactly as they do today. And **no new public endpoint**: the ingest adds no
hostname, no DNS record, no tunnel route and no internet-facing service. The
app reaches Drive; nothing reaches the app.

## Capabilities

### New Capabilities

- `cloud-ingest`: how recordings arrive without a browser — the inbox, the
  Google Drive source, the de-duplication that keeps the same recording from
  being transcribed twice, and the completion of an ingested recording without
  a browser polling for it.

### Modified Capabilities

- `api-credentials`: none. The Drive credential is a machine-to-machine secret
  for unattended operation, which that capability explicitly excludes from the
  settings screen, so it lives in the environment, not in the credential store.

## Impact

- `src/lib/ingest.ts` (new) — the Drive listing, the copy into the inbox, the
  inbox scan, the hashing, the de-duplication, and the submission to
  AssemblyAI.
- `src/lib/pending-jobs.ts` — the reconcile cadence, so an ingested recording
  completes in minutes.
- `src/lib/database.ts` — a record of which files have been ingested, so the
  same file is not submitted twice.
- `src/app/api/cron/ingest/route.ts` (new) — the endpoint the scheduler calls.
- Production host: a Drive remote defined entirely by environment variables,
  and a scheduled job. No new service, no new port, no new hostname.

**Cost:** each ingested recording is transcribed once, at the same
AssemblyAI rate as a browser upload — no new per-hour charge. The saving is in
the de-duplication: a recording that arrives twice is transcribed once, not
twice.
