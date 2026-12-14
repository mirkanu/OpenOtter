#!/usr/bin/env node
/**
 * The runtime checks for the show-upload-endpoint-in-settings change.
 *
 * The settings screen is fetched as the owner's browser would fetch it,
 * and the page is checked for what it carries and what it does not.
 *
 * Required env: BASE_URL, DATABASE_PATH, VERIFY_UPLOAD_TOKEN,
 * VERIFY_UPLOAD_BASE, VERIFY_CRON_SECRET, VERIFY_DRIVE_SECRET.
 */

import { readFileSync } from "node:fs";

const BASE_URL = process.env.BASE_URL ?? "";
const DB_PATH = process.env.DATABASE_PATH ?? "";
const TOKEN = process.env.VERIFY_UPLOAD_TOKEN ?? "";
const UPLOAD_BASE = process.env.VERIFY_UPLOAD_BASE ?? "";
const CRON_SECRET = process.env.VERIFY_CRON_SECRET ?? "";
const DRIVE_SECRET = process.env.VERIFY_DRIVE_SECRET ?? "";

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

async function main() {
  console.log(
    `show-upload-endpoint-in-settings: base URL ${BASE_URL}, db ${DB_PATH}`,
  );

  const expectedAddress = `${UPLOAD_BASE.replace(/\/+$/, "")}/${TOKEN}/`;

  // ---- The settings screen carries the address ----
  const page = await fetch(`${BASE_URL}/settings`);
  const html = await page.text();

  expect("the settings screen answers", page.status === 200, `status=${page.status}`);
  expect(
    "the settings screen carries the whole address",
    html.includes(expectedAddress),
    expectedAddress,
  );

  // ---- ...and it is at the top, above the form ----
  // The card's own markup, and the first heading of the settings form.
  // The flight payload repeats words from the page — "API keys" is in it
  // as part of a credential's description — so the form is found by its
  // heading markup, not by the bare words.
  const cardAt = html.indexOf('data-testid="upload-endpoint-url"');
  const formAt = html.indexOf(">API keys</h2>");
  expect(
    "the address is shown above the settings form",
    cardAt !== -1 && formAt !== -1 && cardAt < formAt,
    `card at ${cardAt}, form at ${formAt}`,
  );

  // ---- ...and it is not masked ----
  expect(
    "the address is shown in full, not masked",
    html.includes(`${TOKEN}/`),
  );

  // ---- The secret is not stored ----
  let database = "";
  try {
    database = readFileSync(DB_PATH, "latin1");
  } catch {
    // An unreadable database cannot prove anything either way.
  }
  expect(
    "the database holds no copy of the shared secret",
    database !== "" && !database.includes(TOKEN),
  );

  // ---- No other response carries it ----
  for (const path of ["/api/settings", "/api/settings/secret"]) {
    const response = await fetch(`${BASE_URL}${path}`);
    const body = await response.text();
    expect(
      `the ${path} response carries no shared secret`,
      !body.includes(TOKEN),
    );
  }

  // ---- The secrets that were never on the screen are still not ----
  expect("the settings screen carries no cron secret", !html.includes(CRON_SECRET));
  expect(
    "the settings screen carries no Drive credential",
    !html.includes(DRIVE_SECRET),
  );

  console.log("");
  if (failures.length === 0) {
    console.log(`show-upload-endpoint-in-settings: ${passed} checks passed`);
    process.exit(0);
  }
  console.log(
    `show-upload-endpoint-in-settings: ${failures.length} check(s) failed`,
  );
  process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
