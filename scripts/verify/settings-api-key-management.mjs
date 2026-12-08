#!/usr/bin/env node
/**
 * Integration checks for the settings-api-key-management change.
 *
 * Drives the running app over HTTP and inspects the SQLite file it wrote.
 * Never touches the live database and never makes a paid call: the only
 * upstream call attempted is a transcription with a deliberately missing file,
 * which fails locally before AssemblyAI is reached.
 *
 * Usage:
 *   node scripts/verify/settings-api-key-management.mjs            # master key present
 *   node scripts/verify/settings-api-key-management.mjs --no-key   # master key absent
 *
 * Required env: BASE_URL, DATABASE_PATH, MASTER_KEY (base64, optional when
 * --no-key is passed).
 */

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

const BASE_URL = process.env.BASE_URL ?? "http://127.0.0.1:3111";
const DB_PATH = process.env.DATABASE_PATH ?? "";
const NO_KEY = process.argv.includes("--no-key");
const BAD_KEY = process.argv.includes("--bad-key");
const PLAINTEXT = "verify-secret-value-0123456789";

const repo = resolve(import.meta.dirname, "..", "..");

/**
 * The eligible credentials, read from the shipped source.
 *
 * The list is read rather than hard-coded because it grows: the Resend key
 * joined it when transcript emails landed, and a hard-coded count would have
 * failed then. The source is the only place that knows the list.
 */
function eligibleCredentialNames() {
  const source = readFileSync(join(repo, "src", "lib", "secrets.ts"), "utf8");
  const block = source.slice(
    source.indexOf("ELIGIBLE_CREDENTIALS"),
    source.indexOf("];", source.indexOf("ELIGIBLE_CREDENTIALS"))
  );
  return [...block.matchAll(/name:\s*"([^"]+)"/g)].map((m) => m[1]);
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

function fingerprintOf(value) {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 8);
}

async function main() {
  console.log(`settings-api-key-management: base URL ${BASE_URL}, db ${DB_PATH}`);

  // ---- GET /api/settings ----
  const getRes = await fetch(`${BASE_URL}/api/settings`);
  const getBody = await getRes.text();
  expect("GET /api/settings returns 200", getRes.status === 200, `status=${getRes.status}`);

  const settings = JSON.parse(getBody);
  expect(
    "GET /api/settings reports secret storage state",
    typeof settings.secret_storage_ready === "boolean",
    `secret_storage_ready=${settings.secret_storage_ready}`,
  );
  const eligible = eligibleCredentialNames();
  expect(
    "GET /api/settings lists the eligible credentials",
    Array.isArray(settings.secrets) &&
      settings.secrets.length === eligible.length &&
      eligible.every((name) => settings.secrets.some((s) => s.name === name)),
    `secrets=${JSON.stringify(settings.secrets?.map((s) => s.name))} eligible=${JSON.stringify(eligible)}`,
  );
  expect(
    "the AssemblyAI key is among the eligible credentials",
    settings.secrets?.some((s) => s.name === "assemblyai_api_key"),
  );
  expect(
    "GET /api/settings leaks no credential value",
    !getBody.includes(PLAINTEXT),
  );

  if (NO_KEY || BAD_KEY) {
    // ---- Master key absent or malformed: storage is disabled ----
    expect(
      "secret storage is reported as not initialised",
      settings.secret_storage_ready === false,
      `secret_storage_ready=${settings.secret_storage_ready}`,
    );

    const putRes = await fetch(`${BASE_URL}/api/settings/secret`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "assemblyai_api_key", value: PLAINTEXT }),
    });
    const putBody = await putRes.text();
    expect(
      "storing a credential is refused when the master key is absent",
      putRes.status === 503,
      `status=${putRes.status} body=${putBody}`,
    );
    expect(
      "the refusal message names the missing master key",
      putBody.includes("OPENOTTER_SETTINGS_KEY"),
    );

    const db = new Database(DB_PATH, { fileMustExist: true });
    const row = db.prepare("SELECT count(*) AS n FROM secrets").get();
    db.close();
    expect("no row was written while storage was disabled", row.n === 0, `rows=${row.n}`);

    const html = await (await fetch(`${BASE_URL}/settings`)).text();
    expect(
      "the settings page shows the not-initialised notice",
      html.includes("Secret storage is not initialised"),
    );

    console.log("");
    console.log(`settings-api-key-management: ${passed} passed, ${failures.length} failed`);
    if (failures.length > 0) {
      for (const f of failures) console.log(`  - ${f}`);
      process.exit(1);
    }
    process.exit(0);
  }

  // ---- Storing a credential ----
  const badName = await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "not_a_credential", value: PLAINTEXT }),
  });
  expect("an unknown credential name is rejected", badName.status === 400, `status=${badName.status}`);

  const emptyValue = await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "assemblyai_api_key", value: "" }),
  });
  expect("an empty credential value is rejected", emptyValue.status === 400, `status=${emptyValue.status}`);

  const putRes = await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "assemblyai_api_key", value: PLAINTEXT }),
  });
  const putBody = await putRes.text();
  expect("storing a credential succeeds", putRes.status === 200, `status=${putRes.status} body=${putBody}`);
  expect("the response does not echo the credential value", !putBody.includes(PLAINTEXT));

  const stored = JSON.parse(putBody).secret;
  expect("the stored credential reports as set", stored?.isSet === true);
  expect(
    "the fingerprint is the first 8 hex chars of the SHA-256 of the plaintext",
    stored?.fingerprint === fingerprintOf(PLAINTEXT),
    `fingerprint=${stored?.fingerprint} expected=${fingerprintOf(PLAINTEXT)}`,
  );

  // ---- At rest ----
  // The database runs in WAL mode, so a freshly written row lives in the -wal
  // sidecar until a checkpoint. Grep every file of the database, not just the
  // main one, or this check passes for a database that stores plaintext.
  const dbFiles = [DB_PATH, `${DB_PATH}-wal`, `${DB_PATH}-shm`];
  for (const file of dbFiles) {
    let exists = true;
    try {
      readFileSync(file);
    } catch {
      exists = false;
    }
    if (!exists) continue;
    expect(
      `the plaintext is not present in ${file.split("/").pop()}`,
      !readFileSync(file).includes(PLAINTEXT),
    );
  }

  const db = new Database(DB_PATH, { fileMustExist: true });
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'secrets'")
    .all();
  expect("the secrets table exists", tables.length === 1);
  const row = db.prepare("SELECT * FROM secrets WHERE name = ?").get("assemblyai_api_key");
  db.close();
  expect("a row exists for the credential", Boolean(row));
  expect("the stored ciphertext is not the plaintext", row?.ciphertext !== PLAINTEXT);
  expect("the stored row keeps the plaintext out of every column", !Object.values(row ?? {}).includes(PLAINTEXT));
  expect("the stored fingerprint matches", row?.fingerprint === fingerprintOf(PLAINTEXT));

  // ---- A rejected write leaves the stored credential untouched (task 2.2) ----
  const badWrite = await fetch(`${BASE_URL}/api/settings/secret`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "assemblyai_api_key", value: "" }),
  });
  expect("an empty value is still rejected after a value is stored", badWrite.status === 400);

  const db2 = new Database(DB_PATH, { fileMustExist: true });
  const rowAfter = db2.prepare("SELECT * FROM secrets WHERE name = ?").get("assemblyai_api_key");
  db2.close();
  expect(
    "the rejected write left the stored credential unchanged",
    rowAfter?.ciphertext === row?.ciphertext &&
      rowAfter?.fingerprint === row?.fingerprint &&
      rowAfter?.updated_at === row?.updated_at,
  );

  // ---- Read back: masked only ----
  const reread = await (await fetch(`${BASE_URL}/api/settings`)).text();
  expect("GET /api/settings after storing leaks no value", !reread.includes(PLAINTEXT));
  expect(
    "GET /api/settings after storing reports the credential as set",
    JSON.parse(reread).secrets?.[0]?.isSet === true,
  );

  const html = await (await fetch(`${BASE_URL}/settings`)).text();
  expect("the settings page renders the API keys section", html.includes("API keys"));
  expect("the settings page shows the fingerprint", html.includes(fingerprintOf(PLAINTEXT)));
  expect("the settings page never renders the credential value", !html.includes(PLAINTEXT));

  // ---- Runtime consumption ----
  const transcribeRes = await fetch(`${BASE_URL}/api/transcribe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filepath: "/tmp/openotter-verify-missing-file.m4a",
      filename: "missing.m4a",
    }),
  });
  const transcribeBody = await transcribeRes.text();
  expect(
    "a stored credential is used (the failure is not 'key not set')",
    !transcribeBody.includes("AssemblyAI API key is not set"),
    `body=${transcribeBody}`,
  );

  // ---- Clearing ----
  const delRes = await fetch(`${BASE_URL}/api/settings/secret?name=assemblyai_api_key`, {
    method: "DELETE",
  });
  const delBody = await delRes.text();
  expect("clearing a credential succeeds", delRes.status === 200, `status=${delRes.status} body=${delBody}`);
  expect(
    "clearing a credential reports it as not set",
    JSON.parse(delBody).secret?.isSet === false,
  );

  const db3 = new Database(DB_PATH, { fileMustExist: true });
  const after = db3.prepare("SELECT count(*) AS n FROM secrets").get();
  db3.close();
  expect("the stored row is gone after clearing", after.n === 0, `rows=${after.n}`);

  // ---- Missing credential is reported clearly ----
  const transcribeNoKey = await fetch(`${BASE_URL}/api/transcribe`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      filepath: "/tmp/openotter-verify-missing-file.m4a",
      filename: "missing.m4a",
    }),
  });
  const noKeyBody = await transcribeNoKey.text();
  expect(
    "a transcription without a stored credential names the missing credential",
    noKeyBody.includes("AssemblyAI API key is not set"),
    `body=${noKeyBody}`,
  );

  console.log("");
  console.log(`settings-api-key-management: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("settings-api-key-management: fatal", err);
  process.exit(2);
});
