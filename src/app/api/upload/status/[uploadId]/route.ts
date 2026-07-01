import { NextRequest, NextResponse } from "next/server";
import { readFile } from "fs/promises";
import { existsSync } from "fs";
import path from "path";
import { STATUS_DIR } from "@/lib/upload-paths";

export const dynamic = "force-dynamic";

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ uploadId: string }> }
) {
  const { uploadId } = await params;

  if (!uploadId || uploadId.includes("..") || uploadId.includes("/")) {
    return NextResponse.json({ error: "Invalid uploadId" }, { status: 400 });
  }

  const statusPath = path.join(STATUS_DIR, `${uploadId}.json`);

  if (!existsSync(statusPath)) {
    return NextResponse.json({ status: "unknown" }, { status: 404 });
  }

  try {
    const raw = await readFile(statusPath, "utf-8");
    return NextResponse.json(JSON.parse(raw));
  } catch {
    return NextResponse.json({ status: "error", error: "Could not read status" }, { status: 500 });
  }
}
