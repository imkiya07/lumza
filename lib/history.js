'use strict';
/*
 * Lumza price/rank history + ASIN tracking (Keepa-style).
 *
 * Two tables:
 *   tracked_asins  — which ASINs a customer is tracking.
 *   asin_snapshots — point-in-time copies of REAL SP-API values
 *                    (competitive price, Buy Box, lowest offer, offer
 *                    count, best sales rank) captured when a customer
 *                    views an ASIN's detail page or (re)tracks it.
 *
 * DATA HONESTY: history starts at the first capture — there is no
 * backfill and no invented past. Snapshots are global per ASIN +
 * marketplace (the values are marketplace facts, not user data);
 * tracked_asins is the per-user part.
 *
 * All functions take the app's db handle (lib/db.js) as the first
 * argument so the module stays unit-testable against a throwaway DB.
 */

const TRACKING_SCHEMA = `
CREATE TABLE IF NOT EXISTS tracked_asins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  asin TEXT NOT NULL,
  marketplace_id TEXT NOT NULL DEFAULT 'ATVPDKIKX0DER',
  title TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, asin, marketplace_id)
);
CREATE INDEX IF NOT EXISTS idx_tracked_user ON tracked_asins(user_id, created_at);
CREATE TABLE IF NOT EXISTS asin_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asin TEXT NOT NULL,
  marketplace_id TEXT NOT NULL DEFAULT 'ATVPDKIKX0DER',
  captured_at TEXT NOT NULL DEFAULT (datetime('now')),
  price_cents INTEGER,
  buybox_cents INTEGER,
  lowest_cents INTEGER,
  total_offers INTEGER,
  best_rank INTEGER,
  best_rank_title TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_asin_time ON asin_snapshots(asin, marketplace_id, captured_at, id);
`;

const intOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};
const SNAPSHOT_FIELDS = ['price_cents', 'buybox_cents', 'lowest_cents', 'total_offers', 'best_rank', 'best_rank_title'];

/**
 * Pull the snapshot values out of the already-fetched SP-API pieces of
 * an ASIN detail view (normalized catalog item + competitive pricing +
 * item offers). Pure — no API calls. Any value Amazon did not return
 * stays null.
 */
function extractSnapshotValues(item, pricing, offers) {
  let buyboxCents = null;
  let lowestCents = null;
  if (offers && typeof offers === 'object') {
    const bb = Array.isArray(offers.buyBoxPrices) ? offers.buyBoxPrices : [];
    const bbNew = bb.find((p) => p && String(p.condition || '').toLowerCase() === 'new') || bb[0];
    if (bbNew) buyboxCents = intOrNull(bbNew.landedPriceCents);
    const low = Array.isArray(offers.lowestPrices) ? offers.lowestPrices : [];
    for (const p of low) {
      const v = intOrNull(p && p.landedPriceCents);
      if (v != null && (lowestCents == null || v < lowestCents)) lowestCents = v;
    }
  }
  const priceCents = pricing ? intOrNull(pricing.priceCents) : null;
  // Note: the competitive price is a real offer's landed price but is
  // NOT the Buy Box in general, so buybox stays null unless the offers
  // call returned an actual Buy Box price.
  const totalOffers = pricing && pricing.totalOffers != null
    ? intOrNull(pricing.totalOffers)
    : (offers ? intOrNull(offers.totalOfferCount) : null);
  const bestRank = item && item.bestRank != null ? intOrNull(item.bestRank) : (pricing ? intOrNull(pricing.bestRank) : null);
  return {
    priceCents,
    buyboxCents,
    lowestCents: lowestCents != null ? lowestCents : priceCents,
    totalOffers,
    bestRank,
    bestRankTitle: item && item.bestRankTitle ? String(item.bestRankTitle).slice(0, 160) : null,
  };
}

function snapshotRowOut(r) {
  if (!r) return null;
  return {
    capturedAt: r.captured_at,
    priceCents: r.price_cents,
    buyboxCents: r.buybox_cents,
    lowestCents: r.lowest_cents,
    totalOffers: r.total_offers,
    bestRank: r.best_rank,
    bestRankTitle: r.best_rank_title,
  };
}

/**
 * Record one snapshot. Throttle: an identical snapshot (same ASIN +
 * marketplace, all value fields equal) captured within the last
 * `throttleMinutes` (default 10) is skipped so repeat detail views do
 * not flood the series; a CHANGED value is always recorded.
 * Returns true when a row was inserted.
 */
function recordSnapshot(db, asin, marketplaceId, values, throttleMinutes) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  const v = {
    price_cents: intOrNull(values && values.priceCents),
    buybox_cents: intOrNull(values && values.buyboxCents),
    lowest_cents: intOrNull(values && values.lowestCents),
    total_offers: intOrNull(values && values.totalOffers),
    best_rank: intOrNull(values && values.bestRank),
    best_rank_title: values && values.bestRankTitle ? String(values.bestRankTitle).slice(0, 160) : null,
  };
  if (SNAPSHOT_FIELDS.every((f) => v[f] == null)) return false; // nothing real to record
  const throttle = throttleMinutes == null ? 10 : Number(throttleMinutes);
  if (throttle > 0) {
    const last = db.prepare(
      `SELECT * FROM asin_snapshots WHERE asin=? AND marketplace_id=?
       AND captured_at >= datetime('now', ?) ORDER BY id DESC LIMIT 1`
    ).get(asin, mid, `-${throttle} minutes`);
    if (last && SNAPSHOT_FIELDS.every((f) => (last[f] == null ? null : last[f]) === v[f])) return false;
  }
  db.prepare(
    `INSERT INTO asin_snapshots (asin, marketplace_id, price_cents, buybox_cents, lowest_cents, total_offers, best_rank, best_rank_title)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(asin, mid, v.price_cents, v.buybox_cents, v.lowest_cents, v.total_offers, v.best_rank, v.best_rank_title);
  return true;
}

/** Snapshots for charting, oldest → newest. */
function getSnapshots(db, asin, marketplaceId, limit) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  const cap = Math.min(2000, Math.max(1, Number(limit) || 500));
  const rows = db.prepare(
    `SELECT * FROM asin_snapshots WHERE asin=? AND marketplace_id=? ORDER BY captured_at ASC, id ASC LIMIT ?`
  ).all(asin, mid, cap);
  return rows.map(snapshotRowOut);
}

function historySummary(db, asin, marketplaceId) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  const row = db.prepare(
    `SELECT COUNT(*) AS n, MIN(captured_at) AS first_at, MAX(captured_at) AS last_at
     FROM asin_snapshots WHERE asin=? AND marketplace_id=?`
  ).get(asin, mid);
  return {
    points: row ? Number(row.n) || 0 : 0,
    firstCapturedAt: row ? row.first_at : null,
    lastCapturedAt: row ? row.last_at : null,
  };
}

function latestSnapshot(db, asin, marketplaceId) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  const row = db.prepare(
    `SELECT * FROM asin_snapshots WHERE asin=? AND marketplace_id=? ORDER BY id DESC LIMIT 1`
  ).get(asin, mid);
  return snapshotRowOut(row);
}

/* ------------------------------ tracking ---------------------------------- */
function addTracked(db, userId, asin, marketplaceId, meta) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  const existing = db.prepare('SELECT * FROM tracked_asins WHERE user_id=? AND asin=? AND marketplace_id=?').get(userId, asin, mid);
  if (existing) {
    // Keep the freshest title/image the caller saw.
    if (meta && (meta.title || meta.imageUrl)) {
      db.prepare('UPDATE tracked_asins SET title=COALESCE(NULLIF(?, \'\'), title), image_url=COALESCE(?, image_url) WHERE id=?')
        .run(String(meta.title || '').slice(0, 300), meta.imageUrl ? String(meta.imageUrl).slice(0, 1000) : null, existing.id);
    }
    return { row: db.prepare('SELECT * FROM tracked_asins WHERE id=?').get(existing.id), alreadyTracked: true };
  }
  const info = db.prepare('INSERT INTO tracked_asins (user_id, asin, marketplace_id, title, image_url) VALUES (?,?,?,?,?)')
    .run(userId, asin, mid, String((meta && meta.title) || '').slice(0, 300), meta && meta.imageUrl ? String(meta.imageUrl).slice(0, 1000) : null);
  return { row: db.prepare('SELECT * FROM tracked_asins WHERE id=?').get(info.lastInsertRowid), alreadyTracked: false };
}
function removeTracked(db, userId, asin, marketplaceId) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  const info = db.prepare('DELETE FROM tracked_asins WHERE user_id=? AND asin=? AND marketplace_id=?').run(userId, asin, mid);
  return info.changes > 0;
}
function isTracked(db, userId, asin, marketplaceId) {
  const mid = marketplaceId || 'ATVPDKIKX0DER';
  return Boolean(db.prepare('SELECT id FROM tracked_asins WHERE user_id=? AND asin=? AND marketplace_id=?').get(userId, asin, mid));
}
function trackedRowOut(db, r) {
  const summary = historySummary(db, r.asin, r.marketplace_id);
  return {
    asin: r.asin,
    marketplaceId: r.marketplace_id,
    title: r.title,
    imageUrl: r.image_url,
    productUrl: `https://www.amazon.com/dp/${r.asin}`,
    createdAt: r.created_at,
    latest: latestSnapshot(db, r.asin, r.marketplace_id),
    historyPoints: summary.points,
    historyFirstCapturedAt: summary.firstCapturedAt,
  };
}
function listTracked(db, userId) {
  const rows = db.prepare('SELECT * FROM tracked_asins WHERE user_id=? ORDER BY created_at DESC, id DESC').all(userId);
  return rows.map((r) => trackedRowOut(db, r));
}

module.exports = {
  TRACKING_SCHEMA,
  extractSnapshotValues,
  recordSnapshot,
  getSnapshots,
  historySummary,
  latestSnapshot,
  addTracked,
  removeTracked,
  isTracked,
  listTracked,
  trackedRowOut,
};
