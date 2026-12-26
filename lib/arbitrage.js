'use strict';

/**
 * Arbitrage Finder — Amazon/Walmart buy price vs eBay SOLD price gap.
 *
 * Data honesty rules (same as the rest of Lumza — nothing is invented):
 *   - Amazon prices come from Lumza's own product index / SP-API Pricing
 *     (handled in server.js, which passes a candidate in here).
 *   - eBay sold stats come from eBay's public sold-listings pages. The
 *     fetch tries a direct request first, then a reader-proxy route
 *     (Admin → Providers → "Reader Proxy", optional API key). When every
 *     route is blocked the source reports status 'blocked' with NO
 *     numbers — never an estimate dressed up as sold data.
 *   - Walmart prices come from Walmart's public search page the same
 *     way; when blocked, the customer's own manually entered price (per
 *     ASIN, clearly labelled 'manual') is the fallback.
 *   - Profit math is pure and shared by search, watchlist and tests:
 *     eBay median sold − eBay fees − best source price − shipping.
 *
 * Successful fetches are cached in arbitrage_cache for the number of
 * minutes the admin sets (default 60) so repeated searches do not hammer
 * eBay/Walmart. Blocked/empty results are never cached.
 *
 * Fetch base URLs are env-overridable for tests, mirroring the
 * AMZ_SPAPI_BASE / BRIGHTDATA_API_BASE pattern:
 *   EBAY_BASE (default https://www.ebay.com)
 *   WALMART_BASE (default https://www.walmart.com)
 *   READER_PROXY_BASE (default https://r.jina.ai)
 */

const ARBITRAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS arbitrage_watch (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asin TEXT NOT NULL,
  query TEXT,
  title TEXT,
  image_url TEXT,
  amazon_snapshot_cents INTEGER,
  walmart_snapshot_cents INTEGER,
  ebay_median_snapshot_cents INTEGER,
  ebay_avg_snapshot_cents INTEGER,
  ebay_count_snapshot INTEGER,
  profit_snapshot_cents INTEGER,
  margin_snapshot REAL,
  over_bar_snapshot INTEGER NOT NULL DEFAULT 0,
  amazon_last_cents INTEGER,
  walmart_last_cents INTEGER,
  ebay_median_last_cents INTEGER,
  ebay_avg_last_cents INTEGER,
  ebay_count_last INTEGER,
  ebay_status_last TEXT,
  profit_last_cents INTEGER,
  margin_last REAL,
  over_bar_last INTEGER NOT NULL DEFAULT 0,
  newly_over_bar INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(owner_id, asin)
);
CREATE INDEX IF NOT EXISTS idx_arb_watch_user ON arbitrage_watch(owner_id);
CREATE TABLE IF NOT EXISTS arbitrage_manual (
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  asin TEXT NOT NULL,
  walmart_cents INTEGER,
  ebay_median_cents INTEGER,
  ebay_count INTEGER,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (owner_id, asin)
);
CREATE TABLE IF NOT EXISTS arbitrage_cache (
  cache_key TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS arbitrage_source_status (
  source TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  route TEXT,
  message TEXT,
  checked_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

/* ------------------------------ settings -------------------------------- */

const DEFAULT_SETTINGS = {
  feePct: 13.6,          // eBay final value fee %
  feeFixedCents: 40,     // eBay per-order fee $0.40
  shippingCents: 600,    // shipping estimate $6.00
  minProfitCents: 500,   // opportunity bar: ≥ $5.00 profit
  minMarginPct: 20,      // …and ≥ 20% margin
  cacheMinutes: 60,      // eBay/Walmart fetch cache
};

function numOr(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function intIn(v, fallback, min, max) {
  const n = Math.round(numOr(v, fallback));
  return Math.min(max, Math.max(min, n));
}

/** Validate a partial settings patch over `base`; returns a full object. */
function cleanSettings(input, base) {
  const b = { ...DEFAULT_SETTINGS, ...(base || {}) };
  const o = input || {};
  const out = { ...b };
  if (o.feePct != null) out.feePct = Math.min(50, Math.max(0, Math.round(numOr(o.feePct, b.feePct) * 10) / 10));
  if (o.feeFixedCents != null) out.feeFixedCents = intIn(o.feeFixedCents, b.feeFixedCents, 0, 100000);
  if (o.shippingCents != null) out.shippingCents = intIn(o.shippingCents, b.shippingCents, 0, 1000000);
  if (o.minProfitCents != null) out.minProfitCents = intIn(o.minProfitCents, b.minProfitCents, 0, 10000000);
  if (o.minMarginPct != null) out.minMarginPct = Math.min(100, Math.max(0, Math.round(numOr(o.minMarginPct, b.minMarginPct) * 10) / 10));
  if (o.cacheMinutes != null) out.cacheMinutes = intIn(o.cacheMinutes, b.cacheMinutes, 1, 1440);
  return out;
}

/* -------------------------------- math ----------------------------------- */

/**
 * The one profit calculation used everywhere:
 *   fees   = round(median × feePct%) + feeFixed
 *   profit = median − fees − source − shipping
 *   margin = profit / median (1 decimal %)
 *   overBar = profit ≥ minProfit AND margin ≥ minMargin
 * Nulls in → nulls out (never a fabricated number).
 */
function computeGap({ ebayMedianCents, sourceCents, settings }) {
  const s = settings || DEFAULT_SETTINGS;
  if (ebayMedianCents == null || sourceCents == null) {
    return { feeCents: null, profitCents: null, marginPct: null, overBar: false };
  }
  const feeCents = Math.round((ebayMedianCents * s.feePct) / 100) + s.feeFixedCents;
  const profitCents = ebayMedianCents - feeCents - sourceCents - s.shippingCents;
  const marginPct = ebayMedianCents > 0 ? Math.round((profitCents / ebayMedianCents) * 1000) / 10 : null;
  const overBar = profitCents >= s.minProfitCents && marginPct != null && marginPct >= s.minMarginPct;
  return { feeCents, profitCents, marginPct, overBar };
}

/** Cheapest of the known source prices; returns { source, cents } or nulls. */
function bestSourceOf(amazonCents, walmartCents) {
  let source = null;
  let cents = null;
  if (amazonCents != null) { source = 'amazon'; cents = amazonCents; }
  if (walmartCents != null && (cents == null || walmartCents < cents)) { source = 'walmart'; cents = walmartCents; }
  return { source, cents };
}

/* ---------------------------- fetch plumbing ----------------------------- */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function ebayBase() { return String(process.env.EBAY_BASE || 'https://www.ebay.com').replace(/\/+$/, ''); }
function walmartBase() { return String(process.env.WALMART_BASE || 'https://www.walmart.com').replace(/\/+$/, ''); }
function readerProxyBase() { return String(process.env.READER_PROXY_BASE || 'https://r.jina.ai').replace(/\/+$/, ''); }

async function fetchText(url, { headers = {}, timeoutMs = 20000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...headers },
      signal: ctl.signal,
      redirect: 'follow',
    });
    return { ok: r.ok, status: r.status, text: await r.text() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Try routes in order until one yields parseable content:
 *   1. direct fetch
 *   2. reader proxy with the admin's API key (when one is saved)
 *   3. reader proxy anonymous (up to 2 tries — the free tier is flaky)
 * Returns { route, text } or null when every route failed.
 */
async function fetchViaRoutes(targetUrl, { proxyKey, validate }) {
  try {
    const r = await fetchText(targetUrl);
    if (r.ok && validate(r.text)) return { route: 'direct', text: r.text };
  } catch (e) { /* fall through to the proxy route */ }
  const base = readerProxyBase();
  const attempts = proxyKey
    ? [{ name: 'reader', headers: { Authorization: `Bearer ${proxyKey}` } }]
    : [{ name: 'reader', headers: {} }, { name: 'reader', headers: {} }];
  for (const a of attempts) {
    try {
      const r = await fetchText(`${base}/${targetUrl}`, { headers: a.headers });
      if (r.ok && validate(r.text)) return { route: a.name, text: r.text };
    } catch (e) { /* try the next route */ }
  }
  return null;
}

/* ------------------------------ text utils ------------------------------- */

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCharCode(Number(n)); } catch (e) { return ' '; } });
}
function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}
function firstPriceCents(text) {
  const m = /\$\s?([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{2})|[0-9]+(?:\.[0-9]{2})?)/.exec(String(text || ''));
  if (!m) return null;
  const v = Number(m[1].replace(/,/g, ''));
  return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : null;
}
const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'for', 'with', 'of', 'in', 'on', 'to', 'by', 'new', 'pack', 'set', 'pcs', 'piece', 'pieces', 'count', 'ct']);
function tokens(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w));
}
function jaccard(a, b) {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / (A.size + B.size - inter);
}

/* ------------------------------ eBay sold -------------------------------- */

function ebaySoldUrl(query) {
  return `${ebayBase()}/sch/i.html?_nkw=${encodeURIComponent(query)}&LH_Sold=1&LH_Complete=1&_sop=13&rt=nc`;
}

function isEbayErrorPage(text) {
  const t = String(text || '');
  return /<title>\s*Error Page/i.test(t)
    || (t.length < 3000 && /error page/i.test(t) && !/ebay\.com\/itm\//.test(t));
}

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
function parseSoldDate(text) {
  const m = /(?:Sold\s+)?([A-Z][a-z]{2})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/.exec(String(text || ''));
  if (!m || MONTHS[m[1].toLowerCase()] == null) return null;
  const d = new Date(Number(m[3]), MONTHS[m[1].toLowerCase()], Number(m[2]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Parse sold listings out of an eBay sold-search page, in either raw HTML
 * (direct route) or reader-proxy markdown. Listings are anchored on
 * ebay.com/itm/ links; title/price/date come from the text around each
 * link. Prices are returned in cents. Nothing is guessed: a block with no
 * price is dropped.
 */
function parseEbayListings(text) {
  const t = String(text || '');
  const listings = [];
  const seen = new Set();
  const linkRe = /ebay\.com\/itm\/([0-9]{9,})/g;
  let m;
  const marks = [];
  while ((m = linkRe.exec(t)) !== null) marks.push({ id: m[1], at: m.index });
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].at;
    const end = i + 1 < marks.length ? marks[i + 1].at : Math.min(t.length, start + 3000);
    if (seen.has(marks[i].id)) continue;
    const block = t.slice(Math.max(0, start - 700), end);
    // Title: s-item__title in HTML; markdown link text / slug otherwise.
    // Price and sold date are read from the text AFTER the title match,
    // so a neighbouring listing's price can never be picked up.
    let title = '';
    let titleEnd = -1;
    const tm = /s-item__title[^>]*>([\s\S]{0,300}?)<\//.exec(block);
    if (tm) { title = stripTags(tm[1]); titleEnd = block.indexOf(tm[0]) + tm[0].length; }
    if (!title || /shop on ebay/i.test(title)) {
      const slug = /itm\/(?:[^/)\s"]*\/)?([a-z0-9][a-z0-9-]{6,})\//i.exec(block) || /itm\/([a-z0-9][a-z0-9-]{6,})\//i.exec(block);
      if (slug) title = decodeEntities(slug[1].replace(/-/g, ' '));
    }
    if (!title) {
      const lm = /\[([^\]]{8,160})\]\(https?:\/\/[^)]*ebay\.com\/itm\//.exec(block);
      if (lm) { title = stripTags(lm[1]); titleEnd = block.indexOf(lm[0]) + lm[0].length; }
    }
    const afterTitle = titleEnd >= 0 ? block.slice(titleEnd) : block;
    const priceCents = firstPriceCents(afterTitle) ?? firstPriceCents(block);
    if (priceCents == null) continue;
    const soldDate = parseSoldDate(afterTitle) || parseSoldDate(block);
    seen.add(marks[i].id);
    listings.push({
      id: marks[i].id,
      title: title.slice(0, 200),
      priceCents,
      soldDate: soldDate ? soldDate.toISOString().slice(0, 10) : null,
      url: `https://www.ebay.com/itm/${marks[i].id}`,
    });
    if (listings.length >= 120) break;
  }
  return listings;
}

/** Median/average/count over the last 90 days; undated listings count. */
function ebayStats(listings, now) {
  const cutoff = (now || new Date()).getTime() - 90 * 24 * 3600 * 1000;
  const inWindow = (listings || []).filter((l) => {
    if (!l.soldDate) return true;
    const t = new Date(l.soldDate).getTime();
    return Number.isFinite(t) && t >= cutoff;
  });
  const prices = inWindow.map((l) => l.priceCents).filter((v) => v != null).sort((a, b) => a - b);
  if (!prices.length) return { count: 0, medianCents: null, avgCents: null, listings: inWindow };
  const mid = Math.floor(prices.length / 2);
  const medianCents = prices.length % 2 ? prices[mid] : Math.round((prices[mid - 1] + prices[mid]) / 2);
  const avgCents = Math.round(prices.reduce((a, b) => a + b, 0) / prices.length);
  return { count: prices.length, medianCents, avgCents, listings: inWindow };
}

/** Keep listings that plausibly are the searched product. */
function filterRelevant(listings, queryTitle) {
  const kept = (listings || []).filter((l) => jaccard(queryTitle, l.title) >= 0.2);
  return kept.length >= 3 ? kept : listings;
}

/* ------------------------------- Walmart --------------------------------- */

function walmartSearchUrl(query) {
  return `${walmartBase()}/search?q=${encodeURIComponent(query)}`;
}

function isWalmartBlocked(text) {
  const t = String(text || '');
  return /robot or human/i.test(t) || /activate and hold/i.test(t) || /press & hold/i.test(t);
}

/** Parse Walmart search results: __NEXT_DATA__ JSON first, markdown second. */
function parseWalmartItems(text) {
  const t = String(text || '');
  const items = [];
  const nd = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(t);
  if (nd) {
    try {
      const data = JSON.parse(nd[1]);
      const stacks = data?.props?.pageProps?.initialData?.searchResult?.itemStacks || [];
      for (const stack of stacks) {
        for (const it of stack.items || []) {
          const price = it?.priceInfo?.currentPrice?.price ?? it?.priceInfo?.currentPrice?.priceDisplay;
          const cents = typeof price === 'number' ? Math.round(price * 100)
            : typeof price === 'string' ? firstPriceCents(price) : null;
          if (it && it.name && cents != null) {
            items.push({
              title: decodeEntities(it.name).slice(0, 200),
              priceCents: cents,
              url: it.usItemId ? `https://www.walmart.com/ip/${it.usItemId}` : null,
              id: it.usItemId ? String(it.usItemId) : null,
            });
          }
        }
      }
    } catch (e) { /* fall through to the markdown parse */ }
  }
  if (!items.length) {
    const linkRe = /walmart\.com\/ip\/([A-Za-z0-9-]*)\/(\d{5,})/g;
    let m;
    const seen = new Set();
    while ((m = linkRe.exec(t)) !== null) {
      if (seen.has(m[2])) continue;
      const after = t.slice(m.index, m.index + 600);
      const cents = firstPriceCents(after.replace(/walmart\.com\/ip\/[^\s)]*/i, ''));
      if (cents == null) continue;
      seen.add(m[2]);
      items.push({
        title: decodeEntities(m[1].replace(/-/g, ' ')).slice(0, 200),
        priceCents: cents,
        url: `https://www.walmart.com/ip/${m[2]}`,
        id: m[2],
      });
      if (items.length >= 40) break;
    }
  }
  return items;
}

/** Best title match for the product we searched for. */
function bestWalmartMatch(items, title) {
  let best = null;
  let bestScore = 0;
  for (const it of items || []) {
    const s = jaccard(title, it.title);
    if (s > bestScore) { bestScore = s; best = it; }
  }
  return bestScore >= 0.15 ? best : null;
}

/* --------------------------- cache + status ------------------------------ */

function cacheGet(db, key, maxAgeMinutes) {
  try {
    const row = db.prepare('SELECT payload, fetched_at FROM arbitrage_cache WHERE cache_key = ?').get(key);
    if (!row) return null;
    const ageMs = Date.now() - new Date(`${String(row.fetched_at).replace(' ', 'T')}Z`).getTime();
    if (!Number.isFinite(ageMs) || ageMs > maxAgeMinutes * 60000) return null;
    const data = JSON.parse(row.payload);
    return { ...data, fetchedAt: row.fetched_at };
  } catch (e) { return null; }
}
function cacheSet(db, key, data) {
  try {
    db.prepare(`INSERT INTO arbitrage_cache (cache_key, payload, fetched_at) VALUES (?, ?, datetime('now'))
      ON CONFLICT(cache_key) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at`)
      .run(key, JSON.stringify(data));
  } catch (e) { /* cache is best-effort */ }
}
function recordSourceStatus(db, source, status, route, message) {
  try {
    db.prepare(`INSERT INTO arbitrage_source_status (source, status, route, message, checked_at)
      VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(source) DO UPDATE SET status = excluded.status, route = excluded.route,
        message = excluded.message, checked_at = excluded.checked_at`)
      .run(source, status, route || null, message ? String(message).slice(0, 300) : null);
  } catch (e) { /* status log is best-effort */ }
}
function sourceStatus(db) {
  try {
    return db.prepare('SELECT source, status, route, message, checked_at AS checkedAt FROM arbitrage_source_status ORDER BY source').all();
  } catch (e) { return []; }
}

/* --------------------------- source fetchers ----------------------------- */

/**
 * eBay sold stats for a product title. Never throws and never invents:
 * on total block it returns status 'blocked' with null stats.
 */
async function fetchEbaySold(db, query, opts = {}) {
  const cacheKey = `ebay:${String(query).toLowerCase().replace(/\s+/g, ' ').trim()}`;
  const cacheMinutes = opts.cacheMinutes || DEFAULT_SETTINGS.cacheMinutes;
  if (!opts.force) {
    const hit = cacheGet(db, cacheKey, cacheMinutes);
    if (hit) return { ...hit, fromCache: true };
  }
  const got = await fetchViaRoutes(ebaySoldUrl(query), {
    proxyKey: opts.proxyKey,
    validate: (text) => !isEbayErrorPage(text) && /ebay\.com\/itm\//.test(text),
  });
  if (!got) {
    recordSourceStatus(db, 'ebay_sold', 'blocked', null, 'eBay blocked every fetch route (direct + reader proxy).');
    return { status: 'blocked', route: null, listings: [], count: 0, medianCents: null, avgCents: null, fromCache: false };
  }
  const parsed = parseEbayListings(got.text);
  const stats = ebayStats(filterRelevant(parsed, query));
  if (!stats.count) {
    recordSourceStatus(db, 'ebay_sold', 'empty', got.route, 'Page fetched but no sold listings could be read.');
    return { status: 'empty', route: got.route, listings: [], count: 0, medianCents: null, avgCents: null, fromCache: false };
  }
  const out = {
    status: 'ok', route: got.route, fromCache: false,
    listings: stats.listings.slice(0, 60),
    count: stats.count, medianCents: stats.medianCents, avgCents: stats.avgCents,
  };
  cacheSet(db, cacheKey, out);
  recordSourceStatus(db, 'ebay_sold', 'ok', got.route, `${stats.count} sold listings read.`);
  return out;
}

/** Walmart search results for a product title. Same honesty contract. */
async function fetchWalmart(db, query, opts = {}) {
  const cacheKey = `walmart:${String(query).toLowerCase().replace(/\s+/g, ' ').trim()}`;
  const cacheMinutes = opts.cacheMinutes || DEFAULT_SETTINGS.cacheMinutes;
  if (!opts.force) {
    const hit = cacheGet(db, cacheKey, cacheMinutes);
    if (hit) return { ...hit, fromCache: true };
  }
  const got = await fetchViaRoutes(walmartSearchUrl(query), {
    proxyKey: opts.proxyKey,
    validate: (text) => !isWalmartBlocked(text) && parseWalmartItems(text).length > 0,
  });
  if (!got) {
    recordSourceStatus(db, 'walmart', 'blocked', null, 'Walmart blocked every fetch route (direct + reader proxy).');
    return { status: 'blocked', route: null, items: [], fromCache: false };
  }
  const items = parseWalmartItems(got.text);
  const out = { status: 'ok', route: got.route, items, fromCache: false };
  cacheSet(db, cacheKey, out);
  recordSourceStatus(db, 'walmart', 'ok', got.route, `${items.length} products read.`);
  return out;
}

/* ------------------------------ compare ---------------------------------- */

/**
 * Build one comparison row for a candidate product. `candidate` carries
 * the Amazon side from Lumza's own data (index or live SP-API):
 * { asin, title, brand, imageUrl, priceCents, amazonSource }.
 * `manual` is the customer's saved manual entry for the ASIN (or null).
 */
async function compareOne(db, { candidate, settings, proxyKey, manual, force }) {
  const title = candidate.title || candidate.asin;
  const [ebay, wm] = await Promise.all([
    fetchEbaySold(db, title, { proxyKey, cacheMinutes: settings.cacheMinutes, force }),
    fetchWalmart(db, title, { proxyKey, cacheMinutes: settings.cacheMinutes, force }),
  ]);
  const wmMatch = bestWalmartMatch(wm.items, title);

  let walmartCents = wmMatch ? wmMatch.priceCents : null;
  let walmartSource = wmMatch ? 'live' : null;
  let ebayMedianCents = ebay.medianCents;
  let ebayAvgCents = ebay.avgCents;
  let ebayCount = ebay.count;
  let ebaySource = ebay.status === 'ok' ? ebay.route : ebay.status; // direct|reader|blocked|empty

  if (manual) {
    if (manual.walmartCents != null) { walmartCents = manual.walmartCents; walmartSource = 'manual'; }
    if (manual.ebayMedianCents != null && ebay.status !== 'ok') {
      ebayMedianCents = manual.ebayMedianCents;
      ebayAvgCents = manual.ebayMedianCents;
      ebayCount = manual.ebayCount;
      ebaySource = 'manual';
    }
  }

  const amazonCents = candidate.priceCents != null ? candidate.priceCents : null;
  const best = bestSourceOf(amazonCents, walmartCents);
  const math = computeGap({ ebayMedianCents, sourceCents: best.cents, settings });
  return {
    asin: candidate.asin,
    title: candidate.title || '',
    brand: candidate.brand || null,
    imageUrl: candidate.imageUrl || null,
    productUrl: `https://www.amazon.com/dp/${candidate.asin}`,
    amazon: { priceCents: amazonCents, source: candidate.amazonSource || 'index' },
    walmart: {
      status: walmartSource ? 'ok' : wm.status,
      priceCents: walmartCents,
      source: walmartSource,
      title: wmMatch ? wmMatch.title : null,
      url: wmMatch ? wmMatch.url : null,
      fetchStatus: wm.status,
    },
    ebay: {
      status: ebaySource,
      medianCents: ebayMedianCents,
      avgCents: ebayAvgCents,
      count: ebayCount,
      route: ebay.route || null,
      fromCache: !!ebay.fromCache,
      listings: (ebay.listings || []).slice(0, 10),
    },
    bestSource: best.source,
    bestSourceCents: best.cents,
    feeCents: math.feeCents,
    profitCents: math.profitCents,
    marginPct: math.marginPct,
    overBar: math.overBar,
  };
}

/* ------------------------------ watchlist -------------------------------- */

function watchRowOut(r) {
  if (!r) return null;
  const diff = (last, snap) => (last != null && snap != null ? last - snap : null);
  return {
    id: r.id,
    asin: r.asin,
    query: r.query,
    title: r.title,
    imageUrl: r.image_url,
    productUrl: `https://www.amazon.com/dp/${r.asin}`,
    amazonSnapshotCents: r.amazon_snapshot_cents,
    walmartSnapshotCents: r.walmart_snapshot_cents,
    ebayMedianSnapshotCents: r.ebay_median_snapshot_cents,
    ebayAvgSnapshotCents: r.ebay_avg_snapshot_cents,
    ebayCountSnapshot: r.ebay_count_snapshot,
    profitSnapshotCents: r.profit_snapshot_cents,
    marginSnapshot: r.margin_snapshot,
    overBarSnapshot: !!r.over_bar_snapshot,
    amazonLastCents: r.amazon_last_cents,
    walmartLastCents: r.walmart_last_cents,
    ebayMedianLastCents: r.ebay_median_last_cents,
    ebayAvgLastCents: r.ebay_avg_last_cents,
    ebayCountLast: r.ebay_count_last,
    ebayStatusLast: r.ebay_status_last,
    profitLastCents: r.profit_last_cents,
    marginLast: r.margin_last,
    overBarLast: !!r.over_bar_last,
    newlyOverBar: !!r.newly_over_bar,
    amazonChangeCents: diff(r.amazon_last_cents, r.amazon_snapshot_cents),
    ebayChangeCents: diff(r.ebay_median_last_cents, r.ebay_median_snapshot_cents),
    profitChangeCents: diff(r.profit_last_cents, r.profit_snapshot_cents),
    lastCheckedAt: r.last_checked_at,
    createdAt: r.created_at,
  };
}

function listWatch(db, userId) {
  return db.prepare('SELECT * FROM arbitrage_watch WHERE owner_id = ? ORDER BY id DESC').all(userId).map(watchRowOut);
}
function countWatch(db, userId) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM arbitrage_watch WHERE owner_id = ?').get(userId);
  return row ? Number(row.n) || 0 : 0;
}
function getWatch(db, userId, id) {
  return db.prepare('SELECT * FROM arbitrage_watch WHERE id = ? AND owner_id = ?').get(id, userId) || null;
}

/** Save (or refresh the "last" side of) a watch row from a compare result. */
function addWatch(db, userId, cmp) {
  const existing = db.prepare('SELECT id FROM arbitrage_watch WHERE owner_id = ? AND asin = ?').get(userId, cmp.asin);
  const vals = [
    cmp.amazon.priceCents, cmp.walmart.priceCents, cmp.ebay.medianCents, cmp.ebay.avgCents,
    cmp.ebay.count, cmp.profitCents, cmp.marginPct, cmp.overBar ? 1 : 0, cmp.ebay.status,
  ];
  if (existing) {
    db.prepare(`UPDATE arbitrage_watch SET title = ?, image_url = ?,
      amazon_last_cents = ?, walmart_last_cents = ?, ebay_median_last_cents = ?,
      ebay_avg_last_cents = ?, ebay_count_last = ?, profit_last_cents = ?, margin_last = ?,
      over_bar_last = ?, ebay_status_last = ?, last_checked_at = datetime('now')
      WHERE id = ?`)
      .run(cmp.title || '', cmp.imageUrl || null, ...vals, existing.id);
    return existing.id;
  }
  const info = db.prepare(`INSERT INTO arbitrage_watch
    (owner_id, asin, query, title, image_url,
     amazon_snapshot_cents, walmart_snapshot_cents, ebay_median_snapshot_cents,
     ebay_avg_snapshot_cents, ebay_count_snapshot, profit_snapshot_cents, margin_snapshot, over_bar_snapshot,
     amazon_last_cents, walmart_last_cents, ebay_median_last_cents, ebay_avg_last_cents,
     ebay_count_last, profit_last_cents, margin_last, over_bar_last, ebay_status_last, last_checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`)
    .run(userId, cmp.asin, cmp.query || null, cmp.title || '', cmp.imageUrl || null,
      ...vals.slice(0, 8), ...vals);
  return Number(info.lastInsertRowid);
}

/** Apply a fresh compare to a watch row; sets the newly-over-bar flag. */
function applyRecheck(db, row, cmp) {
  const newly = !row.over_bar_last && cmp.overBar ? 1 : 0;
  db.prepare(`UPDATE arbitrage_watch SET title = ?, image_url = ?,
    amazon_last_cents = ?, walmart_last_cents = ?, ebay_median_last_cents = ?,
    ebay_avg_last_cents = ?, ebay_count_last = ?, profit_last_cents = ?, margin_last = ?,
    over_bar_last = ?, newly_over_bar = ?, ebay_status_last = ?, last_checked_at = datetime('now')
    WHERE id = ?`)
    .run(cmp.title || row.title || '', cmp.imageUrl || row.image_url || null,
      cmp.amazon.priceCents, cmp.walmart.priceCents, cmp.ebay.medianCents, cmp.ebay.avgCents,
      cmp.ebay.count, cmp.profitCents, cmp.marginPct, cmp.overBar ? 1 : 0, newly, cmp.ebay.status, row.id);
  return getWatch(db, row.owner_id, row.id);
}

function removeWatch(db, userId, id) {
  const info = db.prepare('DELETE FROM arbitrage_watch WHERE id = ? AND owner_id = ?').run(id, userId);
  return Number(info.changes) > 0;
}

/* ---------------------------- manual prices ------------------------------ */

function manualMap(db, userId) {
  const out = {};
  for (const r of db.prepare('SELECT * FROM arbitrage_manual WHERE owner_id = ?').all(userId)) {
    out[r.asin] = {
      walmartCents: r.walmart_cents,
      ebayMedianCents: r.ebay_median_cents,
      ebayCount: r.ebay_count,
      updatedAt: r.updated_at,
    };
  }
  return out;
}
function setManual(db, userId, asin, { walmartCents, ebayMedianCents, ebayCount }) {
  if (walmartCents == null && ebayMedianCents == null) {
    db.prepare('DELETE FROM arbitrage_manual WHERE owner_id = ? AND asin = ?').run(userId, asin);
    return null;
  }
  db.prepare(`INSERT INTO arbitrage_manual (owner_id, asin, walmart_cents, ebay_median_cents, ebay_count, updated_at)
    VALUES (?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(owner_id, asin) DO UPDATE SET walmart_cents = excluded.walmart_cents,
      ebay_median_cents = excluded.ebay_median_cents, ebay_count = excluded.ebay_count,
      updated_at = excluded.updated_at`)
    .run(userId, asin, walmartCents, ebayMedianCents, ebayCount);
  return manualMap(db, userId)[asin] || null;
}

/* -------------------------------- stats ---------------------------------- */

function usageStats(db) {
  const one = (sql) => { const r = db.prepare(sql).get(); return r ? Number(r.n) || 0 : 0; };
  return {
    watchItems: one('SELECT COUNT(*) AS n FROM arbitrage_watch'),
    manualPrices: one('SELECT COUNT(*) AS n FROM arbitrage_manual'),
  };
}

module.exports = {
  ARBITRAGE_SCHEMA,
  DEFAULT_SETTINGS,
  cleanSettings,
  computeGap,
  bestSourceOf,
  readerProxyBase,
  ebaySoldUrl,
  walmartSearchUrl,
  isEbayErrorPage,
  isWalmartBlocked,
  parseEbayListings,
  ebayStats,
  filterRelevant,
  parseWalmartItems,
  bestWalmartMatch,
  fetchEbaySold,
  fetchWalmart,
  compareOne,
  sourceStatus,
  recordSourceStatus,
  watchRowOut,
  listWatch,
  countWatch,
  getWatch,
  addWatch,
  applyRecheck,
  removeWatch,
  manualMap,
  setManual,
  usageStats,
};
