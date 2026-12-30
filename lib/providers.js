'use strict';
/*
 * Lumza provider registry + pure analysis helpers.
 *
 * Three providers, all configured by the OWNER in Admin → Providers
 * (credentials live server-side only, in app_settings):
 *   - spapi      Amazon Selling Partner API (Catalog + Pricing) —
 *                lib/amazon-spapi.js (LWA + hand-rolled SigV4).
 *   - ads        Amazon Ads API (profiles, campaigns, Reporting v3) —
 *                lib/amazon-ads.js.
 *   - brightdata Bright Data Amazon dataset — OPTIONAL enrichment for
 *                rating / review counts, which SP-API does not provide.
 *                Trigger → poll snapshot → download, via the Web Scraper
 *                API (https://api.brightdata.com/datasets/v3/...).
 *
 * DATA HONESTY: nothing here invents marketplace data. The Opportunity
 * Score is a transparent rule-based ESTIMATE computed from real API
 * fields; the UI labels it "আনুমানিক স্কোর (estimate)" and shows the
 * factors. PPC math is arithmetic on Amazon's own reported numbers.
 */

const spapi = require('./amazon-spapi');
const ads = require('./amazon-ads');
const common = require('./amazon-common');
const ebayLib = require('./ebay');
const dsLib = require('./aliexpress-ds');

const PROVIDER_DEFS = [
  {
    id: 'spapi', name: 'Amazon SP-API', kind: 'amazon',
    fields: [
      { key: 'clientId', label: 'LWA Client ID', secret: false },
      { key: 'clientSecret', label: 'LWA Client Secret', secret: true },
      { key: 'refreshToken', label: 'Refresh Token', secret: true },
      { key: 'awsAccessKeyId', label: 'AWS Access Key ID (optional — older apps only)', secret: false, optional: true },
      { key: 'awsSecretAccessKey', label: 'AWS Secret Access Key (optional — older apps only)', secret: true, optional: true },
      { key: 'sellerId', label: 'Seller ID', secret: false },
      { key: 'marketplaceId', label: 'Marketplace ID (blank = US)', secret: false, optional: true },
    ],
  },
  {
    id: 'ads', name: 'Amazon Ads API (PPC)', kind: 'amazon',
    fields: [
      { key: 'clientId', label: 'LWA Client ID', secret: false },
      { key: 'clientSecret', label: 'LWA Client Secret', secret: true },
      { key: 'refreshToken', label: 'Refresh Token', secret: true },
      { key: 'profileId', label: 'Ads Profile ID (optional — first profile is used when blank)', secret: false, optional: true },
    ],
    /* Owner's exact steps, shown in Admin → Providers. The credentials
     * are created in Amazon's own consoles and pasted here by the
     * owner — never collected anywhere else. */
    guide: [
      'Seller Central-এ login করুন, তারপর Amazon Ads console (advertising.amazon.com) খুলুন — আপনার advertiser account/profile আছে কিনা দেখে নিন (Ads API-এর জন্য একটি সক্রিয় advertiser profile লাগে)।',
      'developer.amazon.com-এ একই Amazon account দিয়ে login করুন → "Login with Amazon" → Create a New Security Profile — এটাই আপনার Ads API app.',
      'Amazon Ads API access-এর জন্য apply করুন: advertising.amazon.com → Solutions → Amazon Ads API → Request access. Approval এলে ওই Security Profile-এর Client ID ও Client Secret পাবেন।',
      'Developer portal-এর authorization (LWA consent) flow শেষ করে Refresh Token টা সংগ্রহ করুন — token টা লম্বা "Atzr|…" দিয়ে শুরু হয়, পুরোটা copy করুন।',
      'Profile ID জানতে: credentials save করে নিচে "Test connection" চাপুন — সফল হলে আপনার profile-এর নাম, ID, currency ও timezone দেখাবে। সেই ID টা Profile ID ঘরে বসিয়ে আবার Save করুন (blank রাখলেও প্রথম profile টাই ব্যবহৃত হয়)।',
      'শেষে Client ID, Client Secret, Refresh Token বসিয়ে Save → "Test connection" চাপুন। Profile-এর তথ্য দেখালে connection সম্পূর্ণ — PPC page-এ তখন আপনার আসল campaigns দেখা যাবে।',
    ],
  },
  {
    id: 'brightdata', name: 'Bright Data (optional enrichment)', kind: 'enrichment',
    fields: [
      { key: 'apiToken', label: 'Bright Data API Token', secret: true },
      { key: 'datasetId', label: 'Amazon Dataset ID', secret: false, default: 'gd_l7q7dkf244hwjntr0' },
    ],
  },
  {
    /* Internal fetch helper for the Arbitrage Finder — NOT a customer-
     * facing data provider, so it is adminOnly: server.js filters it out
     * of every customer-facing provider list (/api/site, /api/overview).
     * eBay sold pages and Walmart search pages often refuse direct
     * server fetches; when they do, the Arbitrage Finder retries through
     * this reader proxy. The key is optional (anonymous fetches are
     * attempted too) but a key makes the route far more reliable. The
     * credential is stored exactly like the other provider secrets:
     * server-side only in app_settings, exposed to the admin UI only as
     * { set, last4 }. */
    id: 'readerproxy', name: 'Reader Proxy (eBay & Walmart pages)', kind: 'fetch', adminOnly: true,
    fields: [
      { key: 'apiKey', label: 'Reader Proxy API Key (Jina)', secret: true, optional: true },
    ],
    guide: [
      'এই key টা শুধু Arbitrage Finder-এর জন্য — eBay-এর sold-listings page আর Walmart-এর search page পড়তে ব্যবহার হয়। eBay/Walmart সরাসরি server fetch প্রায়ই আটকে দেয় (bot wall); তখন এই reader proxy দিয়ে page টা পড়া হয়। Key ছাড়াও চেষ্টা করা হয়, কিন্তু key থাকলে fetch অনেক বেশি নির্ভরযোগ্য হয়।',
      'jina.ai ওয়েবসাইটে যান এবং একটা ফ্রি account খুলুন (Google দিয়ে sign in করা যায়) — ফ্রি tier-এই কাজ চলে।',
      'Account-এ login করার পর dashboard / API Keys অংশ থেকে একটা নতুন API key তৈরি করুন এবং key টা copy করুন।',
      'Key টা উপরের ফিল্ডে বসিয়ে Save চাপ দিন, তারপর "Test connection" চাপ দিয়ে যাচাই করুন — সফল হলে Arbitrage Finder-এর eBay/Walmart fetch এই key ব্যবহার করবে।',
    ],
  },
  {
    /* AliExpress Dropshipping API (lib/aliexpress-ds.js): the owner's
     * own "Adbiyas DS" developer app. adminOnly like the reader proxy —
     * it is an internal data source for the Arbitrage Finder, not a
     * connection a customer makes. The App Secret and the OAuth tokens
     * are stored exactly like the other provider secrets (server-side
     * only in app_settings, exposed to the admin UI only as
     * { set, last4 }); the access/refresh tokens are normally written
     * by the Exchange action below the fields, not typed by hand.
     * CALLBACK: the app has ONE registered callback URL (currently
     * DropScout's /callback) — authorization codes land there and are
     * pasted into the Exchange box. The redirectUri field exists so the
     * authorize link always matches the callback registered in the
     * AliExpress console. */
    id: 'aliexpressds', name: 'AliExpress DS API (Arbitrage Finder)', kind: 'fetch', adminOnly: true,
    fields: [
      { key: 'appKey', label: 'App Key', secret: false },
      { key: 'appSecret', label: 'App Secret', secret: true },
      { key: 'redirectUri', label: 'Callback URL registered for the app', secret: false, optional: true, default: 'https://dropscout-inx3.onrender.com/callback' },
      { key: 'accessToken', label: 'Access Token (set by the Exchange action — normally not typed)', secret: true, optional: true },
      { key: 'refreshToken', label: 'Refresh Token (set by the Exchange action)', secret: true, optional: true },
      { key: 'tokenExpiresAt', label: 'Access token expiry (ms epoch — set automatically)', secret: false, optional: true },
    ],
    guide: [
      'AliExpress Open Platform console-এ (openservice.aliexpress.com) login করুন → App Console → "Adbiyas DS" app টা খুলুন। ওখানে App Key আর App Secret দেখতে পাবেন — দুটোই copy করে উপরের ঘরে বসিয়ে Save চাপ দিন। Key গুলো শুধু ওই console আর এই admin page-এই থাকবে, অন্য কোথাও পাঠাবেন না।',
      'Save করার পর নিচের "Authorize" link টা খুলুন — AliExpress-এর নিজের page-এ আপনার account দিয়ে app টাকে authorize করুন। Authorize শেষ হলে browser যে callback page-এ যাবে, তার address bar-এ একটা code=… অংশ থাকবে — ওই code টা copy করুন।',
      'এই page-এ ফিরে এসে "Exchange code" ঘরে code টা বসিয়ে Exchange চাপ দিন — server তখনই code টা access token-এ বদলে সংরক্ষণ করবে। Code টা একবারই ব্যবহার হয় এবং অল্প সময়ে expire হয়ে যায়, তাই authorize করার পরপরই exchange করুন।',
      'শেষে "Test connection" চাপুন — সফল হলে AliExpress DS feed থেকে আসা product সংখ্যা দেখাবে। এরপর Arbitrage Finder AliExpress-এর দাম page fetch-এর পাশাপাশি এই official API দিয়েও যাচাই করবে।',
      'মনে রাখবেন: এই app-এর callback URL একটাই (এখন DropScout-এর domain-এ সেট করা)। Callback বদলালে DropScout-এর authorize ভেঙে যাবে — বদলানোর আগে দুটো tool-এর কথাই ভাবুন।',
    ],
  },
  {
    /* eBay developer app keys for the eBay module (lib/ebay.js):
     * research (Browse/Taxonomy application token) + the client
     * store's OAuth consent flow for Sell Inventory publishing.
     * adminOnly for the same reason as the reader proxy: customers
     * never see developer-key state. The keys belong to a free eBay
     * developer app; the STORE connection itself is a separate OAuth
     * grant by the store owner (Admin → eBay / the eBay module). */
    id: 'ebay', name: 'eBay (developer app)', kind: 'ebay', adminOnly: true,
    fields: [
      { key: 'appId', label: 'App ID (Client ID)', secret: false },
      { key: 'certId', label: 'Cert ID (Client Secret)', secret: true },
      { key: 'ruName', label: 'RuName (from the eBay developer portal)', secret: false },
      { key: 'env', label: 'Environment', secret: false, type: 'select', options: ['production', 'sandbox'], default: 'production' },
    ],
    guide: [
      'developers.ebay.com-এ যান এবং একটা ফ্রি eBay developer account খুলুন (sign in করে developer program-এ join করুন) — কোনো টাকা লাগে না।',
      'Developer portal-এ Application Keys (My Account → Application Keys) খুলে Production-এর জন্য একটা নতুন app তৈরি করুন। তৈরি হলে App ID (Client ID) আর Cert ID (Client Secret) দেখাবে — দুটোই copy করে রাখুন।',
      'ওই app-এর User Tokens অংশে গিয়ে একটা RuName তৈরি করুন। Redirect URL-এর ঘরে হুবহু এই URL টা বসান: https://lumza.onrender.com/api/ebay/callback — তারপর তৈরি হওয়া RuName টা copy করুন।',
      'এবার এখানে App ID, Cert ID আর RuName বসিয়ে Save চাপ দিন। Environment "production" রেখে দিন (sandbox শুধু test-এর জন্য)।',
      '"Test connection" চাপুন — সফল হলে eBay developer keys তৈরি। এরপর Admin → eBay (বা customer side-এর eBay module) থেকে "client authorization link" টা copy করে client-কে পাঠান।',
      'Client ওই link খুলে eBay-র নিজের page-এ sign in করে grant করলেই তার store Lumza-র সাথে connect হয়ে যাবে — কারো password কোথাও লাগবে না, আপনিও দেখবেন না।',
    ],
  },
];
function providerDef(id) { return PROVIDER_DEFS.find((d) => d.id === id) || null; }
function isConfigured(def, cfg) {
  if (!def) return false;
  return def.fields.every((f) => {
    if (f.optional) return true;
    const v = typeof cfg[f.key] === 'string' ? cfg[f.key] : '';
    if (v.length > 0) return true;
    return typeof f.default === 'string' && f.default.length > 0;
  });
}

/* --------------------------- Opportunity Score ---------------------------- */
/*
 * Rule-based ESTIMATE (0–100) from real fields only. Each factor scores
 * 0–100 and the final score is the mean of the factors that have data —
 * a missing input removes its factor instead of guessing it.
 *   Demand:      best sales rank (lower rank = stronger demand).
 *   Competition: review count when known (Bright Data), else the number
 *                of offer listings (Pricing API) as the proxy.
 *   Price room:  price band — mid-priced products leave more room for
 *                margin and ad spend than very cheap or very expensive.
 */
function demandScore(rank) {
  if (rank == null || !Number.isFinite(rank) || rank <= 0) return null;
  if (rank <= 100) return 100;
  if (rank <= 1000) return 85;
  if (rank <= 10000) return 68;
  if (rank <= 50000) return 50;
  if (rank <= 100000) return 35;
  if (rank <= 500000) return 20;
  return 8;
}
function competitionFromReviews(reviews) {
  if (reviews == null || !Number.isFinite(reviews)) return null;
  if (reviews === 0) return 100;
  if (reviews < 50) return 90;
  if (reviews < 200) return 74;
  if (reviews < 1000) return 50;
  if (reviews < 5000) return 27;
  return 13;
}
function competitionFromOffers(offers) {
  if (offers == null || !Number.isFinite(offers)) return null;
  if (offers <= 2) return 95;
  if (offers <= 5) return 82;
  if (offers <= 10) return 65;
  if (offers <= 20) return 45;
  if (offers <= 40) return 28;
  return 15;
}
function priceRoomScore(priceCents) {
  if (priceCents == null || !Number.isFinite(priceCents) || priceCents <= 0) return null;
  const usd = priceCents / 100;
  if (usd >= 25 && usd <= 75) return 100;
  if (usd >= 15 && usd < 25) return 80;
  if (usd > 75 && usd <= 150) return 80;
  if (usd >= 10 && usd < 15) return 53;
  if (usd > 150) return 47;
  return 27;
}
function opportunityScore(input) {
  const factors = [];
  const d = demandScore(input.bestRank);
  if (d != null) factors.push({ key: 'demand', label: 'Demand (sales rank)', score: d, detail: input.bestRank != null ? `Best rank #${input.bestRank}${input.bestRankTitle ? ` in ${input.bestRankTitle}` : ''}` : '' });
  let comp = competitionFromReviews(input.reviewCount);
  let compDetail = input.reviewCount != null ? `${input.reviewCount} reviews` : '';
  if (comp == null) {
    comp = competitionFromOffers(input.totalOffers);
    compDetail = input.totalOffers != null ? `${input.totalOffers} offer listings` : '';
  }
  if (comp != null) factors.push({ key: 'competition', label: 'Competition', score: comp, detail: compDetail });
  const pr = priceRoomScore(input.priceCents);
  if (pr != null) factors.push({ key: 'priceRoom', label: 'Price / margin room', score: pr, detail: input.priceCents != null ? `$${(input.priceCents / 100).toFixed(2)}` : '' });
  if (!factors.length) return { score: null, factors: [], estimate: true };
  const score = Math.round(factors.reduce((s, f) => s + f.score, 0) / factors.length);
  return { score, factors, estimate: true };
}

/* ------------------------------- PPC math --------------------------------- */
/* Pure arithmetic on Ads Reporting v3 rows (already normalized to
 * { impressions, clicks, cost, orders, sales }). Money stays in dollars
 * here because that is what the Ads API reports; the server converts
 * thresholds from cents at the boundary. */
function withMetrics(row) {
  const impressions = Number(row.impressions) || 0;
  const clicks = Number(row.clicks) || 0;
  const cost = Number(row.cost) || 0;
  const sales = Number(row.sales) || 0;
  const orders = Number(row.orders) || 0;
  return {
    ...row,
    ctr: impressions > 0 ? Math.round((clicks / impressions) * 10000) / 100 : null, // %
    cpc: clicks > 0 ? Math.round((cost / clicks) * 100) / 100 : null,
    acos: sales > 0 ? Math.round((cost / sales) * 10000) / 100 : null,             // %
    roas: cost > 0 ? Math.round((sales / cost) * 100) / 100 : null,
  };
}
function summarizeRows(rows) {
  const t = { impressions: 0, clicks: 0, cost: 0, orders: 0, sales: 0 };
  for (const r of rows || []) {
    t.impressions += Number(r.impressions) || 0;
    t.clicks += Number(r.clicks) || 0;
    t.cost += Number(r.cost) || 0;
    t.orders += Number(r.orders) || 0;
    t.sales += Number(r.sales) || 0;
  }
  const m = withMetrics(t);
  return { ...t, ctr: m.ctr, cpc: m.cpc, acos: m.acos, roas: m.roas, cost: Math.round(t.cost * 100) / 100, sales: Math.round(t.sales * 100) / 100 };
}
function wastedSpend(rows, thresholdDollars) {
  const threshold = Number(thresholdDollars) || 0;
  const terms = (rows || [])
    .filter((r) => (Number(r.cost) || 0) >= threshold && (Number(r.orders) || 0) === 0)
    .map(withMetrics)
    .sort((a, b) => b.cost - a.cost);
  return { terms, totalWasted: Math.round(terms.reduce((s, r) => s + r.cost, 0) * 100) / 100, threshold };
}
function winners(rows, targetAcosPct) {
  const target = Number(targetAcosPct) || 0;
  return (rows || [])
    .map(withMetrics)
    .filter((r) => (Number(r.orders) || 0) >= 2 && r.acos != null && r.acos < target)
    .sort((a, b) => b.orders - a.orders || a.acos - b.acos)
    .map((r) => ({ ...r, suggestion: `Add “${r.searchTerm}” as an exact-match keyword — ${r.orders} orders at ${r.acos}% ACOS (target ${target}%).` }));
}
/* Campaign-level bid guidance — a SUGGESTION only, derived from ACOS vs
 * the seller's target. Nothing here is applied automatically. */
function bidSuggestion(campaignRow, targetAcosPct) {
  const target = Number(targetAcosPct) || 0;
  const m = withMetrics(campaignRow || {});
  if (!m.clicks) return { action: 'no-data', text: 'No clicks in this period — no bid suggestion.' };
  if (m.acos == null) {
    return (Number(campaignRow.cost) || 0) > 0
      ? { action: 'lower', text: `Spend with no attributed sales — consider lowering bids or pausing poor search terms (suggestion only).` }
      : { action: 'no-data', text: 'No spend in this period — no bid suggestion.' };
  }
  if (m.acos > target + 10) return { action: 'lower', text: `ACOS ${m.acos}% is well above the ${target}% target — consider lowering bids ~10–20% (suggestion only).` };
  if (m.acos > target) return { action: 'lower-slightly', text: `ACOS ${m.acos}% is above the ${target}% target — consider a small bid reduction (suggestion only).` };
  if (m.acos < target - 10 && m.orders >= 3) return { action: 'raise', text: `ACOS ${m.acos}% is well below the ${target}% target with ${m.orders} orders — consider raising bids ~10% to win more traffic (suggestion only).` };
  return { action: 'hold', text: `ACOS ${m.acos}% is near the ${target}% target — hold bids (suggestion only).` };
}

/* ------------------------------ Bright Data ------------------------------- */
/*
 * Web Scraper API flow: POST /datasets/v3/trigger?dataset_id=… with
 * [{url}] inputs → { snapshot_id }; poll GET /datasets/v3/progress/{id}
 * until status "ready"; GET /datasets/v3/snapshot/{id}?format=json →
 * records. Base URL is env-overridable (BRIGHTDATA_API_BASE) for tests.
 * Poll cadence env-tunable (BD_POLL_MS / BD_POLL_MAX).
 */
function bdBase() {
  return (process.env.BRIGHTDATA_API_BASE || 'https://api.brightdata.com').replace(/\/+$/, '');
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function bdFetch(cfg, url, opts) {
  let r;
  try {
    r = await fetch(url, { ...(opts || {}), headers: { Authorization: `Bearer ${cfg.apiToken}`, 'Content-Type': 'application/json', ...((opts && opts.headers) || {}) } });
  } catch (e) {
    throw new Error(`Network error calling Bright Data: ${e.message || e}`);
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* leave null */ }
  if (!r.ok) {
    const msg = (json && (json.message || json.error)) || `HTTP ${r.status}`;
    throw new Error(`Bright Data request failed: ${msg}`);
  }
  return json;
}
function normalizeBdRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  const num = (v) => {
    if (v == null || v === '') return null;
    const n = Number(String(v).replace(/[^0-9.]/g, ''));
    return Number.isFinite(n) ? n : null;
  };
  const rating = num(rec.rating);
  const reviews = num(rec.reviews_count != null ? rec.reviews_count : (rec.rating_count != null ? rec.rating_count : rec.number_of_reviews));
  return {
    rating: rating != null ? Math.round(rating * 10) / 10 : null,
    reviewCount: reviews != null ? Math.round(reviews) : null,
    source: 'brightdata',
  };
}
async function brightDataEnrich(cfg, asin, fetchImpl) {
  // fetchImpl is accepted for symmetry; the BD flow uses global fetch so
  // the stub works via BRIGHTDATA_API_BASE like the sibling apps.
  void fetchImpl;
  const datasetId = cfg.datasetId || 'gd_l7q7dkf244hwjntr0';
  const url = `https://www.amazon.com/dp/${encodeURIComponent(asin)}`;
  const trigger = await bdFetch(cfg, `${bdBase()}/datasets/v3/trigger?dataset_id=${encodeURIComponent(datasetId)}&include_errors=true`, {
    method: 'POST',
    body: JSON.stringify([{ url }]),
  });
  const snapshotId = trigger && (trigger.snapshot_id || trigger.id);
  if (!snapshotId) throw new Error('Bright Data did not return a snapshot id.');
  const pollMs = Math.max(0, Number(process.env.BD_POLL_MS) || 3000);
  const pollMax = Math.max(1, Number(process.env.BD_POLL_MAX) || 20);
  let ready = false;
  for (let i = 0; i < pollMax && !ready; i++) {
    if (i > 0 && pollMs) await sleep(pollMs);
    const prog = await bdFetch(cfg, `${bdBase()}/datasets/v3/progress/${encodeURIComponent(snapshotId)}`);
    const status = String((prog && prog.status) || '').toLowerCase();
    if (status === 'ready') ready = true;
    else if (status === 'failed' || status === 'error') throw new Error('Bright Data collection failed for that ASIN.');
  }
  if (!ready) throw new Error('Bright Data is still collecting — try the enrichment again in a moment.');
  const snap = await bdFetch(cfg, `${bdBase()}/datasets/v3/snapshot/${encodeURIComponent(snapshotId)}?format=json`);
  const records = Array.isArray(snap) ? snap : (snap && Array.isArray(snap.data) ? snap.data : []);
  const first = records.find((r) => r && !r.error) || records[0];
  const out = normalizeBdRecord(first);
  if (!out || (out.rating == null && out.reviewCount == null)) {
    throw new Error('Bright Data returned no rating data for that ASIN.');
  }
  return out;
}
async function brightDataTest(cfg) {
  const json = await bdFetch(cfg, `${bdBase()}/datasets/list`);
  const count = Array.isArray(json) ? json.length : null;
  return { ok: true, detail: `Bright Data accepted the API token${count != null ? ` (${count} datasets visible)` : ''}.` };
}

/* ----------------------------- Reader Proxy ------------------------------- */
/* Connection test for the Arbitrage Finder's reader proxy: fetch a
 * harmless public page through the proxy with the saved key. A 401/403
 * means the key was rejected; anything else non-200 is reported as-is.
 * Base URL is env-overridable (READER_PROXY_BASE) for tests, via
 * lib/arbitrage.js — the same helper the fetcher itself uses. */
async function readerProxyTest(cfg) {
  const { readerProxyBase } = require('./arbitrage');
  const base = readerProxyBase();
  let r;
  try {
    r = await fetch(`${base}/https://example.com`, {
      headers: cfg && cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {},
    });
  } catch (e) {
    throw new Error(`Network error calling the reader proxy: ${e.message || e}`);
  }
  const text = await r.text();
  if (r.status === 401 || r.status === 403) {
    throw new Error('Reader proxy rejected the API key (HTTP ' + r.status + '). Check the key and try again.');
  }
  if (!r.ok) throw new Error(`Reader proxy request failed: HTTP ${r.status}`);
  if (!/example/i.test(text)) throw new Error('Reader proxy answered, but the test page content was not readable.');
  return { ok: true, detail: 'Reader proxy accepted the request and returned a readable page — eBay/Walmart fetches will use it when a direct fetch is blocked.' };
}

/* ------------------------------ eBay app --------------------------------- */
/* Connection test for the eBay developer keys lives in lib/ebay.js
 * (client-credentials token mint). Re-exported here so server.js keeps
 * a single PROVIDER_TESTERS table shape. */
async function ebayTest(cfg) { return ebayLib.ebayTest(cfg); }

/* --------------------------- AliExpress DS ------------------------------- */
/* Connection test for the DS app lives in lib/aliexpress-ds.js.
 * Re-exported here so server.js keeps a single PROVIDER_TESTERS table
 * shape; the optional `persist` callback lets a token refresh during
 * the test be written back to the provider config. */
async function aliexpressDsTest(cfg, persist) { return dsLib.aliexpressDsTest(cfg, persist); }

module.exports = {
  PROVIDER_DEFS, providerDef, isConfigured,
  spapi, ads, common, ebayTest, dsLib, aliexpressDsTest,
  opportunityScore, demandScore, competitionFromReviews, competitionFromOffers, priceRoomScore,
  withMetrics, summarizeRows, wastedSpend, winners, bidSuggestion,
  brightDataEnrich, brightDataTest, normalizeBdRecord,
  readerProxyTest,
};
