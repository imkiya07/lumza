# Million-product search — design note

Status: implemented 2026-12-30 (this document describes the design
that shipped with it). Honest baseline first: **Lumza's local product
index holds ~15.3K real rows** (15,313 on 2026-12-30, grown by the
daily ingest and by live searches). Nothing in this design fabricates
rows or counts — every number the UI shows comes from a real
`COUNT(*)` over real rows or from a live source response.

"Millions of products" becomes true in two layers:

## Layer 1 — a local index that stays fast at millions of rows

- **Storage**: the existing `products` table (libsql/SQLite, PK
  `(marketplace_id, asin)`) is unchanged — a single indexed table is
  the right shape well past millions of rows. No schema migration of
  the table itself.
- **Indexes** (lib/products.js `PRODUCTS_SCHEMA`, applied idempotently
  on every boot): the existing `(marketplace_id, best_seller_rank)`,
  title, and price indexes, plus new
  `(marketplace_id, price_cents)`, `(marketplace_id, category)`,
  `(marketplace_id, brand)` — one per filter/sort the Finder offers,
  each marketplace-prefixed so every query starts from an index range.
- **Text search**: FTS5 external-content index over title/brand/
  category (already present) with a LIKE fallback; the filter builder
  is shared between the row query and the facet query so counts can
  never disagree with results.
- **Pagination**: cursor (keyset) pagination in `searchProducts` —
  pass `cursor` ('' for the first page) and each response returns
  `nextCursor` + `hasMore`. The cursor encodes the last row's sort key
  and the predicate mirrors the `ORDER BY` exactly, with
  `(asin, marketplace_id)` as the unique tiebreak, so a walk has no
  duplicates and no skips at any depth. Cost per page is O(page size),
  independent of depth — the old numbered pager used `LIMIT/OFFSET`,
  whose cost grows linearly with the page number. Page mode is kept
  for existing callers (CSV export walks it server-side).
- **Counts & facets**: exact `COUNT(*)` for the total (indexed, cheap
  at this scale), and `productFacets(db, filters)` returns brand and
  category counts *under the current filters* — each facet excludes
  its own filter, the standard faceted-search behaviour — plus the
  filtered total.
- **Frontend**: the Finder database grid is an infinite-scroll cursor
  walk (IntersectionObserver + a "Load more" button fallback) with a
  live "Showing X of Y products" header; the CSV export still covers
  the full filtered set server-side.

## Layer 2 — federated live search (the catalogue beyond the index)

`lib/federated.js` + `GET /api/products/live-search` merge, per query:

| Source | What it contributes | Notes |
| --- | --- | --- |
| Lumza database | local index matches | instant, no live call |
| Amazon (live) | SP-API Catalog search + Competitive Pricing | cap-checked and recorded like keyword research; results are upserted into the local index, so the index grows with use |
| eBay | Browse API search (when the eBay app is connected) | real listings with prices |
| AliExpress | page-fetch search via the reader proxy | labelled per result; blocked/empty states reported, never hidden |

Results are deduped (same ASIN, or same normalized title at the same
price), each card carries a customer-safe source badge
("Lumza database" / "Amazon (live)" / "eBay" / "AliExpress"), and the
response carries a per-source status list (`ok / empty / error /
blocked / off / limit`) so a partial answer is visible as partial.
Merged results are cached in memory for 10 minutes per query.

**Where the AliExpress DS API fits**: the DS API has **no keyword
search** (that is the separate Affiliate API), so it is deliberately
NOT a federated keyword source. Its role is verification inside the
Arbitrage Finder (lib/arbitrage.js `fetchAliExpressDs`): image search
on the candidate's own Amazon image, and product-detail by the ID the
page scrape genuinely matched — an official price replacing the
scraped one, labelled `ds-api`, with the scrape as automatic fallback.

## Caching layers

1. Arbitrage source cache (`arb_cache`, existing) — per-source fetch
   results with a TTL, now including the DS route under `alids:` keys.
2. Federated merge cache (in-memory, 10 min) — keyed by query + limit
   + whether the caller had live-Amazon allowance left.
3. Local index as a cache of everything ever fetched live — live
   Amazon results persist, so repeat browsing is free.

## Growth path to real millions

- Daily ingest keeps adding rows (SP-API catalog pulls); every live
  search and every arbitrage comparison also upserts what it found.
- When the local index outgrows comfortable single-file SQLite
  (tens of millions of rows), the same cursor/facet contract ports to
  the existing Turso/libsql remote or Postgres without API changes —
  the cursor is opaque to clients by design.
- Sharding by marketplace is the natural next step: every index
  already leads with `marketplace_id`.
