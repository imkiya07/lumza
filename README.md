# Lumza — Amazon Product Research + PPC Tool

A standalone SaaS web app (Adbiyas Inc) for researching Amazon as a
seller and managing Sponsored Products performance, built on the exact
conventions of the sibling apps (**eBayScout** / **DropScout**): Node +
Express, libSQL/Turso embedded-replica persistence, cookie sessions, a
separate admin, DB-driven plans/site settings, and provider settings
with masked secrets. The brand name is a DB site setting (seeded
**Lumza**) — renaming it is an admin action, not a code change.

Amazon access reuses the ZemcoZone panel's verified connector code:
Login with Amazon (LWA) refresh-token exchange with an in-memory token
cache, and hand-rolled AWS SigV4 signing with Node `crypto` — no AWS
SDK, no heavy dependencies.

**Data honesty is a design rule:** the app has no Amazon data of its
own and seeds none. Every product, price and ad figure comes from a
live call to Amazon's official APIs with the operator's own
credentials. An unconnected provider shows a plain generic
"temporarily unavailable" state on the customer side — public pages
never mention admin screens or API keys. The Opportunity Score is a
transparent rule-based **estimate** (আনুমানিক স্কোর) computed from real
API fields; its factors are always shown and it is never presented as
real sales data.

## What it does (v1)

- **Auth** — customer register/login, separate admin (first admin
  created via the one-time setup form at `#/admin`), password reset
  (link logged server-side; email delivery is not wired in v1),
  change password, admin customer management (grant plan / suspend /
  note / delete).
- **Product Research (SP-API)**
  - Keyword search — Catalog Items API `searchCatalogItems`, merged
    with one batched Product Pricing `getCompetitivePricing` call
    (landed price, offer counts, pricing-side sales ranks).
  - ASIN lookup — `getCatalogItem` (title, brand, images, sales ranks,
    dimensions) + competitive pricing + `getItemOffers` (offer list,
    Buy Box flags, lowest prices).
  - **Opportunity Score** — rule-based estimate from demand (best
    sales rank), competition (review count when known, else offer
    listings) and price/margin room. Labeled as an estimate with
    factors shown; missing inputs remove their factor instead of
    being guessed.
  - **Bright Data enrichment (optional)** — rating + review count for
    an ASIN via the Bright Data Amazon dataset (trigger → poll →
    download), the two fields SP-API does not provide. Graceful
    not-configured state when empty.
  - **Watchlist** — save ASINs with price/rank snapshots; refresh
    re-fetches live pricing and shows the change since saved.
- **PPC (Amazon Ads API)**
  - Profiles list/select; Sponsored Products campaigns list.
  - Campaign enable/pause — the one write, behind a UI confirm.
  - **Reporting v3** — async report create → poll → download
    (campaign-level and search-term-level, 7/30/60 days) with CTR,
    CPC, ACOS and ROAS computed from Amazon's reported numbers.
  - **Wasted Spend finder** — search terms at/above a spend threshold
    with zero orders, total waste summed.
  - **Winners list** — search terms with 2+ orders and ACOS below
    target, with "add as exact keyword" suggestions (read-only —
    nothing is applied automatically).
  - **Bid suggestions** — rule-based (ACOS vs target), clearly
    labeled as suggestions only.
- **Plans** — Free $0 (10 live calls/mo, watchlist 5) · Starter $19
  (100/25) · Growth $49 (500/100) · Pro $99 (2000/500), DB-driven and
  admin-editable. Monthly live-call caps are enforced server-side
  BEFORE Amazon is called; only successful actions count. Paid plans
  are requested in-app and activated manually by the admin — no fake
  checkout.
- **Price & rank history (Keepa-style)** — viewing an ASIN's detail
  page or tracking it records a snapshot (`asin_snapshots`) of the
  live SP-API values just fetched (competitive price, Buy Box, lowest
  offer, offer count, best rank) — no extra Amazon calls. Customers
  track ASINs (`tracked_asins`) from the detail page or the Tracked
  tab; `GET /api/asin/:asin/history` feeds the price/rank charts.
  History starts at the first capture and is NEVER backfilled or
  invented; identical repeats inside 10 minutes are throttled.
- **Profit analysis (SellerAmp-style)** — `lib/fees.js` (pure,
  unit-tested): referral % by category from Amazon's published
  schedule (incl. low-price tiers and minimum fees), FBA fulfillment
  fees by size tier from catalog dimensions/weight (published 2025
  bands, dimensional weight included), and a BSR → estimated monthly
  sales curve. The ASIN detail response carries the unified product
  model (`lib/product.js`) with `fees{}` and `analysis{}` blocks;
  `?cost=&ship=&prep=&storage=` (dollars) makes the server compute
  net profit / margin / ROI / break-even / max-cost too. All fee and
  sales figures are labeled **estimates** — they come from published
  schedules and a model, not from Amazon's live response.

## Admin → Providers — credential fields the owner enters

Credentials are stored server-side only; the admin UI receives
`{set, last4}` for secrets, never the values.

**Amazon SP-API** (`spapi`)
- LWA Client ID
- LWA Client Secret (secret)
- Refresh Token (secret)
- AWS Access Key ID
- AWS Secret Access Key (secret)
- Seller ID
- Marketplace ID — optional, blank = US (`ATVPDKIKX0DER`)

**Amazon Ads API** (`ads`)
- LWA Client ID
- LWA Client Secret (secret)
- Refresh Token (secret)
- Profile ID — optional; the first returned profile is used when blank

**Bright Data (optional enrichment)** (`brightdata`)
- Bright Data API Token (secret)
- Amazon Dataset ID — defaults to `gd_l7q7dkf244hwjntr0`

Each provider card has a **Test connection** button that runs the real
auth flow (SP-API: LWA token + signed `marketplaceParticipations`;
Ads: LWA token + profile list; Bright Data: dataset list).

## Running

```
npm install
npm start          # node server.js, PORT env (default 3000)
npm test           # node test/check.js — full stubbed suite
```

Persistence follows the sibling pattern: with `TURSO_DATABASE_URL`
set, `DATA_DIR/lumza.db` is a Turso embedded replica (source of
truth); without it, a plain local file. `render.yaml` is included for
a future Render deploy (not yet deployed).

### Ingest machine access (env)

`LUMZA_INGEST_KEY` — optional. When set, `POST /api/admin/ingest`
(and only that endpoint) also accepts an `x-ingest-key` header with
this value instead of an admin session, so the daily ingest cron can
grow the product database without holding the admin password. The
compare is constant-time; a wrong key is refused, and leaving the
variable unset disables machine access entirely. The admin UI's
**Admin → Database → Ingest products** panel runs the same endpoint
from a normal admin session (single keyword, or the 12-keyword big
batch). On Render: set the variable in the service's Environment tab
(see the steps in the deploy notes) — never commit its value.

### Test/stub hooks (env)

`AMZ_TOKEN_URL`, `AMZ_SPAPI_BASE`, `AMZ_ADS_BASE` and
`BRIGHTDATA_API_BASE` override the Amazon/Bright Data endpoints (the
suite points them at a local stub — no live calls in tests).
`ADS_REPORT_POLL_MS` / `ADS_REPORT_POLL_MAX` and `BD_POLL_MS` /
`BD_POLL_MAX` tune report/enrichment polling. `EXPOSE_RESET_TOKEN=1`
(tests only) returns password-reset tokens in API responses.
