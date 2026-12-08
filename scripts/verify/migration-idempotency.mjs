#!/usr/bin/env node
/**
 * Proves the migration is idempotent.
 *
 * The shipped migration is run against a throwaway database twice. The second
 * run must change nothing: the columns the speaker-identification feature
 * adds are added by name, so a database that already has them is left alone.
 *
 * A deploy runs the migration against a database that already has it, so a
 * migration that was not idempotent would fail every deploy after the first.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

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
  for (const name of ["database.ts", "types.ts"]) {
    const source = readFileSync(join(libDir, name), "utf8");
    writeFileSync(
      join(dir, name),
      source.replace(/from (['"])\.\/([a-z-]+)\1/g, 'from $1./$2.ts$1')
    );
  }
  return dir;
}

async function main() {
  const dir = prepareTempSources();
  const dbPath = join(dir, "migration.db");
  process.env.DATABASE_PATH = dbPath;
  process.env.UPLOAD_DIR = dir;
  process.env.OPENOTTER_SETTINGS_KEY = Buffer.alloc(32, 9).toString("base64");

  const database = await import(pathToFileURL(join(dir, "database.ts")).href);

  // First run: the columns are created.
  database.getDatabase();
  const db = new Database(dbPath, { fileMustExist: true });
  const first = db.prepare("PRAGMA table_info(recordings)").all().map((c) => c.name);
  expect(
    "the first run adds the automatic-names column",
    first.includes("auto_speaker_names_json"),
    `columns=${first.length}`,
  );
  expect(
    "the first run adds the transcript-id column",
    first.includes("assemblyai_transcript_id"),
  );

  // A row, so the second run has data to leave alone.
  db.prepare(
    `INSERT INTO recordings (id, filename, filepath, status) VALUES ('r1', 'a.m4a', '/tmp/a.m4a', 'completed')`
  ).run();
  const before = db.prepare("SELECT count(*) n FROM recordings").get().n;

  // Second run: the migration must not change anything.
  //
  // A fresh module instance, so the migration really runs again rather than
  // being served from the module's cached database handle.
  db.close();
  const second = await import(
    `${pathToFileURL(join(dir, "database.ts")).href}?second=1`
  );
  second.getDatabase();

  const after = new Database(dbPath, { fileMustExist: true });
  const columns = after.prepare("PRAGMA table_info(recordings)").all().map((c) => c.name);
  expect(
    "the second run leaves the columns as they were",
    columns.length === first.length &&
      columns.includes("auto_speaker_names_json") &&
      columns.includes("assemblyai_transcript_id"),
    `columns=${columns.length}`,
  );
  expect(
    "the second run leaves the rows alone",
    after.prepare("SELECT count(*) n FROM recordings").get().n === before,
  );
  after.close();

  rmSync(dir, { recursive: true, force: true });

  console.log("");
  console.log(`migration-idempotency: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("migration-idempotency: fatal", err);
  process.exit(2);
});
