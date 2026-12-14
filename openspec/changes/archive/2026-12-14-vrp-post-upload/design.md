# Design

## Context

The facts that shape this are measured, not assumed.

- **The request is known.** A real VRP 4.2.1 push was captured on 2026-12-12:
  `POST /`, `multipart/form-data; charset=utf-8; boundary=0xKhTmLbOuNdArY`,
  `Content-Length: 16549901` (set, not chunked), and three parts — `name`
  (`Jeff Aloqiot 11 December 2026 140009.m4a`), `title`
  (`Jeff Aloqiot 11 December 2026 14:00:09`) and `file` (the audio,
  `audio/x-m4a`). User agent `Voice Record 4.2.1 rv:4210 (iPhone; iOS 27.2.1;
  en_IE)`. No `Authorization` header.
- **The audio carries no date.** The M4A's `mvhd` timestamps are garbage
  (2158), the `iTuneSMPB` freeform atom decodes to nonsense, and
  `music-metadata` reports `common.date: undefined`. The recording time is
  only in the name VRP sends.
- **The edge cannot carry a long recording.** The Cloudflare zone is on the
  Free plan, which caps a proxied request body at 100 MB. VRP sends a
  recording in one request, and a long one is bigger than that. The tunnel is
  also behind Cloudflare Access, which a phone cannot pass.
- **The host is locked down.** `oldvps` runs nginx 1.24 (already bound to
  port 80), `ufw` denies all inbound except SSH, `certbot.timer` is enabled,
  and `/home/services` is 93% full — 4.2 GB free.
- **The inbox has a naming contract.** `<id>__<name>`, where the id is
  stripped only when it matches `/^[A-Za-z0-9_-]{6,}(,[A-Za-z0-9_-]{6,})?$/`
  (`driveIdFromInboxName`, `originalNameFromInboxName`). The Drive transport
  writes `<drive id>__<shortened name>`.
- **The file's mtime is not a safe carrier for a date.** The cleanup sweep
  deletes any file in `UPLOAD_DIR` that no `recordings` row references and
  whose mtime is older than the retention horizon (7 days by default). A
  recording made last week and pushed now would look like rubbish to the
  sweep while its transcript is still pending.

## Goals / Non-Goals

**Goals:**

- A push from the phone becomes a stored recording, a transcript and an
  email, with nobody touching the app.
- The receiver's memory use does not depend on the size of the recording.
- The recording is listed under the name the owner gave it, with the time it
  was made.
- The endpoint is safe to have on the public internet: a secret, a size cap
  and a rate limit.

**Non-Goals:**

- The Drive transport. It stays in the code, off by default, unchanged.
- Any change to how a transcript is read: the list, the detail page, the
  Notion export and the email are untouched.
- A general-purpose media server. The receiver speaks VRP's format and
  nothing else; a request it does not understand is refused.

## Decisions

### 1. A standalone service, not a route in the app

The receiver is a small Node program (`scripts/vrp-receiver.mjs`) that runs
under pm2 beside the app, not a route handler under `src/app/api/`.

**Why:** it is a transport, like the Drive transport — something that puts a
file in the inbox, not part of the app that reads recordings. It has to
stream a body of unknown size to disk, which a route handler would have to
fight the framework's request parsing to do. And it must not be reachable
through the app's public address, where Cloudflare Access and the browser
session live: it is a machine-to-machine door with a machine-to-machine
secret, and the app has no business holding that door.

**Alternative considered:** `src/app/api/vrp/route.ts`. Rejected — the
framework's body handling buffers, the receiver would be coupled to every
app build and deploy, and the app's public surface would grow by a door that
the owner never opens in a browser.

### 2. No third-party dependency: the multipart parser is written here

The receiver parses the multipart body itself, against the captured request.

**Why:** the format is known and captured, so the parser is small and
provable — the verifier replays the real 16.5 MB request through it and
checks the extracted audio's SHA-256. Adding `busboy` to a Next.js app's
dependency tree, for a program that is not part of that app, buys nothing.

**Two details the capture dictates:** the `boundary` parameter is not the last
one (`charset=utf-8; boundary=…`), so the parser has to scan the parameters
rather than assume; and the boundary marker is `0xKhTmLbOuNdArY`, which
contains characters a naive `\r\n--` split would mishandle if it were
treated as a regex.

### 3. The audio lands in the inbox as `<content id>__<title>.<ext>`

The receiver writes the file as `vrp-<first 16 hex of its SHA-256>__<title>.<ext>`.

**Why:** the inbox contract strips a leading id when it looks like a Drive
id, so the recording is listed under the title rather than under a hash —
`originalNameFromInboxName` returns everything after the first `__`, and the
title keeps any `__` of its own. The id is derived from the content, so the
same bytes pushed twice are the same inbox name: the second push overwrites
the first rather than adding a second copy.

**The trap this avoids:** a title that begins with a word of six or more
characters followed by `__` would otherwise be read as a Drive id, and the
recording would be listed under a truncated name.

### 4. The recording time travels in a table, not in the file's name or mtime

The receiver writes one row — `inbox_metadata(filename, recorded_at)` — before
the file is renamed into the inbox; the ingest reads it when it takes the
file in, and deletes it afterwards.

**Why:** the time is transport-specific (it comes from VRP's file name), so
it cannot live in the inbox name, which the ingest treats as opaque; and it
cannot live in the file's mtime, because the cleanup sweep reads an old mtime
as "abandoned" and would delete a recording that was made last week and
pushed today while its transcript is still pending.

**The row is written before the file appears.** The ingest can only see the
file after the row exists, so the date cannot be lost to a race. A row whose
file never arrives (the receiver died between the two) is purged by the
receiver after a day.

### 5. The endpoint is addressed directly at the host, over TLS

The upload hostname resolves to the host's address directly (a DNS-only
record), not through the Cloudflare proxy. nginx terminates TLS and proxies
to the receiver on loopback with `proxy_request_buffering off`, so the body
is streamed rather than spooled.

**Why:** the Free plan's 100 MB per-request cap would cut a long recording in
half, and the tunnel's Access gate would stop the phone at the door. A
direct record with a real certificate is the only shape that carries a long
recording in one request from a phone.

**Consequences, all of them deliberate:** a DNS record, a certificate, and
two inbound ports (443 for the endpoint, 80 for the ACME challenge and as a
plain-HTTP fallback if the recorder refuses an `https://` URL). nginx's
existing vhosts are left alone; the new vhost is the only one that answers
on 443.

**Alternative considered:** the Cloudflare tunnel. Rejected — the size cap
and the Access gate.

### 6. The secret is accepted from wherever the recorder preserves it

The receiver looks for the shared secret in, in order: a path segment, a
query parameter, an `Authorization: Bearer` header, an `x-otter-token`
header. The comparison is constant-time.

**Why:** what VRP preserves of a configured URL is not known from the
capture — the captured request was `POST /` because the URL it was given was
the bare host. Accepting the secret from several places means the owner's URL
works whichever of them survives, and the receiver's log records which one
matched (never the secret itself), so the first push settles the question
instead of a second round-trip with the owner.

**The secret is 32 random bytes in hex.** It is compared in constant time,
never logged, never returned in a response, and never written to the app.

### 7. The receiver runs as a second pm2 app

`ecosystem.config.js` gains an app entry for the receiver: the same shared
environment file, its own inbox path and port, its own logs.

**Why:** pm2 is how the app is already run, supervised and restarted. The
restart script starts everything in the ecosystem config, so the receiver
gets a fresh environment at the same time as the app — the failure that
motivated that script (a restart bringing the app back on a stale
environment) must not apply to the receiver, which needs its secret.

**The receiver fails closed.** With no secret in its environment it refuses
every request and says so in its log, rather than accepting anything.

### 8. De-duplication stays where it is

The receiver files the audio; the ingest decides whether these bytes have
been transcribed before, by SHA-256, exactly as it does for a Drive file. A
push of a recording that is already in the app is filed, recognised, and
removed without a second AssemblyAI job.

**Why:** one rule for one job. The receiver is not the place that knows what
has been transcribed.

### 9. A push answers in minutes, not in a quarter of an hour

The receiver asks the app to run the ingest as soon as it has filed a
recording, over loopback with the scheduler's secret, so the recording does
not wait for the next scheduled tick. And when the phone transport asks for
that run, it says so — `x-ingest-fresh` — and the route waits up to ninety
seconds for the transcript to be ready and completes it there and then, the
way the browser upload does.

**Why:** the owner's first push arrived, was filed, and then sat for
fifteen minutes. The app's ingest runs every five minutes, and the
reconcile pass will not look at a job that is less than ten minutes old —
two waits stacked on top of each other, both of them invisible to the
person waiting.

**The scheduled run does not wait.** It has no one waiting on it, and the
scheduled pass behaves exactly as it did: the fresh wait is opt-in, and
only the phone transport asks for it.

### 10. The endpoint is bounded

A single push is capped (512 MB by default, configurable), and the receiver
keeps a running total of the bytes accepted in the last hour and refuses
past a budget (2 GB/hour by default).

**Why:** the endpoint is on the public internet and every accepted recording
costs AssemblyAI time. A leaked secret should not be able to fill the
host's disk (4.2 GB free) or the owner's bill.

## Risks / Trade-offs

- **The recorder may not accept an `https://` URL**, or may not preserve the
  path → the secret is accepted from several carriers, and port 80 serves the
  same receiver in the clear as a fallback; the receiver's log says which
  carrier matched, so the first push answers the question.
- **The origin's address becomes visible** in DNS → the host is already an
  internet-facing host; what is new is two open ports, and only the upload
  vhost answers on 443.
- **A large push fills the host's disk** → the size cap, the hourly budget,
  and the fact that the audio is moved (not copied) into `UPLOAD_DIR`.
- **The recording time is wrong if the owner renames the recording in VRP**
  → the fallback is the arrival time, which is what every other transport
  has today.
- **Two processes share one SQLite file** → WAL mode, a busy timeout, and
  writes that are a single row.
- **A second pm2 app changes the restart script's world** → the script's
  checks still target the app; the receiver's own environment freshness is
  checked by the receiver refusing to work without a secret.

## Migration Plan

1. Merge the change; deploy the app (`git pull`, `npm run build`, then
   `scripts/restart-with-fresh-env.sh`).
2. Put `VRP_UPLOAD_TOKEN` in `/home/services/.env.production` on the host and
   mirror it into Doppler.
3. Create the DNS record for the upload hostname, pointing at the host, not
   proxied.
4. Install the nginx vhost; open 443 (and 80) in `ufw`; obtain the
   certificate with certbot's webroot method; reload nginx.
5. Add the receiver to `ecosystem.config.js`; start it; read its log.
6. Replay the captured VRP request at the endpoint from the development box
   and check that the recording is filed, transcribed and emailed.
7. Give the owner the URL to point VRP at, and watch the first push.

**Rollback:** stop the receiver, close the ports, remove the DNS record. The
app is untouched: the new table is additive and the ingest falls back to
today's behaviour when it is empty.

## Open Questions

- Whether VRP preserves the path, the query or neither — answered by the
  first push, and the receiver is built to work either way.
- Whether VRP accepts an `https://` URL in its export setting — answered by
  the first push; plain HTTP on port 80 is the fallback.
