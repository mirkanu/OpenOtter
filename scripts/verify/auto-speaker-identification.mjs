#!/usr/bin/env node
/**
 * Integration checks for the auto-speaker-identification change.
 *
 * Drives the running app over HTTP and inspects both the SQLite file it
 * wrote and the log of upstream calls the fetch stub captured. No AssemblyAI
 * time is bought: the stub in fetch-stub.mjs answers the Speech
 * Understanding gateway, so the app's real code paths run unchanged.
 *
 * Required env: BASE_URL, DATABASE_PATH, OPENOTTER_STUB_LOG.
 */

import { readFileSync, existsSync } from "node:fs";
import Database from "better-sqlite3";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:3122";
const DB_PATH = process.env.DATABASE_PATH ?? "";
const STUB_LOG = process.env.OPENOTTER_STUB_LOG ?? "";
const CRON_SECRET = process.env.CRON_SECRET ?? "verify-cron-secret";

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

/** The emails the stub saw. */
function readEmails() {
  return readCalls().filter((entry) => entry.kind === "email").map((entry) => entry.body);
}

function understandingCalls() {
  return readCalls().filter((entry) => entry.kind === "understanding");
}

function submitCalls() {
  return readCalls().filter((entry) => entry.kind === "assemblyai-submit");
}

async function main() {
  console.log(`auto-speaker-identification: base URL ${BASE_URL}, db ${DB_PATH}`);

  const db = new Database(DB_PATH, { fileMustExist: true });

  // ---- The new columns exist ----
  const columns = db.prepare("PRAGMA table_info(recordings)").all().map((c) => c.name);
  expect("the recordings table has auto_speaker_names_json", columns.includes("auto_speaker_names_json"));
  expect("the recordings table has assemblyai_transcript_id", columns.includes("assemblyai_transcript_id"));

  // ---- The AssemblyAI credential, so the app can call AssemblyAI ----
  const cred = await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "assemblyai_api_key", value: ASSEMBLY_PLAINTEXT }),
  });
  expect("storing the AssemblyAI key succeeds", cred.status === 200, `status=${cred.status}`);

  // ---- The known-speaker list is a preference, not a credential ----
  const saved = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      known_speakers: ["Michel Martin", "Peter DeCarlo"],
      speaker_identification_mode: "name",
      speaker_identification_enabled: true,
    }),
  });
  expect("the known-speaker list is accepted", saved.status === 200, `status=${saved.status}`);

  const settings = await (await fetch(`${BASE_URL}/api/settings`)).json();
  expect(
    "the known-speaker list is returned by a subsequent read",
    JSON.stringify(settings.known_speakers) ===
      JSON.stringify(["Michel Martin", "Peter DeCarlo"]),
    JSON.stringify(settings.known_speakers),
  );
  expect(
    "the known-speaker list appears as a preference, not among the credentials",
    !JSON.stringify(settings.secrets).includes("known_speakers") &&
      Array.isArray(settings.secrets),
  );
  expect("the credential list is unchanged", settings.secrets.length === 2, `secrets=${settings.secrets.length}`);

  const settingsHtml = await (await fetch(`${BASE_URL}/settings`)).text();
  expect("the settings screen renders the speaker names section", settingsHtml.includes("Speaker names"));
  expect("the settings screen shows the stored list", settingsHtml.includes("Michel Martin"));

  // ---- A transcript with one speaker is never asked about ----
  const beforeSolo = understandingCalls().length;
  await fetch(
    `${BASE_URL}/api/transcribe/job-solo-1?filename=solo.m4a&filepath=/tmp/openotter-verify/solo.m4a`
  );
  expect(
    "a solo recording makes no identification call",
    understandingCalls().length === beforeSolo,
    `calls=${understandingCalls().length - beforeSolo}`,
  );
  const soloRow = db
    .prepare("SELECT auto_speaker_names_json FROM recordings WHERE filename = 'solo.m4a'")
    .get();
  expect("a solo recording stores no automatic names", !soloRow?.auto_speaker_names_json);

  // ---- A transcript with two speakers is named ----
  const beforeTwo = understandingCalls().length;
  const poll = await fetch(
    `${BASE_URL}/api/transcribe/job-two-1?filename=two.m4a&filepath=/tmp/openotter-verify/two.m4a`
  );
  const pollBody = JSON.parse(await poll.text());
  expect("the poll route returns the recording id", Boolean(pollBody.recordingId));

  const calls = understandingCalls();
  expect(
    "a two-speaker recording makes exactly one identification call",
    calls.length - beforeTwo === 1,
    `calls=${calls.length - beforeTwo}`,
  );

  const call = calls[calls.length - 1];
  expect(
    "the identification names the transcript",
    call?.body?.transcript_id === "job-two-1",
    `transcript_id=${call?.body?.transcript_id}`,
  );
  expect(
    "the identification carries the known-speaker list",
    JSON.stringify(call?.body?.speech_understanding?.request?.speaker_identification?.known_values) ===
      JSON.stringify(["Michel Martin", "Peter DeCarlo"]),
    JSON.stringify(call?.body?.speech_understanding?.request?.speaker_identification),
  );
  expect(
    "the identification asks for names",
    call?.body?.speech_understanding?.request?.speaker_identification?.speaker_type === "name",
  );

  const twoRow = db
    .prepare(
      "SELECT auto_speaker_names_json, speaker_names_json, assemblyai_transcript_id FROM recordings WHERE filename = 'two.m4a'"
    )
    .get();
  expect(
    "the automatic names are stored keyed by the diarisation label",
    twoRow?.auto_speaker_names_json === JSON.stringify({ A: "Michel Martin", B: "Peter DeCarlo" }),
    `stored=${twoRow?.auto_speaker_names_json}`,
  );
  expect(
    "the owner's map is left empty",
    !twoRow?.speaker_names_json,
    `manual=${twoRow?.speaker_names_json}`,
  );
  expect(
    "the recording stores its transcript id",
    twoRow?.assemblyai_transcript_id === "job-two-1",
    `id=${twoRow?.assemblyai_transcript_id}`,
  );

  // ---- The owner's own name wins over the automatic one ----
  const recordingId = pollBody.recordingId;
  const patched = await fetch(`${BASE_URL}/api/recordings/${recordingId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_names: { A: "Alex" } }),
  });
  expect("the owner's rename is accepted", patched.status === 200, `status=${patched.status}`);

  const detail = await (await fetch(`${BASE_URL}/api/recordings/${recordingId}`)).json();
  expect(
    "the owner's name and the automatic name are both reported",
    detail.speaker_names?.A === "Alex" &&
      detail.auto_speaker_names?.A === "Michel Martin",
    `manual=${JSON.stringify(detail.speaker_names)} automatic=${JSON.stringify(detail.auto_speaker_names)}`,
  );

  const detailHtml = await (await fetch(`${BASE_URL}/recordings/${recordingId}`)).text();
  expect("the transcript shows the owner's name", detailHtml.includes("Alex"));
  expect("the transcript shows the automatic name for the other speaker", detailHtml.includes("Peter DeCarlo"));
  expect(
    "the recording page offers to name the speakers",
    detailHtml.includes("Name speakers"),
  );

  // ---- The transcript email carries the assigned names ----
  // The email is built from the stored recording, so it can only carry the
  // names if the naming happened BEFORE the email was built.
  const targetAddress = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notification_email: "owner@example.com" }),
  });
  expect("the target address is accepted", targetAddress.status === 200, `status=${targetAddress.status}`);

  // The Resend credential, so the app will actually attempt a send (the
  // provider is stubbed; no email ever leaves the box).
  await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "resend_api_key", value: "verify-resend-key-0123456789" }),
  });

  const beforeEmail = readEmails().length;
  await fetch(
    `${BASE_URL}/api/transcribe/job-email-1?filename=email.m4a&filepath=/tmp/openotter-verify/email.m4a`
  );
  const emails = readEmails();
  expect("the transcript is emailed", emails.length - beforeEmail === 1, `emails=${emails.length - beforeEmail}`);

  const emailBody = String(emails[emails.length - 1]?.text ?? "");
  expect(
    "the email labels a passage with the assigned name",
    emailBody.includes("Michel Martin: Hello there."),
    emailBody.split("\n").filter((l) => l.includes(".")).join(" | "),
  );
  expect(
    "the email labels the other passage with its assigned name too",
    emailBody.includes("Peter DeCarlo: This is the stubbed transcript."),
    emailBody.split("\n").filter((l) => l.includes(".")).join(" | "),
  );

  // ---- The owner can take an automatic name back ----
  // Typing the speaker's own label says "this one stays anonymous". It has
  // to be kept, or an automatic assignment could never be taken back.
  const tookBack = await fetch(`${BASE_URL}/api/recordings/${recordingId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_names: { A: "A", B: "Peter DeCarlo" } }),
  });
  expect("taking a name back is accepted", tookBack.status === 200, `status=${tookBack.status}`);

  const tookBackDetail = await (await fetch(`${BASE_URL}/api/recordings/${recordingId}`)).json();
  expect(
    "the raw label is kept as an explicit override",
    tookBackDetail?.speaker_names?.A === "A",
    `manual=${JSON.stringify(tookBackDetail?.speaker_names)}`,
  );
  expect(
    "the automatic name is still stored",
    tookBackDetail?.auto_speaker_names?.A === "Michel Martin",
    `automatic=${JSON.stringify(tookBackDetail?.auto_speaker_names)}`,
  );

  const tookBackHtml = await (await fetch(`${BASE_URL}/recordings/${recordingId}`)).text();
  expect("the transcript shows the label the owner typed", tookBackHtml.includes(">A<"));

  // A speaker with no automatic name keeps the old behaviour: an entry that
  // equals the raw label is dropped, because it carries no information.
  const plainId = "rec-plain-speaker";
  db.prepare(
    `INSERT OR REPLACE INTO recordings
       (id, filename, filepath, status, utterances_json, created_at, updated_at)
     VALUES (?, ?, ?, 'completed', ?, datetime('now'), datetime('now'))`
  ).run(
    plainId,
    "plain.m4a",
    "/tmp/openotter-verify/plain.m4a",
    JSON.stringify([{ speaker: "A", text: "Hello there.", start: 0, end: 1000, confidence: 0.99 }]),
  );
  await fetch(`${BASE_URL}/api/recordings/${plainId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_names: { A: "A" } }),
  });
  const plainDetail = await (await fetch(`${BASE_URL}/api/recordings/${plainId}`)).json();
  expect(
    "an entry equal to the raw label is dropped when there is no automatic name",
    !plainDetail?.speaker_names?.A,
    `manual=${JSON.stringify(plainDetail?.speaker_names)}`,
  );

  // ---- An existing transcript can be named without transcribing again ----
  // A recording that predates the transcript-id column: it has to find the
  // transcript by matching its stored utterances against the account's.
  const legacyId = "rec-legacy-named";
  db.prepare(
    `INSERT OR REPLACE INTO recordings
       (id, filename, filepath, status, utterances_json, transcript_text, created_at, updated_at, transcribed_at)
     VALUES (?, ?, ?, 'completed', ?, ?, datetime('now'), datetime('now'), datetime('now'))`
  ).run(
    legacyId,
    "legacy.m4a",
    "/tmp/openotter-verify/legacy.m4a",
    JSON.stringify([
      { speaker: "A", text: "Hello there.", start: 0, end: 1000, confidence: 0.99 },
      { speaker: "B", text: "This is the stubbed transcript.", start: 1000, end: 2000, confidence: 0.98 },
    ]),
    "Hello there. This is the stubbed transcript.",
  );

  const beforeLegacy = understandingCalls().length;
  const beforeSubmit = submitCalls().length;
  const legacy = await fetch(`${BASE_URL}/api/recordings/${legacyId}/identify-speakers`, {
    method: "POST",
  });
  const legacyBody = await legacy.json();
  expect("the after-the-fact endpoint succeeds", legacy.status === 200, `status=${legacy.status} body=${JSON.stringify(legacyBody)}`);
  expect(
    "the after-the-fact endpoint names the speakers",
    legacyBody?.names?.A === "Michel Martin" && legacyBody?.names?.B === "Peter DeCarlo",
    JSON.stringify(legacyBody?.names),
  );
  expect(
    "no new transcription is submitted for it",
    submitCalls().length === beforeSubmit,
    `submits=${submitCalls().length - beforeSubmit}`,
  );
  expect(
    "the identification call is made once for it",
    understandingCalls().length - beforeLegacy === 1,
    `calls=${understandingCalls().length - beforeLegacy}`,
  );

  const legacyRow = db
    .prepare("SELECT transcript_text, utterances_json, auto_speaker_names_json FROM recordings WHERE id = ?")
    .get(legacyId);
  expect(
    "the stored transcript text is unchanged",
    legacyRow?.transcript_text === "Hello there. This is the stubbed transcript.",
    `text=${legacyRow?.transcript_text}`,
  );
  expect(
    "the stored utterances keep their original labels",
    legacyRow?.utterances_json?.includes('"speaker":"A"'),
    `utterances=${legacyRow?.utterances_json}`,
  );
  expect(
    "the names are stored on the recording",
    legacyRow?.auto_speaker_names_json === JSON.stringify({ A: "Michel Martin", B: "Peter DeCarlo" }),
    `stored=${legacyRow?.auto_speaker_names_json}`,
  );

  // ---- A recording whose audio has expired is still nameable ----
  // The audio file is not read: the naming works from the stored transcript.
  const expiredId = "rec-audio-expired";
  const expiredPath = "/tmp/openotter-verify/gone/expired.m4a";
  db.prepare(
    `INSERT OR REPLACE INTO recordings
       (id, filename, filepath, status, utterances_json, created_at, updated_at, audio_expired, assemblyai_transcript_id)
     VALUES (?, ?, ?, 'completed', ?, datetime('now'), datetime('now'), 1, ?)`
  ).run(
    expiredId,
    "expired.m4a",
    expiredPath,
    JSON.stringify([
      { speaker: "A", text: "Hello there.", start: 0, end: 1000, confidence: 0.99 },
      { speaker: "B", text: "This is the stubbed transcript.", start: 1000, end: 2000, confidence: 0.98 },
    ]),
    "expired-transcript-1",
  );
  expect("the expired recording's audio file is not on disk", !existsSync(expiredPath));

  const expired = await fetch(`${BASE_URL}/api/recordings/${expiredId}/identify-speakers`, {
    method: "POST",
  });
  const expiredBody = await expired.json();
  expect("an expired recording is named", expired.status === 200, `status=${expired.status}`);
  expect(
    "the expired recording gets its names",
    expiredBody?.names?.A === "Michel Martin",
    JSON.stringify(expiredBody?.names),
  );
  expect(
    "the expired recording's audio file is still not on disk",
    !existsSync(expiredPath),
  );

  // ---- The two completion paths agree ----
  // The client poll and the nightly reconcile pass must name the same
  // transcript the same way, or a recording's names would depend on which
  // path happened to observe it first.
  //
  // The job is a fresh one, with a filepath no recording uses — a job whose
  // filepath already has a recording is skipped by the reconcile pass as
  // already resolved, which is the point of that join.
  const reconciledPath = "/tmp/openotter-verify/reconciled-named.m4a";
  db.prepare(
    `INSERT OR REPLACE INTO pending_jobs (job_id, filename, filepath, created_at)
     VALUES (?, ?, ?, datetime('now', '-30 minutes'))`
  ).run("job-reconciled-named", "reconciled-named.m4a", reconciledPath);

  const beforeReconcile = understandingCalls().length;
  await fetch(`${BASE_URL}/api/cron/cleanup`, {
    method: "POST",
    headers: { "x-cron-secret": CRON_SECRET },
  });
  expect(
    "the reconcile pass names the speakers too",
    understandingCalls().length - beforeReconcile === 1,
    `calls=${understandingCalls().length - beforeReconcile}`,
  );

  const reconciledRow = db
    .prepare(
      "SELECT auto_speaker_names_json, assemblyai_transcript_id FROM recordings WHERE filepath = ?"
    )
    .get(reconciledPath);
  expect(
    "the reconcile path stores the same names as the poll path",
    reconciledRow?.auto_speaker_names_json ===
      JSON.stringify({ A: "Michel Martin", B: "Peter DeCarlo" }),
    `stored=${reconciledRow?.auto_speaker_names_json}`,
  );
  expect(
    "the reconcile path stores the transcript id too",
    reconciledRow?.assemblyai_transcript_id === "job-reconciled-named",
    `id=${reconciledRow?.assemblyai_transcript_id}`,
  );

  // ---- The third completion path names the speakers too ----
  // POST /api/recordings is a third way a transcript can arrive. It must
  // name the speakers the same way, or a recording's names would depend on
  // which path happened to save it.
  const beforePosted = understandingCalls().length;
  const postedTwo = await fetch(`${BASE_URL}/api/recordings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      transcript: {
        id: "job-post-two",
        status: "completed",
        text: "Posted transcript text.",
        utterances: [
          { speaker: "A", text: "Posted passage.", start: 0, end: 1, confidence: 1 },
          { speaker: "B", text: "Posted second passage.", start: 1, end: 2, confidence: 1 },
        ],
      },
      filename: "posted-two.m4a",
      filepath: "/tmp/openotter-verify/posted-two.m4a",
    }),
  });
  expect("POST /api/recordings succeeds", postedTwo.status === 201, `status=${postedTwo.status}`);
  expect(
    "the posted transcript's speakers are named too",
    understandingCalls().length - beforePosted === 1,
    `calls=${understandingCalls().length - beforePosted}`,
  );
  const postedTwoRow = db
    .prepare(
      "SELECT auto_speaker_names_json, assemblyai_transcript_id FROM recordings WHERE filename = 'posted-two.m4a'"
    )
    .get();
  expect(
    "the posted transcript stores the same names",
    postedTwoRow?.auto_speaker_names_json ===
      JSON.stringify({ A: "Michel Martin", B: "Peter DeCarlo" }),
    `stored=${postedTwoRow?.auto_speaker_names_json}`,
  );
  expect(
    "the posted transcript stores its transcript id",
    postedTwoRow?.assemblyai_transcript_id === "job-post-two",
    `id=${postedTwoRow?.assemblyai_transcript_id}`,
  );

  // ---- The owner can label speakers by their role instead ----
  // The same list, a different kind of label. The request has to say so.
  const roleMode = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_identification_mode: "role" }),
  });
  expect("the role mode is accepted", roleMode.status === 200, `status=${roleMode.status}`);

  const beforeRole = understandingCalls().length;
  await fetch(
    `${BASE_URL}/api/transcribe/job-role-1?filename=role.m4a&filepath=/tmp/openotter-verify/role.m4a`
  );
  const roleCalls = understandingCalls();
  expect(
    "a role-mode transcript is still named",
    roleCalls.length - beforeRole === 1,
    `calls=${roleCalls.length - beforeRole}`,
  );
  expect(
    "the request asks for roles",
    roleCalls[roleCalls.length - 1]?.body?.speech_understanding?.request?.speaker_identification
      ?.speaker_type === "role",
    JSON.stringify(
      roleCalls[roleCalls.length - 1]?.body?.speech_understanding?.request?.speaker_identification
    ),
  );
  expect(
    "the role-mode list is still the one the owner saved",
    JSON.stringify(
      roleCalls[roleCalls.length - 1]?.body?.speech_understanding?.request?.speaker_identification
        ?.known_values
    ) === JSON.stringify(["Michel Martin", "Peter DeCarlo"]),
  );

  // Back to names, so the rest of the run reads the same.
  await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_identification_mode: "name" }),
  });

  // ---- The owner can switch identification off while keeping the list ----
  const switchedOff = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_identification_enabled: false }),
  });
  expect("the feature can be switched off", switchedOff.status === 200, `status=${switchedOff.status}`);

  const offSettings = await (await fetch(`${BASE_URL}/api/settings`)).json();
  expect(
    "the list is kept when the feature is switched off",
    offSettings.known_speakers?.length === 2,
    JSON.stringify(offSettings.known_speakers),
  );
  expect(
    "identification is reported as off",
    offSettings.speaker_identification_active === false,
  );

  const beforeOffSwitch = understandingCalls().length;
  await fetch(
    `${BASE_URL}/api/transcribe/job-off-switch-1?filename=off-switch.m4a&filepath=/tmp/openotter-verify/off-switch.m4a`
  );
  expect(
    "no identification is requested while the feature is off",
    understandingCalls().length === beforeOffSwitch,
    `calls=${understandingCalls().length - beforeOffSwitch}`,
  );

  await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ speaker_identification_enabled: true }),
  });

  // ---- Clearing the list turns identification off again ----
  const cleared = await fetch(`${BASE_URL}/api/settings`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ known_speakers: [] }),
  });
  expect("the list is cleared", cleared.status === 200, `status=${cleared.status}`);

  const clearedSettings = await (await fetch(`${BASE_URL}/api/settings`)).json();
  expect(
    "the cleared list reads back empty",
    Array.isArray(clearedSettings.known_speakers) && clearedSettings.known_speakers.length === 0,
    JSON.stringify(clearedSettings.known_speakers),
  );
  expect(
    "identification is reported as off after the list is cleared",
    clearedSettings.speaker_identification_active === false,
  );

  const beforeOff = understandingCalls().length;
  await fetch(
    `${BASE_URL}/api/transcribe/job-off-1?filename=off.m4a&filepath=/tmp/openotter-verify/off.m4a`
  );
  expect(
    "no identification is requested once the list is cleared",
    understandingCalls().length === beforeOff,
    `calls=${understandingCalls().length - beforeOff}`,
  );

  db.close();

  console.log("");
  console.log(`auto-speaker-identification: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("auto-speaker-identification: fatal", err);
  process.exit(2);
});
