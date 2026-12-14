// Parse the shared env file with Node fs to avoid PM2's shell-based parser
// failing on lines with unquoted spaces (e.g. display names with < >)
const fs = require('fs');
function loadEnv(filePath) {
  try {
    const env = {};
    for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx === -1) continue;
      const key = trimmed.slice(0, idx).trim();
      let val = trimmed.slice(idx + 1);
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      env[key] = val;
    }
    return env;
  } catch (_) { return {}; }
}

const sharedEnv = loadEnv('/home/services/.env.production');

module.exports = {
  apps: [
    {
      name: 'openotter',
      script: 'node_modules/.bin/next',
      args: 'start -p 3009',
      cwd: '/home/services/OpenOtter',
      env: {
        ...sharedEnv,
        NODE_ENV: 'production',
        PORT: '3009',
        UPLOAD_DIR: '/home/services/OpenOtter/uploads',
        DATABASE_PATH: '/home/services/OpenOtter/openotter.db',
        NEXT_PUBLIC_APP_URL: 'https://otter.gsdlabs.dev',
        // The address links in emails point at. Read at RUN time, so it is a
        // plain server variable — a NEXT_PUBLIC_ value is frozen into the
        // bundle at build time, on whichever box ran the build.
        OPENOTTER_APP_URL: 'https://otter.gsdlabs.dev',
        // The public address of the upload endpoint. Not a secret — the
        // shared secret it is joined with lives in the environment file.
        // The settings screen shows the two together, so the owner can
        // point their recorder at it.
        UPLOAD_ENDPOINT_URL: 'https://upload.gsdlabs.dev',
        NOTIFICATION_EMAIL: 'manuelkuhs@gmail.com',
        OPENOTTER_RESEND_FROM: 'OpenOtter <noreply@mail.gsdlabs.dev>',
      },
      max_memory_restart: '400M',
      restart_delay: 5000,
      log_file: '/home/services/OpenOtter/logs/openotter.log',
      error_file: '/home/services/OpenOtter/logs/openotter-error.log',
      out_file: '/home/services/OpenOtter/logs/openotter-out.log',
    },
    {
      // The door Voice Recorder Pro pushes a recording through.
      //
      // A transport, like the Drive sync: it puts a file in the inbox and
      // knows nothing about transcription. It runs as its own process so
      // that a long upload never competes with the app for the event loop,
      // and so that it can be given a machine-to-machine secret the app
      // never sees.
      //
      // The shared secret comes from the environment file with everything
      // else — this file holds no credential of its own.
      name: 'openotter-vrp-receiver',
      script: 'scripts/vrp-receiver.mjs',
      cwd: '/home/services/OpenOtter',
      env: {
        ...sharedEnv,
        NODE_ENV: 'production',
        VRP_RECEIVER_PORT: '3040',
        VRP_RECEIVER_HOST: '127.0.0.1',
        INGEST_INBOX_DIR: '/home/services/OpenOtter/inbox',
        UPLOAD_DIR: '/home/services/OpenOtter/uploads',
        DATABASE_PATH: '/home/services/OpenOtter/openotter.db',
        // VRP sends a wall-clock time, not an offset, so the owner's time
        // zone is what turns it into an instant.
        VRP_TIMEZONE: 'Europe/Dublin',
        // The app's ingest route, over loopback: a recording pushed from
        // the phone should not wait for the next scheduled run.
        INGEST_TRIGGER_URL: 'http://127.0.0.1:3009/api/cron/ingest',
      },
      max_memory_restart: '300M',
      restart_delay: 5000,
      log_file: '/home/services/OpenOtter/logs/vrp-receiver.log',
      error_file: '/home/services/OpenOtter/logs/vrp-receiver-error.log',
      out_file: '/home/services/OpenOtter/logs/vrp-receiver-out.log',
    },
  ],
};
