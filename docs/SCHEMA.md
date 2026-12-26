# Lumza — Database Schema

The database is **SQLite via libSQL** (`lib/db.js`). In production the
file `data/lumza.db` is an *embedded replica* of a Turso database
(`TURSO_DATABASE_URL` set): reads/writes are local, the replica syncs
at startup, every 60 s, and once more on shutdown. Without the env
var it is a plain local file (development).

**Migration pattern.** There is no separate migration runner. Every
schema statement runs at startup from `lib/db.js` (and the lib modules
it loads) as `CREATE TABLE/INDEX IF NOT EXISTS`, plus guarded
`ALTER TABLE … ADD COLUMN` probes in `lib/plans.js`
(`ensureUserPlanColumns`). Adding a column or index therefore means:
add the idempotent statement, boot once, done — a production database
upgrades in place. Atomic multi-statement writes go through
`db.batch()` (the libsql driver's `transaction()`), never a
hand-rolled `BEGIN`/`COMMIT` pair — the Hrana protocol does not keep
a transaction open across separate `exec` calls.

**Data honesty.** Tables store copies of real provider responses.
A value a provider did not return is `NULL` — never estimated,
modelled or backfilled. Derived figures (fee estimates, the
Opportunity Score) are computed at read time and are never stored.

Timestamps are SQLite `datetime('now')` UTC strings
(`YYYY-MM-DD HH:MM:SS`) unless noted otherwise.

---

## Accounts & auth

### `users` — customer accounts
| Column | Type | Notes |
|---|---|---|
| `id` | INTEGER PK AUTOINCREMENT | |
| `email` | TEXT UNIQUE NOT NULL | login identity |
| `name` | TEXT NOT NULL DEFAULT '' | |
| `password_hash` | TEXT NOT NULL | bcrypt |
| `plan` | TEXT NOT NULL DEFAULT 'free' | base plan key (`free`/`starter`/`growth`/`pro`) |
| `plan_status` | TEXT NOT NULL DEFAULT 'active' | paid plans become `active` only via admin activation |
| `status` | TEXT NOT NULL DEFAULT 'active' | account access: `active` \| `suspended` |
| `plan_requested` | TEXT | pending plan request (manual activation) |
| `plan_request_price_cents` | INTEGER | exact final price to charge (discount applied) |
| `plan_requested_at` | TEXT | |
| `plan_expires_at` | TEXT | set by admin grants with a duration; NULL = no expiry |
| `admin_note` | TEXT | |
| `comp_plan` | TEXT | complimentary plan key (added by guarded ALTER, `lib/plans.js`) |
| `comp_until` | TEXT | ISO instant the comp ends; NULL = open-ended |
| `discount_pct` | INTEGER NOT NULL DEFAULT 0 | per-customer discount, 0–90 |
| `plan_discount_cents` | INTEGER NOT NULL DEFAULT 0 | fixed-code cents applied to the pending plan request (added by guarded ALTER, `lib/codes.js`); reset on a new plan request |
| `created_at` | TEXT NOT NULL DEFAULT now | |

Indexes: `idx_users_created (created_at)` — admin customer list order.
Effective-plan rule (comp wins while active) lives in `lib/plans.js`.

### `admins` — admin accounts
`id` INTEGER PK · `email` TEXT UNIQUE NOT NULL · `password_hash` TEXT
NOT NULL (bcrypt) · `created_at`. The first admin is created by
`POST /api/admin/setup` (blocked once any admin exists); additional
admins are created by an authenticated admin via
`POST /api/admin/admins`.

### `sessions` — login sessions (customer + admin)
`token` TEXT PK · `kind` TEXT NOT NULL (`customer` | `admin`) ·
`account_id` INTEGER NOT NULL (FK by convention → `users.id` /
`admins.id` by `kind`) · `expires_at` INTEGER NOT NULL (ms epoch).
Index: `idx_sessions_account (kind, account_id)` — delete-all-sessions
on suspend / delete / password reset.

### `password_resets` — single-use reset tokens
`id` INTEGER PK · `kind` (`customer` | `admin`) · `account_id` INTEGER
NOT NULL · `token_hash` TEXT NOT NULL (SHA-256 of the raw token; the
raw token only ever leaves in the reset link) · `expires_at` INTEGER
NOT NULL (ms epoch, 1 hour) · `used_at` TEXT · `created_at`.
Indexes: `idx_resets_hash (token_hash)`, `idx_resets_account (kind, account_id)`.

### `admin_actions` — admin audit trail (`lib/plans.js`)
`id` INTEGER PK · `admin_email` TEXT NOT NULL DEFAULT '' ·
`target_user_id` INTEGER NOT NULL · `action` TEXT NOT NULL
(`plan_change` | `comp_grant` | `comp_revoke` | `discount_set` |
`code_create` | `code_update` | `code_delete` | `admin_create` —
the last four use `target_user_id` 0: they are not customer actions) ·
`detail` TEXT NOT NULL DEFAULT '' (JSON) · `created_at`.
Index: `idx_admin_actions_target (target_user_id, created_at)`.

### `discount_codes` / `code_redemptions` — promo codes (`lib/codes.js`)
`discount_codes`: `id` INTEGER PK · `code` TEXT UNIQUE NOT NULL
(normalized uppercase) · `type` TEXT NOT NULL (`percent` | `fixed` |
`free_days`) · `value` INTEGER NOT NULL (percent 1–90 · cents · days
1–3650) · `plan_key` TEXT (free_days only) · `max_redemptions` INTEGER
(NULL = unlimited) · `per_user_once` INTEGER NOT NULL DEFAULT 1 ·
`expires_at` TEXT (ISO; NULL = never) · `active` INTEGER NOT NULL
DEFAULT 1 · `created_by` TEXT · `created_at` · `updated_at`.
`code_redemptions`: `id` INTEGER PK · `code_id` INTEGER NOT NULL →
`discount_codes.id` · `user_id` INTEGER NOT NULL → `users.id` ·
`granted` TEXT NOT NULL DEFAULT '' (JSON: exactly what the redeem
granted) · `once_key` TEXT (`'<code_id>:<user_id>'` for once-only
codes, else NULL) · `created_at`. Indexes:
`idx_redemptions_code (code_id, created_at)`,
`idx_redemptions_user (user_id, created_at)`, UNIQUE
`idx_redemptions_once_key (once_key)` — NULLs never collide, so the
unique index enforces once-per-customer only where `once_key` is set.
A redeem writes the redemption row and the grant (comp columns /
`discount_pct` / pending-request price) in one `db.batch()`.

### `app_settings` — key/value configuration
`key` TEXT PK · `value` TEXT NOT NULL (JSON). Keys in use:
`plans` (plan definitions), `site` (brand/settings), `providers`
(provider credentials — server-side only; API responses expose only
per-field `{set, last4}` for secrets), `provider_tests` (last
connection-test outcome per provider: `{ ok, at, message }`),
`arbitrage` (Arbitrage Finder thresholds: eBay fee % + per-order fee,
shipping estimate, AliExpress shipping estimate, opportunity bar,
fetch-cache minutes — validated by `lib/arbitrage.js` `cleanSettings`).

The `providers` value also holds a fourth, admin-only provider,
`readerproxy` (the Arbitrage Finder's reader-proxy API key). It follows
the same storage/masking pattern as the other credentials but is
filtered out of every customer-facing provider list — it is an internal
fetch helper, not a data source customers connect.

## Usage metering

### `search_calls` — one row per successful LIVE Amazon action
`id` INTEGER PK · `owner_id` INTEGER NOT NULL REFERENCES `users(id)` ·
`provider` TEXT NOT NULL (`spapi` | `ads` | `brightdata`) ·
`keyword` TEXT NOT NULL DEFAULT '' · `created_at`.
Index: `idx_search_calls_owner_month (owner_id, created_at)` — the
per-plan monthly live-call cap counts from this table; only successful
actions are recorded, so failed/blocked calls never burn allowance.

## Product index (Finder) — `lib/products.js`

### `products` — every product Lumza has seen
Copies of real provider responses from live research, ASIN views and
bulk ingestion. Re-ingesting refreshes metrics but never erases a
known value with a NULL (COALESCE upsert).

| Column | Type | Notes |
|---|---|---|
| `marketplace_id` | TEXT NOT NULL | part of PK |
| `asin` | TEXT NOT NULL | part of PK |
| `title` | TEXT NOT NULL DEFAULT '' | |
| `brand` | TEXT | |
| `category` | TEXT | Amazon's own name only: display-group title → best-rank title → display-group code (`categoryFor`) |
| `image_url` | TEXT | |
| `price_cents` / `buybox_cents` / `lowest_cents` | INTEGER | landed prices in cents |
| `total_offers` | INTEGER | |
| `best_rank` | INTEGER | best sales rank |
| `rating` | REAL | only when a provider returned it (Bright Data) |
| `review_count` | INTEGER | same |
| `source` | TEXT NOT NULL DEFAULT 'spapi' | `spapi` \| `brightdata` |
| `first_seen_at` / `updated_at` | TEXT NOT NULL DEFAULT now | |

PRIMARY KEY `(marketplace_id, asin)`.
Indexes: `idx_products_rank (best_rank)`, `idx_products_price
(price_cents)`, `idx_products_brand (brand)`, `idx_products_updated
(updated_at)`, `idx_products_category (category)` — facet GROUP BY +
category filter, `idx_products_mid_rank (marketplace_id, best_rank)`,
`idx_products_mid_updated (marketplace_id, updated_at)` —
marketplace-scoped browse sorts.

### `products_fts` — FTS5 shadow of the index (virtual table)
`asin UNINDEXED, marketplace_id UNINDEXED, title, brand, category`.
Created and probed at startup (`ensureFts`); when the libsql build
lacks FTS5, search transparently falls back to LIKE over the indexed
columns. Kept in sync by `upsertProducts` (delete + insert of the
merged row, inside the same `db.batch()` as the product upsert).

## Tracking & history — `lib/history.js`

### `tracked_asins` — ASINs a customer tracks
`id` INTEGER PK · `user_id` INTEGER NOT NULL REFERENCES `users(id)` ·
`asin` TEXT NOT NULL · `marketplace_id` TEXT NOT NULL DEFAULT
'ATVPDKIKX0DER' · `title` TEXT NOT NULL DEFAULT '' · `image_url` TEXT ·
`created_at`. UNIQUE `(user_id, asin, marketplace_id)`; index
`idx_tracked_user (user_id, created_at)`.

### `asin_snapshots` — price/rank history points
Point-in-time copies of real SP-API values captured when an ASIN is
viewed or (re)tracked. Global per ASIN + marketplace (marketplace
facts, shared by everyone tracking the ASIN); history starts at first
capture and is never backfilled.
`id` INTEGER PK · `asin` · `marketplace_id` · `captured_at` ·
`price_cents` · `buybox_cents` · `lowest_cents` · `total_offers` ·
`best_rank` · `best_rank_title` (all metric columns nullable).
Index: `idx_snapshots_asin_time (asin, marketplace_id, captured_at, id)`.
Identical repeats within 10 minutes are throttled in
`recordSnapshot`; a changed value is always recorded.

### `watchlist` — saved ASINs with save-time vs last-checked values
`id` INTEGER PK · `owner_id` INTEGER NOT NULL REFERENCES `users(id)` ·
`external_id` TEXT NOT NULL (ASIN) · `title` · `image_url` ·
`product_url` · `brand` · `price_snapshot_cents` · `rank_snapshot` ·
`price_last_cents` · `rank_last` · `last_checked_at` · `created_at`.
UNIQUE `(owner_id, external_id)`; index `idx_watchlist_owner (owner_id, created_at)`.

## Offers & Buy Box cache — `lib/offers.js`

### `offer_snapshots` — cached Item Offers responses
One row per live Product Pricing "Item Offers" fetch (also recorded
from the ASIN detail view's own live response — no extra API call).
A snapshot younger than 10 minutes is served as source `cached`;
older/missing triggers one live fetch, stored and served as `live`.
`id` INTEGER PK · `asin` · `marketplace_id` · `captured_at` ·
`source` TEXT NOT NULL DEFAULT 'live' · `buybox_price_cents` ·
`buybox_listing_cents` · `buybox_shipping_cents` · `buybox_seller_id`
(Buy Box winner's seller ID when the offers list identifies one) ·
`total_offer_count` · `lowest_price_cents` · `offers_json` TEXT
(JSON array of normalized seller offers: sellerId, isBuyBoxWinner,
isFulfilledByAmazon, condition, listing/shipping/landed cents; capped
at 50). The Buy Box price is only ever the response's BuyBoxPrices
entry — never inferred from the competitive or lowest price.
Index: `idx_offer_snaps_asin_time (asin, marketplace_id, captured_at, id)`.

## Arbitrage Finder — `lib/arbitrage.js`

Amazon/AliExpress/Walmart buy price vs eBay SOLD price gap. Amazon
prices come from the product index / SP-API Pricing; eBay sold stats
and Walmart/AliExpress prices come from public-page fetches (direct,
then the reader proxy) and are NEVER invented — a blocked source
stores no numbers, only the status row below. Every stored figure is
a real fetch result or a clearly labelled manual entry. AliExpress
compares on delivered cost: product price + the shipping the listing
shows, or the admin's AliExpress shipping estimate
(`arbitrage.aliShippingCents`) when the listing shows none — only the
shipping is ever estimated, never the product price.

### `arbitrage_watch` — watched ASINs with snapshot vs last gap values
`id` INTEGER PK · `owner_id` INTEGER NOT NULL REFERENCES `users(id)` ·
`asin` TEXT NOT NULL · `query` · `title` · `image_url` ·
`amazon_snapshot_cents` · `walmart_snapshot_cents` ·
`aliexpress_snapshot_cents` (the AliExpress product price, before
shipping) · `best_source_snapshot` (`amazon` | `aliexpress` |
`walmart` — which source was cheapest at save time) ·
`ebay_median_snapshot_cents` · `ebay_avg_snapshot_cents` ·
`ebay_count_snapshot` · `profit_snapshot_cents` · `margin_snapshot` ·
`over_bar_snapshot` — frozen at save time; the `*_last` mirrors
(`amazon_last_cents` … `profit_last_cents`, `margin_last`,
`over_bar_last`, `ebay_status_last`, plus `aliexpress_last_cents` and
`best_source_last`) are updated by an explicit re-check, which also
sets `newly_over_bar` when the row crosses the opportunity bar
(previous check under, new check over).
`last_checked_at` · `created_at`.
UNIQUE `(owner_id, asin)`; index `idx_arb_watch_user (owner_id)`.
The AliExpress/best-source columns were added after the table first
shipped; `lib/arbitrage.js` `ensureArbitrageColumns` adds them to
older databases via guarded ALTERs at boot.

### `arbitrage_manual` — per-customer manual price fallbacks
`owner_id` + `asin` (composite PK) · `walmart_cents` ·
`aliexpress_cents` · `ebay_median_cents` · `ebay_count` ·
`updated_at`. Entered by the customer for a product whose live fetch
is blocked; always labelled "manual" in the UI and used only when the
live source has no data (Walmart, AliExpress) or is not `ok` (eBay).

### `arbitrage_cache` — eBay/Walmart/AliExpress fetch cache
`cache_key` TEXT PK (`ebay:<query>` / `walmart:<query>` /
`ali:<query>`, lower-cased) · `payload` TEXT (JSON result) ·
`fetched_at`. Only successful fetches are cached, for the admin-set
window (default 60 minutes); blocked or empty results are never
cached, so a later search retries the source.

### `arbitrage_source_status` — last fetch outcome per source
`source` TEXT PK (`ebay_sold` | `walmart` | `aliexpress`) · `status`
(`ok` | `blocked` | `empty`) · `route` (`direct` | `reader`) ·
`message` · `checked_at`. Shown in Admin → Arbitrage so the owner can
see when a source is being blocked and a reader-proxy key would help.

## eBay module — `lib/ebay.js`

Connection, research and auto-listing for a CLIENT's eBay store
(Imran's VA work). The store connects through eBay's official OAuth
consent flow — the owner signs in on eBay's own page; no password is
collected. Developer keys live in `app_settings` 'providers' under
`ebay` (Admin → Providers, admin-only, secrets masked as
`{ set, last4 }` like every provider). Default listing preferences
live in `app_settings` 'ebay_settings' (default condition/quantity,
SEO title template, marketplace).

### `app_settings` 'ebay_connection' — the store's OAuth tokens
JSON: `accessToken`, `accessExpiresAt` (ms epoch), `refreshToken`,
`refreshExpiresAt`, `username`, `connectedAt`, `env`. SERVER-SIDE
ONLY: no API response ever includes the token values — routes expose
just `{ connected, username, connectedAt, env }`
(`ebayLib.publicConnection`). The single-use OAuth `state` lives in
`app_settings` 'ebay_oauth_state' and is consumed by the callback.

### `ebay_listings` — listing drafts → live listings
`id` INTEGER PK · `owner_id` INTEGER NOT NULL REFERENCES `users(id)`
(the VA user who built the draft) · `source_type`
(`research` | `manual` | `arbitrage`) · `source_ref` (Browse itemId
or ASIN the draft came from) · `sku` TEXT NOT NULL (Lumza-generated,
UNIQUE per owner — the Sell Inventory SKU) · `title` (≤140 chars,
eBay limit) · `category_id` / `category_name` (Taxonomy) ·
`condition` (eBay condition enum) · `price_cents` · `quantity` ·
`description` · `aspects_json` (item specifics, name → [values]) ·
`images_json` (`[{type:'url',url} | {type:'file',name,url}]`;
uploaded files live in `DATA_DIR/ebay-images/` under random hex
names and are pushed to eBay's media API at publish, after which the
row stores the eBay-hosted URLs) · `fulfillment_policy_id` /
`payment_policy_id` / `return_policy_id` (the connected account's
own Sell Account policies, chosen per listing) · `status`
(`draft` | `live` | `ended` | `error`) · `preview_confirmed_at`
(publishing requires it to be at/after `updated_at` — any edit
un-confirms the preview) · `offer_id` / `listing_id` /
`listing_url` (set by the publish flow) · `last_error` ·
`last_synced_at` · `created_at` / `updated_at`.
Index: `idx_ebay_listings_user (owner_id)`. Deleting a customer
deletes their drafts with the rest of their data.

A draft can also be created in one click from an Arbitrage Finder
comparison (`POST /api/arbitrage/draft`): the server re-runs the
comparison for the ASIN and prefills the draft with the SEO-generated
title, the product image, and the eBay sold median as the suggested
price, recording `source_type = 'arbitrage'` and `source_ref = ASIN`.
It is an ordinary draft from there — the publish gates above apply
unchanged. Draft `source_type` also includes `import` (CSV bulk
import) and `relist` (a copy of an ended synced offer).

## eBay Pro suite — Research Pro + Selling Pro (`#/app/ebay-pro`)

### `ebay_research_snapshots` — one row per research run
`id` INTEGER PK · `owner_id` → `users(id)` · `keyword` · `active_count`
(Browse total) · `median_active_cents` / `price_min_cents` /
`price_max_cents` (over the sampled listings) · `sold_median_cents` /
`sold_avg_cents` / `sold_count` / `sold_source` (`marketplace_insights`
| `ebay_sold_pages` — the label travels with the numbers) ·
`sell_through_pct` REAL (estimate: sold ÷ (sold + active)) ·
`top_sellers_json` (top sellers by sold quantity on sampled listings) ·
`created_at`. The trend view charts a keyword's snapshots over time.

### `ebay_title_analyses` — SEO analyzer history
`id` · `owner_id` → `users(id)` · `title` · `keyword` (target, nullable) ·
`score` (0–100) · `breakdown_json` (per-band scores: length, keyword
placement, ALL-CAPS, stuffing, Motors fitment, structure) ·
`issues_json` · `suggestion` (buildSeoTitle output) · `created_at`.

### `ebay_store_offers` — synced offers of the connected store
Store-level (the connection is one store), keyed by `offer_id` PK:
`sku` · `title` / `image_url` (joined from the Sell Inventory item) ·
`price_cents` / `currency` · `quantity` · `status` (`PUBLISHED` |
`UNPUBLISHED` | `ENDED`) · `listing_id` / `listing_url` ·
`marketplace_id` · `synced_at`. The last sync is stamped in
`app_settings` 'ebay_store_sync' (`{ at, offers }`). Ended offers are
the relist queue; "relist" copies one into a fresh `ebay_listings`
draft — never auto-publishes.

### `ebay_orders` — synced Sell Fulfillment orders
Store-level, keyed by `order_id` PK: `ebay_created_at` (ISO) ·
`buyer_masked` (first two characters + `***` — full buyer usernames
are never stored) · `total_cents` / `currency` · `fulfillment_status` ·
`payment_status` · `items_json` (line items with eBay line-item IDs,
needed for tracking upload) · `synced_at`. Reading orders needs the
`sell.fulfillment` OAuth scope; without it the API answers with an
honest scope-missing state and only previously synced orders show.

### `ebay_reprice_rules` / `ebay_reprice_log` — manual repricer
Rules: `id` · `owner_id` → `users(id)` · `scope` (`store` | `listing`) ·
`listing_id` (for per-listing rules) · `floor_cents` ·
`undercut_type` (`pct` | `fixed`) · `undercut_value` (percent, or
cents for `fixed`) · `enabled` · timestamps. Log: `id` · `owner_id` ·
`listing_id` / `sku` · `action` (`updated` | `skipped` | `error`) ·
`old_price_cents` / `new_price_cents` · `competitor_price_cents` /
`competitor_count` · `message` · `created_at`. The repricer runs ONLY
on an explicit "Run repricer now" — there is no background job
(Render free sleeps); the floor price always wins and a listing that
is already cheapest is skipped, never raised.

## Foreign keys & integrity

Foreign keys are declared where the model implies them
(`search_calls.owner_id`, `tracked_asins.user_id`,
`watchlist.owner_id` → `users.id`) and uniqueness is enforced by the
UNIQUE constraints listed above. SQLite foreign-key *enforcement* is
not switched on; cascading is explicit in code instead — deleting a
customer deletes their watchlist, arbitrage watch rows, arbitrage
manual prices, eBay listing drafts, eBay research snapshots, title
analyses, reprice rules and log, tracked ASINs, search calls, code
redemptions and sessions first (`DELETE /api/admin/customers/:id`). Snapshot tables
(`asin_snapshots`, `offer_snapshots`) deliberately have **no** user
FK: they are marketplace facts that outlive any one customer's
tracking (untracking keeps history).

## Admin visibility

Admin → Database (`GET /api/admin/database`) shows real counts only:
product-index totals (overall, per marketplace, per source), snapshot
counts, tracked count, customer count, per-table row counts and the
local DB file size (the embedded replica's size in Turso mode).
