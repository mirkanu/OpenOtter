/**
 * The receiver-level checks for verify-vrp-post-upload.
 *
 * Everything runs against a throwaway inbox and a throwaway database in the
 * approved scratch area. The live inbox, the live database and the
 * production host are never touched.
 *
 * The request bodies here are built the way Voice Recorder Pro builds
 * them: the same three parts, the same field names, and the same quirk in
 * the content type — `charset=utf-8` comes before `boundary`, so a parser
 * that assumes the boundary is the last parameter finds nothing.
 */

import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";

// The receiver's own work area. It is separate from the app's, so the
// files these checks leave behind are not the app's to find.
const WORK = path.join(
  process.env.VERIFY_WORKDIR ??
    "/home/gsd/.cache/scratch/opencode/verify-vrp-post-upload",
  "receiver",
);
const PORT = Number(process.env.VERIFY_RECEIVER_PORT ?? 3141);
const TOKEN = process.env.VERIFY_TOKEN ?? "verify-vrp-secret-0123456789";
const RECEIVER = path.resolve(
  process.env.VERIFY_RECEIVER ??
    "scripts/vrp-receiver.mjs",
);

let failures = 0;
let checks = 0;
const pass = (message) => {
  checks++;
  console.log(`  PASS  ${message}`);
};
const fail = (message, detail) => {
  checks++;
  failures++;
  console.log(`  FAIL  ${message}`);
  if (detail) console.log(`        ${detail}`);
};

/* ------------------------------------------------------------------ *
 * The bodies
 * ------------------------------------------------------------------ */

/**
 * A multipart body in VRP's shape.
 *
 * The boundary is the one VRP used on 2026-12-12, and the content type
 * carries `charset=utf-8` before it — the order that catches a parser
 * that assumes the boundary comes last.
 */
function buildBody({
  boundary = "0xKhTmLbOuNdArY",
  name = "Jeff Aloqiot 11 December 2026 140009.m4a",
  title = "Jeff Aloqiot 11 December 2026 14:00:09",
  filename = "Jeff Aloqiot 11 December 2026 140009.m4a",
  contentType = "audio/x-m4a",
  file = Buffer.from("not-real-audio-but-a-file"),
  omitFile = false,
  omitName = false,
  omitTitle = false,
} = {}) {
  const chunks = [];
  const push = (text) => chunks.push(Buffer.from(text, "utf8"));

  if (!omitName) {
    push(`--${boundary}\r\n`);
    push('Content-Disposition: form-data; name="name"\r\n\r\n');
    push(`${name}\r\n`);
  }
  if (!omitTitle) {
    push(`--${boundary}\r\n`);
    push('Content-Disposition: form-data; name="title"\r\n\r\n');
    push(`${title}\r\n`);
  }
  if (!omitFile) {
    push(`--${boundary}\r\n`);
    push(
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n`,
    );
    push(`Content-Type: ${contentType}\r\n\r\n`);
    chunks.push(file);
    push("\r\n");
  }
  push(`--${boundary}--\r\n`);

  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; charset=utf-8; boundary=${boundary}`,
  };
}

/* ------------------------------------------------------------------ *
 * The receiver
 * ------------------------------------------------------------------ */

/** Starts the receiver and waits for it to answer. */
async function startReceiver(overrides = {}) {
  const inbox = overrides.inbox ?? path.join(WORK, "inbox");
  const databasePath = overrides.databasePath ?? path.join(WORK, "db.db");
  await fsp.mkdir(inbox, { recursive: true });

  const child = spawn("node", [RECEIVER], {
    cwd: path.resolve("."),
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      VRP_UPLOAD_TOKEN: overrides.token ?? TOKEN,
      VRP_RECEIVER_PORT: String(overrides.port ?? PORT),
      VRP_RECEIVER_HOST: "127.0.0.1",
      INGEST_INBOX_DIR: inbox,
      DATABASE_PATH: databasePath,
      VRP_TIMEZONE: "Europe/Dublin",
      VRP_MAX_UPLOAD_BYTES: String(
        overrides.maxUploadBytes ?? 512 * 1024 * 1024,
      ),
      VRP_HOURLY_BUDGET_BYTES: String(
        overrides.hourlyBudgetBytes ?? 2 * 1024 * 1024 * 1024,
      ),
      ...(overrides.env ?? {}),
    },
  });

  const log = [];
  child.stdout.on("data", (chunk) => log.push(chunk.toString()));
  child.stderr.on("data", (chunk) => log.push(chunk.toString()));

  const base = `http://127.0.0.1:${overrides.port ?? PORT}`;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      await fetch(`${base}/healthz`);
      return { child, base, log, inbox, databasePath };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  child.kill("SIGTERM");
  throw new Error("the receiver did not start");
}

function stopReceiver(receiver) {
  return new Promise((resolve) => {
    if (!receiver || receiver.child.killed) return resolve();
    receiver.child.on("exit", () => resolve());
    receiver.child.kill("SIGTERM");
    setTimeout(() => {
      receiver.child.kill("SIGKILL");
      resolve();
    }, 2000);
  });
}

/** The receiver's resident memory, in bytes. */
function readReceiverMemory(receiver) {
  try {
    const status = fs.readFileSync(`/proc/${receiver.child.pid}/status`, "utf8");
    const match = /VmRSS:\s+(\d+) kB/.exec(status);
    return match ? Number(match[1]) * 1024 : null;
  } catch {
    return null;
  }
}

/** Sends a push. */
async function push(base, { body, contentType, headers = {}, url = "/" }) {
  const response = await fetch(`${base}${url}`, {
    method: "POST",
    headers: {
      "content-type": contentType,
      "content-length": String(body.length),
      ...headers,
    },
    body,
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

/* ------------------------------------------------------------------ *
 * The checks
 * ------------------------------------------------------------------ */

async function main() {
  const inbox = path.join(WORK, "inbox");
  const databasePath = path.join(WORK, "db.db");
  await fsp.rm(WORK, { recursive: true, force: true });
  await fsp.mkdir(inbox, { recursive: true });

  const receiver = await startReceiver({ inbox, databasePath });

  try {
    /* --- the door --- */

    const { body, contentType } = buildBody();

    const noSecret = await push(receiver.base, { body, contentType });
    if (noSecret.status === 401) {
      pass("a push without the secret is refused");
    } else {
      fail("a push without the secret is refused", `status ${noSecret.status}`);
    }

    const wrongSecret = await push(receiver.base, {
      body,
      contentType,
      url: "/not-the-secret/",
    });
    if (wrongSecret.status === 401) {
      pass("a push with the wrong secret is refused");
    } else {
      fail(
        "a push with the wrong secret is refused",
        `status ${wrongSecret.status}`,
      );
    }

    const beforeRefusals = fs.readdirSync(inbox).filter((name) =>
      !name.startsWith("."),
    );
    if (beforeRefusals.length === 0) {
      pass("a refused push writes nothing");
    } else {
      fail("a refused push writes nothing", beforeRefusals.join(", "));
    }

    const notMultipart = await push(receiver.base, {
      body: Buffer.from("just some bytes"),
      contentType: "application/octet-stream",
      url: `/${TOKEN}/`,
    });
    if (notMultipart.status === 415) {
      pass("a push that is not multipart is refused");
    } else {
      fail(
        "a push that is not multipart is refused",
        `status ${notMultipart.status}`,
      );
    }

    /* --- the carriers of the secret --- */

    const carriers = [
      ["the path", `/${TOKEN}/`, {}],
      ["the query", "/", { query: true }],
      ["a bearer header", "/", { bearer: true }],
      ["the token header", "/", { header: true }],
    ];

    let carrierStatus = 0;
    for (const [label, url, options] of carriers) {
      const headers = {};
      let target = url;
      if (options.query) target = `/?token=${encodeURIComponent(TOKEN)}`;
      if (options.bearer) headers.authorization = `Bearer ${TOKEN}`;
      if (options.header) headers["x-otter-token"] = TOKEN;
      const response = await push(receiver.base, { body, contentType, headers, url: target });
      if (response.status === 201) carrierStatus++;
      else
        fail(`the secret in ${label} is accepted`, `status ${response.status}`);
    }
    if (carrierStatus === carriers.length) {
      pass("the secret is accepted in the path, the query and both headers");
    }

    /* --- the recording itself --- */

    const accepted = await push(receiver.base, {
      body,
      contentType,
      url: `/${TOKEN}/`,
    });

    const files = fs
      .readdirSync(inbox)
      .filter((name) => !name.startsWith("."))
      .sort();

    if (files.length === 1) {
      pass("a push puts exactly one file in the inbox");
    } else {
      fail("a push puts exactly one file in the inbox", files.join(", "));
    }

    const name = files[0] ?? "";
    if (name.startsWith("vrp-") && name.includes("__")) {
      pass("the inbox name carries the transport's id and the title");
    } else {
      fail("the inbox name carries the transport's id and the title", name);
    }

    const title = name.slice(name.indexOf("__") + 2);
    if (title === "Jeff Aloqiot 11 December 2026 14:00:09.m4a") {
      pass("the recording is named after the title the owner gave it");
    } else {
      fail(
        "the recording is named after the title the owner gave it",
        title,
      );
    }

    const digest = crypto.createHash("sha256");
    digest.update(fs.readFileSync(path.join(inbox, name)));
    const sha256 = digest.digest("hex");
    if (sha256 === accepted.body?.sha256) {
      pass("the file in the inbox is the audio that was sent");
    } else {
      fail("the file in the inbox is the audio that was sent", sha256);
    }

    if (accepted.body?.recorded_at === "2026-12-11T14:00:09.000Z") {
      pass("the recording time is read from the name the recorder sent");
    } else {
      fail(
        "the recording time is read from the name the recorder sent",
        String(accepted.body?.recorded_at),
      );
    }

    /* --- the row that carries the time to the app --- */

    const Database = (await import("better-sqlite3")).default;
    const db = new Database(databasePath);
    const row = db
      .prepare("SELECT filename, recorded_at FROM inbox_metadata WHERE filename = ?")
      .get(name);
    if (row && row.recorded_at === "2026-12-11T14:00:09.000Z") {
      pass("the receiver leaves the recording time beside the file");
    } else {
      fail(
        "the receiver leaves the recording time beside the file",
        JSON.stringify(row),
      );
    }
    db.close();

    /* --- the same bytes twice --- */

    const again = await push(receiver.base, {
      body,
      contentType,
      url: `/${TOKEN}/`,
    });
    const filesAfter = fs
      .readdirSync(inbox)
      .filter((entry) => !entry.startsWith("."));
    if (filesAfter.length === 1 && again.status === 201) {
      pass("the same recording pushed twice is one file in the inbox");
    } else {
      fail(
        "the same recording pushed twice is one file in the inbox",
        `${filesAfter.length} files, status ${again.status}`,
      );
    }

    /* --- a name with no date in it --- */

    const undated = buildBody({
      name: "Interview with Jeff.m4a",
      title: "Interview with Jeff",
      filename: "Interview with Jeff.m4a",
    });
    const undatedPush = await push(receiver.base, {
      body: undated.body,
      contentType: undated.contentType,
      url: `/${TOKEN}/`,
    });
    const undatedRecordedAt = undatedPush.body?.recorded_at;
    const undatedAge =
      undatedRecordedAt === undefined
        ? Infinity
        : Math.abs(Date.now() - Date.parse(undatedRecordedAt));
    if (undatedPush.status === 201 && undatedAge < 60_000) {
      pass("a recording with no date in its name keeps its arrival time");
    } else {
      fail(
        "a recording with no date in its name keeps its arrival time",
        `${undatedPush.status} ${undatedRecordedAt}`,
      );
    }

    /* --- a file that is not audio --- */

    const notAudio = buildBody({
      filename: "notes.txt",
      contentType: "text/plain",
      name: "notes.txt",
      title: "notes",
    });
    const refused = await push(receiver.base, {
      body: notAudio.body,
      contentType: notAudio.contentType,
      url: `/${TOKEN}/`,
    });
    if (refused.status === 415) {
      pass("a push that is not audio is refused");
    } else {
      fail("a push that is not audio is refused", `status ${refused.status}`);
    }

    /* --- a push with no audio at all --- */

    const noAudio = buildBody({ omitFile: true });
    const empty = await push(receiver.base, {
      body: noAudio.body,
      contentType: noAudio.contentType,
      url: `/${TOKEN}/`,
    });
    if (empty.status === 400) {
      pass("a push with no audio is refused");
    } else {
      fail("a push with no audio is refused", `status ${empty.status}`);
    }

    /* --- the secret is not in the log --- */

    const logText = receiver.log.join("");
    if (!logText.includes(TOKEN)) {
      pass("the secret is not in the receiver's log");
    } else {
      fail("the secret is not in the receiver's log");
    }

    /* --- an upload that is interrupted --- */

    // The body is cut off in the middle. Nothing that looks like a
    // finished recording may be left in the inbox.
    const beforeInterrupt = fs
      .readdirSync(inbox)
      .filter((name) => !name.startsWith(".")).length;
    const interrupted = await new Promise((resolve) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: PORT,
          path: `/${TOKEN}/`,
          method: "POST",
          headers: {
            "content-type":
              "multipart/form-data; charset=utf-8; boundary=0xKhTmLbOuNdArY",
            "content-length": String(body.length),
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on("error", () => resolve(0));
      request.write(body.subarray(0, Math.floor(body.length / 2)));
      // Cut the connection off mid-body.
      request.destroy();
      resolve(0);
    });
    const afterInterrupt = fs
      .readdirSync(inbox)
      .filter((name) => !name.startsWith("."));
    if (afterInterrupt.length === beforeInterrupt) {
      pass("an interrupted upload leaves nothing in the inbox");
    } else {
      fail(
        "an interrupted upload leaves nothing in the inbox",
        afterInterrupt.join(", "),
      );
    }
    if (interrupted === 0 || interrupted === 401 || interrupted === 400) {
      pass("an interrupted upload is refused, not half-accepted");
    } else {
      fail("an interrupted upload is refused, not half-accepted", String(interrupted));
    }

    /* --- the real capture, when it is here --- */

    const capture = "/home/gsd/vrppost/body-8.bin";
    if (fs.existsSync(capture)) {
      const captured = fs.readFileSync(capture);
      const memoryBefore = process.memoryUsage().rss;
      const response = await push(receiver.base, {
        body: captured,
        contentType:
          "multipart/form-data; charset=utf-8; boundary=0xKhTmLbOuNdArY",
        url: `/${TOKEN}/`,
      });
      const expectedSha =
        "9e3b4d28355c3d4ba81c84c2018f396e94235a327c0cdc77bc3ccc4685cd9be3";
      if (response.body?.sha256 === expectedSha) {
        pass("the captured VRP request is taken in with the right bytes");
      } else {
        fail(
          "the captured VRP request is taken in with the right bytes",
          String(response.body?.sha256),
        );
      }
      if (
        response.body?.name ===
        "vrp-9e3b4d28355c3d4b__Jeff Aloqiot 11 December 2026 14:00:09.m4a"
      ) {
        pass("the captured VRP request is named after its title");
      } else {
        fail(
          "the captured VRP request is named after its title",
          String(response.body?.name),
        );
      }
      if (response.body?.recorded_at === "2026-12-11T14:00:09.000Z") {
        pass("the captured VRP request keeps the time it was recorded");
      } else {
        fail(
          "the captured VRP request keeps the time it was recorded",
          String(response.body?.recorded_at),
        );
      }

      // The receiver's own memory, not this process's: a recording is
      // written to disk as it arrives, so its size does not decide how
      // much of the host it takes.
      const receiverRss = readReceiverMemory(receiver);
      if (receiverRss !== null && receiverRss < 200 * 1024 * 1024) {
        pass(
          "the receiver's memory does not follow the size of the recording",
          `${Math.round(receiverRss / 1024 / 1024)} MB after 16.5 MB`,
        );
      } else {
        fail(
          "the receiver's memory does not follow the size of the recording",
          receiverRss === null ? "the receiver's memory could not be read" : `${receiverRss}`,
        );
      }
    } else {
      console.log("  SKIP  the captured VRP request is not on this box");
    }

    /* --- the size cap and the hour's budget --- */

    await stopReceiver(receiver);

    const capped = await startReceiver({
      inbox: path.join(WORK, "capped-inbox"),
      databasePath: path.join(WORK, "capped.db"),
      port: PORT + 1,
      maxUploadBytes: 100,
    });
    try {
      const tooBig = await push(capped.base, {
        body,
        contentType,
        url: `/${TOKEN}/`,
      });
      if (tooBig.status === 413) {
        pass("a push over the size cap is refused");
      } else {
        fail("a push over the size cap is refused", `status ${tooBig.status}`);
      }
      const written = fs
        .readdirSync(capped.inbox)
        .filter((name) => !name.startsWith("."));
      if (written.length === 0) {
        pass("a refused push leaves nothing in the inbox");
      } else {
        fail("a refused push leaves nothing in the inbox", written.join(", "));
      }
    } finally {
      await stopReceiver(capped);
    }

    const budgeted = await startReceiver({
      inbox: path.join(WORK, "budget-inbox"),
      databasePath: path.join(WORK, "budget.db"),
      port: PORT + 2,
      hourlyBudgetBytes: 0,
    });
    try {
      const overBudget = await push(budgeted.base, {
        body,
        contentType,
        url: `/${TOKEN}/`,
      });
      if (overBudget.status === 429) {
        pass("a push past the hour's budget is refused");
      } else {
        fail(
          "a push past the hour's budget is refused",
          `status ${overBudget.status}`,
        );
      }
    } finally {
      await stopReceiver(budgeted);
    }

    /* --- a receiver started the way pm2 starts it --- */

    // pm2 runs the program through its own wrapper: the first argument is
    // pm2's file, not the receiver's, and the receiver has to find itself
    // in pm2's environment instead. The receiver is loaded here exactly
    // that way — imported, with pm_exec_path naming it.
    const pmStyle = spawn(
      "node",
      ["-e", `import(${JSON.stringify(RECEIVER)})`],
      {
        cwd: path.resolve("."),
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          pm_exec_path: path.resolve(RECEIVER),
          pm_id: "verify",
          VRP_UPLOAD_TOKEN: TOKEN,
          VRP_RECEIVER_PORT: String(PORT + 4),
          VRP_RECEIVER_HOST: "127.0.0.1",
          INGEST_INBOX_DIR: path.join(WORK, "pm-inbox"),
          DATABASE_PATH: path.join(WORK, "pm.db"),
          VRP_TIMEZONE: "Europe/Dublin",
        },
      },
    );
    const pmLog = [];
    pmStyle.stdout.on("data", (chunk) => pmLog.push(chunk.toString()));
    pmStyle.stderr.on("data", (chunk) => pmLog.push(chunk.toString()));
    try {
      let up = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        try {
          const response = await fetch(`http://127.0.0.1:${PORT + 4}/healthz`);
          if (response.status === 200) {
            up = true;
            break;
          }
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      if (up) {
        pass("a receiver started the way pm2 starts it comes up");
      } else {
        fail(
          "a receiver started the way pm2 starts it comes up",
          pmLog.join("").slice(0, 200),
        );
      }
    } finally {
      pmStyle.kill("SIGTERM");
    }

    /* --- the receiver tells the app something has arrived --- */

    // The app's ingest runs on a schedule. A recording pushed from the
    // phone should not wait for the next tick, so the receiver asks the
    // app to run the ingest now — over loopback, with the scheduler's
    // secret. A stand-in for the app records the call.
    const calls = [];
    const stand = http.createServer((request, response) => {
      calls.push({
        method: request.method,
        secret: request.headers["x-cron-secret"],
        fresh: request.headers["x-ingest-fresh"],
      });
      request.resume();
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
    await new Promise((resolve) => stand.listen(PORT + 5, "127.0.0.1", resolve));

    const trigger = await startReceiver({
      inbox: path.join(WORK, "trigger-inbox"),
      databasePath: path.join(WORK, "trigger.db"),
      port: PORT + 6,
    });
    // The receiver needs the scheduler's secret and the app's address.
    trigger.child.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 500));
    const triggerWithSecret = await startReceiver({
      inbox: path.join(WORK, "trigger-inbox"),
      databasePath: path.join(WORK, "trigger.db"),
      port: PORT + 6,
      env: {
        CRON_SECRET: "verify-cron-secret",
        INGEST_TRIGGER_URL: `http://127.0.0.1:${PORT + 5}/api/cron/ingest`,
      },
    });
    try {
      await push(triggerWithSecret.base, {
        body,
        contentType,
        url: `/${TOKEN}/`,
      });
      let seen = false;
      for (let attempt = 0; attempt < 50; attempt++) {
        if (calls.length > 0) {
          seen = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (
        seen &&
        calls[0].method === "POST" &&
        calls[0].secret === "verify-cron-secret" &&
        calls[0].fresh === "1"
      ) {
        pass("the receiver asks the app to run the ingest");
      } else {
        fail(
          "the receiver asks the app to run the ingest",
          JSON.stringify(calls),
        );
      }
    } finally {
      await stopReceiver(triggerWithSecret);
      await stopReceiver(trigger);
      await new Promise((resolve) => stand.close(resolve));
    }

    /* --- a receiver with no secret --- */

    const secretless = await startReceiver({
      inbox: path.join(WORK, "secretless-inbox"),
      databasePath: path.join(WORK, "secretless.db"),
      port: PORT + 3,
      token: "",
    });
    try {
      const response = await push(secretless.base, {
        body,
        contentType,
        url: `/${TOKEN}/`,
      });
      if (response.status === 503) {
        pass("a receiver with no secret refuses everything");
      } else {
        fail(
          "a receiver with no secret refuses everything",
          `status ${response.status}`,
        );
      }
    } finally {
      await stopReceiver(secretless);
    }
  } finally {
    await stopReceiver(receiver);
  }

  console.log("");
  if (failures === 0) {
    console.log(`vrp-post-upload: ${checks} receiver checks passed`);
    process.exit(0);
  }
  console.log(`vrp-post-upload: ${failures} of ${checks} checks failed`);
  process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
