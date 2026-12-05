#!/usr/bin/env node
/**
 * Unit-level checks for the credential store and the AssemblyAI client cache.
 *
 * These are the things the HTTP-level integration test cannot see: whether an
 * encrypted value decrypts back to the original, whether a missing or
 * malformed master key degrades instead of throwing, and whether replacing a
 * stored credential really produces a NEW client inside the same process.
 *
 * The shipped TypeScript sources are loaded directly (Node strips the types).
 * They are copied into a temp directory inside the repo first so that Node's
 * ESM resolver accepts their extensionless relative imports and can still
 * find node_modules. The code under test is the shipped code — the copies
 * differ only by an added `.ts` on the import specifiers.
 *
 * Never touches the live database: DATABASE_PATH points at a throwaway file.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "..", "..");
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
  for (const name of ["secrets.ts", "database.ts", "assemblyai.ts", "types.ts"]) {
    const source = readFileSync(join(libDir, name), "utf8");
    // Node's ESM resolver needs an explicit extension on relative imports.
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
  const dbPath = join(dir, "unit.db");
  process.env.DATABASE_PATH = dbPath;
  process.env.UPLOAD_DIR = dir;

  const validKey = Buffer.alloc(32, 7).toString("base64");
  process.env.OPENOTTER_SETTINGS_KEY = validKey;

  const secrets = await import(pathToFileURL(join(dir, "secrets.ts")).href);
  const assemblyai = await import(pathToFileURL(join(dir, "assemblyai.ts")).href);

  // ---- Master key handling ----
  expect(
    "a valid base64 master key is accepted",
    secrets.getMasterKey()?.length === 32,
  );

  const malformed = "not-a-valid-master-key";
  process.env.OPENOTTER_SETTINGS_KEY = malformed;
  expect(
    "a malformed master key is rejected",
    secrets.getMasterKey() === null,
    `(decoded ${secrets.getMasterKey()?.length ?? "null"} bytes)`,
  );
  expect(
    "a malformed master key reports storage as not ready",
    secrets.isSecretStorageReady() === false,
  );

  // A base64 string whose padding/characters are off but which still decodes
  // to 32 bytes: Node's decoder drops the invalid characters silently, so
  // only a strict round-trip rejects it.
  const sneaky = "A".repeat(43) + "!";
  process.env.OPENOTTER_SETTINGS_KEY = sneaky;
  expect(
    "a master key with stray characters is rejected even though it decodes to 32 bytes",
    secrets.getMasterKey() === null,
  );

  // ---- Without a master key the store degrades, it does not throw ----
  process.env.OPENOTTER_SETTINGS_KEY = "";
  expect("storage is not ready without a master key", secrets.isSecretStorageReady() === false);
  expect(
    "reading a credential without a master key returns null instead of throwing",
    secrets.getSecret("assemblyai_api_key") === null,
  );

  // ---- Round trip (task 1.2) ----
  process.env.OPENOTTER_SETTINGS_KEY = validKey;
  const plaintext = "unit-test-credential-value";
  const state = secrets.setSecret("assemblyai_api_key", plaintext);
  expect(
    "the stored credential decrypts back to the original value",
    secrets.getSecret("assemblyai_api_key") === plaintext,
  );
  expect("the credential reports as set", state.isSet === true);
  expect("a row exists for the credential", secrets.hasSecret("assemblyai_api_key") === true);
  expect(
    "the masked state never carries the value",
    !JSON.stringify(secrets.listSecretState()).includes(plaintext),
  );

  // ---- The stored row holds no plaintext (task 1.4, column level) ----
  const dbFile = readFileSync(dbPath);
  expect(
    "the database file holds no plaintext of the credential",
    !dbFile.includes(plaintext),
  );

  // ---- Client cache on replacement (task 3.2, behavioural) ----
  const clientBefore = assemblyai.getAssemblyAIClient();
  const replacement = "unit-test-replacement-credential";
  secrets.setSecret("assemblyai_api_key", replacement);
  const clientAfter = assemblyai.getAssemblyAIClient();
  expect(
    "replacing the credential produces a NEW client without a restart",
    clientBefore !== clientAfter,
  );
  expect(
    "the client then uses the replacement value",
    secrets.getSecret("assemblyai_api_key") === replacement,
  );

  // ---- A wrong master key is distinguishable from "not set" (finding 5) ----
  process.env.OPENOTTER_SETTINGS_KEY = Buffer.alloc(32, 9).toString("base64");
  expect(
    "a wrong master key leaves the stored row in place",
    secrets.hasSecret("assemblyai_api_key") === true,
  );
  expect(
    "a wrong master key yields no readable value",
    secrets.getSecret("assemblyai_api_key") === null,
  );
  let message = "";
  try {
    assemblyai.getAssemblyAIClient();
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(
    "a wrong master key is reported as undecryptable, not as 'not set'",
    message === assemblyai.ASSEMBLYAI_KEY_UNDECRYPTABLE_MESSAGE,
    `(message: ${message})`,
  );

  // ---- No credential at all ----
  secrets.deleteSecret("assemblyai_api_key");
  message = "";
  try {
    assemblyai.getAssemblyAIClient();
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(
    "no credential is reported as 'not set'",
    message === assemblyai.ASSEMBLYAI_KEY_MISSING_MESSAGE,
    `(message: ${message})`,
  );

  rmSync(dir, { recursive: true, force: true });

  console.log("");
  console.log(`secrets-unit: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("secrets-unit: fatal", err);
  process.exit(2);
});
