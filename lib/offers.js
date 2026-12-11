'use strict';
/*
 * Lumza Offers & Buy Box module.
 *
 * For one ASIN, the Product Pricing API's Item Offers response
 * (lib/amazon-spapi.js normalizeItemOffers) carries the featured
 * (Buy Box) prices, the lowest prices and the individual seller
 * offers. This module caches that response in `offer_snapshots` so
 * repeat views do not burn live calls: a snapshot younger than
 * CACHE_TTL_SECONDS (10 minutes — the same throttle precedent as
 * lib/history.js price snapshots) is served as source "cached"; an
 * older or missing one triggers a fresh live fetch, stored and served
 * as source "live".
 *
 * DATA HONESTY: every value here is copied from a real Pricing API
 * response. A field Amazon did not return stays null and the UI shows
 * it as unavailable — the Buy Box price in particular is ONLY the
 * BuyBoxPrices entry of the offers response, never inferred from the
 * competitive price or the lowest offer.
 *
 * All functions take the app's db handle (lib/db.js) as the first
 * argument so the module stays unit-testable against a throwaway DB.
 */

const OFFERS_SCHEMA = `
CREATE TABLE IF NOT EXISTS offer_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asin TEXT NOT NULL,
  marketplace_id TEXT NOT NULL DEFAULT 'ATVPDKIKX0DER',
  captured_at TEXT NOT NULL DEFAULT (datetime('now')),
  source TEXT NOT NULL DEFAULT 'live',
  buybox_price_cents INTEGER,
  buybox_listing_cents INTEGER,
  buybox_shipping_cents INTEGER,
  buybox_seller_id TEXT,
  total_offer_count INTEGER,
  lowest_price_cents INTEGER,
  offers_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_offer_snaps_asin_time ON offer_snapshots(asin, marketplace_id, captured_at, id);
`;

/* 10 minutes — the same freshness window lib/history.js uses to
 * throttle identical price snapshots. */
const CACHE_TTL_SECONDS = 600;
const MAX_STORED_OFFERS = 50;

const intOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};

/**
 * Pull the cacheable values out of a normalized Item Offers response
 * (lib/amazon-spapi.js). Pure — no API calls. Returns null when the
 * response carries nothing real at all (no prices, no offers, no
 * count), so an empty response never poisons the cache.
 */
function extractOfferValues(offers) {
  if (!offers || typeof offers !== 'object') return null;
  const bbList = Array.isArray(offers.buyBoxPrices) ? offers.buyBoxPrices : [];
  const bb = bbList.find((p) => p && String(p.condition || '').toLowerCase() === 'new') || bbList[0] || null;
  let lowestCents = null;
  for (const p of Array.isArray(offers.lowestPrices) ? offers.lowestPrices : []) {
    const v = intOrNull(p && p.landedPriceCents);
    if (v != null && (lowestCents == null || v < lowestCents)) lowestCents = v;
  }
  const list = (Array.isArray(offers.offers) ? offers.offers : []).slice(0, MAX_STORED_OFFERS).map((o) => {
    const listing = intOrNull(o && o.listingPriceCents);
    const shipping = intOrNull(o && o.shippingCents);
    return {
      sellerId: o && o.sellerId ? String(o.sellerId).slice(0, 60) : null,
      isBuyBoxWinner: Boolean(o && o.isBuyBoxWinner),
      isFulfilledByAmazon: Boolean(o && o.isFulfilledByAmazon),
      condition: o && o.condition ? String(o.condition).slice(0, 40) : null,
      listingPriceCents: listing,
      shippingCents: shipping,
      landedPriceCents: listing != null && shipping != null ? listing + shipping : null,
    };
  });
  const winner = list.find((o) => o.isBuyBoxWinner) || null;
  const values = {
    buyboxCents: bb ? intOrNull(bb.landedPriceCents) : null,
    buyboxListingCents: bb ? intOrNull(bb.listingPriceCents) : null,
    buyboxShippingCents: bb ? intOrNull(bb.shippingCents) : null,
    buyboxSellerId: winner ? winner.sellerId : null,
    totalOfferCount: intOrNull(offers.totalOfferCount),
    lowestCents,
    offers: list,
  };
  const hasData = values.buyboxCents != null || values.lowestCents != null
    || values.totalOfferCount != null || list.length > 0;
  return hasData ? values : null;
}

/** Store one live offers response. Returns true when a row landed. */
function recordOfferSnapshot(db, asin, marketplaceId, offers) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  const v = extractOfferValues(offers);
  if (!v) return false;
  db.prepare(
    `INSERT INTO offer_snapshots (asin, marketplace_id, source, buybox_price_cents,
       buybox_listing_cents, buybox_shipping_cents, buybox_seller_id,
       total_offer_count, lowest_price_cents, offers_json)
     VALUES (?,?, 'live', ?,?,?,?,?,?,?)`
  ).run(asin, mid, v.buyboxCents, v.buyboxListingCents, v.buyboxShippingCents,
    v.buyboxSellerId, v.totalOfferCount, v.lowestCents, JSON.stringify(v.offers));
  return true;
}

function offerRowOut(r) {
  if (!r) return null;
  let offers = [];
  try { offers = JSON.parse(r.offers_json || '[]'); } catch (e) { offers = []; }
  if (!Array.isArray(offers)) offers = [];
  const hasBuyBox = r.buybox_price_cents != null || r.buybox_listing_cents != null || r.buybox_seller_id != null;
  return {
    asin: r.asin,
    marketplaceId: r.marketplace_id,
    capturedAt: r.captured_at,
    source: r.source || 'live',
    buyBox: hasBuyBox ? {
      landedPriceCents: r.buybox_price_cents,
      listingPriceCents: r.buybox_listing_cents,
      shippingPriceCents: r.buybox_shipping_cents,
      sellerId: r.buybox_seller_id,
    } : null,
    totalOfferCount: r.total_offer_count,
    lowestPriceCents: r.lowest_price_cents,
    offers,
  };
}

function latestOfferSnapshot(db, asin, marketplaceId) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  const row = db.prepare(
    'SELECT * FROM offer_snapshots WHERE asin=? AND marketplace_id=? ORDER BY id DESC LIMIT 1'
  ).get(asin, mid);
  return offerRowOut(row);
}

/** Age of an SQLite UTC timestamp ('YYYY-MM-DD HH:MM:SS') in seconds. */
function snapshotAgeSeconds(capturedAt, nowMs) {
  if (!capturedAt) return null;
  const t = Date.parse(String(capturedAt).replace(' ', 'T') + 'Z');
  if (!Number.isFinite(t)) return null;
  return Math.max(0, Math.round(((nowMs || Date.now()) - t) / 1000));
}
function isFresh(snapshot, nowMs) {
  if (!snapshot) return false;
  const age = snapshotAgeSeconds(snapshot.capturedAt, nowMs);
  return age != null && age < CACHE_TTL_SECONDS;
}

function offerSnapshotCount(db) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM offer_snapshots').get();
  return row ? Number(row.n) || 0 : 0;
}

module.exports = {
  OFFERS_SCHEMA,
  CACHE_TTL_SECONDS,
  extractOfferValues,
  recordOfferSnapshot,
  latestOfferSnapshot,
  snapshotAgeSeconds,
  isFresh,
  offerSnapshotCount,
};
