#!/usr/bin/env node
/**
 * Integration checks for the auto-send-transcript-emails change.
 *
 * Drives the running app over HTTP and inspects both the SQLite file it
 * wrote and the log of upstream calls the fetch stub captured. No email is
 * ever really sent and no AssemblyAI time is bought: the stub in
 * fetch-stub.mjs answers both upstreams.
 *
 * Required env: BASE_URL, DATABASE_PATH, OPENOTTER_STUB_LOG.
 */

import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:3121";
const DB_PATH = process.env.DATABASE_PATH ?? "";
const STUB_LOG = process.env.OPENOTTER_STUB_LOG ?? "";
const CRON_SECRET = process.env.CRON_SECRET ?? "verify-cron-secret";

const RESEND_PLAINTEXT = "verify-resend-key-0123456789";
const ASSEMBLY_PLAINTEXT = "verify-assemblyai-key-0123456789";
const TARGET_EMAIL = "owner@example.com";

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

function fingerprintOf(value) {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}

/** The emails the stub saw since the log was last read. */
function readEmails() {
  if (!STUB_LOG || !existsSync(STUB_LOG)) return [];
  return readFileSync(STUB_LOG, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.kind === "email")
    .map((entry) => entry.body);
}

function emailCount() {
  return readEmails().length;
}

async function main() {
  console.log(`auto-send-transcript-emails: base URL ${BASE_URL}, db ${DB_PATH}`);

  const db = new Database(DB_PATH, { fileMustExist: true });

  // ---- The new columns exist ----
  const columns = db.prepare("PRAGMA table_info(recordings)").all().map((c) => c.name);
  expect("the recordings table has email_sent_at", columns.includes("email_sent_at"));
  expect("the recordings table has email_claimed_at", columns.includes("email_claimed_at"));
  expect("the recordings table has email_error", columns.includes("email_error"));

  // ---- Store the credentials the app needs ----
  for (const [name, value] of [
    ["assemblyai_api_key", ASSEMBLY_PLAINTEXT],
    ["resend_api_key", RESEND_PLAINTEXT],
  ]) {
    const res = await fetch(`${BASE_URL}/api/settings/secret`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, value }),
    });
    expect(`storing ${name} succeeds`, res.status === 200, `status=${res.status}`);
  }

  // ---- The target address ----
  const badAddress = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notification_email: "not-an-address" }),
  });
  expect("an invalid target address is rejected", badAddress.status === 400, `status=${badAddress.status}`);

  const emptyAddress = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notification_email: "" }),
  });
  expect("an empty target address is rejected", emptyAddress.status === 400, `status=${emptyAddress.status}`);

  const goodAddress = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notification_email: TARGET_EMAIL }),
  });
  expect("a valid target address is accepted", goodAddress.status === 200, `status=${goodAddress.status}`);

  const storedAddress = db
    .prepare("SELECT value FROM settings WHERE key = 'notification_email'")
    .get();
  expect("the target address is stored", storedAddress?.value === TARGET_EMAIL, `stored=${storedAddress?.value}`);

  // ---- The credential store holds no plaintext ----
  // WAL mode: a freshly written row lives in the -wal sidecar until a
  // checkpoint, so every file of the database is checked, not just the main
  // one.
  for (const file of [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`]) {
    if (!existsSync(file)) continue;
    expect(
      `the Resend key plaintext is not present in ${file.split("/").pop()}`,
      !readFileSync(file).includes(RESEND_PLAINTEXT)
    );
  }
  const secretRow = db.prepare("SELECT * FROM secrets WHERE name = ?").get("resend_api_key");
  expect("the Resend key is stored as ciphertext", secretRow?.ciphertext !== RESEND_PLAINTEXT);
  expect("the stored fingerprint matches", secretRow?.fingerprint === fingerprintOf(RESEND_PLAINTEXT));

  // ---- The settings API never returns a credential value ----
  const settingsBody = await (await fetch(`${BASE_URL}/api/settings`)).text();
  expect("GET /api/settings leaks no credential value", !settingsBody.includes(RESEND_PLAINTEXT));
  const settings = JSON.parse(settingsBody);
  expect(
    "GET /api/settings reports the target address",
    settings.notification_email === TARGET_EMAIL,
    `notification_email=${settings.notification_email}`
  );
  expect(
    "GET /api/settings lists both credentials",
    Array.isArray(settings.secrets) && settings.secrets.length === 2,
    `secrets=${JSON.stringify(settings.secrets?.map((s) => s.name))}`
  );
  const resendState = settings.secrets?.find((s) => s.name === "resend_api_key");
  expect("the Resend key is listed under the email section", resendState?.section === "email", `section=${resendState?.section}`);
  expect(
    "the AssemblyAI key is listed under the API keys section",
    settings.secrets?.find((s) => s.name === "assemblyai_api_key")?.section === "api-keys"
  );

  const html = await (await fetch(`${BASE_URL}/settings`)).text();
  expect("the settings page renders the Email section", html.includes("Email"));
  expect("the settings page renders the API keys section", html.includes("API keys"));
  expect("the settings page never renders the credential value", !html.includes(RESEND_PLAINTEXT));
  expect("the settings page shows the fingerprint", html.includes(fingerprintOf(RESEND_PLAINTEXT)));

  // ---- A completed transcript sends one email ----
  const before = emailCount();

  const poll = await fetch(
    `${BASE_URL}/api/transcribe/job-abc123?filename=voice-memo.m4a&filepath=/tmp/openotter-verify/voice-memo.m4a`
  );
  const pollBody = await poll.text();
  expect("the poll route returns the completed transcript", poll.status === 200, `status=${poll.status}`);
  expect("the poll route reports the recording id", Boolean(JSON.parse(pollBody).recordingId));

  const afterPoll = readEmails();
  expect("a completed transcript sends exactly one email", afterPoll.length - before === 1, `emails=${afterPoll.length - before}`);

  const body = afterPoll[afterPoll.length - 1];
  expect("the email goes to the target address", Array.isArray(body.to) && body.to[0] === TARGET_EMAIL, `to=${JSON.stringify(body.to)}`);
  expect("the email subject names the recording", String(body.subject ?? "").includes("voice-memo.m4a"), `subject=${body.subject}`);
  expect("the email body carries the first passage", String(body.text ?? "").includes("Hello there."));
  expect("the email body carries the second passage", String(body.text ?? "").includes("This is the stubbed transcript."));
  expect("the email body labels the first passage with its speaker", String(body.text ?? "").includes("A: Hello there."));
  expect("the email body labels the second passage with its speaker", String(body.text ?? "").includes("B: This is the stubbed transcript."));
  expect("the email body links back to the recording", /\/recordings\/[A-Za-z0-9_-]+/.test(String(body.text ?? "")), `text=${String(body.text ?? "").slice(-120)}`);
  expect("the email body is plain text", typeof body.text === "string" && typeof body.html === "undefined");

  const recordingId = JSON.parse(pollBody).recordingId;
  const sentRow = db
    .prepare("SELECT email_sent_at, email_error FROM recordings WHERE id = ?")
    .get(recordingId);
  expect("the recording is marked as emailed", Boolean(sentRow?.email_sent_at));
  expect("no error is recorded on a successful send", !sentRow?.email_error);

  // ---- The same transcript is not emailed twice ----
  const beforeSecondPoll = emailCount();
  await fetch(
    `${BASE_URL}/api/transcribe/job-abc123?filename=voice-memo.m4a&filepath=/tmp/openotter-verify/voice-memo.m4a`
  );
  expect(
    "polling the same job again sends no second email",
    emailCount() === beforeSecondPoll,
    `emails=${emailCount() - beforeSecondPoll}`
  );

  // ---- A failed transcription sends no email ----
  const beforeError = emailCount();
  await fetch(
    `${BASE_URL}/api/transcribe/job-error-1?filename=broken.m4a&filepath=/tmp/openotter-verify/broken.m4a`
  );
  expect(
    "a failed transcription sends no email",
    emailCount() === beforeError,
    `emails=${emailCount() - beforeError}`
  );

  // ---- The POST /api/recordings path also emails a completed transcript ----
  const beforePost = emailCount();
  const post = await fetch(`${BASE_URL}/api/recordings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      transcript: {
        id: "job-post-1",
        status: "completed",
        text: "Posted transcript text.",
        utterances: [
          { speaker: "A", text: "Posted passage.", start: 0, end: 1, confidence: 1 },
        ],
      },
      filename: "posted.m4a",
      filepath: "/tmp/openotter-verify/posted.m4a",
    }),
  });
  expect("POST /api/recordings succeeds", post.status === 201, `status=${post.status}`);
  expect(
    "POST /api/recordings sends an email for a completed transcript",
    emailCount() - beforePost === 1,
    `emails=${emailCount() - beforePost}`
  );
  const postedBody = readEmails()[emailCount() - 1];
  expect(
    "the posted transcript's email carries its passage",
    String(postedBody.text ?? "").includes("Posted passage."),
  );

  // ---- An errored POST sends no email ----
  const beforePostError = emailCount();
  await fetch(`${BASE_URL}/api/recordings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      transcript: { id: "job-post-2", status: "error", error: "boom" },
      filename: "posted-error.m4a",
      filepath: "/tmp/openotter-verify/posted-error.m4a",
    }),
  });
  expect(
    "POST /api/recordings sends no email for a failed transcript",
    emailCount() === beforePostError,
    `emails=${emailCount() - beforePostError}`
  );

  // ---- Re-observing a recording does not re-stamp its timestamp ----
  // Uploads are content-addressed, so re-uploading the same memo returns the
  // EXISTING row. If its timestamp were overwritten, an old recording would
  // look freshly transcribed and the nightly pass would mail it.
  const oldRow = db
    .prepare(
      `SELECT id, transcribed_at FROM recordings WHERE id = ?`
    )
    .get(recordingId);
  expect("the recording carries a timestamp", Boolean(oldRow?.transcribed_at));

  await fetch(
    `${BASE_URL}/api/transcribe/job-abc123?filename=voice-memo.m4a&filepath=/tmp/openotter-verify/voice-memo.m4a`
  );
  const afterReobserve = db
    .prepare(`SELECT transcribed_at FROM recordings WHERE id = ?`)
    .get(recordingId);
  expect(
    "re-observing a recording leaves its timestamp alone",
    afterReobserve?.transcribed_at === oldRow?.transcribed_at,
    `before=${oldRow?.transcribed_at} after=${afterReobserve?.transcribed_at}`,
  );

  // ---- Both completion paths, one email ----
  // The reconcile pass recovers the same job the poll already completed.
  db.prepare(
    `INSERT OR REPLACE INTO pending_jobs (job_id, filename, filepath, created_at)
     VALUES (?, ?, ?, datetime('now', '-30 minutes'))`
  ).run("job-abc123", "voice-memo.m4a", "/tmp/openotter-verify/voice-memo.m4a");

  const beforeReconcile = emailCount();
  const cron = await fetch(`${BASE_URL}/api/cron/cleanup`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  const cronBody = await cron.text();
  expect("the cleanup route runs", cron.status === 200, `status=${cron.status} body=${cronBody}`);
  expect(
    "the reconcile pass sends no second email for an already-emailed transcript",
    emailCount() === beforeReconcile,
    `emails=${emailCount() - beforeReconcile}`
  );

  // ---- A recovered job the client never saw still gets an email ----
  db.prepare(
    `INSERT OR REPLACE INTO pending_jobs (job_id, filename, filepath, created_at)
     VALUES (?, ?, ?, datetime('now', '-30 minutes'))`
  ).run("job-recovered-9", "recovered.m4a", "/tmp/openotter-verify/recovered.m4a");

  const beforeRecovered = emailCount();
  await fetch(`${BASE_URL}/api/cron/cleanup`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  expect(
    "the reconcile pass emails a recovered transcript",
    emailCount() - beforeRecovered === 1,
    `emails=${emailCount() - beforeRecovered}`
  );

  // ---- The other order: reconcile first, then the client poll ----
  // The reconcile pass recovers the job and emails it. The client then polls
  // the same job and finds the transcript already saved — its send must be
  // refused, so the transcript is still emailed only once.
  db.prepare(
    `INSERT OR REPLACE INTO pending_jobs (job_id, filename, filepath, created_at)
     VALUES (?, ?, ?, datetime('now', '-30 minutes'))`
  ).run("job-order-b", "order-b.m4a", "/tmp/openotter-verify/order-b.m4a");

  const beforeOrderB = emailCount();
  await fetch(`${BASE_URL}/api/cron/cleanup`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  const orderBEmails = emailCount() - beforeOrderB;
  expect("the reconcile pass emails the recovered transcript", orderBEmails === 1, `emails=${orderBEmails}`);

  await fetch(
    `${BASE_URL}/api/transcribe/job-order-b?filename=order-b.m4a&filepath=/tmp/openotter-verify/order-b.m4a`
  );
  expect(
    "the client poll sends no second email for a reconcile-recovered transcript",
    emailCount() - beforeOrderB === 1,
    `emails=${emailCount() - beforeOrderB}`
  );

  // ---- The nightly retry pass ----
  // The retry pass selects on the ATTEMPT marker: the app observed the
  // transcript and took responsibility for delivering it. A transcript the
  // app never observed — one that predates the feature — is excluded
  // structurally, whatever its date.
  const recentId = "rec-recent-unsent";
  const oldId = "rec-old-unsent";
  const unobservedId = "rec-unobserved";
  db.prepare(
    `INSERT OR REPLACE INTO recordings
       (id, filename, filepath, status, utterances_json, created_at, updated_at, transcribed_at, email_attempted_at)
     VALUES (?, ?, ?, 'completed', ?, datetime('now'), datetime('now'), datetime('now', '-2 hours'), datetime('now', '-2 hours'))`
  ).run(recentId, "recent.m4a", "/tmp/openotter-verify/recent.m4a", JSON.stringify([{ speaker: "A", text: "Recent passage.", start: 0, end: 1, confidence: 1 }]));
  db.prepare(
    `INSERT OR REPLACE INTO recordings
       (id, filename, filepath, status, utterances_json, created_at, updated_at, transcribed_at, email_attempted_at)
     VALUES (?, ?, ?, 'completed', ?, datetime('now'), datetime('now'), datetime('now', '-3 days'), datetime('now', '-3 days'))`
  ).run(oldId, "old.m4a", "/tmp/openotter-verify/old.m4a", JSON.stringify([{ speaker: "A", text: "Old passage.", start: 0, end: 1, confidence: 1 }]));
  // Recent, but the app never observed it — so it was never owed an email.
  db.prepare(
    `INSERT OR REPLACE INTO recordings
       (id, filename, filepath, status, utterances_json, created_at, updated_at, transcribed_at)
     VALUES (?, ?, ?, 'completed', ?, datetime('now'), datetime('now'), datetime('now', '-1 hours'))`
  ).run(unobservedId, "unobserved.m4a", "/tmp/openotter-verify/unobserved.m4a", JSON.stringify([{ speaker: "A", text: "Unobserved passage.", start: 0, end: 1, confidence: 1 }]));

  const beforeRetry = emailCount();
  await fetch(`${BASE_URL}/api/cron/cleanup`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  const retryEmails = readEmails().slice(beforeRetry);
  expect(
    "the retry pass emails a recent unsent transcript",
    retryEmails.some((e) => String(e.text ?? "").includes("Recent passage.")),
    `emails=${retryEmails.length}`
  );
  expect(
    "the retry pass does not email a transcript older than a day",
    !retryEmails.some((e) => String(e.text ?? "").includes("Old passage.")),
    `emails=${retryEmails.length}`
  );
  expect(
    "the retry pass does not email a transcript the app never observed",
    !retryEmails.some((e) => String(e.text ?? "").includes("Unobserved passage.")),
    `emails=${retryEmails.length}`
  );

  // ---- A failed send is recorded and does not fail the transcript ----
  db.prepare(
    `INSERT OR REPLACE INTO recordings
       (id, filename, filepath, status, utterances_json, created_at, updated_at, transcribed_at, email_attempted_at)
     VALUES (?, ?, ?, 'completed', ?, datetime('now'), datetime('now'), datetime('now', '-1 hours'), datetime('now', '-1 hours'))`
  ).run("rec-failing", "failing.m4a", "/tmp/openotter-verify/failing.m4a", JSON.stringify([{ speaker: "A", text: "Failing passage.", start: 0, end: 1, confidence: 1 }]));
  db.prepare("UPDATE settings SET value = ? WHERE key = 'notification_email'").run("fail@example.com");

  await fetch(`${BASE_URL}/api/cron/cleanup`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  const failedRow = db
    .prepare("SELECT email_sent_at, email_error FROM recordings WHERE id = ?")
    .get("rec-failing");
  expect("a failed send is not marked as sent", !failedRow?.email_sent_at);
  expect("a failed send records the reason", Boolean(failedRow?.email_error), `error=${failedRow?.email_error}`);

  db.prepare("UPDATE settings SET value = ? WHERE key = 'notification_email'").run(TARGET_EMAIL);

  db.close();

  console.log("");
  console.log(`auto-send-transcript-emails: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("auto-send-transcript-emails: fatal", err);
  process.exit(2);
});
