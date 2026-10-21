# Cron Trigger Setup — `/api/cron/cleanup`

This site is protected by Cloudflare Access. A direct `POST https://otter.gsdlabs.dev/api/cron/cleanup` returns `302` to the Access login page, so a Cron Trigger needs **both** Cloudflare Access service-token headers (to pass the Access policy) **and** the `x-cron-secret` header (application-level defense in depth).

This file is operator notes — there is no app-side code that builds or schedules the cron. It is created once, in the Cloudflare dashboard, when this PR is deployed.

---

## Section 1 — Service Token (Cloudflare Access bypass)

The service token authenticates the cron trigger as a non-human identity so Access lets it through without a login flow.

1. Open **Cloudflare Zero Trust dashboard → Access → Service Auth → Create Service Token**.
2. Name: `openotter-cleanup-cron`. Pick an expiry (1 year is fine).
3. Note the **ClientID** and **ClientSecret** Cloudflare shows you. These are Access-bypass credentials — they are **not** the same as `CRON_SECRET`.
4. Open **Cloudflare Zero Trust → Access → Applications → otter.gsdlabs.dev → Edit**.
5. Add a new policy:
   - **Policy name:** `Cleanup cron (service token)`
   - **Action:** Allow
   - **Include** → Selector: `Service Token` → Value: `openotter-cleanup-cron`
   - Save.

---

## Section 2 — Cron Trigger

Now create the actual scheduled HTTP call.

1. Open **Cloudflare dashboard → Workers & Pages → Triggers → Cron Triggers → Add Cron Trigger**.
2. **URL:** `https://otter.gsdlabs.dev/api/cron/cleanup`
3. **Schedule:** `0 4 * * *` (4:00 UTC daily)
4. **Custom headers** — set all three:
   | Header | Value |
   | --- | --- |
   | `CF-Access-Client-Id` | `<service token ClientID from Section 1>` |
   | `CF-Access-Client-Secret` | `<service token ClientSecret from Section 1>` |
   | `x-cron-secret` | `<value of CRON_SECRET from /home/services/.env.production>` |

The Cloudflare Access headers satisfy the policy in Section 1; `x-cron-secret` satisfies the application's own gate inside the route.

---

## Section 3 — Verification curl (after the trigger is saved)

```bash
CFID="..."     # service token ClientID
CFSECRET="..." # service token ClientSecret
CRON="..."     # CRON_SECRET from /home/services/.env.production

curl -X POST https://otter.gsdlabs.dev/api/cron/cleanup \
  -H "CF-Access-Client-Id: $CFID" \
  -H "CF-Access-Client-Secret: $CFSECRET" \
  -H "x-cron-secret: $CRON" \
  -i
```

Expected response:

```
HTTP/2 200
{"ok":true,"deletedRows":N,"deletedFiles":M,"durationMs":D}
```

If you see `302` to a Cloudflare Access login, the Service Auth policy is wrong (Section 1 step 5 — double-check the policy selects `Service Token` and the value is the exact token name).

If you see `403`, the `x-cron-secret` either did not reach the route (check the trigger's custom headers) or does not match `CRON_SECRET` in `/home/services/.env.production`.

---

## Section 4 — Local dev / SSH verification (no Access)

For local testing from this VPS, the `x-cron-secret` alone is sufficient (no Access headers needed) — the route only checks that header:

```bash
curl -X POST http://localhost:3009/api/cron/cleanup \
  -H "x-cron-secret: $(grep '^CRON_SECRET=' /home/services/.env.production | cut -d= -f2-)" \
  | jq
```

Expected: `{"ok":true,...}`.

---

## Section 5 — First-run note

When this PR is deployed, hit the verification curl in Section 3 (or run the local Section 4 curl from the VPS) **once manually**. The 7-day backfill already makes most existing rows eligible for deletion, and the orphan-file pass deletes `Fir_Park_13` duplicates. Expect `deletedRows > 0` and `deletedFiles > 0` on the first run.

---

## Section 6 — Out of scope (do not implement)

Do **not** switch to host-side `/etc/crontab` or `pm2 cron`. This project is locked in to Cloudflare Cron Trigger (HTTP route + cron). No code path in this repo schedules the call. If the trigger ever drifts, edit it in the Cloudflare dashboard — there is nothing to redeploy.
