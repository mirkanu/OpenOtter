#!/usr/bin/env node
/**
 * Proves that deploying the transcript-email feature does not mail the
 * recordings that already exist.
 *
 * The database snapshot in the repo holds the recordings transcribed before
 * this feature existed. The nightly retry pass must not select any of them,
 * or a deploy would send the owner a pile of old transcripts.
 *
 * The check copies the snapshot, runs the SHIPPED migration against the copy
 * (so the new columns exist — the snapshot predates them), and then runs the
 * SHIPPED retry query against it. Both the migration and the query come from
 * the source files, not from a copy that could drift.
 *
 * Usage: node scripts/verify/snapshot-retry-check.mjs <snapshot.db>
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";

const repo = resolve(import.meta.dirname, "..", "..");
const snapshot = process.argv[2] ?? join(repo, "openotter.db");

// The snapshot is gitignored, so a clean checkout has none. That is not a
// failure — the check needs a database with pre-existing recordings, and
// without one there is nothing to prove.
if (!existsSync(snapshot)) {
  console.log(`  SKIP  no database snapshot at ${snapshot} — nothing to check`);
  console.log("");
  console.log("snapshot-retry-check: skipped");
  process.exit(0);
}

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
  for (const name of ["database.ts", "email.ts", "settings.ts", "secrets.ts", "recording-store.ts", "speaker-names.ts", "types.ts"]) {
    const source = readFileSync(join(repo, "src", "lib", name), "utf8");
    writeFileSync(
      join(dir, name),
      source.replace(/from (['"])\.\/([a-z-]+)\1/g, 'from $1./$2.ts$1')
    );
  }
  return dir;
}

async function main() {
  const dir = prepareTempSources();
  const dbPath = join(dir, "snapshot.db");
  copyFileSync(snapshot, dbPath);

  process.env.DATABASE_PATH = dbPath;
  process.env.UPLOAD_DIR = dir;
  process.env.OPENOTTER_SETTINGS_KEY = Buffer.alloc(32, 6).toString("base64");

  // The shipped migration, so the copy has the new columns.
  const database = await import(pathToFileURL(join(dir, "database.ts")).href);
  database.getDatabase();

  const email = await import(pathToFileURL(join(dir, "email.ts")).href);

  const db = new Database(dbPath, { fileMustExist: true });
  const columns = db.prepare("PRAGMA table_info(recordings)").all().map((c) => c.name);
  expect("the migrated copy has the email columns", columns.includes("email_sent_at"));

  const total = db.prepare("SELECT count(*) AS n FROM recordings").get().n;
  const completed = db
    .prepare("SELECT count(*) AS n FROM recordings WHERE status = 'completed'")
    .get().n;
  expect("the snapshot holds pre-existing recordings", total > 0, `recordings=${total}`);

  const selected = db.prepare(email.UNSENT_RETRY_SQL).all();
  expect(
    "the retry query selects none of the pre-existing recordings",
    selected.length === 0,
    `selected=${selected.length} of ${completed} completed`
  );

  // A row the app OBSERVED — and therefore took responsibility for
  // delivering — is selected, whatever its transcript date. This is what
  // makes the exclusion structural rather than a matter of the calendar.
  db.prepare(
    `UPDATE recordings SET email_attempted_at = datetime('now', '-1 hours')
      WHERE id = (SELECT id FROM recordings WHERE status = 'completed' LIMIT 1)`
  ).run();
  const afterAttempt = db.prepare(email.UNSENT_RETRY_SQL).all();
  expect(
    "a recording the app observed is selected",
    afterAttempt.length === 1,
    `selected=${afterAttempt.length}`
  );

  // A recording the app never observed stays out, even when it is recent.
  db.prepare(
    `UPDATE recordings SET email_attempted_at = NULL
      WHERE id = (SELECT id FROM recordings WHERE status = 'completed' LIMIT 1)`
  ).run();
  db.prepare(
    `UPDATE recordings SET transcribed_at = datetime('now', '-1 hours')
      WHERE id = (SELECT id FROM recordings WHERE status = 'completed' LIMIT 1)`
  ).run();
  const afterRecentUnobserved = db.prepare(email.UNSENT_RETRY_SQL).all();
  expect(
    "a recent recording the app never observed is still not selected",
    afterRecentUnobserved.length === 0,
    `selected=${afterRecentUnobserved.length}`
  );

  db.close();
  rmSync(dir, { recursive: true, force: true });

  console.log("");
  console.log(`snapshot-retry-check: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("snapshot-retry-check: fatal", err);
  process.exit(2);
});
