#!/usr/bin/env node
/**
 * Offline smoke test for src/lib/pending-jobs.ts (plan 261021-mlt).
 *
 * Loads the three exported SQL constants straight out of the TypeScript
 * source via regex (no transpiler needed) and runs them against a throwaway
 * SQLite file at /tmp/openotter-mlt-smoke.db. That way the test exercises
 * the SHIPPED queries rather than a parallel copy that could drift.
 *
 * Cases (must all pass):
 *   1. 30-min-old pending, no recording                   -> selected
 *   2. 2-min-old pending, no recording                    -> NOT selected (10-min floor)
 *   3. 30-min-old pending, filepath has completed rec     -> NOT selected (JOIN filter)
 *   4. 30-min-old pending, filepath has queued rec        -> selected (only completed/error count as resolved)
 *   5. 8-day-old pending                                  -> selected by RECONCILE_SQL,
 *                                                            removed by PRUNE_SQL
 *   6. Two pending rows sharing the same filepath         -> both selected; after
 *                                                            inserting a completed
 *                                                            recording, CLEAR_RESOLVED_SQL
 *                                                            removes both
 *
 * Plus a guard: `LIMIT 50` must be present in the shipped RECONCILE_SQL
 * (a silent removal would turn the pass into an unbounded API-call storm).
 *
 * NEVER touches the live database and NEVER makes a network call.
 */

import { readFileSync, unlinkSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const here = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(here, "..", "src", "lib", "pending-jobs.ts");
const DB_PATH = "/tmp/openotter-mlt-smoke.db";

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

function extractSql(source, name) {
  // Match: export const NAME = `...`;
  const re = new RegExp(
    `export const ${name}\\s*=\\s*\`([\\s\\S]*?)\`;`,
    "m"
  );
  const m = source.match(re);
  if (!m) {
    console.error(
      `FATAL: could not locate exported const ${name} in ${SRC}. ` +
      `The smoke test only exercises the SHIPPED query — re-check the source.`
    );
    process.exit(2);
  }
  return m[1];
}

function resetDb() {
  if (existsSync(DB_PATH)) unlinkSync(DB_PATH);
  const db = new Database(DB_PATH);
  // Same DDL as src/lib/database.ts runMigrations for both tables, plus
  // the SAME partial unique index predicate (status IN ('completed','error')
  // AND filepath IS NOT NULL) — otherwise SQLite can pick a different
  // query plan and the JOIN filter check is no longer end-to-end.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_jobs (
      job_id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      filepath TEXT NOT NULL,
      file_created_at TEXT,
      recorded_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      checked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS recordings (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      filepath TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE UNIQUE INDEX IF NOT EXISTS recordings_filepath_uniq
      ON recordings(filepath)
      WHERE status IN ('completed', 'error') AND filepath IS NOT NULL;
  `);
  return db;
}

function main() {
  console.log(`smoke-pending-jobs: reading ${SRC}`);
  const source = readFileSync(SRC, "utf8");
  const CLEAR_RESOLVED_SQL = extractSql(source, "CLEAR_RESOLVED_SQL");
  const RECONCILE_SQL = extractSql(source, "RECONCILE_SQL");
  const PRUNE_SQL = extractSql(source, "PRUNE_SQL");

  // Guard: LIMIT 50 must be present in the shipped RECONCILE_SQL.
  expect(
    "RECONCILE_SQL contains 'LIMIT 50'",
    /\bLIMIT\s+50\b/i.test(RECONCILE_SQL),
    "(otherwise cron becomes an unbounded API-call storm)"
  );

  // Guard: 10-minute floor must be in the shipped query (using the same
  // -10 minutes form as the source).
  expect(
    "RECONCILE_SQL contains '-10 minutes' floor",
    /-10\s+minutes/i.test(RECONCILE_SQL)
  );

  // Guard: prune horizon is 7 days.
  expect(
    "PRUNE_SQL contains '-7 days' prune horizon",
    /-7\s+days/i.test(PRUNE_SQL)
  );

  console.log("smoke-pending-jobs: opening fresh SQLite at", DB_PATH);
  const db = resetDb();

  // Insert helpers — SQLite datetime('now') cannot easily be backdated,
  // so seed created_at to an absolute value computed from now().
  const now = new Date();
  function tsAgoMs(msAgo) {
    return new Date(now.getTime() - msAgo).toISOString().slice(0, 19).replace("T", " ");
  }

  const insertPending = db.prepare(
    `INSERT INTO pending_jobs (job_id, filename, filepath, created_at) VALUES (?, ?, ?, ?)`
  );

  function seedPending(jobId, filepath, msAgo) {
    insertPending.run(jobId, `${jobId}.m4a`, filepath, tsAgoMs(msAgo));
  }

  // Filepath constants — uniquely identifying per case so we can also test
  // the partial unique index path on recordings.
  const paths = {
    c1: "/uploads/c1-30min-no-rec.m4a",
    c2: "/uploads/c2-2min-no-rec.m4a",
    c3: "/uploads/c3-30min-completed-rec.m4a",
    c4: "/uploads/c4-30min-queued-rec.m4a",
    c5: "/uploads/c5-8days-old.m4a",
    c6a: "/uploads/c6-shared-filepath.m4a",
    c6b: "/uploads/c6-shared-filepath.m4a", // intentional duplicate path
  };

  // ---- Pending seed ----
  seedPending("job-c1", paths.c1, 30 * 60 * 1000);       // 30 minutes ago
  seedPending("job-c2", paths.c2, 2 * 60 * 1000);        // 2 minutes ago
  seedPending("job-c3", paths.c3, 30 * 60 * 1000);       // 30 minutes ago
  seedPending("job-c4", paths.c4, 30 * 60 * 1000);       // 30 minutes ago
  seedPending("job-c5", paths.c5, 8 * 24 * 60 * 60 * 1000); // 8 days ago
  seedPending("job-c6a", paths.c6a, 30 * 60 * 1000);
  seedPending("job-c6b", paths.c6b, 30 * 60 * 1000);

  // ---- Recordings seed for c3 (completed) and c4 (queued) ----
  db.prepare(
    `INSERT INTO recordings (id, filename, filepath, status) VALUES (?, ?, ?, ?)`
  ).run("rec-c3", "c3.m4a", paths.c3, "completed");
  db.prepare(
    `INSERT INTO recordings (id, filename, filepath, status) VALUES (?, ?, ?, ?)`
  ).run("rec-c4", "c4.m4a", paths.c4, "queued");

  // ---- Case-by-case assertions on RECONCILE_SQL ----
  console.log("smoke-pending-jobs: running reconcile-selection assertions");
  const selected = new Set(
    db.prepare(RECONCILE_SQL).all().map((r) => r.job_id)
  );

  expect(
    "case 1 (30m, no rec) is selected",
    selected.has("job-c1")
  );
  expect(
    "case 2 (2m, no rec) is NOT selected (10-min floor)",
    !selected.has("job-c2")
  );
  expect(
    "case 3 (30m, has completed rec) is NOT selected (JOIN filter)",
    !selected.has("job-c3")
  );
  expect(
    "case 4 (30m, has queued rec) IS selected (only completed/error count)",
    selected.has("job-c4")
  );
  expect(
    "case 5 (8d old) is selected by RECONCILE_SQL",
    selected.has("job-c5")
  );
  expect(
    "case 6 (shared filepath) both pending rows are selected",
    selected.has("job-c6a") && selected.has("job-c6b")
  );

  // Now insert a completed recording for the shared-filepath (c6) and run
  // CLEAR_RESOLVED_SQL — both pending rows must vanish.
  db.prepare(
    `INSERT INTO recordings (id, filename, filepath, status) VALUES (?, ?, ?, ?)`
  ).run("rec-c6", "c6-shared.m4a", paths.c6a, "completed");

  const clearBefore = db.prepare(`SELECT count(*) AS n FROM pending_jobs`).get().n;
  db.prepare(CLEAR_RESOLVED_SQL).run();
  const clearAfter = db.prepare(
    `SELECT count(*) AS n FROM pending_jobs WHERE job_id IN ('job-c6a','job-c6b')`
  ).get().n;

  expect(
    "case 6 (shared filepath) CLEAR_RESOLVED_SQL removes both pending rows",
    clearAfter === 0,
    `(pending_jobs rows for c6: ${clearBefore} before, ${clearAfter} after)`
  );

  // PRUNE_SQL must remove c5 (8 days old) but leave c1, c4 intact.
  const pendingBefore = db.prepare(`SELECT count(*) AS n FROM pending_jobs`).get().n;
  const pruneInfo = db.prepare(PRUNE_SQL).run();
  const pendingAfter = db.prepare(`SELECT count(*) AS n FROM pending_jobs`).get().n;
  const c5After = db.prepare(
    `SELECT count(*) AS n FROM pending_jobs WHERE job_id = 'job-c5'`
  ).get().n;
  const c1After = db.prepare(
    `SELECT count(*) AS n FROM pending_jobs WHERE job_id = 'job-c1'`
  ).get().n;

  expect(
    "PRUNE_SQL removed exactly 1 row (job-c5)",
    pruneInfo.changes === 1,
    `(pruneInfo.changes=${pruneInfo.changes})`
  );
  expect(
    "PRUNE_SQL left pending_jobs at expected count",
    pendingAfter === pendingBefore - 1,
    `(${pendingBefore} -> ${pendingAfter})`
  );
  expect("PRUNE_SQL removed job-c5", c5After === 0);
  expect("PRUNE_SQL preserved job-c1", c1After === 1);

  // Idempotency: running CLEAR_RESOLVED_SQL + PRUNE_SQL a second time
  // must be a no-op (the cost-guard must not delete rows that survived).
  const secondClear = db.prepare(CLEAR_RESOLVED_SQL).run();
  const secondPrune = db.prepare(PRUNE_SQL).run();
  expect(
    "CLEAR_RESOLVED_SQL is idempotent (second run = 0 changes)",
    secondClear.changes === 0,
    `(changes=${secondClear.changes})`
  );
  expect(
    "PRUNE_SQL is idempotent (second run = 0 changes)",
    secondPrune.changes === 0,
    `(changes=${secondPrune.changes})`
  );

  db.close();

  // Clean up the temp DB so the script is repeatable.
  if (existsSync(DB_PATH)) unlinkSync(DB_PATH);

  console.log("");
  console.log(`smoke-pending-jobs: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    console.log("failures:");
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main();
