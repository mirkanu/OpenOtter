# Proposal

## Why

Getting a recording off the phone and into Otter is still a chore. VRP's
WebDAV export is only reachable from the app's settings menu — a dozen taps
after every recording — and the Drive round-trip still ends in a browser and a
file picker. VRP's **per-recording POST export** is one or two taps on the
recording itself, and the owner has asked for that path instead.

The receiving end does not exist yet. What does exist is evidence: a real VRP
4.2.1 request was captured on 2026-12-12 (16.5 MB, `multipart/form-data`,
three parts — `name`, `title`, `file`), so the receiver can be built against
the bytes the phone actually sends rather than against a guess.

## What Changes

- **A receiver that takes the POST.** A small streaming service on the
  production host accepts VRP's multipart request, writes the audio part
  straight to disk, and puts it in the inbox the ingest already watches. The
  existing five-minute cron does the rest — transcription, storage, the
  transcript and the email — with no browser involved.
- **The recording keeps the name the owner gave it.** VRP sends the file name
  and the title as separate fields; the inbox entry carries the title, so the
  recording is listed as the owner named it rather than as a hash.
- **The recording keeps the time it was made.** The M4A VRP produces carries
  no usable date — its `mvhd` timestamps are garbage and `music-metadata`
  reads none — so the time comes from the file name VRP sends
  (`Jeff Aloqiot 11 December 2026 140009.m4a`). A recording whose name holds
  no timestamp falls back to the time it arrived.
- **One recording, one transcription.** The bytes are de-duplicated by
  SHA-256, the rule the Drive transport already follows: a recording pushed
  twice is transcribed once, stored once, emailed once and charged to AssemblyAI
  once.
- **An endpoint that is actually reachable from a phone.** This is the one
  departure from the Drive change's "no new public surface" rule, and the
  transport cannot avoid it. The Cloudflare tunnel is not used: the Free plan
  caps a proxied request at 100 MB, and a long recording is bigger than that.
  The receiver is therefore addressed directly, over TLS, on the production
  host, and streams the body through without buffering it.
- **A shared secret at the door.** The endpoint is on the public internet and
  every accepted recording costs money, so a request without the secret is
  refused and nothing is written.

**Not in this change:** nothing about how a transcript is read. The recording
list, the detail page, the Notion export and the email work exactly as they do
today. The Drive transport stays in the code, off by default.

## Capabilities

### New Capabilities

- `phone-upload`: how a recording gets from the phone to the app in one or two
  taps — accepting the recorder's multipart POST, authenticating it, taking
  the name and the time out of it, and handing the audio to the ingest without
  transcribing it twice.

### Modified Capabilities

- `cloud-ingest`: none. The phone transport drops its audio into the same
  inbox the Drive transport fills; the inbox, the de-duplication and the
  completion of an ingested recording are unchanged.

## Impact

- **New code:** a standalone receiver service (`scripts/vrp-receiver.mjs`) with
  no third-party dependency — the multipart parser is written against the
  captured request and tested with it.
- **App code:** the ingest reads the recording time the receiver worked out
  instead of relying on audio metadata that VRP's M4A does not carry; one
  small table and its migration.
- **Host:** a second process under pm2, an nginx vhost with a TLS
  certificate, a DNS record pointing at the host rather than through the
  proxy, and two inbound ports opened.
- **Secrets:** one new shared secret, held in the environment beside
  `CRON_SECRET` and never in the app, the database, a log or a response.
- **Cost:** unchanged. A pushed recording costs one AssemblyAI job, the same
  as a browser upload; the de-duplication is what keeps a repeated push from
  costing twice.
