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
 * On means a token and a client id are present: without a token rclone
 * cannot authenticate, and without a client id it cannot refresh one. The
 * folder id is not required to be present to say "on" — a remote with no
 * folder pinned reads the whole Drive, which the owner's setup always
 * pins, but a missing one must not stop the app from starting.
 */
export function isDriveConfigured(): boolean {
  return Boolean(
    process.env.RCLONE_CONFIG_GDRIVE_TOKEN &&
      process.env.RCLONE_CONFIG_GDRIVE_CLIENT_ID
  );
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
