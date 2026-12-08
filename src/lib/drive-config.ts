/**
 * The environment the Drive remote is defined by.
 *
 * rclone reads a remote's configuration from environment variables named
 * `RCLONE_CONFIG_<REMOTE>_<KEY>`, so a remote can be defined with no
 * configuration file at all. That is what this app does: the credential
 * lives in the server's environment, beside `CRON_SECRET`, and nowhere
 * else.
 *
 * The values that matter are the client id, the client secret and the
 * token. None of them has a default, and none of them is written anywhere:
 * a missing one means the Drive source is switched off, not that a
 * placeholder credential is used.
 */

/** The rclone remote the Drive files are read from. */
export const DRIVE_REMOTE = "gdrive:";

/** The rclone backend the remote uses. Not a credential. */
export const DRIVE_TYPE = "drive";

/**
 * The scope the OAuth client requests. `drive.readonly` can read files and
 * cannot create, change or delete any of them.
 */
export const DRIVE_SCOPE = "drive.readonly";

/**
 * The environment variables that define the remote.
 *
 * Listed here so that the settings screen can say what is missing without
 * repeating the names, and so a verifier can assert that no credential is
 * defaulted anywhere.
 */
export const DRIVE_ENV_VARS = [
  "RCLONE_CONFIG_GDRIVE_TYPE",
  "RCLONE_CONFIG_GDRIVE_CLIENT_ID",
  "RCLONE_CONFIG_GDRIVE_CLIENT_SECRET",
  "RCLONE_CONFIG_GDRIVE_TOKEN",
  "RCLONE_CONFIG_GDRIVE_SCOPE",
  "RCLONE_CONFIG_GDRIVE_ROOT_FOLDER_ID",
] as const;

/**
 * The rclone binary to run.
 *
 * A path, not a credential. It is an environment variable so the verifier
 * can point the Drive source at a stub instead of the real thing.
 */
export const RCLONE_BIN = process.env.RCLONE_BIN || "rclone";

/**
 * Whether the Drive source is switched on.
 *
 * Four things have to be true, and each one is a hard requirement rather
 * than a nicety:
 *
 *   - a token, without which rclone cannot authenticate;
 *   - a client id, without which it cannot refresh the token;
 *   - a client secret, which the refresh needs;
 *   - the folder id, WITHOUT which the remote reads the WHOLE Drive. A
 *     remote with no folder pinned is not "the Drive source slightly
 *     misconfigured" — it is a remote that will fetch every audio file in
 *     the owner's Drive. The spec says the system reads one folder, so
 *     the app refuses to run the transport without the pin.
 *
 *   - and the scope must be read-only. A credential that can change the
 *     owner's Drive is not one this app is allowed to hold.
 *
 * A missing variable means the Drive source is switched off, not that a
 * placeholder credential is used.
 */
export function isDriveConfigured(): boolean {
  return driveConfigurationProblem() === null;
}

/**
 * Why the Drive source cannot run, or null when it can.
 *
 * The reason names the variable that is missing, so the owner is told
 * what to fix rather than being left with "the Drive did not work".
 */
export function driveConfigurationProblem(): string | null {
  const missing = DRIVE_ENV_VARS.filter(
    (name) => !process.env[name] || !process.env[name]?.trim()
  );
  if (missing.length > 0) {
    return `The Drive remote is not configured: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not set.`;
  }

  const scope = process.env.RCLONE_CONFIG_GDRIVE_SCOPE;
  if (scope !== DRIVE_SCOPE) {
    return `The Drive credential's scope is '${scope ?? "unset"}', not '${DRIVE_SCOPE}'. The app only reads the Drive; it never changes anything in it.`;
  }

  return null;
}

/**
 * Removes the Drive credential from a message.
 *
 * The Drive credential must never reach an API response, a log line or a
 * page. rclone does not print credentials, but the cost of being certain
 * is a few lines: a message that somehow carried the token is redacted
 * rather than served.
 */
export function scrubDriveSecrets(message: string): string {
  let out = message;
  for (const secret of [
    process.env.RCLONE_CONFIG_GDRIVE_TOKEN,
    process.env.RCLONE_CONFIG_GDRIVE_CLIENT_SECRET,
    process.env.RCLONE_CONFIG_GDRIVE_CLIENT_ID,
  ]) {
    if (!secret || secret.length < 8) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

/**
 * The environment rclone runs with.
 *
 * `RCLONE_CONFIG=/dev/null` is the important part. rclone writes a
 * refreshed token back to its configuration file after every refresh, and
 * the default file is the one other services on the host share. Pointing
 * it at /dev/null keeps the credential in the environment and nowhere
 * else: rclone treats a null device as an in-memory configuration and
 * never writes it out.
 *
 * The remote's own variables are inherited unchanged, because they are the
 * credential.
 */
export function rcloneEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    RCLONE_CONFIG: "/dev/null",
  };
}
