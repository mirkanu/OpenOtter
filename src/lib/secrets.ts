import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { getDatabase } from './database';

/**
 * Third-party API credentials the owner may set from the settings screen.
 *
 * The list is deliberately small and hard-coded. Only credentials the owner can
 * obtain in a browser belong here — machine-to-machine secrets (the cleanup
 * cron's bearer secret) and credentials for features no code reads yet do not
 * qualify. See openspec/changes/settings-api-key-management/.
 */
/**
 * The settings section a credential is presented under. The settings screen
 * renders one section per value, so the Resend key sits under "Email" and the
 * AssemblyAI key under "API keys".
 */
export type CredentialSection = "api-keys" | "email";

export interface EligibleCredential {
  name: string;
  label: string;
  description: string;
  section: CredentialSection;
}

export const ELIGIBLE_CREDENTIALS: readonly EligibleCredential[] = [
  {
    name: "assemblyai_api_key",
    label: "AssemblyAI API key",
    description:
      "Used to transcribe uploads. Get it from assemblyai.com under Settings → API keys.",
    section: "api-keys",
  },
  {
    name: "resend_api_key",
    label: "Resend API key",
    description:
      "Used to email you a transcript when one finishes. Get it from resend.com under API keys.",
    section: "email",
  },
];

export const SECRET_NAMES = ELIGIBLE_CREDENTIALS.map((c) => c.name) as [
  string,
  ...string[],
];

/**
 * The environment variable holding the base64-encoded 32-byte key that
 * encrypts every stored credential. It never enters the database and is never
 * shown in the UI.
 */
export const MASTER_KEY_ENV = "OPENOTTER_SETTINGS_KEY";

export const SECRET_STORAGE_NOT_READY_MESSAGE =
  "Secret storage is not initialised. Set OPENOTTER_SETTINGS_KEY in the server environment.";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const KEY_BYTES = 32;
const FINGERPRINT_LENGTH = 8;

/** Masked state of one credential. Never contains the credential itself. */
export interface SecretState {
  name: string;
  label: string;
  description: string;
  section: CredentialSection;
  isSet: boolean;
  fingerprint: string | null;
  updatedAt: string | null;
}

/**
 * Reads the master key from the environment.
 * Returns null when it is absent or not a 32-byte base64 value — a malformed
 * key must degrade to "secret storage is not ready", never to a crypto error.
 */
export function getMasterKey(): Buffer | null {
  const raw = process.env[MASTER_KEY_ENV];
  if (!raw) return null;

  let key: Buffer;
  try {
    key = Buffer.from(raw.trim(), "base64");
  } catch {
    return null;
  }
  if (key.length !== KEY_BYTES) return null;
  // Node's base64 decoder silently drops characters outside the alphabet, so
  // a typo'd key can decode to 32 bytes that are not the intended key. A
  // strict round-trip rejects anything that does not re-encode to itself.
  if (key.toString("base64") !== raw.trim()) return null;
  return key;
}

/** True when a usable master key is present, i.e. secrets can be stored/read. */
export function isSecretStorageReady(): boolean {
  return getMasterKey() !== null;
}

/** First 8 hex chars of the SHA-256 of the plaintext — the only hint shown. */
export function fingerprintOf(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, FINGERPRINT_LENGTH);
}

export interface EncryptedValue {
  ciphertext: string;
  iv: string;
  authTag: string;
}

/**
 * AES-256-GCM encrypt with a fresh random 12-byte IV per value.
 * The auth tag is returned separately and stored in its own column.
 */
export function encryptValue(plaintext: string, key: Buffer): EncryptedValue {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
  };
}

/**
 * Decrypts a stored value. Returns null when the master key is wrong or the
 * payload has been tampered with — a failed auth tag is not an exception the
 * caller should have to handle.
 */
export function decryptValue(
  ciphertext: string,
  iv: string,
  authTag: string,
  key: Buffer,
): string | null {
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(authTag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64")),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  } catch {
    return null;
  }
}

function isEligible(name: string): boolean {
  return ELIGIBLE_CREDENTIALS.some((c) => c.name === name);
}

/**
 * Masked state of every eligible credential. Reads the `secrets` table only —
 * never decrypts, so it can never leak a value.
 */
export function listSecretState(): SecretState[] {
  const db = getDatabase();
  const rows = db
    .prepare("SELECT name, fingerprint, updated_at FROM secrets")
    .all() as Array<{ name: string; fingerprint: string; updated_at: string }>;

  return ELIGIBLE_CREDENTIALS.map((credential) => {
    const row = rows.find((r) => r.name === credential.name);
    return {
      name: credential.name,
      label: credential.label,
      description: credential.description,
      section: credential.section,
      isSet: Boolean(row),
      fingerprint: row?.fingerprint ?? null,
      updatedAt: row?.updated_at ?? null,
    };
  });
}

/**
 * Returns the decrypted credential, or null when it is not set, the master key
 * is absent, or the stored value cannot be decrypted with this key.
 */
export function getSecret(name: string): string | null {
  if (!isEligible(name)) return null;

  const key = getMasterKey();
  if (!key) return null;

  const db = getDatabase();
  const row = db
    .prepare("SELECT ciphertext, iv, auth_tag FROM secrets WHERE name = ?")
    .get(name) as
    | { ciphertext: string; iv: string; auth_tag: string }
    | undefined;
  if (!row) return null;

  return decryptValue(row.ciphertext, row.iv, row.auth_tag, key);
}

/**
 * True when a row exists for the credential — regardless of whether it can be
 * decrypted. Lets callers tell "not set" apart from "stored but the master key
 * does not match".
 */
export function hasSecret(name: string): boolean {
  if (!isEligible(name)) return false;
  const db = getDatabase();
  const row = db.prepare("SELECT 1 AS present FROM secrets WHERE name = ?").get(name);
  return Boolean(row);
}

/**
 * Encrypts and stores a credential, replacing any previous value.
 * Throws when secret storage is not initialised or the name is not eligible.
 */
export function setSecret(name: string, value: string): SecretState {
  if (!isEligible(name)) {
    throw new Error(`Unknown credential: ${name}`);
  }
  const key = getMasterKey();
  if (!key) {
    throw new Error(SECRET_STORAGE_NOT_READY_MESSAGE);
  }

  const encrypted = encryptValue(value, key);
  const fingerprint = fingerprintOf(value);

  const db = getDatabase();
  db.prepare(
    `INSERT INTO secrets (name, ciphertext, iv, auth_tag, fingerprint, updated_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(name) DO UPDATE SET
       ciphertext = excluded.ciphertext,
       iv = excluded.iv,
       auth_tag = excluded.auth_tag,
       fingerprint = excluded.fingerprint,
       updated_at = datetime('now')`
  ).run(name, encrypted.ciphertext, encrypted.iv, encrypted.authTag, fingerprint);

  const state = listSecretState().find((s) => s.name === name);
  if (!state) {
    throw new Error(`Failed to store credential: ${name}`);
  }
  return state;
}

/**
 * Removes a stored credential. Returns the masked state afterwards.
 */
export function deleteSecret(name: string): SecretState {
  if (!isEligible(name)) {
    throw new Error(`Unknown credential: ${name}`);
  }
  const db = getDatabase();
  db.prepare("DELETE FROM secrets WHERE name = ?").run(name);

  const state = listSecretState().find((s) => s.name === name);
  if (!state) {
    throw new Error(`Failed to clear credential: ${name}`);
  }
  return state;
}
