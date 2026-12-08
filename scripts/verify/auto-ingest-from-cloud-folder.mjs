#!/usr/bin/env node
/**
 * Integration checks for the auto-ingest-from-cloud-folder change.
 *
 * Drives the running app over HTTP and inspects both the SQLite file it
 * wrote and the log of upstream calls the fetch stub captured. No
 * AssemblyAI time is bought: the stub in fetch-stub.mjs answers the
 * AssemblyAI endpoints, so the app's real code paths run unchanged.
 *
 * The Drive side is a STUB too: a small script stands in for rclone, so
 * the transport's listing, filtering, skipping and copying are exercised
 * without a Google account and without touching the owner's Drive.
 *
 * Required env: BASE_URL, DATABASE_PATH, OPENOTTER_STUB_LOG.
 */

import { readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:3123";
const DB_PATH = process.env.DATABASE_PATH ?? "";
const STUB_LOG = process.env.OPENOTTER_STUB_LOG ?? "";
const CRON_SECRET = process.env.CRON_SECRET ?? "verify-cron-secret";
const WORK = process.env.VERIFY_WORKDIR ?? "";
const INBOX = join(WORK, "inbox");
const UPLOADS = join(WORK, "uploads");

const ASSEMBLY_PLAINTEXT = "verify-assemblyai-key-0123456789";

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

async function main() {
  console.log(`auto-ingest-from-cloud-folder: base URL ${BASE_URL}, db ${DB_PATH}`);

  const db = new Database(DB_PATH, { fileMustExist: true });

  // ---- The table exists ----
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  expect("the ingested_files table exists", tables.includes("ingested_files"));

  // ---- The route refuses an unauthenticated caller ----
  const unauth = await fetch(`${BASE_URL}/api/cron/ingest`, { method: "POST" });
  expect(
    "an unauthenticated ingest call is refused",
    unauth.status === 403,
    `status=${unauth.status}`,
  );

  const wrongSecret = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": "not-the-secret" },
  });
  expect(
    "an ingest call with the wrong secret is refused",
    wrongSecret.status === 403,
    `status=${wrongSecret.status}`,
  );

  // ---- The AssemblyAI credential, so the app can call AssemblyAI ----
  const cred = await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "assemblyai_api_key", value: ASSEMBLY_PLAINTEXT }),
  });
  expect("storing the AssemblyAI key succeeds", cred.status === 200, `status=${cred.status}`);

  // ---- The Drive transport ----
  // A stub Drive folder holding three things: a recording, a second
  // recording, and the metadata sidecar the recording app writes beside a
  // recording.
  const driveDir = join(WORK, "stub-drive");
  // The folder is NOT wiped here: the verifier's shell script puts one
  // recording in it whose transcription is meant to FAIL, and that file's
  // hash is in the server's environment. The whole work directory is
  // recreated by the shell script before every run, so the folder is
  // clean either way.
  mkdirSync(driveDir, { recursive: true });
  writeFileSync(join(driveDir, "First recording.m4a"), Buffer.from("first-recording-bytes"));
  writeFileSync(join(driveDir, "Second recording.m4a"), Buffer.from("second-recording-bytes"));
  writeFileSync(join(driveDir, "First recording.m4a.json"), Buffer.from('{"duration":42}'));

  const callsLog = join(WORK, "rclone-calls.log");
  rmSync(callsLog, { force: true });
  writeFileSync(callsLog, "");

  // The route runs the transport through the rclone stub
  // (scripts/verify/rclone-stub.mjs). The app reads the binary's path from
  // RCLONE_BIN, and the stub reads the folder it stands in for from
  // STUB_DRIVE_DIR — both are set by the verifier's environment, so the
  // server process sees them.

  const beforeSubmit = submitCalls().length;

  const run = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  expect("an authenticated ingest call succeeds", run.status === 200, `status=${run.status}`);
  const body = await run.json();
  expect("the ingest reports that it ran", body.ok === true, JSON.stringify(body).slice(0, 300));

  // The sidecar is not audio and is never fetched.
  const transferred = body.drive?.transferred ?? [];
  expect(
    "the metadata sidecar is not transferred",
    !transferred.some((n) => n.endsWith(".json")),
    `transferred=${JSON.stringify(transferred)}`,
  );
  expect(
    "both recordings are transferred",
    transferred.length === 2,
    `transferred=${JSON.stringify(transferred)}`,
  );
  expect(
    "the sidecar is counted as not-audio",
    body.drive?.skippedNotAudio === 1,
    `skippedNotAudio=${body.drive?.skippedNotAudio}`,
  );

  // ---- The recording is transcribed once ----
  const submits = submitCalls();
  expect(
    "exactly two transcriptions were submitted",
    submits.length - beforeSubmit === 2,
    `submits=${submits.length - beforeSubmit}`,
  );

  // ---- The pending job references the file on disk ----
  const pending = db.prepare("SELECT job_id, filename, filepath FROM pending_jobs").all();
  expect("a pending job was recorded", pending.length === 2, `rows=${pending.length}`);
  for (const row of pending) {
    expect(
      `the pending job for ${row.filename} points at a file that exists`,
      existsSync(row.filepath),
      `filepath=${row.filepath}`,
    );
    expect(
      `the pending job for ${row.filename} is in the upload directory`,
      row.filepath.startsWith(UPLOADS),
      `filepath=${row.filepath}`,
    );
  }

  // ---- The ingest's own table records what it took in ----
  const rows = db
    .prepare(
      "SELECT drive_id, sha256, source_path, filename, status FROM ingested_files ORDER BY filename"
    )
    .all();
  expect("two files were recorded", rows.length === 2, `rows=${rows.length}`);
  expect(
    "every recorded file has a Drive id",
    rows.every((r) => typeof r.drive_id === "string" && r.drive_id.length > 0),
    JSON.stringify(rows),
  );
  expect(
    "every recorded file has a hash",
    rows.every((r) => typeof r.sha256 === "string" && r.sha256.length === 64),
    JSON.stringify(rows),
  );
  expect(
    "every recorded file has a source path",
    rows.every((r) => typeof r.source_path === "string" && r.source_path.length > 0),
    JSON.stringify(rows),
  );
  expect(
    "every recorded file is marked as ingested",
    rows.every((r) => r.status === "ingested"),
    JSON.stringify(rows),
  );

  // ---- The same bytes twice are one recording ----
  // The same recording is exported again under a second name. The bytes
  // are the same, so it must not be transcribed again.
  const beforeSecond = submitCalls().length;
  writeFileSync(join(driveDir, "First recording (copy).m4a"), Buffer.from("first-recording-bytes"));

  const second = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  expect("the second ingest run succeeds", second.status === 200, `status=${second.status}`);
  const secondBody = await second.json();

  expect(
    "the re-export IS fetched (it is a new file in Drive)",
    (secondBody.drive?.transferred ?? []).length === 1,
    `transferred=${JSON.stringify(secondBody.drive?.transferred)}`,
  );
  expect(
    "the re-export is NOT transcribed again",
    submitCalls().length - beforeSecond === 0,
    `submits=${submitCalls().length - beforeSecond}`,
  );
  expect(
    "the re-export is counted as a duplicate",
    secondBody.ingest?.skippedDuplicate === 1,
    `skippedDuplicate=${secondBody.ingest?.skippedDuplicate}`,
  );

  // ---- An unchanged folder transfers nothing ----
  const beforeThird = submitCalls().length;
  const third = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  const thirdBody = await third.json();
  expect(
    "a second run over an unchanged folder transfers nothing",
    (thirdBody.drive?.transferred ?? []).length === 0,
    `transferred=${JSON.stringify(thirdBody.drive?.transferred)}`,
  );
  expect(
    "the unchanged files are counted as already taken in",
    thirdBody.drive?.skippedAlreadyTakenIn >= 2,
    `skippedAlreadyTakenIn=${thirdBody.drive?.skippedAlreadyTakenIn}`,
  );
  expect(
    "an unchanged folder transcribes nothing",
    submitCalls().length - beforeThird === 0,
    `submits=${submitCalls().length - beforeThird}`,
  );

  // ---- A file that is not audio is not transcribed ----
  const beforeJunk = submitCalls().length;
  writeFileSync(join(driveDir, "notes.txt"), Buffer.from("not audio at all"));
  const junk = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  const junkBody = await junk.json();
  expect(
    "a file that is not audio is not transcribed",
    submitCalls().length - beforeJunk === 0,
    `submits=${submitCalls().length - beforeJunk}`,
  );
  expect(
    "a file that is not audio is counted as not-audio",
    junkBody.drive?.skippedNotAudio === 2,
    `skippedNotAudio=${junkBody.drive?.skippedNotAudio}`,
  );

  // ---- The recording completes without a browser ----
  // The pending jobs are older than the reconcile floor now, so the
  // reconcile pass completes them.
  db.prepare(
    "UPDATE pending_jobs SET created_at = datetime('now', '-30 minutes')"
  ).run();

  const targetAddress = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notification_email: "owner@example.com" }),
  });
  expect("the target address is accepted", targetAddress.status === 200, `status=${targetAddress.status}`);

  await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "resend_api_key", value: "verify-resend-key-0123456789" }),
  });

  const beforeEmail = emails().length;
  const complete = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  const completeBody = await complete.json();
  expect(
    "the reconcile pass completes the ingested recordings",
    completeBody.reconcile?.reconciled === 2,
    `reconciled=${completeBody.reconcile?.reconciled}`,
  );

  const recordings = db
    .prepare("SELECT filename, status, filepath FROM recordings ORDER BY filename")
    .all();
  expect("two recordings were stored", recordings.length === 2, `rows=${recordings.length}`);
  expect(
    "both recordings are complete",
    recordings.every((r) => r.status === "completed"),
    JSON.stringify(recordings),
  );
  expect(
    "the recordings appear in the recordings list",
    recordings.some((r) => r.filename === "First recording.m4a") &&
      recordings.some((r) => r.filename === "Second recording.m4a"),
    JSON.stringify(recordings.map((r) => r.filename)),
  );

  expect(
    "the transcript email was sent for the ingested recordings",
    emails().length - beforeEmail === 2,
    `emails=${emails().length - beforeEmail}`,
  );

  // ---- The recording survives in the recordings list ----
  const list = await (await fetch(`${BASE_URL}/api/recordings`)).json();
  const listRecords = Array.isArray(list) ? list : list.recordings ?? [];
  expect(
    "the ingested recordings are in the recordings list",
    listRecords.filter((r) => r.filename?.endsWith("recording.m4a")).length === 2,
    `count=${listRecords.length}`,
  );

  // ---- The credential never reaches the settings screen ----
  const settings = await (await fetch(`${BASE_URL}/api/settings`)).json();
  expect(
    "the Drive credential is not among the offered credentials",
    !JSON.stringify(settings.secrets ?? []).toLowerCase().includes("gdrive") &&
      !JSON.stringify(settings.secrets ?? []).toLowerCase().includes("drive"),
    JSON.stringify(settings.secrets),
  );

  // ---- The Drive credential never reaches the browser ----
  // Every page the app serves, and every API response it returns.
  const leakPattern = /RCLONE_CONFIG|gdrive|GDRIVE_CLIENT|gdrive:/i;
  const pages = ["/", "/upload", "/recordings", "/settings"];
  for (const path of pages) {
    const html = await (await fetch(`${BASE_URL}${path}`)).text();
    expect(
      `the ${path} page never renders a Drive credential`,
      !leakPattern.test(html),
      leakPattern.test(html) ? html.slice(0, 200) : "",
    );
  }

  for (const path of ["/api/settings", "/api/recordings"]) {
    const body = await (await fetch(`${BASE_URL}${path}`)).text();
    expect(
      `the ${path} response never carries a Drive credential`,
      !leakPattern.test(body),
      leakPattern.test(body) ? body.slice(0, 200) : "",
    );
  }

  // ---- The Drive credential is not in the database ----
  const secretNames = db
    .prepare("SELECT name FROM secrets")
    .all()
    .map((r) => r.name);
  expect(
    "the credential store holds no Drive credential",
    !secretNames.some((n) => /drive|rclone/i.test(n)),
    secretNames.join(","),
  );
  const settingsKeys = db
    .prepare("SELECT key FROM settings")
    .all()
    .map((r) => r.key);
  expect(
    "the settings table holds no Drive credential",
    !settingsKeys.some((k) => /drive|rclone/i.test(k)),
    settingsKeys.join(","),
  );

  // ---- The transport passed its paths as argv ----
  const calls = readFileSync(callsLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const copyCalls = calls.filter((c) => c[0] === "copyto");
  expect("the transport used copyto", copyCalls.length > 0, `calls=${copyCalls.length}`);
  expect(
    "the transport passed the paths as arguments, not through a shell",
    copyCalls.every((c) => c.length >= 3 && typeof c[1] === "string" && typeof c[2] === "string"),
    JSON.stringify(copyCalls[0] ?? []),
  );
  expect(
    "the transfer acknowledges Google's abuse check",
    copyCalls.every((c) => c.includes("--drive-acknowledge-abuse")),
    JSON.stringify(copyCalls[0] ?? []),
  );
  expect(
    "the listing is a listing of the remote",
    calls.some((c) => c[0] === "lsjson" && c[1] === "gdrive:"),
    JSON.stringify(calls.find((c) => c[0] === "lsjson") ?? []),
  );

  // ---- The inbox is empty once everything has been taken in ----
  const left = existsSync(INBOX) ? readdirSync(INBOX).filter((n) => !n.startsWith(".")) : [];
  expect("the inbox holds no unprocessed files", left.length === 0, `left=${JSON.stringify(left)}`);

  // ---- A failed transcription sends no email and shows the failure ----
  // A recording whose transcription fails must not be emailed, and the
  // recording must say what happened. A silent failure would look exactly
  // like a recording that never arrived.
  writeFileSync(
    join(driveDir, "Broken recording.m4a"),
    readFileSync(join(WORK, "broken.bin"))
  );

  const beforeBroken = emails().length;
  const broken = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  expect("the broken recording is ingested", broken.status === 200, `status=${broken.status}`);

  // The reconcile pass needs the job to be old enough to look at.
  db.prepare(
    "UPDATE pending_jobs SET created_at = datetime('now', '-30 minutes')"
  ).run();

  const brokenRun = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  const brokenBody = await brokenRun.json();
  expect(
    "the failed transcription is reconciled, not left hanging",
    brokenBody.reconcile?.reconciled === 1,
    `reconciled=${brokenBody.reconcile?.reconciled}`,
  );

  const brokenRow = db
    .prepare("SELECT filename, status FROM recordings WHERE filename = ?")
    .get("Broken recording.m4a");
  expect("the broken recording is stored", Boolean(brokenRow), JSON.stringify(brokenRow));
  expect(
    "the broken recording shows the failure",
    brokenRow?.status === "error",
    JSON.stringify(brokenRow),
  );
  expect(
    "the failed transcription sends no email",
    emails().length === beforeBroken,
    `emails=${emails().length - beforeBroken}`,
  );

  // ---- A revoked Drive credential is told apart from "nothing new" ----
  // This is the case that matters most for the owner: if the credential
  // expires and the run reports "nothing to do", the recordings have
  // silently stopped arriving and nobody knows.
  writeFileSync(join(driveDir, ".fail-auth"), "");
  const authFail = await fetch(`${BASE_URL}/api/cron/ingest`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  expect(
    "a revoked Drive credential is reported as a failure",
    authFail.status === 502,
    `status=${authFail.status}`,
  );
  const authBody = await authFail.json();
  expect(
    "the failure says the credential was refused",
    authBody.error === "drive_auth_failed",
    JSON.stringify(authBody).slice(0, 300),
  );
  expect(
    "the failure is not reported as an ordinary run",
    authBody.ok === false,
    JSON.stringify(authBody).slice(0, 300),
  );
  rmSync(join(driveDir, ".fail-auth"), { force: true });

  db.close();

  console.log("");
  console.log(`auto-ingest-from-cloud-folder: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("auto-ingest-from-cloud-folder: fatal", err);
  process.exit(2);
});
