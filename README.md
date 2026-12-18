<div align="center">

# SPORT·HEAVEN API

**The commerce engine behind [Sport Heaven](https://github.com/danishsary8/sport-heaven) — a football, futsal and F1 store in Phnom Penh.**

Catalog · per-store stock · server-priced carts · KHQR & card payments · orders · returns · loyalty · admin

[![CI](https://github.com/danishsary8/sport-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/danishsary8/sport-backend/actions/workflows/ci.yml)
![Node 22](https://img.shields.io/badge/Node-22-5fa04e?logo=nodedotjs&logoColor=white)
![Express 5](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![PostgreSQL 16](https://img.shields.io/badge/PostgreSQL-16-4169e1?logo=postgresql&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![Drizzle ORM](https://img.shields.io/badge/Drizzle-ORM-c5f74f?logo=drizzle&logoColor=black)

<br/>

<img src="docs/screenshots/home-hero.jpg" alt="The Sport Heaven shop, powered by this API" width="100%"/>

<sub>The shop above runs entirely on this API.</sub>

</div>

---

## What it powers

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/admin-overview.jpg" alt="Admin overview: takings by day, best sellers and takings by category"/></td>
    <td width="50%"><img src="docs/screenshots/admin-products.jpg" alt="Admin products list with stock per product and status"/></td>
  </tr>
  <tr>
    <td align="center"><code>GET /v1/admin/overview/sales</code><br/>Takings by Phnom Penh day, best sellers, by category — scoped to a staff member's store</td>
    <td align="center"><code>GET /v1/admin/products</code><br/>Live stock across three stores, bulk status, CSV import, photo uploads</td>
  </tr>
</table>

## Highlights

| | |
|---|---|
| 💰 **The server prices everything** | Clients send variant ids and quantities; any price they send is ignored. Team discounts, member perks, promo codes, delivery and the riel total are all worked out here. |
| 📦 **Stock that can't oversell** | Three stores, a safety buffer for walk-in sales, stock held while paying. Two shoppers racing for the last pair: exactly one wins. Load-tested at 50 concurrent checkouts. |
| 🇰🇭 **Cambodian payments** | Bakong KHQR (any banking app) or ABA PayWay (KHQR and card), with cash on pickup. Every payment is re-verified with the provider before it counts. |
| 🔁 **Never loses a payment** | Webhook, client polling and a per-minute sweeper all confirm payments; late payments re-hold stock or flag a refund with an urgent Telegram alert. |
| 🧾 **After the sale** | Order tracking, a staff order desk with pick lists, size exchanges and refunds, loyalty tiers and points, product Q&A. |
| 🛡️ **Hardened** | Per-route rate limits, validated config that refuses to boot when wrong, idempotent order placement, phone-number redaction in logs, an OpenAPI contract checked in CI. |

## How it fits together

```mermaid
flowchart LR
    shop["🛍️ sport-heaven<br/>React shop + admin"] -->|"/v1 · JSON"| api
    subgraph api["sport-backend · Express 5"]
      direction TB
      routes["Routers<br/>catalog · cart · checkout<br/>orders · admin · me"]
      jobs["⏱️ Sweeper (every minute)<br/>payments · expiry<br/>notifications · cleanup"]
    end
    api --> db[("PostgreSQL 16<br/>Drizzle ORM")]
    api --> fb["Firebase Auth<br/>phone & Google sign-in"]
    api --> pay["Bakong KHQR<br/>ABA PayWay"]
    jobs --> tg["Telegram<br/>ops alerts"]
    jobs --> mail["Resend<br/>customer email"]
```

### From bag to paid order

```mermaid
sequenceDiagram
    autonumber
    participant S as Shopper
    participant A as API
    participant P as Bakong / PayWay
    S->>A: POST /v1/checkout/quote
    A-->>S: totals, delivery options, payment methods
    S->>A: POST /v1/orders (Idempotency-Key)
    A->>A: re-price · hold stock 30 min · empty bag
    A-->>S: order + KHQR string
    S->>P: pays in banking app
    loop every 3 s
      S->>A: GET /v1/orders/:number/payment-status
      A->>P: check transaction
    end
    A->>A: confirm once · stock leaves shelf · points earned
    A-->>S: paid ✓
    A--)S: email · Telegram to staff
```

## Quick start

You need **Node 22.13+ or Node 24** and **PostgreSQL 16**. To start Postgres in Docker:

```bash
docker run -d -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16
```

```bash
npm ci
```

```bash
cp .env.example .env
```

```bash
createdb -h localhost -U postgres sport_dev
```

```bash
npm run build && npm run db:migrate && npm run db:seed && npm run catalog:import
```

```bash
npm run dev
```

The API is now on **http://localhost:3000** — try `curl localhost:3000/v1/catalog/products?pageSize=1`. Without payment keys it uses a fake provider, so you can place and approve orders locally.

```jsonc
// GET /v1/catalog/products?pageSize=1
{
  "products": [{
    "slug": "adidas-f50-elite-messi-signature-edition-fg",
    "name": "Adidas F50 Elite Messi Signature Edition FG",
    "brand": { "slug": "adidas", "name": "Adidas" },
    "category": "boots",
    "priceCents": 27000,
    "compareAtCents": null,
    "sizes": ["EU 39", "EU 40", "EU 40.5", "…"],
    "availability": "ok",
    "lowStockCount": null
    // … images, colours, badges
  }],
  "total": 80, "page": 1, "pageSize": 1
}
```

## Tests

```bash
createdb -h localhost -U postgres sport_test
```

```bash
npm test
```

**98 test files, 760+ tests** — pure unit tests plus integration tests against a real Postgres, including concurrent-checkout races and payment-provider outages. CI also typechecks, lints, checks the OpenAPI contract is current, applies migrations and builds the Docker image.

## Scripts

| Command | Does |
|---|---|
| `npm run dev` | Run from source with reload |
| `npm run build` · `npm start` | Compile to `dist/` · run it |
| `npm test` · `test:unit` · `test:int` | All tests · unit only · against Postgres |
| `npm run typecheck` · `npm run lint` | Type and lint checks |
| `npm run db:generate` · `db:migrate` · `db:seed` | New migration from schema · apply · reference data |
| `npm run catalog:import` | Add the 80 storefront products (never overwrites admin edits) |
| `npm run contracts:openapi` | Regenerate `docs/api/openapi.json` |
| `npm run loadtest` | 50 concurrent checkouts for 10 units → exactly 10 orders |

### Database tooling updates

Drizzle Kit 0.31.11 still installs a legacy TypeScript loader. The override in
`package.json` pins only that loader's copy of esbuild to 0.25.12 to address
[GHSA-67mh-4wv8-2f99](https://github.com/advisories/GHSA-67mh-4wv8-2f99).
Revisit the pin when updating Drizzle Kit. Remove it once the upstream dependency
tree is clean, then verify with `npm ci`, `npm audit` and `npm run db:generate`.
With an unchanged schema, generation should leave `drizzle/` untouched.

## Project layout

```
src/
├─ server.ts · app.ts     boot, graceful shutdown, app factory
├─ config/env.ts          every setting validated at boot
├─ modules/               auth · account · catalog · stock · cart · pricing · checkout
│                         payments · orders · rma · loyalty · questions · admin · …
├─ jobs/sweeper.ts        the per-minute background work
├─ contracts/             Zod schemas → docs/api/openapi.json
└─ db/                    schema, migrations runner, seed data
drizzle/                  committed SQL migrations
test/                     unit + integration
```

## Documentation

| | |
|---|---|
| 📖 [**Full reference**](docs/REFERENCE.md) | Every endpoint, pricing rules, checkout and payment flow, HTTP conventions |
| 🚀 [Deployment](docs/DEPLOYMENT.md) | Production runbook, Docker, scaling |
| 💳 [Bakong setup](docs/BAKONG-SETUP.md) · [PayWay checklist](docs/PAYWAY-SANDBOX-CHECKLIST.md) | Before taking real payments |
| 📜 [OpenAPI contract](docs/api/openapi.json) | Machine-readable API description |
| 🔒 [Security pass](docs/superpowers/SECURITY-PASS.md) | What was reviewed and how |

<div align="center">
<br/>
<sub>Made in Phnom Penh 🇰🇭 · frontend: <a href="https://github.com/danishsary8/sport-heaven">sport-heaven</a></sub>
</div>

### Catalog validation and database errors

Product write schemas live in `src/modules/admin/productSchemas.ts`. Product and taxonomy routes share the image path validator. Keep list and CSV query filters together in `productsRouter.ts` so both surfaces select the same records.

Use `postgresError` from `src/db/errors.ts` to read the SQLSTATE and constraint from a wrapped driver error. Use `isUniqueViolation` for a duplicate key. The caller owns the response or retry policy. Rethrow unrelated errors so the normal error middleware handles them.

Run `npm test -- databaseErrors adminCatalog` against a disposable test database when changing these rules.

### Member promotions and stock forecasts

Admin promotion responses include aggregate counts of verified, non-deleted accounts by loyalty tier. A verified member without a loyalty record counts as Bronze. Set `scope.tier` to one of `bronze`, `silver`, `gold` or `pro` for an exact match. Omit the tier for a public code. Cart and checkout pricing use the authenticated account's current tier. The counts describe audience size before usage limits and cart rules. No messages are sent.

The reorder endpoint defaults to the existing low-stock list. With `mode=forecast` it shows active sizes with positive net sales and a predicted shortage, including sizes above the threshold. Demand is net units sold over the lookback multiplied by the sum of supplier lead time and desired cover after delivery and divided by lookback days, rounded up. Order quantity is demand plus the threshold minus unreserved stock. The estimate assumes steady demand and cannot infer missed sales during stockouts or seasonal changes. CSV exports use the same store and forecast settings.

The optional `lead` query parameter accepts 0–90 days and defaults to same-day delivery. The `shortage` field counts units of projected demand before delivery that available stock cannot cover. For example, six sales in 30 days imply two units in transit over ten days. With one available, the shortage is one. For another 14 days of cover and no reserve, order four units in total.

### Saved bags

A nonempty cart unchanged for at least 24 hours includes `recoverableSince`, the timestamp of its last change. The shop uses this value to dismiss a reminder for that version of the bag. Eligibility does not reserve stock, lock prices, trigger messages or change checkout quotes.
