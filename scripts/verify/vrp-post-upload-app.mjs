#!/usr/bin/env node
/**
 * The app-level checks for the vrp-post-upload change.
 *
 * The receiver files a recording in the inbox, exactly as it does in
 * production, and the app's own ingest route takes it from there. The
 * checks are that the recording is listed under the name the owner gave
 * it, that it keeps the time it was made — the time the receiver read out
 * of the file name the recorder sent, because the audio carries no usable
 * date of its own — and that a recording that arrives twice is transcribed
 * once.
 *
 * No AssemblyAI time is bought: the stub in fetch-stub.mjs answers the
 * AssemblyAI endpoints, so the app's real code paths run unchanged.
 *
 * Required env: BASE_URL, DATABASE_PATH, INGEST_INBOX_DIR, UPLOAD_DIR,
 * CRON_SECRET, VERIFY_WORKDIR.
 */

import { spawn } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:3124";
const DB_PATH = process.env.DATABASE_PATH ?? "";
const STUB_LOG = process.env.OPENOTTER_STUB_LOG ?? "";
const CRON_SECRET = process.env.CRON_SECRET ?? "verify-cron-secret";
const WORK = process.env.VERIFY_WORKDIR ?? "";
const INBOX = process.env.INGEST_INBOX_DIR ?? join(WORK, "inbox");
const UPLOADS = process.env.UPLOAD_DIR ?? join(WORK, "uploads");
const RECEIVER = process.env.VERIFY_RECEIVER ?? "scripts/vrp-receiver.mjs";
const TOKEN = process.env.VERIFY_TOKEN ?? "verify-vrp-secret-0123456789";
const RECEIVER_PORT = Number(process.env.VERIFY_RECEIVER_PORT ?? 3141);

const failures = [];
let passed = 0;

function expect(label, cond, detail = "") {
  if (cond) {
    passed++;
    console.log(`  PASS  ${label}${detail ? "  - " + detail : ""}`);
  } else {
    failures.push(`${label}${detail ? "  - " + detail : ""}`);
    console.log(`  FAIL  ${label}${detail ? "  - " + detail : ""}`);
  }
}

/** The stubbed upstream calls the log has captured. */
function readCalls() {
  if (!STUB_LOG || !existsSync(STUB_LOG)) return [];
  return readFileSync(STUB_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function submitCalls() {
  return readCalls().filter((entry) => entry.kind === "assemblyai-submit");
}

function emails() {
  return readCalls().filter((entry) => entry.kind === "email");
}

/** A push in VRP's shape. */
function buildBody({
  boundary = "0xKhTmLbOuNdArY",
  name = "Jeff Aloqiot 11 December 2026 140009.m4a",
  title = "Jeff Aloqiot 11 December 2026 14:00:09",
  file = Buffer.from("verify-recording-bytes"),
} = {}) {
  const chunks = [];
  const push = (text) => chunks.push(Buffer.from(text, "utf8"));
  push(`--${boundary}\r\n`);
  push('Content-Disposition: form-data; name="name"\r\n\r\n');
  push(`${name}\r\n`);
  push(`--${boundary}\r\n`);
  push('Content-Disposition: form-data; name="title"\r\n\r\n');
  push(`${title}\r\n`);
  push(`--${boundary}\r\n`);
  push(`Content-Disposition: form-data; name="file"; filename="${name}"\r\n`);
  push("Content-Type: audio/x-m4a\r\n\r\n");
  chunks.push(file);
  push("\r\n");
  push(`--${boundary}--\r\n`);
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; charset=utf-8; boundary=${boundary}`,
  };
}

async function main() {
  console.log(`vrp-post-upload (app): base URL ${BASE_URL}, db ${DB_PATH}`);

  const db = new Database(DB_PATH, { fileMustExist: true });

  // ---- The table exists ----
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => row.name);
  expect("the inbox_metadata table exists", tables.includes("inbox_metadata"));

  // ---- The route refuses an unauthenticated caller ----
  const unauth = await fetch(`${BASE_URL}/api/cron/ingest`, { method: "POST" });
  expect(
    "an unauthenticated ingest call is refused",
    unauth.status === 403,
    `status=${unauth.status}`,
  );

  // ---- The AssemblyAI credential, so the app can call AssemblyAI ----
  // The stub answers the call, so no AssemblyAI time is bought.
  const cred = await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      name: "assemblyai_api_key",
      value: "verify-assemblyai-key-0123456789",
    }),
  });
  expect(
    "storing the AssemblyAI key succeeds",
    cred.status === 200,
    `status=${cred.status}`,
  );

  // ---- The receiver files a recording ----
  const receiver = spawn("node", [RECEIVER], {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      VRP_UPLOAD_TOKEN: TOKEN,
      VRP_RECEIVER_PORT: String(RECEIVER_PORT),
      VRP_RECEIVER_HOST: "127.0.0.1",
      INGEST_INBOX_DIR: INBOX,
      DATABASE_PATH: DB_PATH,
      VRP_TIMEZONE: "Europe/Dublin",
    },
  });
  const receiverLog = [];
  receiver.stdout.on("data", (chunk) => receiverLog.push(chunk.toString()));
  receiver.stderr.on("data", (chunk) => receiverLog.push(chunk.toString()));

  try {
    let base = `http://127.0.0.1:${RECEIVER_PORT}`;
    let up = false;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        await fetch(`${base}/healthz`);
        up = true;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    expect("the receiver started", up);

    const { body, contentType } = buildBody();
    const pushed = await fetch(`${base}/${TOKEN}/`, {
      method: "POST",
      headers: {
        "content-type": contentType,
        "content-length": String(body.length),
      },
      body,
    });
    expect("the push is accepted", pushed.status === 201, `status=${pushed.status}`);

    const filed = readdirSync(INBOX).filter((name) => !name.startsWith("."));
    expect(
      "the recording is in the inbox",
      filed.length === 1,
      filed.join(", "),
    );

    const row = db
      .prepare("SELECT filename, recorded_at FROM inbox_metadata")
      .all();
    expect(
      "the receiver left the recording time beside the file",
      row.length === 1 && row[0].recorded_at === "2026-12-11T14:00:09.000Z",
      JSON.stringify(row),
    );

    // ---- The ingest takes it in ----
    const ingest = await fetch(`${BASE_URL}/api/cron/ingest`, {
      method: "POST",
      headers: { "x-cron-secret": CRON_SECRET },
    });
    expect("the ingest runs", ingest.status === 200, `status=${ingest.status}`);

    const pending = db
      .prepare(
        "SELECT job_id, filename, filepath, file_created_at, recorded_at FROM pending_jobs",
      )
      .all();
    expect("a pending job was recorded", pending.length >= 1, JSON.stringify(pending));

    const job = pending[0];
    expect(
      "the pending job keeps the title the owner gave the recording",
      job?.filename === "Jeff Aloqiot 11 December 2026 14:00:09.m4a",
      String(job?.filename),
    );
    expect(
      "the pending job keeps the time the recording was made",
      job?.recorded_at === "2026-12-11T14:00:09.000Z",
      String(job?.recorded_at),
    );
    expect(
      "the pending job knows when the file was made",
      job?.file_created_at === "2026-12-11T14:00:09.000Z",
      String(job?.file_created_at),
    );

    const leftInInbox = readdirSync(INBOX).filter((name) => !name.startsWith("."));
    expect(
      "the inbox is empty once the recording is taken in",
      leftInInbox.length === 0,
      leftInInbox.join(", "),
    );

    const moved = readdirSync(UPLOADS).filter((name) => !name.startsWith("."));
    expect("the audio is in the upload directory", moved.length === 1, moved.join(", "));

    const leftovers = db
      .prepare("SELECT filename FROM inbox_metadata")
      .all();
    expect(
      "the metadata row is cleaned up once the recording is stored",
      leftovers.length === 0,
      JSON.stringify(leftovers),
    );

    // ---- The reconcile completes it ----
    // The reconcile only looks at a job that is at least ten minutes old —
    // a cost guard, not a correctness guard. The job is backdated here so
    // that the pass can run, exactly as the Drive verifier does.
    db.prepare(
      "UPDATE pending_jobs SET created_at = datetime('now', '-30 minutes')",
    ).run();

    // The transcript is emailed to the address in the settings, with the
    // Resend key beside it. Both are stubbed: no email leaves the box.
    const target = await fetch(`${BASE_URL}/api/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ notification_email: "owner@example.com" }),
    });
    expect(
      "the target address is accepted",
      target.status === 200,
      `status=${target.status}`,
    );
    await fetch(`${BASE_URL}/api/settings/secret`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "resend_api_key",
        value: "verify-resend-key-0123456789",
      }),
    });

    const completed = await fetch(`${BASE_URL}/api/cron/ingest`, {
      method: "POST",
      headers: { "x-cron-secret": CRON_SECRET },
    });
    expect(
      "the reconcile pass runs",
      completed.status === 200,
      `status=${completed.status}`,
    );

    // ---- The recording is stored ----
    const recordings = db
      .prepare(
        "SELECT filename, recorded_at, file_created_at, transcript_text FROM recordings",
      )
      .all();
    expect("the recording is stored", recordings.length === 1, JSON.stringify(recordings));
    expect(
      "the recording is listed under the title the owner gave it",
      recordings[0]?.filename === "Jeff Aloqiot 11 December 2026 14:00:09.m4a",
      String(recordings[0]?.filename),
    );
    expect(
      "the recording keeps the time it was made",
      recordings[0]?.recorded_at === "2026-12-11T14:00:09.000Z",
      String(recordings[0]?.recorded_at),
    );
    expect(
      "the recording has a transcript",
      typeof recordings[0]?.transcript_text === "string" &&
        recordings[0].transcript_text.length > 0,
    );

    const submissions = submitCalls();
    expect(
      "the recording was submitted for transcription once",
      submissions.length === 1,
      `${submissions.length} submissions`,
    );
    expect(
      "the transcript email was sent once",
      emails().length === 1,
      `${emails().length} emails`,
    );

    // ---- The same recording, pushed again ----
    const again = await fetch(`${base}/${TOKEN}/`, {
      method: "POST",
      headers: {
        "content-type": contentType,
        "content-length": String(body.length),
      },
      body,
    });
    expect("the second push is accepted", again.status === 201, `status=${again.status}`);

    const second = await fetch(`${BASE_URL}/api/cron/ingest`, {
      method: "POST",
      headers: { "x-cron-secret": CRON_SECRET },
    });
    expect("the second ingest runs", second.status === 200, `status=${second.status}`);

    const recordingsAfter = db
      .prepare("SELECT id FROM recordings")
      .all();
    expect(
      "the recording pushed twice is stored once",
      recordingsAfter.length === 1,
      `${recordingsAfter.length} recordings`,
    );
    expect(
      "the recording pushed twice is transcribed once",
      submitCalls().length === 1,
      `${submitCalls().length} submissions`,
    );
    expect(
      "the recording pushed twice is emailed once",
      emails().length === 1,
      `${emails().length} emails`,
    );
    expect(
      "the second copy of the recording is not left in the inbox",
      readdirSync(INBOX).filter((name) => !name.startsWith(".")).length === 0,
    );

    // ---- The same recording, under a different name ----
    const renamed = buildBody({
      name: "Jeff Aloqiot 11 December 2026 140009.m4a",
      title: "Jeff Aloqiot 11 December 2026 15:30:00",
    });
    const renamedPush = await fetch(`${base}/${TOKEN}/`, {
      method: "POST",
      headers: {
        "content-type": renamed.contentType,
        "content-length": String(renamed.body.length),
      },
      body: renamed.body,
    });
    expect(
      "the same recording under a second name is accepted",
      renamedPush.status === 201,
      `status=${renamedPush.status}`,
    );
    expect(
      "the same recording under a second name is one file in the inbox",
      readdirSync(INBOX).filter((name) => !name.startsWith(".")).length === 1,
      readdirSync(INBOX).filter((name) => !name.startsWith(".")).join(", "),
    );

    const third = await fetch(`${BASE_URL}/api/cron/ingest`, {
      method: "POST",
      headers: { "x-cron-secret": CRON_SECRET },
    });
    expect("the third ingest runs", third.status === 200, `status=${third.status}`);
    expect(
      "the recording under a second name is stored once",
      db.prepare("SELECT id FROM recordings").all().length === 1,
      `${db.prepare("SELECT id FROM recordings").all().length} recordings`,
    );
    expect(
      "the recording under a second name is transcribed once",
      submitCalls().length === 1,
      `${submitCalls().length} submissions`,
    );
    expect(
      "the recording under a second name is emailed once",
      emails().length === 1,
      `${emails().length} emails`,
    );
    expect(
      "the recording under a second name leaves nothing in the inbox",
      readdirSync(INBOX).filter((name) => !name.startsWith(".")).length === 0,
    );
  } finally {
    receiver.kill("SIGTERM");
  }

  db.close();

  console.log("");
  if (failures.length === 0) {
    console.log(`vrp-post-upload (app): ${passed} checks passed`);
    process.exit(0);
  }
  console.log(`vrp-post-upload (app): ${failures.length} check(s) failed`);
  process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
