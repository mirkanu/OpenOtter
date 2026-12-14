# Tasks

## 1. The receiver

- [x] 1.1 Write the receiver's multipart parser (`scripts/vrp-receiver.mjs`): it
  reads the `boundary` out of the content type by scanning its parameters (it
  is not the last one), finds the `name`, `title` and `file` parts, and
  streams the file part to disk while it arrives. Verify by replaying the
  captured request (`/home/gsd/vrppost/body-8.bin`) through the parser and
  checking that the extracted audio's SHA-256 is
  `9e3b4d28355c3d4ba81c84c2018f396e94235a327c0cdc77bc3ccc4685cd9be3`.
- [x] 1.2 Give the receiver its door: it accepts a POST only, refuses
  everything else, and requires the shared secret — from a path segment, a
  query parameter, an `Authorization: Bearer` header or an `x-otter-token`
  header — compared in constant time. A refused request writes nothing and
  the secret never appears in a log or a response. Verify by sending the
  captured request with no secret, with a wrong secret and with the right one
  in each of the four carriers.
- [x] 1.3 Name and file the audio: the receiver works out the recording's
  title from the `title` field, falls back to the `name` field without its
  extension, reads the recording time out of the file name VRP sends
  (`Jeff Aloqiot 11 December 2026 140009.m4a` → 11 December 2026, 14:00:09),
  falls back to the arrival time when there is no readable date, and writes
  the audio into the inbox as `vrp-<16 hex of its hash>__<title>.<ext>`.
  Verify that the captured request produces that exact inbox name and that
  the recorded time is read from the name rather than from the audio.
- [x] 1.4 Carry the recording time to the app: the receiver writes one row
  into `inbox_metadata` before the file is renamed into the inbox, so the
  ingest can never see the file without the row. Verify that the row exists
  before the file appears and that a row whose file never arrives is purged
  after a day.
- [x] 1.5 Bound the receiver: refuse a push larger than the size cap
  (512 MB), refuse pushes past the hourly byte budget (2 GB/hour), and clear
  its own abandoned temporary files on start. Verify that an over-cap request
  is refused with nothing written and that a stale temporary file is removed
  at start.

## 2. The app's side

- [x] 2.1 Add the `inbox_metadata` table and its migration
  (`src/lib/inbox-metadata.ts`), with the read and delete the ingest needs.
  Verify that a fresh database has the table and that the migration is
  idempotent when run twice.
- [x] 2.2 Make the ingest use the recorded time the receiver worked out: when
  it takes a file in, it takes the row's recorded date as the recording's
  date and as the file's creation date, and deletes the row afterwards — and
  keeps the row if the transcription could not be submitted, so the retry
  does not lose the date. Verify by ingesting a file with a row and checking
  the pending job's recorded date, and by ingesting it again after a failed
  submit.
- [x] 2.3 Keep the type-check clean (`npm run type-check`) and leave the
  existing ingest behaviour unchanged for a file with no row — its date
  still comes from the audio's own metadata. Verify both.

## 3. The verifier

- [x] 3.1 Write `scripts/verify/verify-vrp-post-upload.sh`: it runs the
  receiver against a throwaway inbox and database, replays the captured VRP
  request, and checks the extracted audio, the inbox name, the recorded date,
  the refusals (no secret, wrong secret, wrong content type, not audio,
  over the cap), the hour budget, the repeated push, and that the ingest
  takes the file in with the date the receiver read. Verify that the
  verifier fails when the receiver is broken (break the parser and see it
  fail).
- [x] 3.2 Run the verifier, the type-check and the existing verifiers, and
  record the result on the issue.

## 4. The host

- [x] 4.1 Add the receiver to `ecosystem.config.js` as a second app — the
  shared environment file, its own inbox path, its own port and its own logs
  — with no secret in the file. Verify that `node -e "require('./ecosystem.config.js')"`
  loads it and that the entry holds no credential.
- [x] 4.2 Version the nginx vhost for the upload hostname
  (`deploy/nginx/upload.gsdlabs.dev.conf`): TLS from the certificate
  certbot writes, `proxy_request_buffering off` so the body is streamed
  rather than spooled, no body-size cap at nginx, and the ACME challenge
  served on port 80. Verify that `nginx -t` accepts the file on the host.
- [x] 4.3 Script the host's half (`scripts/install-upload-endpoint.sh`): it
  installs the vhost, opens 443 and 80 in `ufw`, obtains the certificate with
  certbot's webroot method and reloads nginx. Verify that the script is
  idempotent — run it twice and the host is in the same state.
- [x] 4.4 Create the DNS record for the upload hostname: it points at the
  host's address and is not proxied, because the proxy would cap the request
  at 100 MB. Verify that the record resolves to the host and that it is
  DNS-only.

## 5. Deployment and proof

- [x] 5.1 Put the shared secret in the host's environment file beside
  `CRON_SECRET`, and mirror it into Doppler so it is recoverable. Verify that
  the receiver starts with the secret and refuses every request without it.
- [x] 5.2 Deploy the app and the receiver to the host (pull, build, then
  `scripts/restart-with-fresh-env.sh`, which starts both from the ecosystem
  config), and check that both are running and that the receiver's log shows
  no error. Verify with `pm2 list` and the receiver's log.
- [x] 5.3 Replay a short VRP request at the public endpoint from outside the
  host and check that the recording is filed, transcribed, stored and
  emailed — with a recording of seconds, not minutes, so the proof costs
  almost nothing. Verify that the recording appears in the app with its
  title and its recorded date.
- [x] 5.5 Make the turn-around short: the receiver asks the app to run the
  ingest as soon as it has filed a recording, and the route waits for the
  transcript it has just submitted. Verify that a push is answered with
  its transcript and its email in seconds, not in fifteen minutes.
- [ ] 5.4 Give the owner the URL to point VRP at, and watch the first push:
  the receiver's log records which carrier carried the secret, so the first
  push settles what VRP preserves. Verify that a pushed recording reaches the
  app without the owner touching a browser.

## 6. Documentation

- [x] 6.1 Document the upload endpoint in `README.md` — what it is, where it
  lives, how it is authenticated, and that the Drive transport is still there
  and off by default. Verify that a reader can find it from the README's
  table of contents.
- [x] 6.2 Document the receiver in `CRON_DOC.md` — that it is not a cron job
  but a long-running service under pm2, what it does with the inbox, and what
  the cleanup cron has to know about it. Verify that the document names the
  service, its inbox and its log file.
