import { NextRequest, NextResponse } from "next/server";
import { scanInbox } from "@/lib/ingest";
import { acquireIngestLock } from "@/lib/ingest-lock";
import { clearPartialFiles, DriveAuthError, syncDriveToInbox } from "@/lib/drive-source";
import {
  driveConfigurationProblem,
  DRIVE_ENV_VARS,
  isDriveConfigured,
  scrubDriveSecrets,
} from "@/lib/drive-config";
import { reconcilePendingJobs } from "@/lib/pending-jobs";

export const dynamic = "force-dynamic";

/**
 * The ingest route: the one place a recording enters the app without a
 * browser.
 *
 * It runs three things, in this order:
 *
 *   1. The Drive transport fetches what is new in the owner's Drive
 *      folder into the watched inbox.
 *   2. The inbox scan transcribes what has arrived and has not been
 *      transcribed before.
 *   3. The reconcile pass completes the transcripts that are ready.
 *
 * The third step is what makes an ingested recording finish on its own:
 * without a browser polling for the result, the reconcile pass is the
 * only thing that can complete it, and it ran once a day. This route
 * runs on a short interval instead, so a recording finishes in minutes.
 *
 * Authentication is the same as the cleanup route's: `x-cron-secret`
 * matching `CRON_SECRET` from the server's environment. The route is
 * called from the host's own crontab over loopback and is not reachable
 * from the internet without that secret — and even with it, this route
 * creates no new public surface.
 */
export async function POST(request: NextRequest) {
  if (request.headers.get("x-cron-secret") !== process.env.CRON_SECRET) {
    return new NextResponse("forbidden", { status: 403 });
  }

  const start = Date.now();

  // Whether this caller is waiting for the recording it just handed over.
  // The phone transport sets it; the scheduler does not.
  const waitForFresh = request.headers.get("x-ingest-fresh") === "1";

  // The lock.
  //
  // The scheduler calls this route every five minutes, and a large
  // recording can take longer than that to fetch from Drive — the
  // four-hour one is 117 MB. Two runs over the same folder would fetch
  // the same file twice and race each other into the same inbox path.
  //
  // A run that finds the lock held does nothing and says so. That is a
  // normal outcome, not a failure: the run that holds the lock is doing
  // the work.
  const lock = await acquireIngestLock();
  if (!lock) {
    console.log("[ingest] another run holds the lock — skipping");
    return NextResponse.json({
      ok: true,
      busy: true,
      durationMs: Date.now() - start,
    });
  }

  try {
    return await runIngest(start, waitForFresh);
  } finally {
    await lock.release();
  }
}

/**
 * How long the route waits for a transcript it has just submitted.
 *
 * Long enough for a short recording — a voice memo, a test file — and
 * short enough that the route, which holds the ingest lock, is back
 * before the next scheduled run. The lock's heartbeat keeps it alive
 * meanwhile.
 */
const FRESH_WAIT_MS = 90_000;

/** How often the route asks AssemblyAI whether the transcript is ready. */
const FRESH_POLL_MS = 10_000;

/**
 * Completes the recordings this run has just submitted.
 *
 * The age floor is ignored: the job was submitted seconds ago, and the
 * question is whether the transcript is there yet. The pass stops as
 * soon as it is.
 */
async function completeJustSubmitted(
  submitted: number,
): Promise<{ reconciled: number; stillRunning: number; errors: number; pruned: number }> {
  const deadline = Date.now() + FRESH_WAIT_MS;
  let result = { reconciled: 0, stillRunning: 0, errors: 0, pruned: 0 };

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, FRESH_POLL_MS));
    try {
      result = await reconcilePendingJobs({ ignoreAgeFloor: true });
    } catch (e) {
      console.warn("[ingest] the fresh reconcile pass failed, continuing:", e);
      break;
    }
    if (result.reconciled > 0) break;
  }

  console.log(
    `[ingest] waited for ${submitted} freshly submitted recording(s): ${result.reconciled} reconciled`,
  );
  return result;
}

/**
 * The ingest itself, under the lock.
 */
async function runIngest(
  start: number,
  waitForFresh: boolean,
): Promise<NextResponse> {
  // Leftovers from a transfer that was interrupted. They are hidden
  // files, so the scan ignores them; this is housekeeping, and the
  // host's disk is 88% full.
  let partialsRemoved = 0;
  try {
    partialsRemoved = await clearPartialFiles();
  } catch (e) {
    console.warn("[ingest] could not clear partial files:", e);
  }

  // --- 1. The Drive transport ---
  //
  // The Drive source is either working, or it is not configured, and the
  // two are told apart.
  //
  //   - Not configured at all: no credential is present. That is normal —
  //     the Drive source is off until the owner sets one up. The route
  //     still scans the inbox and reconciles pending jobs.
  //
  //   - Misconfigured: a credential IS present but something is missing
  //     or wrong — most importantly the folder pin. A remote with no
  //     folder pinned would read the WHOLE Drive, so the transport does
  //     not run, and the route says which variable is missing.
  //
  //   - Refused: the credential is there and complete, and Google turned
  //     it down. Reported as its own thing, distinctly from "there was
  //     nothing new": a sync that silently found nothing would leave the
  //     owner believing their recordings were arriving when they had not
  //     been for a week.
  const configured = isDriveConfigured();
  const problem = configured ? null : driveConfigurationProblem();
  const credentialPresent = DRIVE_ENV_VARS.some(
    (name) => process.env[name] && process.env[name]?.trim()
  );

  let drive: {
    configured: boolean;
    listed?: number;
    skippedNotAudio?: number;
    skippedAlreadyTakenIn?: number;
    transferred?: string[];
    failed?: Array<{ driveId: string; name: string; error: string }>;
    error?: string;
    message?: string;
  } = { configured: problem === null };

  let driveAuthFailed = false;
  let driveMisconfigured = false;

  if (problem === null) {
    try {
      const sync = await syncDriveToInbox();
      drive = { configured: true, ...sync };
    } catch (error) {
      const message = scrubDriveSecrets(
        error instanceof Error ? error.message : String(error)
      );
      console.error("[ingest] the Drive sync failed:", message);

      if (error instanceof DriveAuthError) {
        driveAuthFailed = true;
        drive = {
          configured: true,
          error: "drive_auth_failed",
          message,
        };
      } else {
        drive = { configured: true, error: message };
      }
    }
  } else if (credentialPresent) {
    // A credential is half-set-up. Say so, loudly, rather than running a
    // transport that would read the wrong thing.
    driveMisconfigured = true;
    drive = {
      configured: false,
      error: "drive_not_configured",
      message: problem,
    };
    console.error("[ingest] the Drive source is misconfigured:", problem);
  } else {
    drive = { configured: false, message: problem };
  }

  // --- 2. The inbox scan ---
  // This runs even when the Drive sync failed. A file that was already
  // fetched and is waiting in the inbox must not be stranded because the
  // credential expired.
  let ingest = {
    candidates: 0,
    skippedNotAudio: 0,
    skippedDuplicate: 0,
    submitted: 0,
    errors: [] as Array<{ file: string; error: string }>,
  };
  try {
    ingest = await scanInbox();
  } catch (e) {
    console.error("[ingest] the inbox scan failed:", e);
    ingest = { ...ingest, errors: [...ingest.errors, { file: "inbox", error: String(e) }] };
  }

  // --- 3. The reconcile pass ---
  // This is the same function the daily cleanup uses, so an ingested
  // recording is stored, named and emailed exactly as an uploaded one is.
  let reconcile = { reconciled: 0, stillRunning: 0, errors: 0, pruned: 0 };
  try {
    reconcile = await reconcilePendingJobs();
  } catch (e) {
    console.warn("[ingest] the reconcile pass failed, continuing:", e);
  }

  // --- 4. A recording that was just handed over ---
  //
  // A recording that arrives without a browser has no browser to poll for
  // its result. The reconcile pass is the only thing that can complete it,
  // and it runs on a schedule — so a recording pushed from the phone
  // waited for the next tick and then for the pass's age floor before its
  // transcript and its email arrived.
  //
  // The phone transport says so when it asks for the ingest to run: it
  // sends `x-ingest-fresh`, and the route then waits a little for the
  // transcript to be ready and completes it now, the way the browser
  // upload does. A long recording is not ready that quickly: it stays
  // pending and the scheduled pass picks it up as it always did.
  //
  // The scheduled run does not wait. It has no one waiting on it.
  if (waitForFresh && ingest.submitted > 0) {
    const fresh = await completeJustSubmitted(ingest.submitted);
    reconcile = {
      reconciled: reconcile.reconciled + fresh.reconciled,
      stillRunning: reconcile.stillRunning + fresh.stillRunning,
      errors: reconcile.errors + fresh.errors,
      pruned: reconcile.pruned + fresh.pruned,
    };
  }

  const durationMs = Date.now() - start;
  console.log(
    `[ingest] done in ${durationMs}ms — ${ingest.submitted} submitted, ${reconcile.reconciled} reconciled`
  );

  const failed = driveAuthFailed || driveMisconfigured;
  const payload = {
    ok: !failed,
    ...(driveAuthFailed ? { error: "drive_auth_failed" } : {}),
    ...(driveMisconfigured ? { error: "drive_not_configured" } : {}),
    drive,
    ingest,
    reconcile,
    partialsRemoved,
    durationMs,
  };

  // The status says the same thing the body says: a failed Drive
  // credential, or a half-configured one, is a failure, and the
  // scheduler's log should show it.
  return NextResponse.json(payload, { status: failed ? 502 : 200 });
}
