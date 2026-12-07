/**
 * A fetch shim for the verifier. Loaded into the app's Node process with
 * NODE_OPTIONS="--import <this file>", it intercepts the two upstream calls
 * the transcript-email feature makes and serves canned responses, so the
 * verifier can exercise the real code paths without sending an email and
 * without spending AssemblyAI time.
 *
 * Every intercepted call is appended to the log file as one JSON line, so
 * the test can count the emails that would have gone out and inspect their
 * bodies. Every other request is passed through untouched.
 *
 * Control is per-call rather than per-process, so one server run covers
 * every case:
 *   - a transcript job id containing "error" reports a failed transcription
 *   - a recipient containing "fail@" is rejected by the stubbed provider
 *
 * Environment:
 *   OPENOTTER_STUB_LOG   file the intercepted calls are appended to
 */

import { appendFileSync } from "node:fs";

const LOG = process.env.OPENOTTER_STUB_LOG ?? "";

const originalFetch = globalThis.fetch;

function record(entry) {
  if (!LOG) return;
  try {
    appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
  } catch {
    // A logging failure must never break the app under test.
  }
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

globalThis.fetch = async function stubbedFetch(input, init) {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  const method =
    init?.method ??
    (typeof input === "string" ? "GET" : input?.method ?? "GET");

  // ---- Resend: the email send ----
  if (url.startsWith("https://api.resend.com/")) {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    record({ kind: "email", method, url, body });
    const recipients = Array.isArray(body.to) ? body.to : [body.to];
    if (recipients.some((r) => String(r).includes("fail@"))) {
      return json({ message: "stubbed provider failure" }, 422);
    }
    return json({ id: "stub-email-id" }, 200);
  }

  // ---- AssemblyAI: the transcript status poll ----
  if (url.startsWith("https://api.assemblyai.com/v2/transcript/")) {
    const jobId = url.split("/v2/transcript/")[1].split("?")[0];
    record({ kind: "assemblyai", method, url, jobId });
    if (jobId.includes("error")) {
      return json(
        {
          id: jobId,
          status: "error",
          error: "stubbed transcription error",
          utterances: [],
        },
        200
      );
    }
    return json(
      {
        id: jobId,
        status: "completed",
        text: "Hello there. This is the stubbed transcript.",
        audio_duration: 42,
        confidence: 0.99,
        utterances: [
          {
            speaker: "A",
            text: "Hello there.",
            start: 0,
            end: 1000,
            confidence: 0.99,
          },
          {
            speaker: "B",
            text: "This is the stubbed transcript.",
            start: 1000,
            end: 2000,
            confidence: 0.98,
          },
        ],
      },
      200
    );
  }

  return originalFetch(input, init);
};
