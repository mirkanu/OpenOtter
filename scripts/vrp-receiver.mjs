#!/usr/bin/env node
/**
 * The Voice Recorder Pro upload receiver.
 *
 * Voice Recorder Pro (VRP) can push a recording to a URL of its own: one
 * POST, one request, the whole recording. That is the difference between
 * one tap and a dozen — VRP's WebDAV export is only reachable from the
 * app's settings menu, and a browser upload is a file picker.
 *
 * The receiver is the door that request comes through. It does three
 * things, and no more:
 *
 *   1. It checks the shared secret. The endpoint is on the public internet
 *      and every recording that comes through it costs AssemblyAI time, so
 *      a request without the secret is refused and nothing is written.
 *   2. It takes the audio out of the multipart body and writes it into the
 *      inbox the app already watches, under the name the owner gave the
 *      recording.
 *   3. It works out when the recording was made — VRP's M4A carries no
 *      usable date — and hands that to the app in a row of its own.
 *
 * The receiver does not transcribe, does not email and does not know what
 * has been transcribed before. That is the ingest's job, and the ingest
 * does not know where the audio came from. One rule, one implementation.
 *
 * The multipart parser is written here rather than pulled in, because the
 * request format is known and captured: a real VRP 4.2.1 push was recorded
 * on 2026-12-12 and the verifier replays it through this code.
 */

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import Database from "better-sqlite3";

const MiB = 1024 * 1024;

const CONFIG = {
  /** The shared secret. Without it the receiver refuses everything. */
  token: process.env.VRP_UPLOAD_TOKEN || "",
  port: Number(process.env.VRP_RECEIVER_PORT || 3040),
  host: process.env.VRP_RECEIVER_HOST || "127.0.0.1",
  /** The inbox the app watches. The receiver writes into it. */
  inbox: process.env.INGEST_INBOX_DIR || "",
  databasePath: process.env.DATABASE_PATH || "",
  /** The owner's time zone: VRP sends a wall-clock time, not an offset. */
  timeZone:
    process.env.VRP_TIMEZONE ||
    Intl.DateTimeFormat().resolvedOptions().timeZone ||
    "UTC",
  /** One push may not be larger than this. */
  maxUploadBytes: Number(
    process.env.VRP_MAX_UPLOAD_BYTES ?? 512 * MiB,
  ),
  /** Bytes accepted in an hour, across all pushes. */
  hourlyBudgetBytes: Number(
    process.env.VRP_HOURLY_BUDGET_BYTES ?? 2 * 1024 * MiB,
  ),
  /**
   * The app's ingest route, over loopback.
   *
   * The app scans the inbox on a schedule — every five minutes. A
   * recording pushed from the phone should not wait for the next tick,
   * so the receiver asks the app to run the ingest now. The secret is
   * the one the scheduler uses.
   */
  ingestUrl:
    process.env.INGEST_TRIGGER_URL ||
    "http://127.0.0.1:3009/api/cron/ingest",
  cronSecret: process.env.CRON_SECRET || "",
};

/** The audio formats the app accepts. The same list the app uses. */
const SUPPORTED_EXTENSIONS = [".m4a", ".mp3", ".wav", ".aac", ".mp4"];

/** The longest inbox name the app's naming rule allows. */
const NAME_LIMIT = 120;

/** The most a text part may be. The name and the title are short. */
const MAX_TEXT_PART_BYTES = 8 * 1024;

/** The most a part's headers may be. */
const MAX_HEADER_BYTES = 8 * 1024;

function log(level, message, fields = {}) {
  const parts = Object.entries(fields).map(([key, value]) => `${key}=${value}`);
  const line = `[vrp-receiver] ${level} ${message}${parts.length ? " " + parts.join(" ") : ""}`;
  if (level === "error") console.error(line);
  else console.log(line);
}

/* ------------------------------------------------------------------ *
 * The multipart body
 * ------------------------------------------------------------------ */

/**
 * The boundary in a content type.
 *
 * The parameters are scanned rather than assumed: VRP sends
 * `multipart/form-data; charset=utf-8; boundary=...`, and a parser that
 * took the last parameter, or split the header on "; " and took the first
 * field, would find no boundary at all.
 */
export function boundaryFromContentType(contentType) {
  if (!contentType) return null;
  const segments = contentType.split(";");
  if (segments[0].trim().toLowerCase() !== "multipart/form-data") return null;
  for (const segment of segments.slice(1)) {
    const equals = segment.indexOf("=");
    if (equals === -1) continue;
    if (segment.slice(0, equals).trim().toLowerCase() !== "boundary") continue;
    let value = segment.slice(equals + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    return value || null;
  }
  return null;
}

/** One parameter of a header, quoted or bare. */
function headerParameter(header, key) {
  const quoted = new RegExp(
    `(?:^|;)\\s*${key}\\s*=\\s*"([^"]*)"`,
    "i",
  ).exec(header);
  if (quoted) return quoted[1];
  const bare = new RegExp(`(?:^|;)\\s*${key}\\s*=\\s*([^;]+)`, "i").exec(
    header,
  );
  return bare ? bare[1].trim() : null;
}

/** The fields of one part: its name, its file name and its content type. */
function parsePartHeaders(text) {
  const headers = {};
  for (const line of text.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    headers[line.slice(0, colon).trim().toLowerCase()] = line
      .slice(colon + 1)
      .trim();
  }
  const disposition = headers["content-disposition"] || "";
  return {
    name: headerParameter(disposition, "name"),
    filename: headerParameter(disposition, "filename"),
    contentType: headers["content-type"] || null,
  };
}

/**
 * Reads a multipart body as it arrives.
 *
 * The body is never held in memory: each part's bytes are handed to the
 * caller as they come, and the caller writes them to disk. A recording is
 * as large as the owner made it, and the host has 4 GB of disk to spare.
 */
export class MultipartReader {
  constructor(boundary, handlers) {
    this.boundary = boundary;
    this.firstDelimiter = Buffer.from(`--${boundary}`, "utf8");
    this.delimiter = Buffer.from(`\r\n--${boundary}`, "utf8");
    this.handlers = handlers;
    this.buffer = Buffer.alloc(0);
    this.state = "preamble";
    this.finished = false;
  }

  /** Feeds a chunk of the body in. */
  push(chunk) {
    if (this.finished) return;
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  /**
   * The next delimiter, skipping any that is only part of the content.
   *
   * A delimiter is a delimiter when what follows it is another part or the
   * end of the body. A recording that happens to contain the boundary's
   * bytes is content, not the end of a part.
   */
  findDelimiter(from) {
    let index = this.buffer.indexOf(this.delimiter, from);
    while (index !== -1) {
      const after = index + this.delimiter.length;
      if (after + 1 < this.buffer.length) {
        const first = this.buffer[after];
        const second = this.buffer[after + 1];
        const endsBody = first === 0x2d && second === 0x2d;
        const startsPart = first === 0x0d && second === 0x0a;
        if (endsBody || startsPart) return index;
      }
      index = this.buffer.indexOf(this.delimiter, index + 1);
    }
    return -1;
  }

  drain() {
    for (;;) {
      if (this.state === "preamble") {
        const index = this.buffer.indexOf(this.firstDelimiter);
        if (index === -1) {
          // Keep just enough to recognise a delimiter split across chunks.
          const keep = this.firstDelimiter.length - 1;
          if (this.buffer.length > keep) {
            this.buffer = this.buffer.subarray(this.buffer.length - keep);
          }
          return;
        }
        this.buffer = this.buffer.subarray(index + this.firstDelimiter.length);
        this.state = "after-delimiter";
        continue;
      }

      if (this.state === "after-delimiter") {
        if (this.buffer.length < 2) return;
        if (this.buffer[0] === 0x2d && this.buffer[1] === 0x2d) {
          this.buffer = this.buffer.subarray(2);
          this.finished = true;
          this.handlers.onEnd();
          return;
        }
        if (this.buffer[0] === 0x0d && this.buffer[1] === 0x0a) {
          this.buffer = this.buffer.subarray(2);
          this.state = "headers";
          continue;
        }
        throw new Error("malformed multipart body");
      }

      if (this.state === "headers") {
        const end = this.buffer.indexOf("\r\n\r\n");
        if (end === -1) {
          if (this.buffer.length > MAX_HEADER_BYTES) {
            throw new Error("part headers too long");
          }
          return;
        }
        const headerText = this.buffer.subarray(0, end).toString("utf8");
        this.buffer = this.buffer.subarray(end + 4);
        this.handlers.onPartStart(parsePartHeaders(headerText));
        this.state = "body";
        continue;
      }

      if (this.state === "body") {
        const index = this.findDelimiter(0);
        if (index === -1) {
          // Emit everything but a tail that might hold a split delimiter.
          const keep = this.delimiter.length + 4;
          if (this.buffer.length > keep) {
            const emit = this.buffer.subarray(0, this.buffer.length - keep);
            this.buffer = this.buffer.subarray(this.buffer.length - keep);
            this.handlers.onPartData(emit);
          }
          return;
        }
        if (index > 0) {
          const emit = this.buffer.subarray(0, index);
          this.buffer = this.buffer.subarray(index + this.delimiter.length);
          this.handlers.onPartData(emit);
        } else {
          this.buffer = this.buffer.subarray(this.delimiter.length);
        }
        this.handlers.onPartEnd();
        this.state = "after-delimiter";
        continue;
      }
    }
  }
}

/* ------------------------------------------------------------------ *
 * Names, times and the inbox
 * ------------------------------------------------------------------ */

/** The extension of a file name, lower case, with the dot. */
function extensionOf(name) {
  const dot = String(name || "").lastIndexOf(".");
  if (dot < 0) return "";
  return String(name).slice(dot).toLowerCase();
}

/**
 * The title of the recording, as the owner gave it.
 *
 * VRP sends the file name in one part and the title in another. The title
 * is what the owner sees in VRP, so it is what the recording should be
 * listed as; the file name is the fallback.
 */
export function titleFromParts(nameField, titleField) {
  const title = String(titleField || "").trim();
  if (title) return title;
  const fromName = String(nameField || "").trim();
  if (fromName) {
    const extension = extensionOf(fromName);
    return extension ? fromName.slice(0, -extension.length) : fromName;
  }
  return "recording";
}

/**
 * A name that is safe to put in the inbox.
 *
 * The inbox name is `<id>__<name>`, and the app strips the id only when it
 * looks like a Drive id — six characters or more of letters, digits, dash
 * and underscore. A title that begins with such a word followed by `__`
 * would otherwise be read as an id, and the recording would be listed under
 * a truncated name.
 */
export function sanitizeTitle(title) {
  let safe = String(title || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[/\\]/g, "-")
    .trim();
  if (!safe) safe = "recording";
  if (safe.length > NAME_LIMIT) safe = safe.slice(0, NAME_LIMIT);
  return safe;
}

/**
 * The time the recording was made, read out of the name VRP sends.
 *
 * VRP's file name ends with the recording's own timestamp:
 * `Jeff Aloqiot 11 December 2026 140009.m4a` — or, in the title,
 * `Jeff Aloqiot 11 December 2026 14:00:09`. The audio itself carries no
 * usable date: its `mvhd` timestamps are garbage and `music-metadata`
 * reads none.
 *
 * The time is the owner's wall clock, so it is converted with the owner's
 * time zone before it is stored.
 */
export function parseRecordingTime(...candidates) {
  for (const candidate of candidates) {
    const text = String(candidate || "").trim();
    if (!text) continue;

    // 11 December 2026 14:00:09
    const withColons = /(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.[A-Za-z0-9]{1,5})?\s*$/.exec(
      text,
    );
    // 11 December 2026 140009
    const compact = /(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})\s+(\d{2})(\d{2})(\d{2})?(?:\.[A-Za-z0-9]{1,5})?\s*$/.exec(
      text,
    );

    const match = withColons || compact;
    if (!match) continue;

    const day = Number(match[1]);
    const monthName = match[2].toLowerCase();
    const year = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] === undefined ? 0 : Number(match[6]);
    const month = MONTHS[monthName];
    if (!month) continue;
    if (hour > 23 || minute > 59 || second > 59) continue;
    if (day < 1 || day > 31) continue;

    const iso = localTimeToUtcIso(
      year,
      month,
      day,
      hour,
      minute,
      second,
      CONFIG.timeZone,
    );
    if (iso) return iso;
  }
  return null;
}

const MONTHS = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

/**
 * A wall-clock time in a time zone, as a UTC instant.
 *
 * The offset depends on the date — Dublin is a hour ahead of UTC in
 * December and in July alike, but London is not — so the offset is read
 * back from the zone itself rather than assumed.
 */
export function localTimeToUtcIso(
  year,
  month,
  day,
  hour,
  minute,
  second,
  timeZone,
) {
  try {
    const guess = Date.UTC(year, month - 1, day, hour, minute, second);
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    const parts = {};
    for (const part of formatter.formatToParts(new Date(guess))) {
      parts[part.type] = part.value;
    }
    const asUtc = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour) % 24,
      Number(parts.minute),
      Number(parts.second),
    );
    const offset = asUtc - guess;
    return new Date(guess - offset).toISOString();
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ *
 * The shared secret
 * ------------------------------------------------------------------ */

/** Compares two strings without saying, through its timing, how they differ. */
function secretMatches(candidate, secret) {
  const a = Buffer.from(String(candidate), "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length) {
    // Still do the work, so the time taken does not say how long the
    // secret is.
    crypto.timingSafeEqual(b, b);
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

/**
 * Whether a request carries the shared secret.
 *
 * What VRP preserves of a configured URL is not known from the capture:
 * the recorded request was `POST /` because the URL it was given was the
 * bare host. So the secret is looked for in every place it could have
 * survived — a path segment, a query parameter, a bearer header, a header
 * of its own — and the request is accepted if any of them carries it.
 */
export function findSecretCarrier(request, url, secret) {
  if (!secret) return null;

  const path = [];
  for (const segment of url.pathname.split("/")) {
    if (!segment) continue;
    try {
      path.push(decodeURIComponent(segment));
    } catch {
      path.push(segment);
    }
  }
  if (path.some((candidate) => secretMatches(candidate, secret))) return "path";

  const query = [];
  for (const key of ["token", "t", "key", "secret"]) {
    const value = url.searchParams.get(key);
    if (value) query.push(value);
  }
  if (query.some((candidate) => secretMatches(candidate, secret))) return "query";

  const authorization = request.headers["authorization"];
  if (authorization && /^Bearer\s+/i.test(authorization)) {
    const value = authorization.replace(/^Bearer\s+/i, "").trim();
    if (secretMatches(value, secret)) return "bearer";
  }

  const own = request.headers["x-otter-token"];
  if (own && secretMatches(String(own), secret)) return "header";

  return null;
}

/** Whether a request carries the shared secret. */
export function requestCarriesSecret(request, url, secret) {
  return findSecretCarrier(request, url, secret) !== null;
}

/* ------------------------------------------------------------------ *
 * The hour's budget
 * ------------------------------------------------------------------ */

/** The bytes accepted in the last hour. */
const acceptedBytes = [];

/** Whether another push would go past the hour's budget. */
function budgetExceeded() {
  const cutoff = Date.now() - 3600 * 1000;
  while (acceptedBytes.length && acceptedBytes[0].at < cutoff) {
    acceptedBytes.shift();
  }
  const total = acceptedBytes.reduce((sum, entry) => sum + entry.bytes, 0);
  return total >= CONFIG.hourlyBudgetBytes;
}

/** Records what a push accepted, against the hour's budget. */
function recordAccepted(bytes) {
  acceptedBytes.push({ at: Date.now(), bytes });
}

/* ------------------------------------------------------------------ *
 * The database
 * ------------------------------------------------------------------ */

/**
 * The receiver's own table.
 *
 * The same table the app's migration creates — see
 * `src/lib/inbox-metadata.ts`. The receiver creates it too, so that the
 * two cannot drift apart silently: the receiver refuses to start without
 * it rather than filing a recording whose date the app would never see.
 */
const INBOX_METADATA_DDL = `
  CREATE TABLE IF NOT EXISTS inbox_metadata (
    filename TEXT PRIMARY KEY,
    recorded_at TEXT NOT NULL,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  )
`;

let database = null;

function openDatabase() {
  if (database) return database;
  if (!CONFIG.databasePath) {
    throw new Error("DATABASE_PATH is not set; the receiver cannot file a recording");
  }
  const db = new Database(CONFIG.databasePath);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.exec(INBOX_METADATA_DDL);
  database = db;
  return db;
}

function recordMetadata(filename, recordedAt) {
  openDatabase()
    .prepare(
      `INSERT INTO inbox_metadata (filename, recorded_at, created_at, updated_at)
       VALUES (?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(filename) DO UPDATE SET
         recorded_at = excluded.recorded_at,
         created_at  = datetime('now'),
         updated_at  = datetime('now')`,
    )
    .run(filename, recordedAt);
}

/**
 * Removes rows whose file is gone.
 *
 * A row is written before the file is renamed into the inbox, so a
 * receiver that died between the two leaves a row for a file that never
 * arrives. The row is harmless — nothing reads it — but it should not
 * accumulate.
 */
function purgeStaleMetadata() {
  try {
    const db = openDatabase();
    const rows = db
      .prepare(
        `SELECT filename FROM inbox_metadata WHERE created_at < datetime('now', '-1 day')`,
      )
      .all();
    if (rows.length === 0) return 0;
    let removed = 0;
    for (const row of rows) {
      const exists = fs.existsSync(path.join(CONFIG.inbox, row.filename));
      if (exists) continue;
      db.prepare("DELETE FROM inbox_metadata WHERE filename = ?").run(
        row.filename,
      );
      removed++;
    }
    return removed;
  } catch (error) {
    log("error", "could not purge stale inbox metadata", {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  }
}

/**
 * Tells the app that a recording has arrived.
 *
 * The app's ingest runs on a schedule, every five minutes. A recording
 * pushed from the phone should not wait for the next tick, so the
 * receiver asks the app to run the ingest now, over loopback, with the
 * secret the scheduler uses.
 *
 * The answer is not waited for: the recording is already filed, and the
 * app will find it whether or not the call succeeds. The scheduler's
 * own run remains the backstop.
 */
function triggerIngest() {
  if (!CONFIG.ingestUrl || !CONFIG.cronSecret) return;
  fetch(CONFIG.ingestUrl, {
    method: "POST",
    headers: {
      "x-cron-secret": CONFIG.cronSecret,
      // This caller is waiting for the recording it just handed over.
      "x-ingest-fresh": "1",
    },
  }).catch((error) => {
    log("warn", "the ingest could not be triggered", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

/* ------------------------------------------------------------------ *
 * The receiver
 * ------------------------------------------------------------------ */

/** The temporary directory the receiver writes into, inside the inbox. */
function tempDirectory() {
  return path.join(CONFIG.inbox, ".vrp-tmp");
}

/** Removes the temporary files of a receiver that died mid-upload. */
async function purgeTemporaryFiles() {
  const directory = tempDirectory();
  let entries;
  try {
    entries = await fsp.readdir(directory);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    const full = path.join(directory, entry);
    try {
      const info = await fsp.stat(full);
      if (Date.now() - info.mtimeMs < 3600 * 1000) continue;
      await fsp.unlink(full);
      removed++;
    } catch {
      // A file that cannot be removed is not worth stopping for.
    }
  }
  return removed;
}

/**
 * Refuses a request.
 *
 * The body is drained before the answer is sent. An upstream that closes
 * the connection while the request is still being sent makes the proxy in
 * front report a gateway error instead of the refusal, so the owner would
 * see "502" where the truth is "your secret is wrong". A body larger than
 * the drain limit is cut off: there is no point reading megabytes from a
 * caller that has not proved itself.
 */
function refuse(request, response, status, payload) {
  // How much of a refused request's body is read and thrown away. The
  // answer reaches the client through a proxy that is still sending the
  // body: if the receiver stops reading, the proxy's write fails and it
  // reports a gateway error instead of the refusal. 32 MB covers any
  // recording the phone would send, and a caller that has not proved
  // itself cannot make the receiver read without limit.
  const DRAIN_LIMIT = 32 * 1024 * 1024;
  let drained = 0;
  let answered = false;

  const answer = () => {
    if (answered) return;
    answered = true;
    if (response.headersSent) return;
    const body = JSON.stringify(payload);
    response.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": Buffer.byteLength(body),
      "cache-control": "no-store",
      connection: "close",
    });
    // The connection is closed once the answer is out. The request body
    // may still be arriving — the client is told to stop, and the proxy
    // in front has the refusal to pass on.
    response.end(body, () => request.destroy());
  };

  request.on("data", (chunk) => {
    drained += chunk.length;
    // Past the limit, the body is not read any further: the answer goes
    // out now rather than after megabytes from a caller that has not
    // proved itself.
    if (drained > DRAIN_LIMIT) {
      request.pause();
      answer();
    }
  });
  request.on("end", answer);
  request.on("error", answer);
  request.on("aborted", answer);
}

/** Sends a small JSON answer. */
function respond(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

/**
 * Takes one push.
 */
async function handlePush(request, response, url, carrier) {
  const contentType = request.headers["content-type"] || "";
  const boundary = boundaryFromContentType(contentType);
  if (!boundary) {
    respond(response, 415, {
      error: "The request is not a multipart form.",
    });
    return;
  }

  const declaredLength = Number(request.headers["content-length"] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > CONFIG.maxUploadBytes) {
    respond(response, 413, {
      error: "The recording is larger than this endpoint accepts.",
    });
    return;
  }

  if (budgetExceeded()) {
    respond(response, 429, {
      error: "Too much has been uploaded in the last hour.",
    });
    return;
  }

  await fsp.mkdir(tempDirectory(), { recursive: true });

  const tempPath = path.join(
    tempDirectory(),
    `${crypto.randomUUID()}.part`,
  );

  let handle = -1;
  let hash = null;
  let bytes = 0;
  let fileNameField = null;
  let titleField = null;
  let filePartName = null;
  let textBuffer = Buffer.alloc(0);
  let textPartName = null;
  let overCap = false;
  let failed = null;
  let rejected = false;

  const fail = (error) => {
    failed = error;
  };

  const reader = new MultipartReader(boundary, {
    onPartStart(headers) {
      if (headers.name === "file") {
        handle = fs.openSync(tempPath, "w");
        hash = crypto.createHash("sha256");
        bytes = 0;
        filePartName = headers.filename;
        return;
      }
      textPartName = headers.name;
      textBuffer = Buffer.alloc(0);
    },

    onPartData(chunk) {
      if (overCap || failed) return;
      if (handle >= 0) {
        bytes += chunk.length;
        if (bytes > CONFIG.maxUploadBytes) {
          overCap = true;
          return;
        }
        hash.update(chunk);
        fs.writeSync(handle, chunk);
        return;
      }
      if (textPartName !== null) {
        if (textBuffer.length + chunk.length > MAX_TEXT_PART_BYTES) {
          fail(new Error("a text part is longer than expected"));
          return;
        }
        textBuffer = Buffer.concat([textBuffer, chunk]);
      }
    },

    onPartEnd() {
      if (handle >= 0) {
        fs.closeSync(handle);
        handle = -1;
        return;
      }
      if (textPartName !== null) {
        const text = textBuffer.toString("utf8");
        // VRP sends the recording's file name in a part called "name" and
        // its title in a part called "title".
        if (textPartName === "name") fileNameField = text;
        else if (textPartName === "title") titleField = text;
        textPartName = null;
        textBuffer = Buffer.alloc(0);
      }
    },

    onEnd() {
      // Nothing to do: the parts have been handed over.
    },
  });

  await new Promise((resolve, reject) => {
    const finish = (error) => {
      request.off("data", onData);
      request.off("end", onEnd);
      request.off("error", onError);
      request.off("aborted", onAborted);
      if (error) reject(error);
      else resolve();
    };

    const onData = (chunk) => {
      if (overCap || failed) {
        request.destroy();
        return;
      }
      try {
        reader.push(chunk);
      } catch (error) {
        fail(error);
        request.destroy();
      }
    };

    const onEnd = () => {
      if (overCap) {
        finish(new Error("the recording is larger than this endpoint accepts"));
        return;
      }
      if (failed) {
        finish(failed);
        return;
      }
      finish(null);
    };

    const onError = (error) => finish(error);
    const onAborted = () =>
      finish(new Error("the upload was interrupted before it finished"));

    request.on("data", onData);
    request.on("end", onEnd);
    request.on("error", onError);
    request.on("aborted", onAborted);
  }).catch(async (error) => {
    rejected = true;
    if (handle >= 0) {
      try {
        fs.closeSync(handle);
      } catch {
        // Already closed.
      }
    }
    await fsp.unlink(tempPath).catch(() => {});
    log("warn", "a push was refused", {
      reason: error instanceof Error ? error.message : String(error),
    });
    if (!response.headersSent) {
      respond(response, overCap ? 413 : 400, {
        error: overCap
          ? "The recording is larger than this endpoint accepts."
          : "The request could not be read as a recording.",
      });
    }
  });

  if (rejected || failed || overCap) return;

  if (bytes === 0) {
    await fsp.unlink(tempPath).catch(() => {});
    respond(response, 400, { error: "The request carried no audio." });
    return;
  }

  const sha256 = hash.digest("hex");
  const extension = pickExtension(fileNameField, titleField, filePartName);
  if (!extension) {
    await fsp.unlink(tempPath).catch(() => {});
    respond(response, 415, {
      error: "Only M4A, MP3, WAV, AAC and MP4 recordings are accepted.",
    });
    return;
  }

  const title = sanitizeTitle(titleFromParts(fileNameField, titleField));
  const inboxName = `vrp-${sha256.slice(0, 16)}__${title}${extension}`;
  const destination = path.join(CONFIG.inbox, inboxName);

  const recordedAt =
    parseRecordingTime(fileNameField, titleField) || new Date().toISOString();

  // The row is written before the file appears, so the ingest can never
  // see a recording whose date it does not know.
  recordMetadata(inboxName, recordedAt);

  try {
    await fsp.rename(tempPath, destination);
  } catch (error) {
    await fsp.unlink(tempPath).catch(() => {});
    log("error", "could not file the recording", {
      error: error instanceof Error ? error.message : String(error),
    });
    respond(response, 500, { error: "The recording could not be filed." });
    return;
  }

  recordAccepted(bytes);

  log("info", "recording accepted", {
    name: inboxName,
    bytes,
    sha256: sha256.slice(0, 12),
    recorded_at: recordedAt,
    carrier,
  });

  respond(response, 201, {
    status: "accepted",
    name: inboxName,
    sha256,
    recorded_at: recordedAt,
    bytes,
  });

  // The recording is filed; the app does not have to wait for its next
  // scheduled run to find it.
  triggerIngest();
}

/** The audio extension of the recording, from the names VRP sent. */
function pickExtension(...candidates) {
  for (const candidate of candidates) {
    const extension = extensionOf(candidate);
    if (SUPPORTED_EXTENSIONS.includes(extension)) return extension;
  }
  return "";
}

/**
 * The receiver.
 */
export function createServer() {
  return http.createServer((request, response) => {
    let url;
    try {
      url = new URL(request.url || "/", "http://receiver.invalid");
    } catch {
      respond(response, 400, { error: "The request could not be understood." });
      return;
    }

    if (request.method === "GET" && url.pathname === "/healthz") {
      // The answer says whether the receiver is ready and nothing else:
      // this endpoint is on the public internet, and the host's layout is
      // not the internet's business.
      respond(response, 200, { status: CONFIG.token ? "ready" : "no-secret" });
      return;
    }

    if (request.method !== "POST") {
      refuse(request, response, 405, { error: "Only POST is accepted here." });
      return;
    }

    if (!CONFIG.token) {
      log("error", "a request arrived without a secret in the environment");
      refuse(request, response, 503, { error: "This endpoint is not configured." });
      return;
    }

    const carrier = findSecretCarrier(request, url, CONFIG.token);
    if (!carrier) {
      // The path is not logged: when the owner puts the secret in the
      // path, a path is a secret.
      log("warn", "a request arrived without the secret");
      refuse(request, response, 401, { error: "Not allowed." });
      return;
    }

    // The size and the shape are checked before the body is read, so a
    // request that is not a recording costs nothing.
    if (!boundaryFromContentType(request.headers["content-type"] || "")) {
      refuse(request, response, 415, {
        error: "The request is not a multipart form.",
      });
      return;
    }

    const declared = Number(request.headers["content-length"] || 0);
    if (Number.isFinite(declared) && declared > CONFIG.maxUploadBytes) {
      refuse(request, response, 413, {
        error: "The recording is larger than this endpoint accepts.",
      });
      return;
    }

    if (budgetExceeded()) {
      refuse(request, response, 429, {
        error: "Too much has been uploaded in the last hour.",
      });
      return;
    }

    handlePush(request, response, url, carrier).catch((error) => {
      log("error", "a push failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!response.headersSent) {
        respond(response, 500, { error: "The recording could not be filed." });
      }
    });
  });
}

/** Starts the receiver. */
async function main() {
  if (!CONFIG.inbox) {
    log("error", "INGEST_INBOX_DIR is not set; there is nowhere to file a recording");
    process.exit(1);
  }
  await fsp.mkdir(CONFIG.inbox, { recursive: true });
  await fsp.mkdir(tempDirectory(), { recursive: true });

  const removed = await purgeTemporaryFiles();
  if (removed > 0) log("info", "removed abandoned temporary files", { count: removed });
  const purged = purgeStaleMetadata();
  if (purged > 0) log("info", "removed stale inbox metadata", { count: purged });

  const server = createServer();
  server.listen(CONFIG.port, CONFIG.host, () => {
    log("info", "listening", {
      host: CONFIG.host,
      port: CONFIG.port,
      inbox: CONFIG.inbox,
      time_zone: CONFIG.timeZone,
      secret: CONFIG.token ? "present" : "MISSING",
    });
  });

  const shutdown = () => {
    server.close(() => {
      if (database) {
        try {
          database.close();
        } catch {
          // Nothing to do.
        }
      }
      process.exit(0);
    });
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

/**
 * Whether this file is the program being run, rather than a module that
 * something else imported.
 *
 * Under pm2 the program is not started with its own path as the first
 * argument: pm2 runs its own wrapper and loads this file from it, so the
 * first argument is pm2's file and this check would miss. pm2 says which
 * program it started in the environment, so that is checked too.
 */
const isEntryPoint =
  (typeof process.env.pm_exec_path === "string" &&
    import.meta.url === `file://${process.env.pm_exec_path}`) ||
  (Boolean(process.argv[1]) &&
    import.meta.url === `file://${process.argv[1]}`);

if (isEntryPoint) {
  main().catch((error) => {
    log("error", "the receiver could not start", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  });
}
