# Design

## Context

### The app today

Everything from "a file is on the server's disk" to "the owner has the
transcript by email" already exists and is server-side:

```
POST /api/upload (or /api/upload/chunk)  ->  file in UPLOAD_DIR
POST /api/transcribe                      ->  submitTranscription(filepath)
                                            recordPendingJob(jobId, ...)
GET  /api/transcribe/[jobId]              ->  getTranscriptionResult(jobId)
                                            saveRecording(...)
                                            updateTranscribedAt(...)
                                            sendTranscriptEmail(...)
```

The browser poll is one completion path; `reconcilePendingJobs()` (run by the
daily cleanup cron) is the other. Both call the same `saveRecording()` and the
same `sendTranscriptEmail()`, so they cannot drift apart.

Two consequences shape this design:

- **The upload step is the only browser-bound part.** Everything downstream
  takes a local file path.
- **The completion step assumes a browser.** Without the poll, a transcript
  waits for the daily reconcile — which is why the reconcile cadence has to
  change for ingested files.

### The production host

Checked on `oldvps` (37.27.212.18):

| Fact | Value |
|------|-------|
| App | Next.js under pm2, `ecosystem.config.js`, port 3009 |
| Database | `/home/services/OpenOtter/openotter.db` |
| Audio | `/home/services/OpenOtter/uploads` (`UPLOAD_DIR`) |
| Scheduler | user crontab → `curl` to `http://localhost:3009/api/cron/cleanup` with `x-cron-secret` |
| Environment | `/home/services/.env.production`, loaded by `ecosystem.config.js` |
| Tunnel | `cloudflared` (`gsd-tunnel.service`), config `/home/claude/.cloudflare-tunnel/config.yml` (owned by `claude`) |
| rclone | 1.74.2 — one existing remote (`r2:`), config `/home/claude/.config/rclone/rclone.conf` |
| GPU | none (`nvidia-smi` absent) |
| Disk | `/home/services` 88% full, 7.0 GB free |

`otter.gsdlabs.dev` is a CNAME to the tunnel and is fronted by a **Cloudflare
Access** application (`OpenOtter`, `self_hosted`) whose single policy is
`allow` on the email `manuelkuhs@gmail.com` — no other identity is admitted,
and no bypass rule exists.

**This change adds nothing to that surface.** No hostname, no DNS record, no
tunnel ingress rule, no new port, no new internet-facing service. The host
makes an outbound call to Google; nothing makes an inbound call to the host.

### What was verified, and how

**rclone's Drive mechanics.** Checked with the `rclone` binary on the
production host:

- `rclone lsjson` on a Drive remote returns, per file: `Path`, `Name`, `Size`,
  `MimeType`, `ModTime`, `Hashes` (including `md5` and `sha256` where Google
  supplies them) and `ID`/`OrigID` — the Google file id, which is stable for
  the life of the file.
- `rclone copyto <remote>:<path> <local>` copies a single file, and handles
  names containing spaces, parentheses and ampersands correctly when the paths
  are passed as **argv** rather than through a shell.
- A remote defined **only** by environment variables works:
  `RCLONE_CONFIG_GDRIVE_TYPE=drive` makes `gdrive:` appear in
  `rclone listremotes`. No credential has to be written into a config file.
- `--drive-acknowledge-abuse` and `--drive-v2-download-min-size` both exist in
  1.74.2.

**Google Drive's limits.** From Google's own documentation:

- `files.get?alt=media` — the download path — has **no per-file size cap**.
  The 10 MB ceiling applies to `files.export` of Google-native documents
  (Docs, Slides), not to downloading an uploaded binary.
- Upload limits are 5 TB per file and 750 GB per day per user; neither is
  anywhere near relevant here.
- API quotas: 1,000,000 units/minute/project and 325,000/minute/user, with
  `files.list` costing 100 units and `files.get?alt=media` costing 200. A sync
  that lists a folder and downloads a handful of recordings uses a rounding
  error's worth of that. The 1 TiB/day egress figure is not enforced.
- rclone's own throughput ceiling is about 2 files/second, which is far above
  what this needs.

**The 100 MB ceiling does not apply to this route.** Cloudflare's Free plan
rejects any proxied request body over 100 MB with 413, at the edge, before the
origin sees it — measured live on this account (125 MB → 413; 50 MB and 90 MB
→ passed through). That limit applies to traffic *into* the app. The Drive
route never touches the edge: `rclone` fetches from Google directly, over an
outbound TLS connection, and writes to the host's disk. A recording of any
size that VRP can export to Drive can be ingested.

**Recording sizes.** From the production database and the audio still on disk:
the recordings run at ~8.1 KB/s (M4A/AAC), and the longest,
`Colm 4 December 2026 170443.m4a` at 4 hours 7 minutes, is **117.5 MB**. The
browser upload path is chunked at 10 MB for exactly this reason — the commit
that introduced it records Safari "Load failed" for files over 100 MB. That
recording is the one that makes the Drive route worth having.

**AssemblyAI's own limits.** `/v2/transcript` accepts a file up to 5 GB and
10 hours of audio; `/v2/upload` for a local file accepts up to 2.2 GB. The
4-hour, 117.5 MB recording fits comfortably. The JavaScript SDK streams a local
path (`Readable.toWeb(createReadStream(path))`) rather than buffering it, so
the ingest does not hold a whole recording in memory.

**VRP's exports.** From the App Store listing for VRP and VRP 7: Google
Drive, Dropbox, OneDrive, Box, iCloud, Amazon S3, SoundCloud, a custom FTP
server, posting to a hosted web script, and its own built-in WiFi HTTP server.
The Google Drive export **creates a folder at the top level of the owner's
Drive** and writes the recording plus a metadata sidecar file beside it.

## Goals / Non-Goals

**Goals:**
- One ingest path that a transport feeds, so adding a second transport later
  is not a second implementation.
- One transcription per recording, however many times it arrives.
- Completion in minutes, without a browser.
- No new public surface: nothing new is reachable from the internet.
- The Drive credential stays on the server and never reaches a browser.

**Non-Goals:**
- Changing the upload, recording, transcript, export or email behaviour.
- Making VRP's export itself automatic — VRP uploads per recording, and that
  is a tap on the phone that this change does not remove.
- Deleting, reordering or renaming anything in the owner's Google Drive.
- Watching Drive for changes through the API's change-notification channels.

## Decisions

### The inbox is the only ingest interface

The Drive source writes files into one watched directory; the app scans that
directory. The Drive transfer is a *transport*, and it is not known to the
ingest code that decides what to transcribe.

*Alternative considered:* have the app call the Google Drive API directly.
Rejected — it puts OAuth token lifecycle and Google's own retry semantics
inside the app for no gain, when the host already has `rclone` and a transfer
is a solved problem.

### The transfer is `rclone`, driven by the app, listing before copying

The ingest step does three things in order:

1. **List** the Drive folder with `rclone lsjson` and keep only the supported
   audio extensions. This drops VRP's metadata sidecar without a special
   rule for it.
2. **Skip** every file whose Google file id is already recorded as ingested.
3. **Copy** each remaining file into the watched inbox with `rclone copyto`.

Listing before copying is what keeps the run cheap. `rclone copy` without a
list would re-transfer everything in the folder on every run, because the
app's ingest step moves the file out of the inbox once it has been
transcribed — the inbox copy is not there to be compared against. The
`lsjson` listing is one API call per run and it says exactly which files are
new.

*Alternative considered:* `rclone sync` on a host-level cron into the inbox.
Rejected — sync would re-download every recording on every run for the same
reason, and it would also delete anything else in the inbox, which makes the
inbox unsafe to use for a second transport later.

*Alternative considered:* watch the folder through the Drive API's change
notifications. Rejected — it needs a public HTTPS endpoint with a verifiable
certificate and a long-lived watch channel, for a single-user tool whose sync
needs to be timely but not instant.

### The remote is defined by environment variables, not by a config file

The Drive remote is configured entirely through `RCLONE_CONFIG_GDRIVE_*`
environment variables, which the app's environment already carries. Verified:
`RCLONE_CONFIG_GDRIVE_TYPE=drive` alone makes `gdrive:` appear in
`rclone listremotes`.

The credential therefore never lands in `/home/claude/.config/rclone/`
(a file the service user can read and that is easy to copy around), never in
the database, and never in the settings screen. It sits beside `CRON_SECRET`
in `/home/services/.env.production`, which is the existing precedent for
machine-to-machine secrets on this host.

*Alternative considered:* `rclone config` writing a `rclone.conf` with the
token in it. Rejected — it puts a long-lived credential in a file on disk in
the clear, where the environment path keeps it in one place that is already
restricted.

### The owner's own Google account, read-only — not a service account

The credential is the **owner's own Google account** with the `drive.readonly`
scope, not a service account.

The reason is where the files are: VRP exports to the owner's **personal**
Drive. A service account has a Drive of its own; to see the owner's folder it
would have to be shared into it, which means sharing the owner's personal
files with a machine identity, and every share is a thing that can be
forgotten. Reading with the owner's own account means the account that holds
the files is the account the app authenticates as.

`drive.readonly` is the narrowest scope that can do the job: it can read
files, and it cannot create, modify or delete any of them. The
`api-credentials` capability explicitly excludes machine-to-machine secrets
from the settings screen, so the Drive credential is not offered there — it
is an environment secret, not a stored credential.

*Alternative considered:* the shared `client_id` that `rclone` ships with.
Rejected — Google is retiring it, and from 1 April 2027 it is rate-limited
heavily for new clients. The app brings its own client id instead.

### The app brings its own OAuth client

A Google Cloud project is created for this, with the Drive API enabled and a
**desktop-type OAuth client**. The scope requested is `drive.readonly` (plus
the `openid`/`email` profile scopes the consent screen needs), and the
consent screen's publishing status is set to **In production**.

The publishing status is the detail that matters. An app in **Testing** status
issues refresh tokens that expire after **7 days** — the token would need
refreshing every week, which is a standing failure mode for an unattended
sync. An app in production status, or a personal-mode project, issues
refresh tokens that do not expire on that schedule.

The cost of "In production" on an unverified app is a warning screen on the
consent page ("Google hasn't verified this app"), which the owner passes
through once. That is a better trade than a credential that dies every seven
days.

The scope is further narrowed by pointing the remote at the VRP folder
(`root_folder_id`), so the sync does not walk the whole Drive.

*Alternative considered:* a service account with a JSON key. Rejected for the
sharing reason above, and because a downloaded JSON key on the host is a
long-lived credential in a file on disk, which is exactly what the environment
path avoids.

### The de-duplication key is the SHA-256 of the file's bytes

The content hash is what decides whether a recording is new, not its name,
its size, its timestamp or its Drive file id.

Names and ids are not stable: VRP renames recordings, Drive lets a file be
renamed, and the same recording can be exported twice under two names — two
Drive file ids, one recording. Only the bytes are stable.

The app already computes a SHA-256 for chunked uploads and writes the file as
`<sha256>.m4a` (`src/app/api/upload/chunk/route.ts`), and the recordings table
has a partial unique index on `filepath` for completed and failed rows
(`recordings_filepath_uniq`). Content-addressed naming therefore plugs
straight into machinery that exists.

*Alternative considered:* de-duplicate on the Drive file id alone. Rejected as
the only key — it catches a re-export only if the export produced the same
id, which a re-export does not. It is used as the *cheap* first check, with
the hash as the authority.

### Track ingested files in their own table

A small table records each file's Drive id, its SHA-256, the path it was
taken from, and when it was ingested. The Drive id is the cheap question
("have I seen this file before?") and the hash is the real one ("have I
transcribed these bytes before?").

*Alternative considered:* rely on the `recordings_filepath_uniq` index alone.
Rejected — that index protects the recordings table, but it does not stop the
second *submission* to AssemblyAI, which is where the money is. A file
submitted and still in flight has no recordings row yet, so the index cannot
see it.

### The 100 MB ceiling is a Cloudflare limit on the browser route, and this route avoids it

Cloudflare's Free plan rejects any proxied request body over **100 MB** with
413, before the request reaches the origin. This was measured live on this
account: a 125 MB PUT to a proxied hostname returned 413, while 50 MB and
90 MB both went through.

That limit applies to the browser upload route, which is why that route is
chunked. The Drive route does not go through the edge at all: `rclone` opens
an outbound connection to Google, and the file is written straight to the
host's disk. The longest recording in the production database — 117.5 MB — is
within Drive's and AssemblyAI's limits with room to spare, and reaches the app
intact.

*Alternative considered:* bypassing Cloudflare by publishing a hostname as
DNS-only against the host's own address, with TLS terminated locally.
Rejected — it moves TLS, firewall and certificate management onto the
busiest machine in the estate, and it would create an internet-facing upload
endpoint that this change does not need.

### The credential is machine-to-machine, so it is not a stored credential

The `api-credentials` capability admits only credentials the owner can obtain
in a browser, and excludes machine-to-machine secrets explicitly. A Drive
refresh token for unattended operation is exactly the excluded kind, so it
belongs in the environment — alongside `CRON_SECRET`, which is the existing
precedent — not in the settings screen and not in the encrypted store.

### The reconcile cadence changes; the daily cleanup stays

An ingested recording has no browser polling it, so the reconcile pass is what
completes it. It runs once a day today, and its own comment notes the
ten-minute floor is a cost guard rather than a correctness guard.

The plan is a short interval for the ingest and reconcile work — the same
cron-plus-`x-cron-secret` pattern as the existing cleanup entry — while the
daily cleanup keeps its schedule and its retention duties. The ten-minute floor
is retained: with a short interval it now bounds how often the service is
polled, and it costs an ingested recording only a few minutes.

*Alternative considered:* have the ingest route poll AssemblyAI itself until
the transcript is ready. Rejected — it duplicates the reconcile logic and ties
a request to a long-lived job.

### Ignore the metadata sidecar and anything that is not audio

VRP's Drive export writes a metadata file next to the recording. The ingest
accepts only the audio formats the app already accepts — `.m4a`, `.mp3`,
`.wav`, `.aac`, `.mp4` — and ignores everything else, by extension.

*Alternative considered:* accept anything and let the transcription fail.
Rejected — a failed transcription is noisy and costs a service call.

## Risks / Trade-offs

- **The Drive credential needs a one-time manual setup by the owner.** A
  Google Cloud project, an OAuth client and a consent screen are made in a
  browser; the app cannot create them. *Mitigation:* the setup is documented
  as a short, scripted sequence, and the refresh token is pasted into the
  environment through the host's existing env file — one owner action, once.

- **An unverified "In production" consent screen shows a warning page.**
  *Mitigation:* the owner passes through the warning once, at consent time.
  This is the deliberate cost of refresh tokens that do not expire every
  seven days.

- **A refresh token can still be revoked** — by changing the account password,
  by removing the app's access in the account's security settings, or by
  Google revoking it for a policy reason. The sync would then fail
  authentication. *Mitigation:* the ingest reports the failure distinctly from
  "no new files", so it is visible rather than silent.

- **Google's abuse check can block a large download** without an
  acknowledgement. *Mitigation:* `--drive-acknowledge-abuse` is passed on the
  transfer, and the flag is confirmed present in the installed rclone.

- **Drive's quota is shared with the owner's own use of Drive.** *Mitigation:*
  the sync lists one folder and downloads only what is new; at a handful of
  recordings a day this is far inside the quota.

- **A recording that fails to transfer leaves the file in Drive, not in the
  app.** *Mitigation:* the ingest is idempotent — an untransferred file is
  still unrecorded on the next run and is transferred then.

- **The owner's Drive folder is read by the app.** *Mitigation:* the scope is
  `drive.readonly`, the remote is pinned to one folder, and nothing in the
  owner's Drive is ever written, renamed or deleted.

- **A sync that misfires could ingest something unwanted.** *Mitigation:* the
  inbox accepts only the audio formats the app already accepts, and the
  hash-based de-duplication means a repeat costs nothing.

- **The reconcile now runs more often.** *Mitigation:* the ten-minute floor
  stays, so the number of service calls per hour is bounded by the floor
  rather than by the interval alone.

- **Ingested files bypass the browser's upload validation.** *Mitigation:* the
  same format rules are applied in the ingest, and a file that is not audio is
  skipped rather than failed.

- **The short-interval schedule is a new always-on thing.** *Mitigation:* it
  follows the existing cron pattern — a `curl` to localhost with the existing
  secret header — so it is one crontab line, not a new service.

- **The host's disk is at 88% with 7 GB free.** *Mitigation:* the ingest moves
  each recording into `UPLOAD_DIR` under its content hash, so there is one
  copy on disk, and the existing retention cleanup removes it on schedule.

## Migration Plan

The ingest is inert until it is switched on: no environment variable, no
scheduler entry means nothing changes for the app. Deploy order is the
credential in the environment, then the scheduler entry, then the app's ingest
code.

Rollback is removing the scheduler entry and the environment variables; the
app keeps working exactly as it does today, and the browser upload path is
untouched either way.

No stored data is migrated: the ingest table is new, and existing recordings
are untouched.

## Open Questions

- **What is the folder called that VRP creates on export?** The Drive export
  writes a folder at the top level of the owner's Drive; the remote needs to
  be pointed at it. It can be identified by listing the Drive root once the
  credential exists, and the remote's `root_folder_id` pins it from then on.
  The owner can also confirm the name from the VRP export settings.

- **Does VRP export as .m4a, .mp3 or something else?** The ingest accepts
  `.m4a`, `.mp3`, `.wav`, `.aac` and `.mp4`, which covers VRP's documented
  formats; the first real export settles it, and an unexpected format is
  skipped rather than failed.
