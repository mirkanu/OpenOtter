#!/usr/bin/env node
/**
 * Unit-level checks for the auto-ingest-from-cloud-folder change.
 *
 * These are the things the HTTP-level integration test cannot see: how a
 * file's bytes are hashed, how the format filter decides, how the Drive
 * id is recovered from an inbox file name, and what the ingest's own
 * table records.
 *
 * The shipped TypeScript sources are loaded directly (Node strips the
 * types). They are copied into a temp directory inside the repo first so
 * that Node's ESM resolver accepts their extensionless relative imports
 * and can still find node_modules. The code under test is the shipped
 * code — the copies differ only by an added `.ts` on the import
 * specifiers.
 *
 * Never touches the live database: DATABASE_PATH points at a throwaway
 * file. Never reaches the network: nothing here calls AssemblyAI or
 * rclone.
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
  const names = [
    "audio-formats.ts",
    "upload-paths.ts",
    "database.ts",
    "ingested-files.ts",
    "drive-config.ts",
    "types.ts",
  ];
  for (const name of names) {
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
  const dbPath = join(dir, "ingest.db");
  process.env.DATABASE_PATH = dbPath;
  process.env.UPLOAD_DIR = dir;
  process.env.INGEST_INBOX_DIR = join(dir, "inbox");
  process.env.OPENOTTER_SETTINGS_KEY = Buffer.alloc(32, 7).toString("base64");

  const audioFormats = await import(
    pathToFileURL(join(dir, "audio-formats.ts")).href
  );
  const ingestedFiles = await import(
    pathToFileURL(join(dir, "ingested-files.ts")).href
  );
  const database = await import(pathToFileURL(join(dir, "database.ts")).href);

  // ---- The format filter ----
  expect(
    "a .m4a file is audio",
    audioFormats.isSupportedAudioFilename("recording.m4a"),
  );
  expect(
    "a .mp3 file is audio",
    audioFormats.isSupportedAudioFilename("recording.mp3"),
  );
  expect(
    "a .wav file is audio",
    audioFormats.isSupportedAudioFilename("recording.wav"),
  );
  expect(
    "a .aac file is audio",
    audioFormats.isSupportedAudioFilename("recording.aac"),
  );
  expect(
    "a .mp4 file is audio",
    audioFormats.isSupportedAudioFilename("recording.mp4"),
  );
  expect(
    "the metadata sidecar the recording app writes is not audio",
    !audioFormats.isSupportedAudioFilename("recording.m4a.json"),
  );
  expect(
    "a text file is not audio",
    !audioFormats.isSupportedAudioFilename("notes.txt"),
  );
  expect(
    "a file with no extension is not audio",
    !audioFormats.isSupportedAudioFilename("recording"),
  );
  expect(
    "the extension is read case-insensitively",
    audioFormats.isSupportedAudioFilename("RECORDING.M4A"),
  );
  expect(
    "the extension comes back lowercase, with the dot",
    audioFormats.audioExtension("Recording.M4A") === ".m4a",
    audioFormats.audioExtension("Recording.M4A"),
  );
  expect(
    "a file with no extension has no extension",
    audioFormats.audioExtension("recording") === "",
  );

  // ---- The inbox path ----
  const uploadPaths = await import(pathToFileURL(join(dir, "upload-paths.ts")).href);
  expect(
    "the inbox sits beside the upload directory",
    uploadPaths.INGEST_INBOX_DIR === join(dir, "inbox"),
    uploadPaths.INGEST_INBOX_DIR,
  );

  // ---- The migration ----
  database.getDatabase();
  const db = new Database(dbPath, { fileMustExist: true });
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  expect("the ingested_files table exists", tables.includes("ingested_files"));

  const columns = db
    .prepare("PRAGMA table_info(ingested_files)")
    .all()
    .map((c) => c.name);
  for (const column of [
    "drive_id",
    "sha256",
    "source_path",
    "local_path",
    "filename",
    "ingested_at",
  ]) {
    expect(
      `the ingested_files table has a ${column} column`,
      columns.includes(column),
      `columns=${columns.join(",")}`,
    );
  }

  // ---- The lookups ----
  expect(
    "a Drive id nobody has seen is not ingested",
    !ingestedFiles.hasTakenInDriveId("drive-id-1"),
  );
  expect(
    "a hash nobody has seen is not ingested",
    !ingestedFiles.hasIngestedSha256("a".repeat(64)),
  );

  ingestedFiles.recordTransferring({
    driveId: "drive-id-1",
    sourcePath: "gdrive:recording.m4a",
    localPath: "/tmp/inbox/drive-id-1__recording.m4a",
    filename: "recording.m4a",
  });

  expect(
    "a claimed but unfetched file has NOT been taken in",
    !ingestedFiles.hasTakenInDriveId("drive-id-1"),
  );

  const row = ingestedFiles.findByDriveId("drive-id-1");
  expect("the claim is recorded", Boolean(row), JSON.stringify(row));
  expect("the claim keeps the original filename", row?.filename === "recording.m4a");
  expect(
    "the claim is found by the path it was fetched to",
    ingestedFiles.findByLocalPath("/tmp/inbox/drive-id-1__recording.m4a")?.drive_id ===
      "drive-id-1",
  );

  ingestedFiles.markCopied(row.id, "/tmp/inbox/drive-id-1__recording.m4a", "recording.m4a");
  expect(
    "a fetched file HAS been taken in",
    ingestedFiles.hasTakenInDriveId("drive-id-1"),
  );

  ingestedFiles.markIngested(row.id, "b".repeat(64), "/uploads/bbbb.m4a");
  expect(
    "a transcribed file's bytes are recognised",
    ingestedFiles.hasIngestedSha256("b".repeat(64)),
  );
  expect(
    "a transcribed file HAS been taken in",
    ingestedFiles.hasTakenInDriveId("drive-id-1"),
  );
  expect(
    "the row keeps the source path it came from",
    ingestedFiles.findByDriveId("drive-id-1")?.source_path === "gdrive:recording.m4a",
  );
  expect(
    "the row remembers when it was ingested",
    Boolean(ingestedFiles.findByDriveId("drive-id-1")?.ingested_at),
  );

  // A second export of the same recording: a different Drive id, the same
  // bytes. It is a different file, so it is fetched, but the bytes are
  // known, so it is not transcribed again.
  ingestedFiles.recordTransferring({
    driveId: "drive-id-2",
    sourcePath: "gdrive:recording copy.m4a",
    localPath: "/tmp/inbox/drive-id-2__recording copy.m4a",
    filename: "recording copy.m4a",
  });
  ingestedFiles.markCopied(
    ingestedFiles.findByDriveId("drive-id-2").id,
    "/tmp/inbox/drive-id-2__recording copy.m4a",
    "recording copy.m4a",
  );
  expect(
    "a second export is a different file and IS fetched",
    ingestedFiles.hasTakenInDriveId("drive-id-2"),
  );
  expect(
    "a second export does not make the bytes unknown",
    ingestedFiles.hasIngestedSha256("b".repeat(64)),
  );

  // ---- A file with no Drive id ----
  ingestedFiles.recordIngestedFile({
    sha256: "c".repeat(64),
    localPath: "/uploads/cccc.m4a",
    filename: "hand-dropped.m4a",
  });
  expect(
    "a hand-dropped file's bytes are recognised",
    ingestedFiles.hasIngestedSha256("c".repeat(64)),
  );
  expect(
    "a hand-dropped file has no Drive id",
    ingestedFiles.findByLocalPath("/uploads/cccc.m4a")?.drive_id === null,
  );

  // ---- The Drive source refuses to run without the folder pin ----
  // A remote with no folder pinned reads the WHOLE Drive. The spec says
  // the system reads one folder, so the app refuses to run the transport
  // without the pin rather than trusting the owner's configuration.
  const driveConfig = await import(
    pathToFileURL(join(dir, "drive-config.ts")).href
  );

  const saved = { ...process.env };
  const setDriveEnv = (overrides) => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("RCLONE_CONFIG_GDRIVE_")) delete process.env[key];
    }
    for (const [key, value] of Object.entries(overrides)) {
      process.env[key] = value;
    }
  };

  const complete = {
    RCLONE_CONFIG_GDRIVE_TYPE: "drive",
    RCLONE_CONFIG_GDRIVE_CLIENT_ID: "client-id",
    RCLONE_CONFIG_GDRIVE_CLIENT_SECRET: "client-secret",
    RCLONE_CONFIG_GDRIVE_TOKEN: '{"refresh_token":"token"}',
    RCLONE_CONFIG_GDRIVE_SCOPE: "drive.readonly",
    RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID: "folder-id",
  };

  setDriveEnv(complete);
  expect(
    "a complete Drive configuration is accepted",
    driveConfig.isDriveConfigured() === true,
    String(driveConfig.driveConfigurationProblem()),
  );
  expect(
    "a complete Drive configuration has no problem to report",
    driveConfig.driveConfigurationProblem() === null,
    String(driveConfig.driveConfigurationProblem()),
  );

  // The pin.
  setDriveEnv({ ...complete, RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID: "" });
  expect(
    "a Drive configuration with no folder pin is refused",
    driveConfig.isDriveConfigured() === false,
  );
  expect(
    "the refusal names the missing folder pin",
    (driveConfig.driveConfigurationProblem() ?? "").includes(
      "RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID"
    ),
    String(driveConfig.driveConfigurationProblem()),
  );

  // The scope.
  setDriveEnv({ ...complete, RCLONE_CONFIG_GDRIVE_SCOPE: "drive" });
  expect(
    "a Drive configuration that can write is refused",
    driveConfig.isDriveConfigured() === false,
  );
  expect(
    "the refusal names the scope",
    (driveConfig.driveConfigurationProblem() ?? "").includes("drive.readonly"),
    String(driveConfig.driveConfigurationProblem()),
  );

  // The token.
  setDriveEnv({ ...complete, RCLONE_CONFIG_GDRIVE_TOKEN: "" });
  expect(
    "a Drive configuration with no token is refused",
    driveConfig.isDriveConfigured() === false,
  );

  // Nothing at all.
  setDriveEnv({});
  expect(
    "no Drive configuration at all is switched off, not broken",
    driveConfig.isDriveConfigured() === false,
  );

  // The scrub.
  setDriveEnv(complete);
  const scrubbed = driveConfig.scrubDriveSecrets(
    `token=${complete.RCLONE_CONFIG_GDRIVE_TOKEN} secret=${complete.RCLONE_CONFIG_GDRIVE_CLIENT_SECRET}`
  );
  expect(
    "the scrub removes the token",
    !scrubbed.includes(complete.RCLONE_CONFIG_GDRIVE_TOKEN),
    scrubbed,
  );
  expect(
    "the scrub removes the client secret",
    !scrubbed.includes(complete.RCLONE_CONFIG_GDRIVE_CLIENT_SECRET),
    scrubbed,
  );

  process.env = saved;

  // ---- The migration is idempotent ----
  const before = db.prepare("SELECT count(*) n FROM ingested_files").get().n;
  const columnsBefore = db
    .prepare("PRAGMA table_info(ingested_files)")
    .all()
    .map((c) => c.name)
    .join(",");

  db.close();
  // A fresh module instance, so the migration really runs again.
  const second = await import(
    `${pathToFileURL(join(dir, "database.ts")).href}?second=1`
  );
  second.getDatabase();

  const after = new Database(dbPath, { fileMustExist: true });
  expect(
    "the second run leaves the rows alone",
    after.prepare("SELECT count(*) n FROM ingested_files").get().n === before,
  );
  expect(
    "the second run leaves the columns alone",
    after
      .prepare("PRAGMA table_info(ingested_files)")
      .all()
      .map((c) => c.name)
      .join(",") === columnsBefore,
  );
  expect(
    "the ingested_files table survives the second run",
    after
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => r.name)
      .includes("ingested_files"),
  );
  after.close();

  rmSync(dir, { recursive: true, force: true });

  console.log("");
  console.log(`ingest-unit: ${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.log(`  - ${f}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error("ingest-unit: fatal", err);
  process.exit(2);
});
