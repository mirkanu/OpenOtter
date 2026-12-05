import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  SECRET_NAMES,
  SECRET_STORAGE_NOT_READY_MESSAGE,
  deleteSecret,
  isSecretStorageReady,
  setSecret,
} from "@/lib/secrets";

export const dynamic = "force-dynamic";

// The name must be one of the credentials the app knows how to use. The list
// lives in src/lib/secrets.ts — the API never accepts an arbitrary key.
const NameSchema = z
  .string()
  .refine((name) => SECRET_NAMES.includes(name), "Unknown credential");

const PutSchema = z.object({
  name: NameSchema,
  value: z.string().trim().min(1, "A credential value is required").max(4096),
});

// PUT /api/settings/secret — stores (or replaces) one credential, encrypted.
// The response carries the masked state only, never the value.
export async function PUT(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = PutSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid input" },
      { status: 400 }
    );
  }

  if (!isSecretStorageReady()) {
    return NextResponse.json(
      { error: SECRET_STORAGE_NOT_READY_MESSAGE },
      { status: 503 }
    );
  }

  try {
    const secret = setSecret(parsed.data.name, parsed.data.value);
    return NextResponse.json({ ok: true, secret });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Failed to store credential:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

// DELETE /api/settings/secret?name=<name> — clears one stored credential.
export async function DELETE(request: NextRequest) {
  const parsed = NameSchema.safeParse(request.nextUrl.searchParams.get("name") ?? "");
  if (!parsed.success) {
    return NextResponse.json({ error: "Unknown credential" }, { status: 400 });
  }

  if (!isSecretStorageReady()) {
    return NextResponse.json(
      { error: SECRET_STORAGE_NOT_READY_MESSAGE },
      { status: 503 }
    );
  }

  try {
    const secret = deleteSecret(parsed.data);
    return NextResponse.json({ ok: true, secret });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    console.error("Failed to clear credential:", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
