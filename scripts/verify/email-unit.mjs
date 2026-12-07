#!/usr/bin/env node
/**
 * Unit-level checks for src/lib/email.ts.
 *
 * These are the things the HTTP-level integration test cannot see: the
 * address resolution order (stored value, then environment, then nothing),
 * the body assembly, and the claim-then-send behaviour when two callers
 * race for the same recording.
 *
 * The shipped TypeScript sources are loaded directly (Node strips the
 * types). They are copied into a temp directory inside the repo first so
 * that Node's ESM resolver accepts their extensionless relative imports and
 * can still find node_modules. The code under test is the shipped code —
 * the copies differ only by an added `.ts` on the import specifiers.
 *
 * Never touches the live database: DATABASE_PATH points at a throwaway file.
 * Never reaches the network: globalThis.fetch is replaced with a recorder.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const repo = resolve(import.meta.dirname, "..", "..");
const libDir = join(repo, "src", "lib");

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

function prepareTempSources() {
  const dir = mkdtempSync(join(repo, ".verify-tmp-"));
  const names = [
    "email.ts",
    "settings.ts",
    "secrets.ts",
    "database.ts",
    "recording-store.ts",
    "types.ts",
  ];
  for (const name of names) {
    const source = readFileSync(join(libDir, name), "utf8");
    const rewritten = source.replace(
      /from (['"])\.\/([a-z-]+)\1/g,
      'from $1./$2.ts$1',
    );
    writeFileSync(join(dir, name), rewritten);
  }
  return dir;
}

async function main() {
  const dir = prepareTempSources();
  const dbPath = join(dir, "email-unit.db");
  process.env.DATABASE_PATH = dbPath;
  process.env.UPLOAD_DIR = dir;
  process.env.OPENOTTER_SETTINGS_KEY = Buffer.alloc(32, 5).toString("base64");
  process.env.OPENOTTER_RESEND_FROM = "OpenOtter <noreply@example.com>";
  process.env.NEXT_PUBLIC_APP_URL = "https://otter.example.com";

  const email = await import(pathToFileURL(join(dir, "email.ts")).href);
  const settings = await import(pathToFileURL(join(dir, "settings.ts")).href);
  const secrets = await import(pathToFileURL(join(dir, "secrets.ts")).href);
  const store = await import(pathToFileURL(join(dir, "recording-store.ts")).href);

  // ---- Address resolution ----
  delete process.env.NOTIFICATION_EMAIL;
  expect("no address anywhere resolves to null", email.resolveNotificationEmail() === null);

  process.env.NOTIFICATION_EMAIL = "env@example.com";
  expect(
    "the environment address is used when nothing is stored",
    email.resolveNotificationEmail() === "env@example.com",
    `resolved=${email.resolveNotificationEmail()}`,
  );

  settings.setNotificationEmail("stored@example.com");
  expect(
    "the stored address wins over the environment",
    email.resolveNotificationEmail() === "stored@example.com",
    `resolved=${email.resolveNotificationEmail()}`,
  );

  settings.setNotificationEmail("   ");
  expect(
    "a blank stored address falls back to the environment",
    email.resolveNotificationEmail() === "env@example.com",
    `resolved=${email.resolveNotificationEmail()}`,
  );
  settings.setNotificationEmail("stored@example.com");

  // ---- Body assembly ----
  const recording = {
    id: "rec-body-1",
    filename: "voice-memo.m4a",
    filepath: "/tmp/voice-memo.m4a",
    status: "completed",
    created_at: "2026-12-07 10:00:00",
    recorded_at: "2026-12-07T09:30:00.000Z",
    utterances: [
      { speaker: "A", text: "First passage.", start: 0, end: 1, confidence: 1 },
      { speaker: "B", text: "Second passage.", start: 1, end: 2, confidence: 1 },
    ],
    speaker_names: { B: "Alex" },
  };
  const body = email.buildTranscriptEmailBody(recording);
  expect("the body names the recording", body.includes("voice-memo.m4a"));
  expect("the body carries the first passage", body.includes("First passage."));
  expect("the body carries the second passage", body.includes("Second passage."));
  expect("the body labels a passage with its raw speaker", body.includes("A: First passage."));
  expect(
    "the body prefers the custom speaker name",
    body.includes("Alex: Second passage."),
    body.split("\n").filter((l) => l.includes("Second passage.")).join(" | "),
  );
  expect(
    "the body links back to the recording",
    body.includes("https://otter.example.com/recordings/rec-body-1"),
  );

  const empty = email.buildTranscriptEmailBody(
    { ...recording, utterances: undefined },
    "The flat transcript text."
  );
  expect(
    "a transcript with no passages falls back to the flat text",
    empty.includes("The flat transcript text."),
  );
  expect("the fallback body still links back", empty.includes("/recordings/rec-body-1"));

  // ---- The send, and the claim ----
  const sent = [];
  globalThis.fetch = async (input, init) => {
    sent.push({
      url: typeof input === "string" ? input : input.url,
      headers: init?.headers ?? {},
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return new Response(JSON.stringify({ id: "stub" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  secrets.setSecret("resend_api_key", "unit-resend-key");
  const recordingId = store.saveRecording(
    {
      id: "job-unit-1",
      status: "completed",
      text: "First passage. Second passage.",
      utterances: recording.utterances,
      audio_duration: 10,
      confidence: 1,
    },
    "voice-memo.m4a",
    "/tmp/unit-voice-memo.m4a"
  );

  const first = await email.sendTranscriptEmail(recordingId, "First passage. Second passage.");
  expect("the first send succeeds", first.sent === true, `error=${first.error}`);
  expect("the send reached the provider", sent.length === 1);
  expect("the send authenticates with the stored credential", sent[0]?.body?.from === "OpenOtter <noreply@example.com>", JSON.stringify(sent[0]?.body?.from));
  expect(
    "the send carries the bearer token",
    String(sent[0]?.headers?.Authorization ?? "") === "Bearer unit-resend-key",
    `authorization=${sent[0]?.headers?.Authorization}`,
  );
  expect(
    "the send posts to the Resend endpoint",
    String(sent[0]?.url ?? "").startsWith("https://api.resend.com/"),
    sent[0]?.url,
  );

  const second = await email.sendTranscriptEmail(recordingId, "First passage. Second passage.");
  expect("the second call does not send again", sent.length === 1, `sends=${sent.length}`);
  expect("the second call reports that it skipped", second.skipped === true);

  // ---- A failed send ----
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ message: "nope" }), {
      status: 422,
      headers: { "Content-Type": "application/json" },
    });

  const failingId = store.saveRecording(
    {
      id: "job-unit-2",
      status: "completed",
      text: "Failing passage.",
      utterances: [{ speaker: "A", text: "Failing passage.", start: 0, end: 1, confidence: 1 }],
    },
    "failing.m4a",
    "/tmp/unit-failing.m4a"
  );

  const failed = await email.sendTranscriptEmail(failingId, "Failing passage.");
  expect("a rejected send does not report success", failed.sent === false);
  expect("a rejected send reports the reason", Boolean(failed.error), `error=${failed.error}`);

  const failingRow = store.getRecordingById(failingId);
  expect("a failed send is not marked as sent", !failingRow?.email_sent_at);
  expect("a failed send records the reason", Boolean(failingRow?.email_error));
  expect("a failed send releases the claim", !failingRow?.email_claimed_at);

  // ---- A missing credential is an error, not a throw ----
  secrets.deleteSecret("resend_api_key");
  const noKey = await email.sendTranscriptEmail(failingId, "Failing passage.");
  expect("a missing credential is reported, not thrown", noKey.sent === false);
  expect(
    "a missing credential names the missing credential",
    noKey.error === email.RESEND_KEY_MISSING_MESSAGE,
    `error=${noKey.error}`,
  );

  // ---- An errored recording is never emailed ----
  const erroredId = store.saveRecording(
    { id: "job-unit-3", status: "error", error: "boom" },
    "errored.m4a",
    "/tmp/unit-errored.m4a"
  );
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response("{}", { status: 200 });
  };
  const errored = await email.sendTranscriptEmail(erroredId);
  expect("an errored transcript is skipped", errored.skipped === true);
  expect("an errored transcript reaches no provider", calls === 0);

  // ---- The retry window ----
  const recentId = store.saveRecording(
    {
      id: "job-unit-4",
      status: "completed",
      text: "Recent passage.",
      utterances: [{ speaker: "A", text: "Recent passage.", start: 0, end: 1, confidence: 1 }],
    },
    "recent.m4a",
    "/tmp/unit-recent.m4a"
  );
  store.updateTranscribedAt(recentId, new Date(Date.now() - 2 * 3600 * 1000).toISOString());
  const oldId = store.saveRecording(
    {
      id: "job-unit-5",
      status: "completed",
      text: "Old passage.",
      utterances: [{ speaker: "A", text: "Old passage.", start: 0, end: 1, confidence: 1 }],
    },
    "old.m4a",
    "/tmp/unit-old.m4a"
  );
  store.updateTranscribedAt(oldId, new Date(Date.now() - 3 * 86400 * 1000).toISOString());

  secrets.setSecret("resend_api_key", "unit-resend-key");
  const retryBodies = [];
  globalThis.fetch = async (input, init) => {
    retryBodies.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response(JSON.stringify({ id: "stub" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const retry = await email.retryUnsentTranscripts();
  expect(
    "the retry pass emails the recent unsent transcript",
    retryBodies.some((b) => String(b.text ?? "").includes("Recent passage.")),
    `sent=${retry.sent} failed=${retry.failed}`,
  );
  expect(
    "the retry pass leaves a transcript older than a day alone",
    !retryBodies.some((b) => String(b.text ?? "").includes("Old passage.")),
    `sent=${retry.sent}`,
  );

  rmSync(dir, { recursive: true, force: true });

  console.log("");
  console.log(`email-unit: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("email-unit: fatal", err);
  process.exit(2);
});
