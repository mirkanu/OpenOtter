/**
 * A browser check for the settings screen — the client-side behaviour the
 * HTTP verifier cannot see: the Email section renders, the target address
 * saves, an invalid address is refused, and the credential input clears
 * itself after a save.
 *
 * Playwright is not a dependency of this project — it is not needed to run
 * the app, only to check its UI. The path to an installed copy is taken from
 * PLAYWRIGHT_PATH, then from the usual places, and the check SKIPS (rather
 * than failing) when there is none.
 *
 * Run with:
 *   node scripts/verify/settings-ui-check.mjs http://127.0.0.1:3131
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const BASE = process.argv[2] ?? "http://127.0.0.1:3131";

const CANDIDATE_PLAYWRIGHT_PATHS = [
  process.env.PLAYWRIGHT_PATH,
  resolve(import.meta.dirname, "..", "..", "node_modules", "playwright", "index.mjs"),
  "/home/gsd/infra/node_modules/playwright/index.mjs",
].filter(Boolean);

const playwrightPath = CANDIDATE_PLAYWRIGHT_PATHS.find((p) => existsSync(p));

if (!playwrightPath) {
  console.log("  SKIP  no Playwright installation found — set PLAYWRIGHT_PATH to run the browser checks");
  console.log("");
  console.log("settings-ui-check: skipped");
  process.exit(0);
}

const { chromium } = await import(pathToFileURL(playwrightPath).href);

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

const browser = await chromium.launch();
const page = await browser.newPage();

/** The text of the toasts currently on screen. */
async function toasts() {
  return page.locator("[data-sonner-toast]").allTextContents();
}

/**
 * The newest toast. A toast lingers for its duration, so an earlier case's
 * message can still be on screen — the newest one is the one this action
 * produced.
 */
async function newestToast() {
  const all = await toasts();
  return all.length > 0 ? all[all.length - 1] : "";
}

/**
 * Dismisses every toast, so one case cannot colour the next. A toast that
 * lingers would otherwise make the next assertion read the previous case's
 * message.
 */
async function dismissToasts() {
  for (let attempt = 0; attempt < 10; attempt++) {
    const closers = page.locator("[data-sonner-toast] button");
    const count = await closers.count();
    if (count === 0) break;
    for (let i = 0; i < count; i++) {
      await closers.first().click().catch(() => {});
    }
    await page.waitForTimeout(300);
  }
  await page.waitForTimeout(500);
}

try {
  await page.goto(`${BASE}/settings`, { waitUntil: "networkidle" });

  // ---- The sections ----
  const headings = await page.locator("h2").allTextContents();
  expect("the API keys section is present", headings.includes("API keys"), headings.join(" | "));
  expect("the Email section is present", headings.includes("Email"), headings.join(" | "));

  // Which credential sits under which section. The section is the element
  // that CONTAINS the heading, so it is located by heading and then taken
  // to its parent (a text match would also match every ancestor).
  const sectionWith = async (headingText) => {
    const heading = page.locator("h2", { hasText: headingText });
    return heading.locator("xpath=..");
  };

  const emailText = await (await sectionWith("Email")).textContent();
  expect("the Email section holds the Resend key", emailText.includes("Resend API key"));
  expect("the Email section does not hold the AssemblyAI key", !emailText.includes("AssemblyAI API key"));

  const apiText = await (await sectionWith("API keys")).textContent();
  expect("the API keys section holds the AssemblyAI key", apiText.includes("AssemblyAI API key"));
  expect("the API keys section does not hold the Resend key", !apiText.includes("Resend API key"));

  // ---- The target address field ----
  const addressInput = page.locator('input[type="email"]');
  expect("the target address field is an email input", (await addressInput.count()) === 1);
  expect(
    "the target address field is labelled",
    (await page.locator('label:has-text("Target email address")').count()) === 1
  );

  // ---- An invalid address is refused ----
  await dismissToasts();
  await addressInput.fill("not-an-address");
  await page.locator('button:has-text("Save address")').click();
  await page.waitForTimeout(1000);
  const invalidToasts = await toasts();
  expect(
    "an invalid address shows an error toast",
    invalidToasts.some((t) => /valid email address/i.test(t)),
    JSON.stringify(invalidToasts)
  );

  // ---- A valid address saves ----
  // The error toast above lingers for its own duration and the toast stack
  // is not in chronological order, so it is waited out rather than
  // distinguished.
  await page.waitForTimeout(5000);
  const good = "ui-check@example.com";
  await addressInput.fill(good);
  await page.locator('button:has-text("Save address")').click();
  await page.waitForTimeout(1000);
  const savedToasts = await toasts();
  expect(
    "a valid address is accepted",
    savedToasts.some((t) => /saved/i.test(t)) &&
      !savedToasts.some((t) => /valid email address/i.test(t)),
    JSON.stringify(savedToasts)
  );

  // The stored value comes back from the server on the next load.
  await page.reload({ waitUntil: "networkidle" });
  const reloaded = await page.locator('input[type="email"]').inputValue();
  expect("the saved address is reloaded from the server", reloaded === good, `value=${reloaded}`);

  // ---- The credential input clears itself after a save ----
  // The Resend field is the second password input; its Save button is the
  // one in the same row, not the first "Save" on the page.
  const resendInput = page.locator('input[type="password"]').nth(1);
  const secretValue = "ui-check-secret-value";
  await resendInput.fill(secretValue);

  const row = resendInput.locator("xpath=ancestor::div[contains(@class,'space-y-2')][1]");
  const rowButtons = await row.locator("button").allTextContents();
  expect("the Resend row has its own Save button", rowButtons.includes("Save"), JSON.stringify(rowButtons));

  await row.locator('button:has-text("Save")').first().click();
  await page.waitForTimeout(1200);

  const cleared = await resendInput.inputValue();
  expect("the credential input clears after a save", cleared === "", `value=${JSON.stringify(cleared)}`);

  const pageHtml = await page.content();
  expect("the credential value is not in the page", !pageHtml.includes(secretValue));

  // ---- The fingerprint is shown instead ----
  const afterSecret = await page.locator("body").textContent();
  expect("the credential reports as set", afterSecret.includes("set ·"));

  // ---- Clearing the credential ----
  await dismissToasts();
  const clearButton = row.locator('button:has-text("Clear")');
  expect("a Clear button appears once the credential is set", (await clearButton.count()) === 1);
  page.once("dialog", (d) => d.accept());
  await clearButton.click();
  await page.waitForTimeout(1200);
  const afterClear = await page.locator("body").textContent();
  expect("the credential reports as not set after clearing", /Resend API key\s*not set/.test(afterClear.replace(/\s+/g, " ")));

  await browser.close();
} catch (err) {
  failures.push(`fatal: ${err instanceof Error ? err.message : String(err)}`);
  console.error("settings-ui-check: fatal", err);
  await browser.close();
}

console.log("");
console.log(`settings-ui-check: ${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
process.exit(0);
