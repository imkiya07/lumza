'use strict';
/*
 * Lumza reports & CSV export.
 *
 * Three exports, all built from data Lumza actually holds or has just
 * fetched live — nothing is estimated, modelled or backfilled:
 *
 *   searchResultsCsv(items, keyword)
 *     The items of one LIVE keyword-research response (Catalog +
 *     Competitive Pricing merged by the caller). Source column: "live".
 *
 *   finderCsv(db, opts)
 *     Rows from our own accumulated product index (lib/products.js),
 *     using the same filters as the Finder. Source column: the row's
 *     stored provenance ("spapi" / "brightdata") — the provider whose
 *     real response the stored values were copied from.
 *
 *   trackedCsv(db, userId)
 *     One row per recorded snapshot for every ASIN the customer
 *     tracks (lib/history.js). Source column: "snapshot".
 *
 * Money is exported as plain dollars with two decimals (empty when the
 * value was never returned/stored — a blank cell, never a zero).
 * Escaping follows RFC 4180: fields containing a comma, quote or
 * newline are quoted and inner quotes doubled; lines end CRLF.
 *
 * All functions take the app's db handle (lib/db.js) as the first
 * argument, like lib/history.js / lib/products.js, so the module stays
 * unit-testable against a throwaway DB.
 */
const productsLib = require('./products');
const historyLib = require('./history');

/* Hard cap so one export can never try to serialize the whole table
 * if it grows to millions of rows: the newest/best-ranked matches (per
 * the requested sort) are exported and the cap is reported. */
const MAX_EXPORT_ROWS = 5000;

function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(headers, rows) {
  const lines = [headers.map(csvCell).join(',')];
  for (const r of rows) lines.push(r.map(csvCell).join(','));
  return lines.join('\r\n') + '\r\n';
}
const dollars = (cents) => {
  if (cents == null || cents === '' || !Number.isFinite(Number(cents))) return '';
  return (Number(cents) / 100).toFixed(2);
};
const plain = (v) => (v == null ? '' : v);

/* ------------------------- live search results ---------------------------- */
const SEARCH_HEADERS = [
  'Keyword', 'ASIN', 'Title', 'Brand', 'Category',
  'Price (USD)', 'Listing Price (USD)', 'Shipping (USD)',
  'Total Offers', 'Best Rank', 'Product URL', 'Source',
];
function searchResultsCsv(items, keyword) {
  const rows = (Array.isArray(items) ? items : []).map((it) => [
    keyword || '',
    it.asin || '',
    it.title || '',
    it.brand || '',
    it.bestRankTitle || '',
    dollars(it.priceCents),
    dollars(it.listingPriceCents),
    dollars(it.shippingCents),
    plain(it.totalOffers),
    plain(it.bestRank),
    it.productUrl || (it.asin ? `https://www.amazon.com/dp/${it.asin}` : ''),
    'live',
  ]);
  return toCsv(SEARCH_HEADERS, rows);
}

/* ---------------------------- Finder / browse ----------------------------- */
const FINDER_HEADERS = [
  'ASIN', 'Marketplace', 'Title', 'Brand', 'Category',
  'Price (USD)', 'Buy Box Price (USD)', 'Lowest Price (USD)',
  'Total Offers', 'Best Rank', 'Rating', 'Review Count',
  'Source', 'First Seen', 'Last Updated', 'Product URL',
];
/**
 * Collect the Finder rows matching `opts` (same option shape as
 * productsLib.searchProducts) across as many server-side pages as the
 * match takes, up to MAX_EXPORT_ROWS. Returns { rows, total, capped }
 * where `total` is the true match count in the index.
 */
function collectFinderRows(db, opts) {
  const pageSize = 100;
  const rows = [];
  let total = 0;
  let page = 1;
  for (;;) {
    const out = productsLib.searchProducts(db, { ...(opts || {}), page, pageSize });
    total = out.total;
    rows.push(...out.items);
    if (rows.length >= total || out.items.length === 0 || rows.length >= MAX_EXPORT_ROWS) break;
    page++;
  }
  return { rows: rows.slice(0, MAX_EXPORT_ROWS), total, capped: total > MAX_EXPORT_ROWS };
}
function finderCsv(db, opts) {
  const { rows } = collectFinderRows(db, opts);
  const body = rows.map((r) => [
    r.asin || '',
    r.marketplaceId || '',
    r.title || '',
    r.brand || '',
    r.category || '',
    dollars(r.priceCents),
    dollars(r.buyboxCents),
    dollars(r.lowestCents),
    plain(r.totalOffers),
    plain(r.bestRank),
    r.rating == null ? '' : r.rating,
    plain(r.reviewCount),
    r.source || '',
    r.firstSeenAt || '',
    r.updatedAt || '',
    r.productUrl || (r.asin ? `https://www.amazon.com/dp/${r.asin}` : ''),
  ]);
  return toCsv(FINDER_HEADERS, body);
}

/* ------------------------- tracked ASIN history --------------------------- */
const TRACKED_HEADERS = [
  'ASIN', 'Title', 'Marketplace', 'Captured At',
  'Price (USD)', 'Buy Box Price (USD)', 'Lowest Price (USD)',
  'Total Offers', 'Best Rank', 'Best Rank Category', 'Source',
];
/**
 * One row per recorded snapshot across all of the customer's tracked
 * ASINs, oldest capture first within each ASIN. Snapshots are copies of
 * real SP-API responses (see lib/history.js) — an ASIN tracked today
 * exports only today's point; history is never backfilled.
 */
function trackedCsv(db, userId) {
  const tracked = historyLib.listTracked(db, userId);
  const rows = [];
  for (const t of tracked) {
    const points = historyLib.getSnapshots(db, t.asin, t.marketplaceId, 2000);
    for (const p of points) {
      rows.push([
        t.asin,
        t.title || '',
        t.marketplaceId || '',
        p.capturedAt || '',
        dollars(p.priceCents),
        dollars(p.buyboxCents),
        dollars(p.lowestCents),
        plain(p.totalOffers),
        plain(p.bestRank),
        p.bestRankTitle || '',
        'snapshot',
      ]);
    }
  }
  return toCsv(TRACKED_HEADERS, rows);
}

module.exports = {
  MAX_EXPORT_ROWS,
  csvCell,
  toCsv,
  dollars,
  searchResultsCsv,
  collectFinderRows,
  finderCsv,
  trackedCsv,
  SEARCH_HEADERS,
  FINDER_HEADERS,
  TRACKED_HEADERS,
};
