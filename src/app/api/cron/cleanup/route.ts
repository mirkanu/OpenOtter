import { NextRequest, NextResponse } from "next/server";
import { readdir, stat, unlink } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { getDatabase } from "@/lib/database";
import { UPLOAD_DIR } from "@/lib/upload-paths";
import { reconcilePendingJobs } from "@/lib/pending-jobs";
import { retryUnsentTranscripts } from "@/lib/email";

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

  // --- Pass 0: reconcile abandoned transcription jobs (261021-mlt). ---
  // MUST run before Pass 1 and Pass 2:
  //   - Pass 2 builds its `referenced` set from recordings. Reconciling first
  //     means a recovered transcript's audio file is in that set in the same
  //     run and can never be misclassified as an orphan.
  //   - Pass 1 cannot touch a row reconcile just created: saveRecording sets
  //     delete_after to now + default_retention_days, so a fresh row is never
  //     past its retention horizon.
  // Wrapped because an uncaught throw here would abort Pass 1 and Pass 2
  // entirely and silently delay audio expiry.
  let reconcile = { reconciled: 0, stillRunning: 0, errors: 0, pruned: 0 };
  try {
    reconcile = await reconcilePendingJobs();
    if (reconcile.reconciled > 0 || reconcile.errors > 0 || reconcile.pruned > 0) {
      console.log(`[cleanup] reconcile: ${JSON.stringify(reconcile)}`);
    }
  } catch (e) {
    console.warn("[cleanup] reconcile pass failed, continuing to Pass 1:", e);
  }

  // --- Pass 1: DB rows past delete_after whose pin has lapsed. ---
  // Pin semantics: each click on /pin sets pinned_until = now + 30 days, so a
  // recording is exempt from cleanup only WHILE that window is open. Filtering
  // on the sticky `pinned` flag instead would exempt a once-pinned row forever,
  // because nothing ever resets it to 0.
  //
  // Pass 1 deletes only audio files and marks the row audio_expired=1.
  // Transcript data (utterances, speakers, dates, confidence) is preserved
  // because the user wants transcripts permanent — only the bulky audio
  // blobs are disposable. The pre-2026-10-21 version of this route dropped
  // the entire row along with the audio file and lost ~36 transcripts in its
  // first boot run.
  //
  // The `audio_expired = 0` filter makes Pass 1 idempotent: already-expired
  // rows are skipped on every subsequent cron hit (no re-unlink).
  const stale = db
    .prepare(
      `SELECT id, filepath FROM recordings
       WHERE (pinned_until IS NULL OR pinned_until < datetime('now'))
         AND delete_after IS NOT NULL
         AND delete_after < datetime('now')
         AND (audio_expired IS NULL OR audio_expired = 0)`
    )
    .all() as Array<{ id: string; filepath: string }>;

  let expiredRows = 0;
  for (const row of stale) {
    if (!row.filepath) continue;
    try {
      // Raw fs.unlink — throws on failure (including ENOENT). Using
      // deleteFile() here would silently swallow every error and the row
      // could be flipped to audio_expired=1 even when the file never went
      // away (file leaks forever; UI hides a still-playable file).
      await unlink(row.filepath);
    } catch (e: any) {
      if (e?.code !== "ENOENT") {
        console.warn(`[cleanup] pass1 unlink failed ${row.filepath}: ${e?.message ?? e}`);
        continue; // do NOT mark expired; retry next run
      }
      // ENOENT: file is already gone — fall through to the UPDATE.
    }
    if (!existsSync(row.filepath)) {
      db.prepare(
        "UPDATE recordings SET audio_expired = 1, updated_at = datetime('now') WHERE id = ?"
      ).run(row.id);
      expiredRows++;
    } else {
      console.warn(
        `[cleanup] pass1 unlink did not remove file ${row.filepath} — leaving audio_expired unchanged`
      );
    }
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

  // --- Pass 3: retry transcript emails that never went out. ---
  // A send that failed (provider down, key missing) leaves the recording
  // un-emailed. This pass retries the ones that finished within the last
  // day; older ones are dropped rather than mailed weeks later.
  let emailRetry = { sent: 0, failed: 0, skipped: 0, pending: 0 };
  try {
    emailRetry = await retryUnsentTranscripts();
    if (emailRetry.sent > 0 || emailRetry.failed > 0) {
      console.log(`[cleanup] email retry: ${JSON.stringify(emailRetry)}`);
    }
    // `pending` counts every transcript still waiting, including any beyond
    // the per-run limit — so an overflow shows up rather than passing
    // unnoticed.
    if (emailRetry.pending > emailRetry.sent + emailRetry.skipped) {
      console.warn(
        `[cleanup] email retry: ${emailRetry.pending - emailRetry.sent - emailRetry.skipped} transcript(s) still waiting — more than one run's worth`
      );
    }
  } catch (e) {
    console.warn("[cleanup] email retry pass failed:", e);
  }

  const durationMs = Date.now() - start;
  console.log(
    `[cleanup] done in ${durationMs}ms — ${expiredRows} rows expired, ${deletedFiles} files`
  );
  return NextResponse.json({
    ok: true,
    expiredRows,
    deletedFiles,
    durationMs,
    ...reconcile,
    emailRetry,
  });
}
