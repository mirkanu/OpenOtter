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
 *   - a transcript job id containing "solo" reports a single-speaker
 *     transcript
 *
 * Environment:
 *   OPENOTTER_STUB_LOG   file the intercepted calls are appended to
 */

import { appendFileSync } from "node:fs";
import { createHash } from "node:crypto";

const LOG = process.env.OPENOTTER_STUB_LOG ?? "";

const originalFetch = globalThis.fetch;

/** How many transcriptions have been submitted in this process. */
let submitCounter = 0;

/**
 * The hashes of the files that should fail to transcribe.
 *
 * A comma-separated list in STUB_ERROR_SHA256. A file whose bytes hash to
 * one of them is transcribed as a failure, so the test can prove that a
 * failed transcription sends no email and shows the failure on the
 * recording.
 */
const errorHashes = new Set(
  (process.env.STUB_ERROR_SHA256 ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean)
);

/**
 * The hashes of the files whose SUBMISSION should fail once.
 *
 * STUB_SUBMIT_FAIL_ONCE_SHA256 names the bytes of a file whose first
 * submission is refused by the service. The submission itself fails —
 * not the transcription — so the test can prove that a file whose
 * submission failed goes back where it was found, and is picked up again
 * on the next run.
 *
 * It fails once, not always: the second attempt succeeds, which is what
 * makes the retry testable.
 */
const submitFailOnceHashes = new Set(
  (process.env.STUB_SUBMIT_FAIL_ONCE_SHA256 ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean)
);

/** The hashes whose submission has already been refused once. */
const submitFailedAlready = new Set();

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

/**
 * The bytes of a request body, whatever shape it arrives in.
 *
 * The AssemblyAI SDK uploads a local file as a web ReadableStream (it
 * reads the file with `createReadStream` and converts it), so the body
 * here is a stream and not a Buffer. A Buffer, a string and a typed array
 * are all accepted too.
 */
async function bodyBytes(body) {
  if (body === undefined || body === null) return Buffer.alloc(0);
  if (typeof body === "string") return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (typeof body.getReader === "function") {
    const reader = body.getReader();
    const chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body));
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

  // ---- AssemblyAI: the Speech Understanding gateway (speaker identification) ----
  // The mapping is keyed by the transcript's OWN diarisation labels, the way
  // the real service answers. The stub always names both speakers, so the
  // verifier can see that a manual name wins over it and that a solo
  // transcript is never asked about at all.
  if (url.startsWith("https://llm-gateway.assemblyai.com/v1/understanding")) {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    record({ kind: "understanding", method, url, body });
    return json(
      {
        speech_understanding: {
          response: {
            speaker_identification: {
              status: "success",
              mapping: { A: "Michel Martin", B: "Peter DeCarlo" },
            },
          },
        },
      },
      200
    );
  }

  // ---- AssemblyAI: the audio file is uploaded ----
  // The SDK uploads a LOCAL FILE before it submits the transcript, so this
  // endpoint is reached first. Without it, a submit would try to reach the
  // real AssemblyAI with a made-up key.
  //
  // The upload URL carries the hash of the uploaded bytes, so the submit
  // endpoint below can tell WHICH file this was — which is how the test
  // makes one particular recording fail.
  if (url === "https://api.assemblyai.com/v2/upload" && method === "POST") {
    record({ kind: "assemblyai-upload", method, url });
    const hash = createHash("sha256")
      .update(await bodyBytes(init?.body))
      .digest("hex");
    return json(
      { upload_url: `https://cdn.assemblyai.com/upload/${hash}.bin` },
      200
    );
  }

  // ---- AssemblyAI: a new transcription is submitted ----
  // The after-the-fact naming must NOT submit a transcription, so the stub
  // records one if it ever happens.
  if (
    url === "https://api.assemblyai.com/v2/transcript" &&
    method === "POST"
  ) {
    record({ kind: "assemblyai-submit", method, url });

    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const audioUrl = String(body.audio_url ?? "");
    const hash = audioUrl.split("/").pop()?.replace(/\.bin$/, "") ?? "";

    // A DIFFERENT id for every submission: the pending-jobs table is keyed
    // by the job id, so two recordings that share one id would collide and
    // the second would overwrite the first.
    let id = `stub-submitted-transcript-${++submitCounter}`;

    // A file whose bytes are listed in STUB_ERROR_SHA256 is transcribed as a
    // FAILURE. The status poll below sees the "error" in the job id and
    // reports it, which is how the test proves a failed transcription sends
    // no email and shows the failure on the recording.
    if (errorHashes.has(hash)) {
      id = `stub-error-transcript-${hash.slice(0, 8)}`;
    }

    // A file whose bytes are listed in STUB_SUBMIT_FAIL_ONCE_SHA256 has its
    // SUBMISSION refused — once. This is the case where the service is
    // unreachable at the moment the file is handed over, and the file must
    // not be lost.
    if (submitFailOnceHashes.has(hash) && !submitFailedAlready.has(hash)) {
      submitFailedAlready.add(hash);
      return json(
        { error: "stubbed submission failure: the service is unavailable" },
        503
      );
    }

    return json({ id, status: "queued", utterances: [] }, 200);
  }

  // ---- AssemblyAI: the transcript list ----
  // Used when a recording has to find the transcript it came from. The stub
  // always reports the same one transcript, whose utterances match the
  // stubbed status poll below, so the fingerprint match succeeds.
  if (url.startsWith("https://api.assemblyai.com/v2/transcript?")) {
    record({ kind: "assemblyai-list", method, url });
    return json(
      {
        page_details: {
          limit: 100,
          result_count: 1,
          current_url: url,
          prev_url: null,
          next_url: null,
        },
        transcripts: [
          {
            id: "stub-transcript-1",
            audio_url: "https://cdn.assemblyai.com/upload/stub.mp3",
            completed: "2026-12-07T10:00:00Z",
            created: "2026-12-07T10:00:00Z",
            error: null,
            resource_url: "https://api.assemblyai.com/v2/transcript/stub-transcript-1",
            status: "completed",
          },
        ],
      },
      200
    );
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
    if (jobId.includes("solo")) {
      // One voice. The identification must never be requested for this.
      return json(
        {
          id: jobId,
          status: "completed",
          text: "A single voice.",
          audio_duration: 12,
          confidence: 0.99,
          utterances: [
            {
              speaker: "A",
              text: "A single voice.",
              start: 0,
              end: 12000,
              confidence: 0.99,
            },
          ],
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
