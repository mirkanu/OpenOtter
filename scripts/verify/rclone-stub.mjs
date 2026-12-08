#!/usr/bin/env node
/**
 * A stand-in for rclone, for the verifier.
 *
 * It understands the two commands the Drive transport uses:
 *
 *   lsjson <remote> [--files-only]  prints a JSON list of the files in the
 *                                  stub Drive folder
 *   copyto <remote:path> <local>    copies one file out of the stub Drive
 *
 * The stub Drive folder is a directory of real files, so the sizes and the
 * bytes are real and the hashes the ingest computes are real too. Nothing
 * here reaches the network and nothing touches a Google account.
 *
 * Environment:
 *   STUB_DRIVE_DIR     the directory that stands in for the owner's Drive
 *   STUB_RCLONE_CALLS  a file the calls are appended to, one JSON array per
 *                      line — so the test can see the arguments the
 *                      transport passed
 *
 * A file named `.fail-auth` in the Drive folder makes every command fail
 * the way a revoked credential does, so the test can see that an
 * authentication failure is reported as such.
 */

import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";

const DRIVE_DIR = process.env.STUB_DRIVE_DIR ?? "";
const CALLS = process.env.STUB_RCLONE_CALLS ?? "";

const args = process.argv.slice(2);
const command = args[0];
const positional = args.slice(1).filter((a) => !a.startsWith("--"));

if (CALLS) {
  appendFileSync(CALLS, `${JSON.stringify(args)}\n`);
}

function failAuth() {
  process.stderr.write(
    "2026/12/08 12:00:00 ERROR : error listing: couldn't list directory: googleapi: Error 401: Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.\n"
  );
  process.exit(1);
}

if (!DRIVE_DIR || !existsSync(DRIVE_DIR)) {
  process.stderr.write("rclone-stub: no stub Drive folder\n");
  process.exit(1);
}

if (existsSync(join(DRIVE_DIR, ".fail-auth"))) failAuth();

if (command === "lsjson") {
  // A slow listing, so the verifier can watch the ingest lock's heartbeat
  // while a run is in progress. Set with STUB_RCLONE_SLEEP_MS; zero in
  // normal use.
  const sleepMs = Number(process.env.STUB_RCLONE_SLEEP_MS ?? 0);
  if (sleepMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, sleepMs));
  }

  const items = [];
  for (const name of readdirSync(DRIVE_DIR).sort()) {
    if (name.startsWith(".")) continue;
    const full = join(DRIVE_DIR, name);
    if (!statSync(full).isFile()) continue;
    items.push({
      Path: name,
      Name: name,
      Size: statSync(full).size,
      MimeType: "audio/mp4",
      ModTime: "2026-12-08T10:00:00.000Z",
      IsDir: false,
      // A stable, opaque id — the same shape as a Google file id, and
      // DIFFERENT for every name: Drive gives two files with the same
      // contents different ids, and the ingest relies on that (a re-export
      // is a new file that happens to hold known bytes).
      ID: `drive-${createHash("sha256").update(name).digest("hex").slice(0, 16)}`,
    });
  }
  process.stdout.write(JSON.stringify(items, null, 1));
  process.exit(0);
}

if (command === "copyto") {
  const source = (positional[0] ?? "").replace(/^gdrive:/, "");
  const destination = positional[1] ?? "";
  if (!source || !destination) {
    process.stderr.write("rclone-stub: copyto needs a source and a destination\n");
    process.exit(1);
  }
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(DRIVE_DIR, basename(source)), destination);
  process.exit(0);
}

process.stderr.write(`rclone-stub: unsupported command ${command}\n`);
process.exit(1);
