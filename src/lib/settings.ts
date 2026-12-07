import { getDatabase } from "./database";

/**
 * Plain (non-secret) settings the owner can change from the settings screen.
 *
 * These live in the `settings` key/value table and are NOT encrypted: they
 * are values the owner has to be able to read back and edit in the form.
 * Credentials do not belong here — they live in `src/lib/secrets.ts`.
 */

export const NOTIFICATION_EMAIL_KEY = "notification_email";

/** The stored target address, or null when the owner has not set one. */
export function getNotificationEmail(): string | null {
  const db = getDatabase();
  const row = db
    .prepare("SELECT value FROM settings WHERE key = ?")
    .get(NOTIFICATION_EMAIL_KEY) as { value: string } | undefined;
  const value = row?.value?.trim();
  return value ? value : null;
}

/** Stores the target address. The caller validates it first. */
export function setNotificationEmail(value: string): void {
  const db = getDatabase();
  db.prepare(
    `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value, updated_at = datetime('now')`
  ).run(NOTIFICATION_EMAIL_KEY, value.trim());
}
