import { NextRequest, NextResponse } from "next/server";
import { readdir, stat, unlink } from "fs/promises";
import path from "path";
import { getDatabase } from "@/lib/database";
import { deleteFile } from "@/lib/vercel-blob";
import { UPLOAD_DIR } from "@/lib/upload-paths";

export const dynamic = "force-dynamic";

// POST handler called by Cloudflare Cron Trigger.
// Security:
//   - Cloudflare Access sits in front of the public origin (see CRON_DOC.md).
//     The trigger carries CF-Access-Client-Id/Secret headers so Access lets
//     it through.
//   - This route additionally requires `x-cron-secret` matching CRON_SECRET
//     from /home/services/.env.production. Defense in depth: if Access is
//     misconfigured or bypassed, the secret still gates writes.
export async function POST(request: NextRequest) {
  if (request.headers.get("x-cron-secret") !== process.env.CRON_SECRET) {
    return new NextResponse("forbidden", { status: 403 });
  }

  const start = Date.now();
  const db = getDatabase();

  // --- Pass 1: DB rows past delete_after whose pin has lapsed. ---
  // Pin semantics: each click on /pin sets pinned_until = now + 30 days, so a
  // recording is exempt from cleanup only WHILE that window is open. Filtering
  // on the sticky `pinned` flag instead would exempt a once-pinned row forever,
  // because nothing ever resets it to 0.
  const stale = db
    .prepare(
      `SELECT id, filepath FROM recordings
       WHERE (pinned_until IS NULL OR pinned_until < datetime('now'))
         AND delete_after IS NOT NULL
         AND delete_after < datetime('now')`
    )
    .all() as Array<{ id: string; filepath: string }>;

  let deletedRows = 0;
  for (const row of stale) {
    if (row.filepath) {
      try {
        await deleteFile(row.filepath);
      } catch (e) {
        console.warn(`[cleanup] unlink failed for ${row.filepath}:`, e);
      }
    }
    db.prepare("DELETE FROM recordings WHERE id = ?").run(row.id);
    deletedRows++;
  }

  // --- Pass 2: orphan files in UPLOAD_DIR. ---
  // A file is "orphan" if no recording row references it AND its mtime is
  // older than the configured retention cutoff. Both signals are required:
  //   - not-referenced catches uploads that never finished transcribing
  //   - old-mtime protects against racing in-flight uploads of brand-new files
  const referenced = new Set(
    (
      db
        .prepare("SELECT filepath FROM recordings WHERE filepath IS NOT NULL")
        .all() as Array<{ filepath: string }>
    ).map((r) => r.filepath)
  );

  const retentionDays = parseInt(
    (
      db
        .prepare("SELECT value FROM settings WHERE key = 'default_retention_days'")
        .get() as { value: string } | undefined
    )?.value ?? "7",
    10
  );
  const cutoffMs = Date.now() - retentionDays * 86400000;

  let deletedFiles = 0;
  let entries: string[] = [];
  try {
    entries = await readdir(UPLOAD_DIR);
  } catch (e) {
    console.warn(`[cleanup] readdir failed for ${UPLOAD_DIR}:`, e);
  }
  for (const name of entries) {
    if (name.startsWith(".")) continue; // skip hidden/temp files
    const full = path.join(UPLOAD_DIR, name);
    if (referenced.has(full)) continue;
    try {
      const st = await stat(full);
      if (st.isFile() && st.mtimeMs < cutoffMs) {
        await unlink(full);
        deletedFiles++;
      }
    } catch (e) {
      console.warn(`[cleanup] orphan stat/unlink failed for ${full}:`, e);
    }
  }

  const durationMs = Date.now() - start;
  console.log(
    `[cleanup] done in ${durationMs}ms — ${deletedRows} rows, ${deletedFiles} files`
  );
  return NextResponse.json({ ok: true, deletedRows, deletedFiles, durationMs });
}
