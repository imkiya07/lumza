'use strict';
/*
 * Lumza Deals — products in our own index whose CURRENT price is a
 * genuine bargain by one of the two signals Lumza can prove from data
 * it actually holds:
 *
 *   (a) PRICE DROP — the product's current price_cents is below the
 *       highest price_cents Lumza has ever recorded for it in
 *       asin_snapshots (history captured on ASIN views, tracking and
 *       bulk ingestion — see lib/history.js). was_cents is that
 *       recorded maximum and drop_since is the date Lumza first
 *       recorded that maximum. It is NOT a list price and is never
 *       presented as one.
 *   (b) BELOW BUY BOX — the product's lowest offer (lowest_cents) is
 *       strictly below its Buy Box price (buybox_cents), both copied
 *       from a real Pricing/Offers response.
 *
 * A product can carry both signals; both are reported.
 *
 * DATA HONESTY: Lumza holds no list-price or coupon data anywhere, so
 * no discount is ever computed against one. NULL prices never qualify
 * — a value Amazon did not return cannot be a deal. Percentages are
 * derived at read time from the stored cents and are never stored.
 *
 * Query shape: products LEFT JOIN a snapshot aggregate (MAX price per
 * asin + marketplace, computed over the (asin, marketplace_id,
 * captured_at, id) index that lib/history.js already maintains), so a
 * page is a bounded, indexed read at any index size. The per-category
 * facet counts run the SAME qualification with the category filter
 * removed, so the Finder strip can show real deal counts per category
 * while a category is selected.
 *
 * All functions take the app's db handle (lib/db.js) as the first
 * argument, like lib/products.js / lib/history.js.
 */

const productsLib = require('./products');

const intOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};

/* The two qualification signals, as SQL fragments over `products p`
 * joined to the snapshot aggregate `snap`. */
const DROP_COND = '(p.price_cents IS NOT NULL AND snap.max_price_cents IS NOT NULL AND p.price_cents < snap.max_price_cents)';
const BB_COND = '(p.lowest_cents IS NOT NULL AND p.buybox_cents IS NOT NULL AND p.lowest_cents < p.buybox_cents)';
const DROP_PCT_EXPR = `CASE WHEN ${DROP_COND} THEN (snap.max_price_cents - p.price_cents) * 100.0 / snap.max_price_cents END`;
const BB_PCT_EXPR = `CASE WHEN ${BB_COND} THEN (p.buybox_cents - p.lowest_cents) * 100.0 / p.buybox_cents END`;

const SNAP_JOIN = `LEFT JOIN (
    SELECT asin, marketplace_id, MAX(price_cents) AS max_price_cents
    FROM asin_snapshots
    WHERE price_cents IS NOT NULL
    GROUP BY asin, marketplace_id
  ) snap ON snap.asin = p.asin AND snap.marketplace_id = p.marketplace_id`;

const DEAL_SORTS = {
  /* Biggest saving first: the drop percentage when there is one,
   * otherwise the below-Buy-Box percentage. Every qualifying row has
   * at least one of the two, so the COALESCE is never NULL here. */
  biggest_drop: `ORDER BY COALESCE(${DROP_PCT_EXPR}, ${BB_PCT_EXPR}) DESC, p.asin ASC`,
  price_low: 'ORDER BY (p.price_cents IS NULL), p.price_cents ASC, p.asin ASC',
  price_high: 'ORDER BY (p.price_cents IS NULL), p.price_cents DESC, p.asin ASC',
  rank: 'ORDER BY (p.best_rank IS NULL), p.best_rank ASC, p.asin ASC',
};

/* Search helpers mirror lib/products.js (FTS5 when the build has it,
 * LIKE fallback otherwise) so Deals search behaves like Finder search. */
function ftsQueryFor(q) {
  const tokens = String(q).split(/\s+/).map((t) => t.replace(/"/g, '')).filter(Boolean).slice(0, 8);
  if (!tokens.length) return null;
  return tokens.map((t) => `"${t}"*`).join(' ');
}
function likePattern(q) {
  return `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Build the FROM/WHERE for a deals query. `forFacets` drops the
 * category filter (facet counts describe every category at once) but
 * keeps the marketplace and search filters, so chip counts always
 * reflect the current search context.
 */
function buildDealQuery(db, opts, forFacets) {
  const where = [`(${DROP_COND} OR ${BB_COND})`];
  const params = [];
  let from = `FROM products p ${SNAP_JOIN}`;
  if (opts.marketplaceId) { where.push('p.marketplace_id = ?'); params.push(String(opts.marketplaceId)); }
  const q = opts.q != null ? String(opts.q).trim() : '';
  if (q) {
    const ftsQuery = productsLib.ftsAvailable(db) ? ftsQueryFor(q) : null;
    if (ftsQuery) {
      from = `FROM products p ${SNAP_JOIN} JOIN products_fts
        ON products_fts.asin = p.asin AND products_fts.marketplace_id = p.marketplace_id`;
      // FTS5 requires the MATCH left operand to be the FTS table name.
      where.push('products_fts MATCH ?');
      params.push(ftsQuery);
    } else {
      const pat = likePattern(q);
      where.push("(p.title LIKE ? ESCAPE '\\' OR p.brand LIKE ? ESCAPE '\\' OR p.category LIKE ? ESCAPE '\\' OR p.asin LIKE ? ESCAPE '\\')");
      params.push(pat, pat, pat, pat);
    }
  }
  if (!forFacets && opts.category) { where.push('LOWER(p.category) = LOWER(?)'); params.push(String(opts.category)); }
  return { from, whereSql: `WHERE ${where.join(' AND ')}`, params };
}

const pctOf = (part, whole) => Math.round((part / whole) * 10000) / 100;

function dealRowOut(r) {
  const out = productsLib.productRowOut(r);
  const hasDrop = r.price_cents != null && r.snap_max_price_cents != null && r.price_cents < r.snap_max_price_cents;
  const hasBb = r.lowest_cents != null && r.buybox_cents != null && r.lowest_cents < r.buybox_cents;
  out.deal = {
    drop_pct: hasDrop ? pctOf(r.snap_max_price_cents - r.price_cents, r.snap_max_price_cents) : null,
    was_cents: hasDrop ? r.snap_max_price_cents : null,
    drop_since: hasDrop ? (r.drop_since || null) : null,
    below_buybox_pct: hasBb ? pctOf(r.buybox_cents - r.lowest_cents, r.buybox_cents) : null,
  };
  return out;
}

/**
 * Deals over the product index. opts: { q, category, marketplaceId,
 * sort ('biggest_drop' | 'price_low' | 'price_high' | 'rank'),
 * page, pageSize } — pageSize defaults to 48 and is capped at 100,
 * like lib/products.js searchProducts.
 *
 * Returns { total, page, pageSize, pages, rows, facets } where facets
 * = { total, categories: [{ category, count }] } counts QUALIFYING
 * DEALS per category (same deal logic, category filter removed) —
 * never total product counts.
 */
function searchDeals(db, opts) {
  const o = opts || {};
  const pageSize = Math.min(100, Math.max(1, intOrNull(o.pageSize) || 48));
  const page = Math.max(1, intOrNull(o.page) || 1);
  const sort = DEAL_SORTS[o.sort] ? o.sort : 'biggest_drop';

  const main = buildDealQuery(db, o, false);
  const totalRow = db.prepare(`SELECT COUNT(*) AS n ${main.from} ${main.whereSql}`).get(...main.params);
  const total = totalRow ? Number(totalRow.n) || 0 : 0;
  const rows = db.prepare(
    `SELECT p.*, snap.max_price_cents AS snap_max_price_cents,
       (SELECT s.captured_at FROM asin_snapshots s
         WHERE s.asin = p.asin AND s.marketplace_id = p.marketplace_id
           AND s.price_cents = snap.max_price_cents
         ORDER BY s.captured_at ASC, s.id ASC LIMIT 1) AS drop_since
     ${main.from} ${main.whereSql} ${DEAL_SORTS[sort]} LIMIT ? OFFSET ?`
  ).all(...main.params, pageSize, (page - 1) * pageSize);

  const facetBase = buildDealQuery(db, o, true);
  const facetTotalRow = db.prepare(`SELECT COUNT(*) AS n ${facetBase.from} ${facetBase.whereSql}`).get(...facetBase.params);
  const catRows = db.prepare(
    `SELECT p.category AS name, COUNT(*) AS n ${facetBase.from} ${facetBase.whereSql}
       AND p.category IS NOT NULL AND p.category <> ''
     GROUP BY LOWER(p.category) ORDER BY n DESC, name ASC LIMIT 50`
  ).all(...facetBase.params);

  return {
    total,
    page,
    pageSize,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    rows: rows.map(dealRowOut),
    facets: {
      total: facetTotalRow ? Number(facetTotalRow.n) || 0 : 0,
      categories: catRows.map((r) => ({ category: r.name, count: Number(r.n) || 0 })),
    },
  };
}

module.exports = { searchDeals, dealRowOut };
