#!/usr/bin/env node
/**
 * Unit-level checks for the speaker-identification change.
 *
 * These are the things the HTTP-level integration test cannot see: how a
 * speaker's displayed name is resolved when an automatic assignment and an
 * owner's own name are both present, the single-speaker guard, and the
 * known-speaker list's round-trip through the settings table.
 *
 * The shipped TypeScript sources are loaded directly (Node strips the
 * types). They are copied into a temp directory inside the repo first so
 * that Node's ESM resolver accepts their extensionless relative imports and
 * can still find node_modules. The code under test is the shipped code —
 * the copies differ only by an added `.ts` on the import specifiers.
 *
 * Never touches the live database: DATABASE_PATH points at a throwaway file.
 * Never reaches the network: the identification module's AssemblyAI call is
 * never reached, because the guard stops before it.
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
    "speaker-names.ts",
    "speaker-identification.ts",
    "assemblyai.ts",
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
  process.env.DATABASE_PATH = join(dir, "speakers-unit.db");
  process.env.UPLOAD_DIR = dir;
  process.env.OPENOTTER_SETTINGS_KEY = Buffer.alloc(32, 7).toString("base64");

  const names = await import(pathToFileURL(join(dir, "speaker-names.ts")).href);
  const settings = await import(pathToFileURL(join(dir, "settings.ts")).href);
  const identification = await import(
    pathToFileURL(join(dir, "speaker-identification.ts")).href
  );
  const store = await import(pathToFileURL(join(dir, "recording-store.ts")).href);

  // ---- The known-speaker list round-trips ----
  expect("an unset list reads back empty", settings.getKnownSpeakers().length === 0);
  expect("identification is off with no list", settings.getSpeakerIdentificationState().active === false);

  settings.setKnownSpeakers(["  Michel Martin  ", "Peter DeCarlo", "   "]);
  expect(
    "the list round-trips through the settings table",
    JSON.stringify(settings.getKnownSpeakers()) ===
      JSON.stringify(["Michel Martin", "Peter DeCarlo"]),
    JSON.stringify(settings.getKnownSpeakers()),
  );

  settings.setSpeakerIdentificationMode("role");
  expect("the mode round-trips", settings.getSpeakerIdentificationMode() === "role");
  settings.setSpeakerIdentificationMode("name");
  expect("the mode round-trips back to names", settings.getSpeakerIdentificationMode() === "name");

  settings.setSpeakerIdentificationEnabled(true);
  expect(
    "identification is active once the list is set and the flag is on",
    settings.getSpeakerIdentificationState().active === true,
  );

  // ---- Clearing the list turns identification off ----
  settings.clearKnownSpeakers();
  expect("a cleared list reads back empty", settings.getKnownSpeakers().length === 0);
  expect(
    "identification is reported as off after the list is cleared",
    settings.getSpeakerIdentificationState().active === false,
  );
  expect(
    "clearing the list also turns the flag off",
    settings.isSpeakerIdentificationEnabled() === false,
  );

  // ---- The effective name ----
  const manual = { A: "Alex" };
  const automatic = { A: "Michel Martin", B: "Peter DeCarlo" };

  expect(
    "the owner's own name wins over the automatic one",
    names.resolveSpeakerName("A", manual, automatic) === "Alex",
    names.resolveSpeakerName("A", manual, automatic),
  );
  expect(
    "the automatic name is used when the owner has none",
    names.resolveSpeakerName("B", manual, automatic) === "Peter DeCarlo",
    names.resolveSpeakerName("B", manual, automatic),
  );
  expect(
    "the raw label is used when neither map has a name",
    names.resolveSpeakerName("C", manual, automatic) === "C",
    names.resolveSpeakerName("C", manual, automatic),
  );
  expect(
    "a blank name is not a name",
    names.resolveSpeakerName("C", { C: "   " }, {}) === "C",
  );

  const effective = names.effectiveSpeakerNames({
    speaker_names: manual,
    auto_speaker_names: automatic,
  });
  expect(
    "the effective map holds the owner's name",
    effective.A === "Alex",
    JSON.stringify(effective),
  );
  expect(
    "the effective map holds the automatic name",
    effective.B === "Peter DeCarlo",
    JSON.stringify(effective),
  );
  expect(
    "the effective map leaves an unnamed label out",
    effective.C === undefined,
    JSON.stringify(effective),
  );

  // ---- The single-speaker guard ----
  expect(
    "a solo transcript has one distinct label",
    identification.distinctSpeakerLabels([
      { speaker: "A", text: "Only me.", start: 0, end: 1, confidence: 1 },
    ]).length === 1,
  );
  expect(
    "a two-speaker transcript has two distinct labels",
    identification.distinctSpeakerLabels([
      { speaker: "A", text: "Hello.", start: 0, end: 1, confidence: 1 },
      { speaker: "B", text: "Hi.", start: 1, end: 2, confidence: 1 },
    ]).length === 2,
  );
  expect(
    "a transcript with no utterances has no labels",
    identification.distinctSpeakerLabels(undefined).length === 0,
  );

  // ---- The fingerprint ----
  // Two recordings whose utterance arrays are identical must produce the
  // same fingerprint; one that differs in a single field must not.
  const utterances = [
    { speaker: "A", text: "Hello.", start: 0, end: 1, confidence: 0.99 },
    { speaker: "B", text: "Hi.", start: 1, end: 2, confidence: 0.98 },
  ];
  expect(
    "the same utterances produce the same fingerprint",
    identification.utteranceFingerprint(utterances) ===
      identification.utteranceFingerprint([...utterances]),
  );
  expect(
    "a different utterance produces a different fingerprint",
    identification.utteranceFingerprint(utterances) !==
      identification.utteranceFingerprint([
        { ...utterances[0], confidence: 0.5 },
        utterances[1],
      ]),
  );
  expect(
    "an empty utterance array has its own fingerprint",
    identification.utteranceFingerprint([]) !== identification.utteranceFingerprint(utterances),
  );

  // ---- The automatic names are stored apart from the owner's ----
  const recordingId = store.saveRecording(
    {
      id: "unit-transcript-1",
      status: "completed",
      text: "Hello. Hi.",
      utterances: utterances,
      audio_duration: 2,
      confidence: 0.99,
    },
    "unit.m4a",
    "/tmp/unit.m4a",
  );

  const stored = store.getRecordingById(recordingId);
  expect("the recording stores the transcript id", stored?.assemblyai_transcript_id === "unit-transcript-1");
  expect("a fresh recording has no automatic names", !stored?.auto_speaker_names);

  store.updateAutoSpeakerNames(recordingId, { A: "Michel Martin" });
  const afterAuto = store.getRecordingById(recordingId);
  expect(
    "the automatic names are stored",
    afterAuto?.auto_speaker_names?.A === "Michel Martin",
    JSON.stringify(afterAuto?.auto_speaker_names),
  );
  expect(
    "the owner's map is untouched by the automatic assignment",
    !afterAuto?.speaker_names,
    JSON.stringify(afterAuto?.speaker_names),
  );

  store.updateSpeakerNames(recordingId, { A: "Alex" });
  const afterManual = store.getRecordingById(recordingId);
  expect(
    "the owner's name and the automatic name live in separate columns",
    afterManual?.speaker_names?.A === "Alex" &&
      afterManual?.auto_speaker_names?.A === "Michel Martin",
    `manual=${JSON.stringify(afterManual?.speaker_names)} automatic=${JSON.stringify(afterManual?.auto_speaker_names)}`,
  );
  expect(
    "the owner's name wins over the automatic one",
    names.resolveSpeakerName(
      "A",
      afterManual?.speaker_names ?? {},
      afterManual?.auto_speaker_names ?? {}
    ) === "Alex",
  );

  // A later automatic assignment must not overwrite the owner's name.
  store.updateAutoSpeakerNames(recordingId, { A: "Peter DeCarlo" });
  const afterSecond = store.getRecordingById(recordingId);
  expect(
    "a later automatic assignment leaves the owner's name alone",
    afterSecond?.speaker_names?.A === "Alex" &&
      afterSecond?.auto_speaker_names?.A === "Peter DeCarlo",
    `manual=${JSON.stringify(afterSecond?.speaker_names)} automatic=${JSON.stringify(afterSecond?.auto_speaker_names)}`,
  );

  rmSync(dir, { recursive: true, force: true });

  console.log("");
  console.log(`auto-speaker-identification (unit): ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("auto-speaker-identification (unit): fatal", err);
  process.exit(2);
});
