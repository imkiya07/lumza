'use strict';
/*
 * Federated live product search — lib/federated.js.
 *
 * One query, every source Lumza can honestly reach, merged into a
 * single list where each item carries its source:
 *   database   — Lumza's own accumulated product index (lib/products.js).
 *                Instant and free; this is the layer that grows toward
 *                millions of rows (see docs/MILLION-PRODUCTS.md).
 *   amazon     — a live SP-API Catalog search, injected by server.js
 *                (it owns the plan cap + call accounting). Results are
 *                also upserted into the index by the injector, so every
 *                live search makes the local layer bigger.
 *   ebay       — eBay Browse API via the owner's developer app
 *                (lib/ebay.js browseSearch), when those keys are saved.
 *   aliexpress — the AliExpress page fetch the Arbitrage Finder already
 *                uses (lib/arbitrage.js fetchAliExpress, cached there).
 *                The DS API has no keyword search — it verifies prices
 *                by product ID / image inside the Arbitrage Finder —
 *                so it is deliberately NOT presented here as a keyword
 *                source. Nothing is labelled with a capability it does
 *                not have.
 *
 * HONESTY CONTRACT: a source that is not configured reports status
 * 'off'; a source that fails reports 'error' or 'blocked' with NO
 * items; counts are the real per-source result counts; merged totals
 * are the real merged length. Nothing is padded, seeded or estimated.
 * Results are cached in-memory for a few minutes per query so repeat
 * searches do not hammer the live sources (the local index and the
 * arbitrage cache have their own, longer-lived caching).
 */

const productsLib = require('./products');
const ebayLib = require('./ebay');
const arbitrageLib = require('./arbitrage');

const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map(); // normalized query -> { at, result }

function normTitle(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function fromIndex(row) {
  return {
    source: 'database', sourceLabel: 'Lumza database',
    externalId: row.asin, asin: row.asin,
    title: row.title || '', brand: row.brand || null, category: row.category || null,
    imageUrl: row.imageUrl || null, productUrl: row.productUrl,
    priceCents: row.priceCents, rating: row.rating, reviewCount: row.reviewCount,
    bestRank: row.bestRank, totalOffers: row.totalOffers,
  };
}
function fromAmazon(it) {
  return {
    source: 'amazon', sourceLabel: 'Amazon (live)',
    externalId: it.asin, asin: it.asin,
    title: it.title || '', brand: it.brand || null, category: it.category || null,
    imageUrl: it.imageUrl || null, productUrl: `https://www.amazon.com/dp/${it.asin}`,
    priceCents: it.priceCents != null ? it.priceCents : null,
    rating: null, reviewCount: null,
    bestRank: it.bestRank != null ? it.bestRank : null, totalOffers: it.totalOffers != null ? it.totalOffers : null,
  };
}
function fromEbay(it) {
  return {
    source: 'ebay', sourceLabel: 'eBay',
    externalId: it.itemId || null, asin: null,
    title: it.title || '', brand: null, category: null,
    imageUrl: it.imageUrl || null, productUrl: it.itemUrl || null,
    priceCents: it.priceCents, rating: null, reviewCount: null,
    bestRank: null, totalOffers: null,
    ordersCount: it.soldQuantity != null ? it.soldQuantity : null,
  };
}
function fromAliExpress(it) {
  return {
    source: 'aliexpress', sourceLabel: 'AliExpress',
    externalId: it.id || null, asin: null,
    title: it.title || '', brand: null, category: null,
    imageUrl: it.imageUrl || null, productUrl: it.url || null,
    priceCents: it.priceCents, rating: it.rating != null ? it.rating : null, reviewCount: null,
    bestRank: null, totalOffers: null,
    ordersCount: it.ordersCount != null ? it.ordersCount : null,
    shippingCents: it.shippingCents != null ? it.shippingCents : null,
  };
}

/**
 * Run the federation. `opts.amazonSearch` is an async (q, limit) =>
 * normalized-SP-API-items function supplied by server.js, or null
 * when SP-API is not configured. `opts.ebayCfg` is the saved eBay
 * provider config or null. Never throws: a failing source degrades to
 * its own status entry.
 */
async function liveSearch(db, opts) {
  const o = opts || {};
  const q = String(o.q || '').trim().slice(0, 200);
  const limit = Math.min(50, Math.max(1, Number(o.limit) || 24));
  if (!q) return { query: q, total: 0, items: [], sources: [] };
  // The Amazon leg depends on the caller's remaining live-call
  // allowance, so the cache key separates live-capable searches from
  // ones where that leg sat out.
  const cacheKey = `${q.toLowerCase()}|${limit}|${typeof o.amazonSearch === 'function' ? 'live' : 'nolive'}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return { ...hit.result, fromCache: true };

  const sources = [];
  const buckets = [];

  // Local index — always available, always first (it is the fastest
  // and it is ours).
  try {
    const local = productsLib.searchProducts(db, { q, pageSize: limit, sort: 'rank' });
    sources.push({ source: 'database', status: local.items.length ? 'ok' : 'empty', count: local.total, message: `${local.total} in the Lumza database` });
    buckets.push(local.items.map(fromIndex));
  } catch (e) {
    sources.push({ source: 'database', status: 'error', count: 0, message: 'The local product database could not be searched.' });
    buckets.push([]);
  }

  // Live Amazon (SP-API), injected by server.js for cap accounting.
  if (typeof o.amazonSearch === 'function') {
    try {
      const items = await o.amazonSearch(q, limit);
      sources.push({ source: 'amazon', status: items.length ? 'ok' : 'empty', count: items.length, message: items.length ? `${items.length} live from Amazon` : 'No live Amazon matches' });
      buckets.push(items.map(fromAmazon));
    } catch (e) {
      sources.push({ source: 'amazon', status: 'error', count: 0, message: 'Live Amazon search failed.' });
      buckets.push([]);
    }
  } else if (o.amazonOff) {
    sources.push({ source: 'amazon', status: o.amazonOff.status || 'off', count: 0, message: o.amazonOff.message || 'Live Amazon search is not connected' });
    buckets.push([]);
  } else {
    sources.push({ source: 'amazon', status: 'off', count: 0, message: 'Live Amazon search is not connected' });
    buckets.push([]);
  }

  // eBay Browse, when the owner's developer keys are saved.
  if (o.ebayCfg && o.ebayCfg.appId && o.ebayCfg.certId) {
    try {
      const r = await ebayLib.browseSearch(o.ebayCfg, q, { limit });
      sources.push({ source: 'ebay', status: r.items.length ? 'ok' : 'empty', count: r.total || r.items.length, message: r.items.length ? `${r.items.length} listings on eBay` : 'No eBay matches' });
      buckets.push(r.items.map(fromEbay));
    } catch (e) {
      sources.push({ source: 'ebay', status: 'error', count: 0, message: 'eBay search failed.' });
      buckets.push([]);
    }
  } else {
    sources.push({ source: 'ebay', status: 'off', count: 0, message: 'eBay is not connected' });
    buckets.push([]);
  }

  // AliExpress page fetch (the Arbitrage Finder's cached fetcher).
  try {
    const ali = await arbitrageLib.fetchAliExpress(db, q, { proxyKey: o.proxyKey || null });
    const label = ali.status === 'ok' ? `${ali.items.length} products on AliExpress`
      : ali.status === 'blocked' ? 'AliExpress refused the fetch' : 'No AliExpress matches';
    sources.push({ source: 'aliexpress', status: ali.status, count: ali.items.length, message: label });
    buckets.push((ali.items || []).map(fromAliExpress));
  } catch (e) {
    sources.push({ source: 'aliexpress', status: 'error', count: 0, message: 'AliExpress search failed.' });
    buckets.push([]);
  }

  // Merge in source-priority order, dropping cross-source duplicates
  // of the same product (same normalized title AND same price) so the
  // list reads as one result set, not four stacked ones.
  const seen = new Set();
  const items = [];
  for (const bucket of buckets) {
    for (const it of bucket) {
      const key = `${normTitle(it.title)}|${it.priceCents == null ? '' : it.priceCents}`;
      if (it.title && seen.has(key)) continue;
      seen.add(key);
      items.push(it);
      if (items.length >= limit * 2) break;
    }
    if (items.length >= limit * 2) break;
  }

  const result = { query: q, total: items.length, items, sources, fromCache: false };
  // Cache only when at least one live source actually answered, so a
  // transient total outage is retried on the next search instead of
  // being frozen for the TTL.
  if (sources.some((s) => s.status === 'ok')) cache.set(cacheKey, { at: Date.now(), result });
  return result;
}

function clearCache() { cache.clear(); }

module.exports = { liveSearch, clearCache, normTitle };
