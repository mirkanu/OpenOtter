import { NextRequest, NextResponse } from "next/server";
import { writeFile, readFile, appendFile, mkdir, rm } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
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
    const safeFilename = originalFilename.replace(/[^a-zA-Z0-9._-]/g, "_");
    const destPath = path.join(UPLOAD_DIR, `${Date.now()}-${safeFilename}`);

    console.log(`[chunk] assembling ${totalChunks} chunks → ${destPath}`);
    for (let i = 0; i < totalChunks; i++) {
      const data = await readFile(path.join(uploadDir, `chunk-${i}`));
      await appendFile(destPath, data);
      console.log(`[chunk] appended chunk ${i}`);
    }

    // Extract metadata from chunk-0 (headers are at file start)
    let recordedAt: string | null = null;
    try {
      const firstChunk = await readFile(path.join(uploadDir, "chunk-0"));
      const metadata = await parseBuffer(firstChunk, { mimeType });
      recordedAt = metadata.common.date ?? null;
    } catch {
      recordedAt = null;
    }

    const result: UploadResponse = { filepath: destPath, filename: originalFilename, fileCreatedAt, recordedAt };

    // Write status BEFORE cleaning up chunks — status lives in its own dir, safe from cleanup
    await writeFile(statusPath(uploadId), JSON.stringify({ status: "complete", result }));
    console.log(`[chunk] assembly complete: ${destPath}`);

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
