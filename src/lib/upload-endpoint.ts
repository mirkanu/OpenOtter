/**
 * The address a recording can be pushed to.
 *
 * Voice Recorder Pro posts a recording to a URL of its own. That URL
 * carries a shared secret, and the owner has to type it into their phone
 * by hand — so it is shown on the settings screen, where they can get at
 * it and copy it.
 *
 * Two environment variables make it:
 *
 *   UPLOAD_ENDPOINT_URL  the public address of the endpoint. Not a secret;
 *                        it belongs in the process definition with the
 *                        other plain values.
 *   VRP_UPLOAD_TOKEN     the shared secret. It lives in the shared
 *                        environment file beside CRON_SECRET, is never
 *                        stored in the database, and appears in no
 *                        response other than the settings screen.
 *
 * The secret is not masked. The owner cannot use their recorder without
 * it, and the screen is behind their own sign-in.
 */

/**
 * The address the owner copies, or null when the endpoint is not
 * configured.
 *
 * Nothing is returned when either half is missing: half an address is
 * worse than none, because it looks like something to paste.
 */
export function uploadEndpointUrl(): string | null {
  const base = process.env.UPLOAD_ENDPOINT_URL?.trim();
  const token = process.env.VRP_UPLOAD_TOKEN?.trim();
  if (!base || !token) return null;
  return `${base.replace(/\/+$/, "")}/${token}/`;
}
