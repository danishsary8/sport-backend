# Deploying the Sport Heaven API

This runbook takes the API from this repository to a live server that shoppers use. The storefront (`sport-heaven`) is deployed separately as static files. For everything you have to supply yourself (accounts, keys, prices), see `docs/superpowers/OWNER-TODO.md`.

## 1. What you need

- **A container host** that runs a Docker image and gives it HTTPS. Examples: Google Cloud Run, Fly.io, Render, Railway, or any VM with Docker behind Caddy/nginx.
- **PostgreSQL 16** with the `pg_trgm` and `unaccent` extensions available. Managed options include Cloud SQL, Neon, Supabase and RDS. The migrations create the extensions; the database user needs permission to do that (or ask your provider to enable them).
- **Two domains on the same site:** the shop (e.g. `sportcastle.com.kh`) and the API (e.g. `api.sportcastle.com.kh`). The guest bag cookie is `SameSite=Lax`, so browsers only send it when shop and API share a registrable domain. Do not host the API on a different domain (e.g. `*.run.app`) in production.
- **An ABA PayWay merchant account**, **a Firebase project**, and (optionally) a **Telegram bot** and a **Resend** account.

## 2. Environment variables

Every variable is validated at start-up. The server refuses to start, and lists every problem, if anything is wrong.

| Variable | Production | What it is |
|---|---|---|
| `NODE_ENV` | `production` | Turns on production checks. |
| `PORT` | optional (3000) | The platform usually sets it. |
| `DATABASE_URL` | **required** | `postgres://user:pass@host:5432/db` |
| `DATABASE_SSL` | default on | TLS to Postgres with certificate verification. |
| `DATABASE_SSL_CA` | if your provider uses a private CA | The CA certificate, as PEM text or a file path starting with `/`. |
| `CORS_ORIGINS` | **required** | The shop's origin(s), comma-separated, e.g. `https://sportcastle.com.kh,https://www.sportcastle.com.kh`. |
| `COOKIE_SECRET` | **required** | A random string of 32+ characters (`openssl rand -base64 48`). Changing it empties every guest's bag. |
| `LOG_LEVEL` | optional (`info`) | `debug` adds detail; logs never contain phones, emails, addresses or tokens. |
| `FIREBASE_PROJECT_ID` | **required** | The Firebase project id. |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | **required** | The service-account key JSON, on one line (needed to check revoked tokens and delete accounts). |
| `TURNSTILE_SECRET_KEY` | **required for sign-up** | Cloudflare Turnstile secret key for the sign-in bot check (Cloudflare → Turnstile → your widget). Pair it with `VITE_TURNSTILE_SITE_KEY` in the shop. A new account is created only with the one-time pass that a passed check returns, so bots can't sign up by calling Firebase directly. |
| `BOOTSTRAP_ADMIN_PHONES` / `BOOTSTRAP_ADMIN_EMAILS` | recommended | People who become admin when they sign in (your own number). |
| `ASSET_BASE_URL` | recommended | Where product photos live, e.g. `https://cdn.sportcastle.com.kh/` (default `/assets/`, served by the shop). |
| `PAYWAY_MERCHANT_ID`, `PAYWAY_API_KEY` | **required** (unless cash only) | From ABA. |
| `PAYWAY_BASE_URL` | **required** (with PayWay keys) | `https://checkout.payway.com.kh` in production, or the sandbox URL on a test server. Production refuses to start without it, so it can never silently use the sandbox. |
| `PAYWAY_RETURN_URL` | **required** | This API's webhook: `https://api.<domain>/v1/webhooks/payway`. Register the same URL with ABA. |
| `PAYWAY_CONTINUE_URL` | **required** | The shop page card payers return to: `https://<domain>/checkout/return` (the shop sends them on to their order). |
| `PAYMENT_METHODS_CASH_ONLY` | optional | `true` lets production start without PayWay. Only cash on pickup is offered, so delivery orders are switched off until PayWay is set up. |
| `PICKUP_PILOT_BRANCH_ID` | optional | With `PAYMENT_METHODS_CASH_ONLY=true`, restrict checkout to counted stock at one pickup-enabled store, for example `sonthormuk`. Pilot orders use cash only. |
| `PUBLIC_API_URL` | **required in production** (on Render, `RENDER_EXTERNAL_URL` is used when it is not set) | This API's own public URL, e.g. `https://api.example.com`. Photos uploaded in the admin are served from `<PUBLIC_API_URL>/v1/media/…`, so a wrong value breaks product images. Put a CDN in front of `/v1/media/*` if traffic grows: each photo request reads from Postgres. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | recommended | Staff alerts: new orders, payments, refunds owed, returns and questions. |
| `RESEND_API_KEY`, `NOTIFICATION_FROM_EMAIL` | optional | Customer emails (payment received, status changes, returns). The domain must be verified in Resend. |
| `TRUST_PROXY_HOPS` | optional (1) | How many proxies sit in front of the API. One load balancer (Cloud Run, Fly, Render, nginx) = 1; a CDN such as Cloudflare **plus** a load balancer = 2. If this is wrong, every shopper looks like the same IP and rate limits block them together. |
| `JOBS_ENABLED` | optional (`true`) | The per-minute background job. Leave it on; with several servers only one runs it at a time. |
| `AUTH_TEST_MODE` | **never** | End-to-end tests only; production refuses to start with it. **Never set it on any server reachable from the internet** (staging included): test tokens can claim any phone, including an admin's. |

## 3. Build and first start

Run the one-time setup commands against a new shop database before routing customer traffic to it.

```bash
docker build -t sport-backend .
# one-off: create tables (safe to run on every deploy)
docker run --rm --env-file prod.env sport-backend node dist/db/migrate.js
# one-off: branches, Cambodian provinces/districts/communes, categories, settings, delivery rates, promo codes
docker run --rm --env-file prod.env sport-backend node dist/db/seed/run.js
# one-off: the 80 storefront products (stock starts as estimates flagged "needs count")
docker run --rm --env-file prod.env sport-backend node dist/db/seed/importCatalog.js
# the API
docker run -d --env-file prod.env -p 3000:3000 sport-backend
```

- On every deploy or restart, the container applies schema migrations and starts the API. The seed and catalog import are separate commands.
- On an existing database, use admin tools for catalog and shop changes. Rerunning the starter seed can reset seeded branch details, category names, collection rules and sort orders, and restore default homepage sections if the homepage was cleared. Rerunning the catalog import can recreate a starter product whose slug was changed or deleted.
- After initial setup, confirm the stores, catalog and payment settings in staging. Count each branch's stock before taking orders.

**Cloud Run example:**
```bash
gcloud run deploy sport-api --image=REGION-docker.pkg.dev/PROJECT/repo/sport-backend \
  --region=asia-southeast1 --port=3000 --min-instances=1 --max-instances=3 --no-cpu-throttling \
  --set-env-vars=NODE_ENV=production,... --set-secrets=COOKIE_SECRET=cookie-secret:latest,...
```
`--min-instances=1` together with `--no-cpu-throttling` (CPU always allocated) keeps the per-minute background job running between requests. Without it Cloud Run pauses the CPU when no request is in flight, and unpaid orders, late payments and notifications are not processed. It also avoids cold starts at checkout. Run migrations as a Cloud Run job, or with the `docker run` command above, before shifting traffic.

## 4. Health checks

- **Liveness:** `GET /health` → 200 while the process is up.
- **Readiness:** `GET /ready` → 200 when Postgres answers, 503 otherwise. Use it for load-balancer health.
- Neither probe is logged. Detailed health for admins is at `GET /v1/admin/system-health`.

## 5. After the first deploy

1. Sign in on the shop with a phone number listed in `BOOTSTRAP_ADMIN_PHONES`. You are now admin.
2. In the admin area:
   - check the delivery rates (the province courier fee is a $3.00 placeholder);
   - check the pricing settings and the payment methods;
   - make staff accounts (with a store each, for counter staff).
3. Have staff **count the stock** at each store and correct it on the stock screen (every imported row is flagged "needs count").
4. Make a real $0.50–$1.00 KHQR payment and refund it in the PayWay portal (see `docs/PAYWAY-SANDBOX-CHECKLIST.md`).
5. Send a test notification: `POST /v1/admin/notifications/test` from the admin area.

## 6. Running more than one server

- **Rate limits** are counted per server in memory. With two or more servers, either accept limits that are N× looser, or implement the `RateLimitStore` interface (`src/middleware/rateLimit.ts`) with Redis (`INCR` + `PEXPIRE`) and pass it to `createApp`.
- **The background job** uses a Postgres advisory lock, so only one server runs it at a time. No change is needed.
- **Guest bags and sessions** are stateless on the server (a signed cookie and Firebase tokens), so any server can serve any request.

## 7. Backups and recovery

- Turn on your provider's automatic daily backups with point-in-time recovery (7–30 days).
- Additionally, take a weekly logical dump stored outside the provider:
  ```bash
  pg_dump --format=custom --no-owner "$DATABASE_URL" > sport-$(date +%F).dump
  pg_restore --no-owner --dbname "$TARGET_DATABASE_URL" sport-2026-12-01.dump
  ```
- Test a restore into a scratch database once a quarter.

## 8. Rolling back

- Migrations are written so the previous image keeps working with the newer schema (they add tables, columns and indexes, and occasionally clean data, e.g. 0008 makes colour names unique per product). To roll back, redeploy the previous image tag.
- Never delete migration files. A schema mistake is fixed with a new migration.

## 9. Security notes

- **Cookies:**
  - The bag cookie is `HttpOnly; Secure; SameSite=Lax`, signed with `COOKIE_SECRET`.
  - Any site under your registrable domain can set cookies for it, so do not let third parties host pages on subdomains of your shop domain (a sibling subdomain could plant a bag cookie: "cookie fixation"). The worst it can do is show someone a different guest bag; it can't reach orders or accounts.
- **Sign-in tokens:** Firebase ID tokens are cached for up to 5 minutes after verification. Disabling a user in Firebase therefore takes up to 5 minutes to lock them out of the API.
- **Logs:** phones are masked (`***678`), and order tokens, cookies and authorization headers are redacted.
- **Webhooks:** the PayWay webhook is never trusted on its own. Every payment is confirmed with PayWay's signed check API. It is limited to 60 calls a minute per address, and its records are kept for 90 days.
- **Development payment pages:** when PayWay keys are missing and `NODE_ENV` isn't `production`, `/v1/dev/payments/*` lets anyone approve a test payment. A public staging server must run with `NODE_ENV=production` and sandbox PayWay keys, never with the fake provider.

### If Render restarts after a deploy

Check the most recent instance logs, including after a successful deploy. Render does not populate
`sync: false` secrets. If `TURNSTILE_SECRET_KEY` is missing, set the secret in the API service's
Environment and redeploy. Only the matching public site key belongs in the storefront.
Without the secret, production keeps serving the catalog but returns 503 for human checks and
new accounts. Use a separate monitor on `/health/signup` to check the Turnstile configuration.
The Round 6 storefront lets returning email and Google users sign in when this setting is missing.
Verify `/ready` returns HTTP 200 with `{"status":"ready"}`, then test sign-in separately.

### Uptime checks

Keep Render on `/ready`. In UptimeRobot use separate five-minute HTTP monitors for the storefront,
the API's `/ready` (database) and `/health/signup` (production verification configuration).
For the last two, require HTTP 200 and the respective keywords `ready` and `configured`.
Confirm the alert contact with a test notification. These checks do not validate a real Firebase
login or bank settlement. Rehearse both separately before accepting payments.

## Checkout release and latency checks

Deploy the API first. Older clients may omit `confirmedQuote`. The updated storefront
requires a quote version and exchange rate. Before shipping it, check the API with
`node scripts/check-release.mjs https://sport-castle-api.onrender.com`.
This uses public health probes and an empty guest quote. It never places an order.
Check the same quote via the storefront's /v1 proxy before enabling customer traffic.
For a rollback, restore the previous storefront before rolling back the API.

A `quote_changed` response (HTTP 409) means the commercial terms or applied credit
changed. Refresh the bag, quote and balance, and ask the shopper to confirm again.
Do not automatically replay with a new key. For a lost response, keep the original
request and idempotency key.

Access logs include `route` (the route pattern), `responseTime` in milliseconds,
`slow` (at least 500 ms), `dbWaiting` and `dbInUse` at completion. Group by
method and route and compare the 95th percentile over similar traffic intervals.
Repeated waits alongside high latency suggest pool pressure. Check query duration
and database limits before changing pool size. Separate cold starts from warm traffic.
No access-log line is emitted for the three health probes.

### Production health workflow

After a main branch CI run and hourly at minute 23 UTC, GitHub Actions checks
API liveness, database readiness, signup configuration and the storefront tracking HTML.
It also times a one-product catalog read directly on Render and through the Vercel rewrite.
Both must return a product. If only Vercel fails, inspect its rewrite and gateway logs.
If both fail, compare `/health` with `/ready` at the same time. A healthy process with
failed readiness points to the database connection or pool. Check Render startup,
migration and instance events if even liveness fails. Confirm the running instance
plan in Render. The blueprint alone cannot establish whether a deployment sleeps.
Run Production health manually on main to repeat. Three consecutive invalid responses,
timeouts or responses of five seconds or more fail the job. An isolated cold start
produces a warning. The job samples availability and cannot prove which revision is live.
Check the commit in Render Events and Vercel when investigating a deployment.
Enable failed Actions notifications in GitHub and confirm recipients with a test alert
in UptimeRobot. Scheduled workflows can be delayed. Keep five-minute monitors enabled.

For optional verification add the **read-only** UptimeRobot API key as the backend
Actions secret `UPTIMEROBOT_READ_KEY`. The audit checks the first 1,000 monitors via
getMonitors for up status, a contact, an interval of at most 300 seconds and the URLs
in scripts/production-health.mjs. Use HTTP for the shop and keyword missing alerts for
the two API probes. Missing credentials produce a warning. A failed audit fails the job.
The audit cannot confirm delivery to a contact. No monitor settings are changed.

### Recover one failed notification

Filter the admin notification log by failed status. The sweeper logs
`notification_exhausted` with the ID and channel when retries stop, including uncertain delivery.
Configure a log alert on that event if using a log drain. Check provider history first.
A timeout may mean the message was delivered. Do not replay stale updates or uncertain
deliveries. After fixing the underlying problem, use the service shell with the ID and
current attempt count from the log, for example `node dist/retry-notification.js 123 8`.
This grants an exhausted delivery one more attempt through the normal worker. It preserves the count and
rejects stale counts, sent, skipped and already queued messages. Refresh the admin log
to confirm delivery. Never retry the payment or refund itself to resend a notification.

A timeout, HTTP 408, server error or interrupted acknowledgement can leave a message
accepted by the provider. The worker holds uncertain deliveries as failed for review.
An interrupted sending row reaches this state on the first sweep after five minutes.
Check the provider's delivery history. If accepted or still unknown, leave it on hold.
Only after confirming non-delivery, use the current count and explicit confirmation,
for example `node dist/retry-notification.js 123 1 --verified-unsent`. This resumes
normal retry rules with the existing count. A repeated uncertain outcome stops again.
Email attempts use a stable provider key per outbox row. Telegram has no equivalent
key. Never rely on provider deduplication in place of verification.
