import { NextRequest, NextResponse } from "next/server";
import { writeFile, readFile, mkdir, rm, rename } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import crypto from "crypto";
import { randomUUID } from "crypto";
import { parseBuffer } from "music-metadata";
import type { UploadResponse } from "@/lib/types";
import { CHUNK_TMP_DIR, STATUS_DIR, UPLOAD_DIR } from "@/lib/upload-paths";

export const dynamic = "force-dynamic";

function statusPath(uploadId: string) {
  return path.join(STATUS_DIR, `${uploadId}.json`);
}

async function assembleInBackground(
  uploadId: string,
  uploadDir: string,
  totalChunks: number,
  originalFilename: string,
  fileCreatedAt: string,
  mimeType: string
) {
  try {
    await mkdir(UPLOAD_DIR, { recursive: true });

    // Build a single Buffer from the uploaded chunks to compute sha256 + atomic-write.
    console.log(`[chunk] reading ${totalChunks} chunks for ${uploadId}`);
    const buffers: Buffer[] = [];
    for (let i = 0; i < totalChunks; i++) {
      const data = await readFile(path.join(uploadDir, `chunk-${i}`));
      buffers.push(data);
    }
    const fullBuffer = Buffer.concat(buffers);
    const sha256 = crypto.createHash("sha256").update(fullBuffer).digest("hex");
    const destPath = path.join(UPLOAD_DIR, `${sha256}.m4a`);
    const tmpPath = path.join(UPLOAD_DIR, `.tmp-${sha256}-${randomUUID()}`);

    // Atomic content-addressed write: rename is idempotent on POSIX.
    // Loser of a concurrent race discards its tmp file harmlessly.
    await writeFile(tmpPath, fullBuffer);
    try {
      await rename(tmpPath, destPath);
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      if (e.code === "EEXIST") {
        // Another concurrent upload of identical bytes won the race — keep its file, drop ours.
        await rm(tmpPath, { force: true }).catch(() => {});
      } else {
        throw err;
      }
    }
    console.log(`[chunk] assembly complete: ${destPath} (sha256=${sha256})`);

    // Extract metadata from chunk-0 (headers are at file start)
    let recordedAt: string | null = null;
    try {
      const firstChunk = buffers[0];
      const metadata = await parseBuffer(firstChunk, { mimeType });
      recordedAt = metadata.common.date ?? null;
    } catch {
      recordedAt = null;
    }

    const result: UploadResponse & { sha256: string } = {
      filepath: destPath,
      filename: originalFilename,
      fileCreatedAt,
      recordedAt,
      sha256,
    };

    // Write status BEFORE cleaning up chunks — status lives in its own dir, safe from cleanup
    await writeFile(statusPath(uploadId), JSON.stringify({ status: "complete", result }));

    // Clean up temp chunks (best-effort, non-blocking)
    rm(uploadDir, { recursive: true, force: true }).catch(() => {});
  } catch (err) {
    const message = err instanceof Error ? err.message : "Assembly failed";
    console.error(`[chunk] assembly error:`, err);
    await writeFile(statusPath(uploadId), JSON.stringify({ status: "error", error: message })).catch(() => {});
  }
}

export async function POST(request: NextRequest) {
  try {
    const formData = await request.formData();

    const uploadId = formData.get("uploadId") as string;
    const chunkIndex = parseInt(formData.get("chunkIndex") as string, 10);
    const totalChunks = parseInt(formData.get("totalChunks") as string, 10);
    const chunk = formData.get("chunk") as File;

    if (!uploadId || isNaN(chunkIndex) || isNaN(totalChunks) || !chunk) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }

    const uploadDir = path.join(CHUNK_TMP_DIR, uploadId);
    await mkdir(uploadDir, { recursive: true });

    const chunkBuffer = Buffer.from(await chunk.arrayBuffer());
    await writeFile(path.join(uploadDir, `chunk-${chunkIndex}`), chunkBuffer);
    console.log(`[chunk] received chunk ${chunkIndex}/${totalChunks - 1} for ${uploadId}`);

    if (chunkIndex < totalChunks - 1) {
      return NextResponse.json({ received: true });
    }

    // Last chunk — verify all present
    for (let i = 0; i < totalChunks; i++) {
      if (!existsSync(path.join(uploadDir, `chunk-${i}`))) {
        return NextResponse.json({ error: `Missing chunk ${i}` }, { status: 400 });
      }
    }

    const originalFilename = (formData.get("filename") as string | null) ?? "upload.m4a";
    const fileLastModifiedStr = formData.get("fileLastModified") as string | null;
    const parsedMs = fileLastModifiedStr ? parseInt(fileLastModifiedStr, 10) : NaN;
    const fileCreatedAt = !isNaN(parsedMs) ? new Date(parsedMs).toISOString() : new Date().toISOString();

    // Write "assembling" status to its own dir, then start background assembly and return immediately
    await mkdir(STATUS_DIR, { recursive: true });
    await writeFile(statusPath(uploadId), JSON.stringify({ status: "assembling" }));
    assembleInBackground(uploadId, uploadDir, totalChunks, originalFilename, fileCreatedAt, chunk.type);

    return NextResponse.json({ assembling: true, uploadId });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("[chunk] handler error:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
