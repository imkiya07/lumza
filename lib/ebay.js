'use strict';

/**
 * eBay module — client-store connection, research and auto-listing.
 *
 * Built for Imran's VA work on a CLIENT's eBay store (auto parts). The
 * client's account connects through eBay's official OAuth consent flow:
 * the store owner signs in on eBay's own page and grants access — no
 * password is ever collected or stored here. Imran's own eBay account
 * is permanently restricted and is never referenced by this module.
 *
 * Pieces:
 *   - Developer keys live in Admin → Providers ("eBay", adminOnly) —
 *     app_settings key 'providers', masked like every other provider.
 *   - The OAuth user tokens live server-side ONLY in app_settings key
 *     'ebay_connection'. Every API response exposes just
 *     { connected, username, connectedAt, env } — tokens are never
 *     returned, never logged.
 *   - Research uses the Browse API with an APPLICATION token (no user
 *     token needed). Sold data tries Marketplace Insights (a limited-
 *     release app-token scope); when eBay has not granted it, the
 *     caller falls back to the Arbitrage Finder's sold route and every
 *     figure is labelled with its source. Nothing is invented: a
 *     missing/blocked source reports its status, not a number.
 *   - Listings are Lumza drafts first. Publishing is hard-gated (keys
 *     configured, client connected, policies chosen, preview
 *     confirmed) and only then runs the Sell Inventory flow:
 *     media upload → inventory item → offer → publish.
 *
 * API base URLs are env-overridable for tests, mirroring the
 * AMZ_SPAPI_BASE / BRIGHTDATA_API_BASE pattern:
 *   EBAY_API_BASE  (default https://api.ebay.com / sandbox host)
 *   EBAY_AUTH_BASE (default https://auth.ebay.com / sandbox host)
 *   EBAY_APIZ_BASE (Commerce Identity host; defaults to EBAY_API_BASE
 *                   when that is set, else https://apiz.ebay.com)
 */

const crypto = require('crypto');

const EBAY_SCHEMA = `
CREATE TABLE IF NOT EXISTS ebay_listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_type TEXT NOT NULL DEFAULT 'manual',
  source_ref TEXT,
  sku TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  category_id TEXT,
  category_name TEXT,
  condition TEXT NOT NULL DEFAULT 'NEW',
  price_cents INTEGER,
  quantity INTEGER NOT NULL DEFAULT 1,
  description TEXT,
  aspects_json TEXT NOT NULL DEFAULT '{}',
  images_json TEXT NOT NULL DEFAULT '[]',
  fulfillment_policy_id TEXT,
  payment_policy_id TEXT,
  return_policy_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  preview_confirmed_at TEXT,
  offer_id TEXT,
  listing_id TEXT,
  listing_url TEXT,
  last_error TEXT,
  last_synced_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(owner_id, sku)
);
CREATE INDEX IF NOT EXISTS idx_ebay_listings_user ON ebay_listings(owner_id);

/* ------------------------- eBay Pro (research + selling suite) ----------
 * Snapshots of every keyword-research run (the trend builds from these
 * rows only — never backfilled), title/SEO analyses, the synced copy
 * of the connected store's offers and orders (store-level: the store
 * connection itself is global, one client store per Lumza), and the
 * repricing rules + change log. */
CREATE TABLE IF NOT EXISTS ebay_research_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  keyword TEXT NOT NULL,
  active_count INTEGER,
  median_active_cents INTEGER,
  price_min_cents INTEGER,
  price_max_cents INTEGER,
  sold_median_cents INTEGER,
  sold_avg_cents INTEGER,
  sold_count INTEGER,
  sold_source TEXT,
  sell_through_pct REAL,
  top_sellers_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ebay_snapshots_user_kw ON ebay_research_snapshots(owner_id, keyword, id);
CREATE TABLE IF NOT EXISTS ebay_title_analyses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  keyword TEXT,
  score INTEGER NOT NULL DEFAULT 0,
  breakdown_json TEXT NOT NULL DEFAULT '[]',
  issues_json TEXT NOT NULL DEFAULT '[]',
  suggestion TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ebay_analyses_user ON ebay_title_analyses(owner_id, id);
CREATE TABLE IF NOT EXISTS ebay_store_offers (
  offer_id TEXT PRIMARY KEY,
  sku TEXT,
  title TEXT,
  image_url TEXT,
  price_cents INTEGER,
  currency TEXT NOT NULL DEFAULT 'USD',
  quantity INTEGER,
  status TEXT,
  listing_id TEXT,
  listing_url TEXT,
  marketplace_id TEXT,
  synced_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ebay_orders (
  order_id TEXT PRIMARY KEY,
  ebay_created_at TEXT,
  buyer_masked TEXT,
  total_cents INTEGER,
  currency TEXT NOT NULL DEFAULT 'USD',
  fulfillment_status TEXT,
  payment_status TEXT,
  items_json TEXT NOT NULL DEFAULT '[]',
  synced_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS ebay_reprice_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL DEFAULT 'store',
  listing_id INTEGER,
  floor_cents INTEGER NOT NULL DEFAULT 0,
  undercut_type TEXT NOT NULL DEFAULT 'pct',
  undercut_value REAL NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ebay_reprice_rules_user ON ebay_reprice_rules(owner_id);
CREATE TABLE IF NOT EXISTS ebay_reprice_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  listing_id INTEGER,
  sku TEXT,
  action TEXT NOT NULL DEFAULT 'skipped',
  old_price_cents INTEGER,
  new_price_cents INTEGER,
  competitor_price_cents INTEGER,
  competitor_count INTEGER,
  message TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ebay_reprice_log_user ON ebay_reprice_log(owner_id, id);
`;

/* ------------------------------- settings -------------------------------- */

const CONDITIONS = [
  'NEW', 'LIKE_NEW', 'NEW_OTHER', 'NEW_WITH_DEFECTS',
  'CERTIFIED_REFURBISHED', 'MANUFACTURER_REFURBISHED',
  'USED_EXCELLENT', 'USED_VERY_GOOD', 'USED_GOOD', 'USED_ACCEPTABLE',
  'FOR_PARTS_OR_NOT_WORKING',
];
const CONDITION_LABELS = {
  NEW: 'Brand New', LIKE_NEW: 'Like New', NEW_OTHER: 'New (Other)',
  NEW_WITH_DEFECTS: 'New with defects', CERTIFIED_REFURBISHED: 'Certified Refurbished',
  MANUFACTURER_REFURBISHED: 'Manufacturer Refurbished', USED_EXCELLENT: 'Used – Excellent',
  USED_VERY_GOOD: 'Used – Very Good', USED_GOOD: 'Used – Good',
  USED_ACCEPTABLE: 'Used – Acceptable', FOR_PARTS_OR_NOT_WORKING: 'For parts or not working',
};

const DEFAULT_SETTINGS = {
  defaultCondition: 'NEW',       // pre-selected condition on a new draft
  defaultQuantity: 1,
  titleTemplate: 'keyword-first', // 'keyword-first' | 'brand-first'
  marketplaceId: 'EBAY_US',
};

function cleanSettings(input, base) {
  const b = { ...DEFAULT_SETTINGS, ...(base || {}) };
  const o = input || {};
  const out = { ...b };
  if (o.defaultCondition != null) {
    out.defaultCondition = CONDITIONS.includes(String(o.defaultCondition)) ? String(o.defaultCondition) : b.defaultCondition;
  }
  if (o.defaultQuantity != null) {
    const n = Math.round(Number(o.defaultQuantity));
    out.defaultQuantity = Number.isFinite(n) ? Math.min(10000, Math.max(1, n)) : b.defaultQuantity;
  }
  if (o.titleTemplate != null) {
    out.titleTemplate = ['keyword-first', 'brand-first'].includes(String(o.titleTemplate)) ? String(o.titleTemplate) : b.titleTemplate;
  }
  if (o.marketplaceId != null) {
    const m = String(o.marketplaceId).trim().toUpperCase();
    if (/^EBAY_[A-Z]{2}$/.test(m)) out.marketplaceId = m;
  }
  return out;
}

/* ------------------------------ URL helpers ------------------------------ */

function isSandbox(cfg) { return String((cfg && cfg.env) || 'production').toLowerCase() === 'sandbox'; }
function apiBase(cfg) {
  const env = String(process.env.EBAY_API_BASE || '').replace(/\/+$/, '');
  if (env) return env;
  return isSandbox(cfg) ? 'https://api.sandbox.ebay.com' : 'https://api.ebay.com';
}
function authBase(cfg) {
  const env = String(process.env.EBAY_AUTH_BASE || '').replace(/\/+$/, '');
  if (env) return env;
  return isSandbox(cfg) ? 'https://auth.sandbox.ebay.com' : 'https://auth.ebay.com';
}
function identityBase(cfg) {
  const apiz = String(process.env.EBAY_APIZ_BASE || '').replace(/\/+$/, '');
  if (apiz) return apiz;
  if (process.env.EBAY_API_BASE) return apiBase(cfg);
  return isSandbox(cfg) ? 'https://apiz.sandbox.ebay.com' : 'https://apiz.ebay.com';
}
/** The redirect URL the admin pastes into the eBay developer portal
 * when creating the RuName — the OAuth callback of the live site. */
const CALLBACK_URL = 'https://lumza.onrender.com/api/ebay/callback';

/* --------------------------------- OAuth --------------------------------- */

const USER_SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment',
];
const INSIGHTS_SCOPE = 'https://api.ebay.com/oauth/api_scope/buy.marketplace.insights';

function basicAuthHeader(cfg) {
  return 'Basic ' + Buffer.from(`${cfg.appId}:${cfg.certId}`).toString('base64');
}

/** eBay consent URL the client (store owner) opens. They sign in on
 * eBay's own page; Lumza never sees their password. */
function consentUrl(cfg, state) {
  const params = new URLSearchParams({
    client_id: String(cfg.appId || ''),
    response_type: 'code',
    redirect_uri: String(cfg.ruName || ''),
    scope: USER_SCOPES.join(' '),
    state: String(state || ''),
  });
  return `${authBase(cfg)}/oauth2/authorize?${params.toString()}`;
}

async function ebayFetch(url, { method = 'GET', token, cfg, json, form, headers = {} } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (cfg && cfg.appId && cfg.certId && !token) h.Authorization = basicAuthHeader(cfg);
  let body;
  if (json != null) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form != null) { h['Content-Type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
  let r;
  try {
    r = await fetch(url, { method, headers: h, body });
  } catch (e) {
    throw new Error(`Network error calling eBay: ${e.message || e}`);
  }
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* some eBay calls return 204/empty */ }
  if (!r.ok) {
    const errs = (data && data.errors) || [];
    const msg = (errs[0] && (errs[0].longMessage || errs[0].message))
      || (data && (data.error_description || data.error)) || `HTTP ${r.status}`;
    const err = new Error(`eBay request failed: ${msg}`);
    err.status = r.status;
    err.ebayErrors = errs;
    throw err;
  }
  return data;
}

/** Exchange the consent code for user access + refresh tokens. */
async function exchangeCode(cfg, code) {
  const data = await ebayFetch(`${apiBase(cfg)}/identity/v1/oauth2/token`, {
    method: 'POST', cfg,
    form: { grant_type: 'authorization_code', code: String(code), redirect_uri: String(cfg.ruName || '') },
  });
  if (!data || !data.access_token || !data.refresh_token) {
    throw new Error('eBay did not return the expected tokens for that authorization code.');
  }
  return {
    accessToken: data.access_token,
    accessExpiresAt: Date.now() + (Number(data.expires_in) || 7200) * 1000,
    refreshToken: data.refresh_token,
    refreshExpiresAt: Date.now() + (Number(data.refresh_token_expires_in) || 0) * 1000,
  };
}

/** Refresh the user access token. eBay does NOT return a new refresh
 * token here — the stored one is kept. */
async function refreshUserToken(cfg, refreshToken) {
  const data = await ebayFetch(`${apiBase(cfg)}/identity/v1/oauth2/token`, {
    method: 'POST', cfg,
    form: { grant_type: 'refresh_token', refresh_token: String(refreshToken), scope: USER_SCOPES.join(' ') },
  });
  if (!data || !data.access_token) throw new Error('eBay did not return a refreshed access token.');
  return {
    accessToken: data.access_token,
    accessExpiresAt: Date.now() + (Number(data.expires_in) || 7200) * 1000,
  };
}

/** Return a valid user access token, refreshing (and persisting) when
 * the stored one is expired or about to expire. */
async function getValidUserToken(cfg, conn, persist) {
  if (!conn || !conn.refreshToken) throw new Error('No eBay account is connected.');
  if (conn.accessToken && Number(conn.accessExpiresAt) > Date.now() + 60000) return conn.accessToken;
  const fresh = await refreshUserToken(cfg, conn.refreshToken);
  const next = { ...conn, ...fresh };
  if (typeof persist === 'function') persist(next);
  return next.accessToken;
}

/** Application (client-credentials) token for Browse/Taxonomy. Cached
 * in memory per scope-set; eBay app tokens live ~2 hours. */
const appTokenCache = new Map();
async function getAppToken(cfg, scopes) {
  const scopeStr = (scopes && scopes.length ? scopes : ['https://api.ebay.com/oauth/api_scope']).join(' ');
  const cacheKey = `${cfg.appId}|${isSandbox(cfg) ? 'sb' : 'prod'}|${scopeStr}`;
  const hit = appTokenCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now() + 60000) return hit.token;
  const data = await ebayFetch(`${apiBase(cfg)}/identity/v1/oauth2/token`, {
    method: 'POST', cfg,
    form: { grant_type: 'client_credentials', scope: scopeStr },
  });
  if (!data || !data.access_token) throw new Error('eBay did not return an application token.');
  appTokenCache.set(cacheKey, { token: data.access_token, expiresAt: Date.now() + (Number(data.expires_in) || 7200) * 1000 });
  return data.access_token;
}

/** Connected account's eBay username (Commerce Identity API). */
async function fetchUsername(cfg, userToken) {
  const data = await ebayFetch(`${identityBase(cfg)}/commerce/identity/v1/user/`, { token: userToken });
  const name = data && (data.username || (data.userId && data.username));
  if (!name) throw new Error('eBay identity response did not include a username.');
  return String(name);
}

/** Provider connection test (Admin → Providers → Test): proves the
 * developer keys by minting an application token. */
async function ebayTest(cfg) {
  const token = await getAppToken(cfg);
  return { ok: true, detail: `eBay accepted the developer keys (${isSandbox(cfg) ? 'sandbox' : 'production'}) and issued an application token (${token.slice(0, 6)}…).` };
}

/* --------------------------- connection storage -------------------------- */
/* Tokens live in app_settings 'ebay_connection' — server-side only.
 * publicConnection() is the ONLY shape any route may expose. */

function loadConnection(db) {
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key='ebay_connection'").get();
    if (!row) return null;
    const p = JSON.parse(row.value);
    return p && typeof p === 'object' && p.refreshToken ? p : null;
  } catch (e) { return null; }
}
function saveConnection(db, conn) {
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('ebay_connection', ?)")
    .run(JSON.stringify(conn || {}));
}
function clearConnection(db) {
  db.prepare("DELETE FROM app_settings WHERE key='ebay_connection'").run();
}
function publicConnection(conn) {
  if (!conn || !conn.refreshToken) return { connected: false, username: null, connectedAt: null, env: null };
  return {
    connected: true,
    username: conn.username || null,
    connectedAt: conn.connectedAt || null,
    env: conn.env || 'production',
  };
}
function setOauthState(db, state) {
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('ebay_oauth_state', ?)")
    .run(JSON.stringify({ state, createdAt: Date.now() }));
}
/** Single-use: returns true (and clears) when the state matches and is
 * younger than 30 minutes. */
function takeOauthState(db, state) {
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key='ebay_oauth_state'").get();
    db.prepare("DELETE FROM app_settings WHERE key='ebay_oauth_state'").run();
    if (!row || !state) return false;
    const p = JSON.parse(row.value);
    return Boolean(p && p.state === state && Date.now() - Number(p.createdAt || 0) < 30 * 60000);
  } catch (e) { return false; }
}
function newOauthState() { return crypto.randomBytes(24).toString('hex'); }

/* -------------------------------- research ------------------------------- */

function parseBrowseItems(json) {
  const items = (json && json.itemSummaries) || [];
  return items.map((it) => {
    const price = it.price && Number(it.price.value);
    const ship = it.shippingOptions && it.shippingOptions[0] && it.shippingOptions[0].shippingCost
      ? Number(it.shippingOptions[0].shippingCost.value) : null;
    return {
      itemId: it.itemId || null,
      title: it.title || '',
      priceCents: Number.isFinite(price) ? Math.round(price * 100) : null,
      currency: (it.price && it.price.currency) || 'USD',
      condition: it.condition || null,
      imageUrl: (it.image && it.image.imageUrl) || (it.thumbnailImages && it.thumbnailImages[0] && it.thumbnailImages[0].imageUrl) || null,
      itemUrl: it.itemWebUrl || null,
      shippingCents: Number.isFinite(ship) ? Math.round(ship * 100) : null,
      seller: (it.seller && it.seller.username) || null,
      soldQuantity: it.soldQuantity != null && Number.isFinite(Number(it.soldQuantity)) ? Number(it.soldQuantity) : null,
      buyingOptions: Array.isArray(it.buyingOptions) ? it.buyingOptions : [],
      source: 'browse',
    };
  });
}

async function browseSearch(cfg, query, { limit = 20, filter, categoryIds, sort } = {}) {
  const token = await getAppToken(cfg);
  const params = new URLSearchParams({ q: String(query || '*'), limit: String(Math.min(200, Math.max(1, limit))) });
  if (filter) params.set('filter', String(filter));
  if (Array.isArray(categoryIds) && categoryIds.length) params.set('category_ids', categoryIds.map(String).join(','));
  if (sort) params.set('sort', String(sort));
  const data = await ebayFetch(`${apiBase(cfg)}/buy/browse/v1/item_summary/search?${params}`, {
    token, headers: { 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' },
  });
  return { items: parseBrowseItems(data), total: (data && data.total) || 0 };
}

/** A seller's own active listings (public Browse data — the seller
 * filter needs no store consent). */
async function browseSellerListings(cfg, username, { limit = 50 } = {}) {
  return browseSearch(cfg, '*', { limit, filter: `sellers:{${String(username).trim()}}` });
}

function parseCategorySuggestions(json) {
  const list = (json && json.categorySuggestions) || [];
  return list.map((s) => {
    const ancestors = (s.categoryTreeNodeAncestors || []).map((a) => a.categoryName).filter(Boolean);
    return {
      categoryId: s.category ? String(s.category.categoryId) : null,
      categoryName: s.category ? s.category.categoryName : '',
      path: [...ancestors, s.category ? s.category.categoryName : ''].filter(Boolean).join(' > '),
      relevancy: s.relevancy || null,
    };
  }).filter((s) => s.categoryId);
}

async function categorySuggestions(cfg, query) {
  const token = await getAppToken(cfg);
  const treeId = isSandbox(cfg) ? '0' : '0'; // EBAY_US category tree id is 0 in both environments
  const params = new URLSearchParams({ q: String(query) });
  const data = await ebayFetch(`${apiBase(cfg)}/commerce/taxonomy/v1/category_tree/${treeId}/get_category_suggestions?${params}`, { token });
  return parseCategorySuggestions(data);
}

function parseAspects(json) {
  const list = (json && json.aspects) || [];
  return list.map((a) => ({
    name: a.localizedAspectName || '',
    required: Boolean(a.aspectConstraint && a.aspectConstraint.aspectRequired),
    usage: (a.aspectConstraint && a.aspectConstraint.aspectUsage) || null,
    values: (a.aspectValues || []).map((v) => v.localizedAspectValue).filter(Boolean).slice(0, 100),
  })).filter((a) => a.name);
}

async function categoryAspects(cfg, categoryId) {
  const token = await getAppToken(cfg);
  const params = new URLSearchParams({ category_id: String(categoryId) });
  const data = await ebayFetch(`${apiBase(cfg)}/commerce/taxonomy/v1/category_tree/0/get_item_aspects_for_category?${params}`, { token });
  return parseAspects(data);
}

/**
 * Sold data via Marketplace Insights. That API is limited-release: the
 * application token needs the buy.marketplace.insights scope, which
 * eBay grants selectively. On ANY failure this returns
 * { status: 'unavailable' } and the caller falls back to the Arbitrage
 * Finder's sold route — the source label travels with the numbers.
 */
async function insightsSold(cfg, query) {
  let token;
  try {
    token = await getAppToken(cfg, [INSIGHTS_SCOPE]);
  } catch (e) {
    return { status: 'unavailable', source: 'marketplace_insights', count: 0, medianCents: null, avgCents: null, listings: [], message: 'Marketplace Insights scope not granted to this eBay app.' };
  }
  try {
    const params = new URLSearchParams({ q: String(query), limit: '50' });
    const data = await ebayFetch(`${apiBase(cfg)}/buy/marketplace_insights/v1_beta/item_sales/search?${params}`, {
      token, headers: { 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' },
    });
    const sales = (data && data.itemSales) || [];
    const listings = sales.map((s) => {
      const price = s.lastSoldPrice && Number(s.lastSoldPrice.value);
      return {
        id: s.itemId || null,
        title: s.title || '',
        priceCents: Number.isFinite(price) ? Math.round(price * 100) : null,
        soldDate: s.lastSoldDate ? String(s.lastSoldDate).slice(0, 10) : null,
        url: s.itemWebUrl || null,
      };
    }).filter((l) => l.priceCents != null);
    const prices = listings.map((l) => l.priceCents).sort((a, b) => a - b);
    if (!prices.length) return { status: 'empty', source: 'marketplace_insights', count: 0, medianCents: null, avgCents: null, listings: [] };
    const mid = Math.floor(prices.length / 2);
    const medianCents = prices.length % 2 ? prices[mid] : Math.round((prices[mid - 1] + prices[mid]) / 2);
    const avgCents = Math.round(prices.reduce((a, b) => a + b, 0) / prices.length);
    return { status: 'ok', source: 'marketplace_insights', count: prices.length, medianCents, avgCents, listings: listings.slice(0, 10) };
  } catch (e) {
    return { status: 'unavailable', source: 'marketplace_insights', count: 0, medianCents: null, avgCents: null, listings: [], message: e.message || 'Marketplace Insights request failed.' };
  }
}

/* --------------------------- account policies ---------------------------- */

function parsePolicies(json, key, idKey) {
  const list = (json && json[key]) || [];
  return list.map((p) => ({ id: String(p[idKey] || ''), name: p.name || '' })).filter((p) => p.id);
}

async function fetchPolicies(cfg, userToken, marketplaceId = 'EBAY_US') {
  const q = `?marketplace_id=${encodeURIComponent(marketplaceId)}`;
  const [ful, pay, ret] = await Promise.all([
    ebayFetch(`${apiBase(cfg)}/sell/account/v1/fulfillment_policy${q}`, { token: userToken }),
    ebayFetch(`${apiBase(cfg)}/sell/account/v1/payment_policy${q}`, { token: userToken }),
    ebayFetch(`${apiBase(cfg)}/sell/account/v1/return_policy${q}`, { token: userToken }),
  ]);
  return {
    fulfillment: parsePolicies(ful, 'fulfillmentPolicies', 'fulfillmentPolicyId'),
    payment: parsePolicies(pay, 'paymentPolicies', 'paymentPolicyId'),
    return: parsePolicies(ret, 'returnPolicies', 'returnPolicyId'),
  };
}

/* ----------------------------- SEO title --------------------------------- */

const ACRONYMS = new Set(['OEM', 'LED', 'ABS', 'USB', 'RGB', 'HID', 'ECU', 'HVAC', 'AC', 'DC', 'AWD', 'FWD', 'RWD', '4WD', 'V6', 'V8', 'XL', 'MPN']);
function cleanWord(w) {
  const raw = String(w || '');
  if (!raw) return '';
  if (/^[A-Z0-9]{2,}$/.test(raw) && raw.length > 3 && !ACRONYMS.has(raw)) {
    return raw.charAt(0) + raw.slice(1).toLowerCase();
  }
  return raw;
}
function clampTitle(text, maxLen = 140) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= maxLen) return t;
  const cut = t.slice(0, maxLen);
  const at = cut.lastIndexOf(' ');
  return (at > 40 ? cut.slice(0, at) : cut).trim();
}

/**
 * SEO title builder: keyword phrase first (or brand first, per the
 * admin's template setting), then brand, then the product title's own
 * words, then item-specific values (fitment etc. for auto parts).
 * Words are de-duplicated case-insensitively, ALL-CAPS spam is
 * normalized, and the result never exceeds maxLen (default 140 —
 * eBay's title limit), cut at a word boundary.
 */
function buildSeoTitle({ keyword, brand, title, aspects, maxLen = 140, template = 'keyword-first' } = {}) {
  const limit = Math.min(140, Math.max(40, Number(maxLen) || 140));
  const seen = new Set();
  const words = [];
  const push = (text) => {
    for (const w of String(text || '').replace(/[,|/]+/g, ' ').split(/\s+/)) {
      const word = cleanWord(w.replace(/^[^\w]+|[^\w%+.-]+$/g, ''));
      if (!word) continue;
      const key = word.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      words.push(word);
    }
  };
  const aspectPhrases = [];
  if (aspects && typeof aspects === 'object') {
    const priority = ['Make', 'Model', 'Year', 'Fitment', 'Placement on Vehicle', 'Type', 'Brand'];
    const keys = Object.keys(aspects).sort((a, b) => {
      const ia = priority.indexOf(a); const ib = priority.indexOf(b);
      return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    });
    for (const k of keys) {
      const vals = Array.isArray(aspects[k]) ? aspects[k] : [aspects[k]];
      for (const v of vals) if (v) aspectPhrases.push(String(v));
    }
  }
  if (template === 'brand-first') { push(brand); push(keyword); }
  else { push(keyword); push(brand); }
  push(title);
  for (const p of aspectPhrases) push(p);
  return clampTitle(words.join(' '), limit);
}

/** Clean, honest description template — the store's own policies text
 * is inserted where the placeholder sits; nothing is fabricated. */
function buildDescription({ title, aspects, conditionLabel } = {}) {
  const lines = [String(title || '').trim(), ''];
  if (aspects && typeof aspects === 'object') {
    const rows = Object.entries(aspects)
      .map(([k, v]) => [k, (Array.isArray(v) ? v : [v]).filter(Boolean).join(', ')])
      .filter(([, v]) => v);
    if (rows.length) {
      lines.push('Item specifics:');
      for (const [k, v] of rows) lines.push(`- ${k}: ${v}`);
      lines.push('');
    }
  }
  if (conditionLabel) lines.push(`Condition: ${conditionLabel}`, '');
  lines.push('Please review the photos and item specifics carefully before ordering, and message us with any questions — we are happy to help.');
  lines.push('');
  lines.push('{storePolicies}');
  return lines.join('\n').trim();
}

/* ------------------------------ draft CRUD ------------------------------- */

function parseJsonSafe(s, fallback) {
  try { const v = JSON.parse(s); return v == null ? fallback : v; } catch (e) { return fallback; }
}
function listingRowOut(r) {
  if (!r) return null;
  return {
    id: r.id,
    sourceType: r.source_type,
    sourceRef: r.source_ref,
    sku: r.sku,
    title: r.title,
    categoryId: r.category_id,
    categoryName: r.category_name,
    condition: r.condition,
    conditionLabel: CONDITION_LABELS[r.condition] || r.condition,
    priceCents: r.price_cents,
    quantity: r.quantity,
    description: r.description || '',
    aspects: parseJsonSafe(r.aspects_json, {}),
    images: parseJsonSafe(r.images_json, []),
    fulfillmentPolicyId: r.fulfillment_policy_id,
    paymentPolicyId: r.payment_policy_id,
    returnPolicyId: r.return_policy_id,
    status: r.status,
    previewConfirmedAt: r.preview_confirmed_at,
    previewFresh: Boolean(r.preview_confirmed_at) && r.preview_confirmed_at >= r.updated_at,
    offerId: r.offer_id,
    listingId: r.listing_id,
    listingUrl: r.listing_url,
    lastError: r.last_error,
    lastSyncedAt: r.last_synced_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function cleanAspects(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [k, v] of Object.entries(input)) {
    const key = String(k).slice(0, 80).trim();
    if (!key) continue;
    const vals = (Array.isArray(v) ? v : [v]).map((x) => String(x == null ? '' : x).trim().slice(0, 200)).filter(Boolean).slice(0, 20);
    if (vals.length) out[key] = vals;
  }
  return out;
}
function cleanImages(input) {
  const out = [];
  if (!Array.isArray(input)) return out;
  for (const im of input.slice(0, 24)) {
    if (!im || typeof im !== 'object') continue;
    if (im.type === 'file' && im.name) {
      out.push({ type: 'file', name: String(im.name).slice(0, 120), url: im.url ? String(im.url).slice(0, 500) : null });
    } else if (im.url && /^https?:\/\//i.test(String(im.url))) {
      out.push({ type: 'url', url: String(im.url).slice(0, 1000) });
    }
  }
  return out;
}

/** Validate/normalize a draft patch over `base` (a row-out object). */
function cleanListingInput(input, base) {
  const b = base || {};
  const o = input || {};
  const out = {
    title: b.title || '',
    categoryId: b.categoryId || null,
    categoryName: b.categoryName || null,
    condition: b.condition || 'NEW',
    priceCents: b.priceCents != null ? b.priceCents : null,
    quantity: b.quantity || 1,
    description: b.description || '',
    aspects: b.aspects || {},
    images: b.images || [],
    fulfillmentPolicyId: b.fulfillmentPolicyId || null,
    paymentPolicyId: b.paymentPolicyId || null,
    returnPolicyId: b.returnPolicyId || null,
    sourceType: b.sourceType || 'manual',
    sourceRef: b.sourceRef || null,
  };
  if (o.title != null) {
    const t = String(o.title).replace(/\s+/g, ' ').trim();
    if (t.length > 140) return { error: 'Title must be 140 characters or fewer (eBay limit). Use the SEO title generator to shorten it.' };
    out.title = t;
  }
  if (o.categoryId != null) out.categoryId = String(o.categoryId).trim() ? String(o.categoryId).trim().slice(0, 20) : null;
  if (o.categoryName != null) out.categoryName = String(o.categoryName).trim().slice(0, 200) || null;
  if (o.condition != null) {
    if (!CONDITIONS.includes(String(o.condition))) return { error: 'Unknown condition.' };
    out.condition = String(o.condition);
  }
  if (o.priceCents !== undefined) {
    if (o.priceCents == null || o.priceCents === '') out.priceCents = null;
    else {
      const n = Math.round(Number(o.priceCents));
      if (!Number.isFinite(n) || n < 0) return { error: 'Price must be a number, 0 or more.' };
      out.priceCents = n;
    }
  }
  if (o.quantity != null) {
    const n = Math.round(Number(o.quantity));
    if (!Number.isFinite(n) || n < 1 || n > 10000) return { error: 'Quantity must be between 1 and 10000.' };
    out.quantity = n;
  }
  if (o.description != null) out.description = String(o.description).slice(0, 50000);
  if (o.aspects != null) out.aspects = cleanAspects(o.aspects);
  if (o.images != null) out.images = cleanImages(o.images);
  if (o.fulfillmentPolicyId !== undefined) out.fulfillmentPolicyId = o.fulfillmentPolicyId ? String(o.fulfillmentPolicyId).slice(0, 80) : null;
  if (o.paymentPolicyId !== undefined) out.paymentPolicyId = o.paymentPolicyId ? String(o.paymentPolicyId).slice(0, 80) : null;
  if (o.returnPolicyId !== undefined) out.returnPolicyId = o.returnPolicyId ? String(o.returnPolicyId).slice(0, 80) : null;
  if (o.sourceType != null && ['manual', 'research', 'arbitrage', 'import', 'relist'].includes(String(o.sourceType))) out.sourceType = String(o.sourceType);
  if (o.sourceRef !== undefined) out.sourceRef = o.sourceRef ? String(o.sourceRef).slice(0, 120) : null;
  return { value: out };
}

function listListings(db, userId) {
  return db.prepare('SELECT * FROM ebay_listings WHERE owner_id = ? ORDER BY id DESC').all(userId).map(listingRowOut);
}
function getListing(db, userId, id) {
  const r = db.prepare('SELECT * FROM ebay_listings WHERE id = ? AND owner_id = ?').get(id, userId);
  return r ? listingRowOut(r) : null;
}
function getListingRow(db, userId, id) {
  return db.prepare('SELECT * FROM ebay_listings WHERE id = ? AND owner_id = ?').get(id, userId) || null;
}
function makeSku(db, userId) {
  let sku = `LZ${userId}-${Date.now().toString(36).toUpperCase()}`;
  let n = 1;
  while (db.prepare('SELECT id FROM ebay_listings WHERE owner_id = ? AND sku = ?').get(userId, sku)) {
    n += 1;
    sku = `LZ${userId}-${Date.now().toString(36).toUpperCase()}-${n}`;
  }
  return sku;
}
function createListing(db, userId, value, sku) {
  const info = db.prepare(`INSERT INTO ebay_listings
    (owner_id, source_type, source_ref, sku, title, category_id, category_name, condition,
     price_cents, quantity, description, aspects_json, images_json,
     fulfillment_policy_id, payment_policy_id, return_policy_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(userId, value.sourceType, value.sourceRef, sku, value.title, value.categoryId, value.categoryName,
      value.condition, value.priceCents, value.quantity, value.description,
      JSON.stringify(value.aspects || {}), JSON.stringify(value.images || []),
      value.fulfillmentPolicyId, value.paymentPolicyId, value.returnPolicyId);
  return getListing(db, userId, Number(info.lastInsertRowid));
}
function updateListing(db, userId, id, value) {
  /* updated_at is a millisecond ISO timestamp (not SQLite's
   * second-resolution datetime('now')) so the preview-freshness check
   * — preview_confirmed_at >= updated_at — can tell "edited after the
   * preview was confirmed" apart even within the same second. */
  db.prepare(`UPDATE ebay_listings SET title = ?, category_id = ?, category_name = ?, condition = ?,
    price_cents = ?, quantity = ?, description = ?, aspects_json = ?, images_json = ?,
    fulfillment_policy_id = ?, payment_policy_id = ?, return_policy_id = ?,
    updated_at = ? WHERE id = ? AND owner_id = ?`)
    .run(value.title, value.categoryId, value.categoryName, value.condition, value.priceCents,
      value.quantity, value.description, JSON.stringify(value.aspects || {}), JSON.stringify(value.images || []),
      value.fulfillmentPolicyId, value.paymentPolicyId, value.returnPolicyId,
      new Date().toISOString(), id, userId);
  return getListing(db, userId, id);
}
function deleteListing(db, userId, id) {
  const info = db.prepare("DELETE FROM ebay_listings WHERE id = ? AND owner_id = ? AND status IN ('draft','error')").run(id, userId);
  return Number(info.changes) > 0;
}
function usageStats(db) {
  const one = (sql) => { const r = db.prepare(sql).get(); return r ? Number(r.n) || 0 : 0; };
  return {
    drafts: one("SELECT COUNT(*) AS n FROM ebay_listings WHERE status IN ('draft','error')"),
    live: one("SELECT COUNT(*) AS n FROM ebay_listings WHERE status = 'live'"),
    total: one('SELECT COUNT(*) AS n FROM ebay_listings'),
  };
}

/* ------------------------------- publishing ------------------------------ */

async function createImageFromUrl(cfg, userToken, sku, imageUrl) {
  const data = await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}/create_image_from_url`, {
    method: 'POST', token: userToken, json: { imageUrl: String(imageUrl) },
  });
  const hosted = data && (data.imageUrl || data.image_url);
  if (!hosted) throw new Error('eBay media upload did not return a hosted image URL.');
  return String(hosted);
}
async function createImageFromFile(cfg, userToken, sku, buffer, filename, contentType) {
  const form = new FormData();
  form.append('image', new Blob([buffer], { type: contentType || 'image/jpeg' }), filename || 'image.jpg');
  let r;
  try {
    r = await fetch(`${apiBase(cfg)}/sell/inventory/v1/inventory_item/${encodeURIComponent(sku)}/create_image_from_file`, {
      method: 'POST', headers: { Authorization: `Bearer ${userToken}`, Accept: 'application/json' }, body: form,
    });
  } catch (e) {
    throw new Error(`Network error uploading an image to eBay: ${e.message || e}`);
  }
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* handled below */ }
  if (!r.ok) {
    const errs = (data && data.errors) || [];
    const msg = (errs[0] && (errs[0].longMessage || errs[0].message)) || `HTTP ${r.status}`;
    throw new Error(`eBay image upload failed: ${msg}`);
  }
  const hosted = data && (data.imageUrl || data.image_url);
  if (!hosted) throw new Error('eBay media upload did not return a hosted image URL.');
  return String(hosted);
}

/**
 * The publish pipeline. Gating happens in server.js BEFORE this runs;
 * this function performs: media uploads → inventory item → offer →
 * publish, and returns the identifiers eBay issued. `readImageFile`
 * resolves a stored upload name to a Buffer (server injects it).
 */
async function publishListing({ cfg, conn, persist, draft, readImageFile }) {
  const token = await getValidUserToken(cfg, conn, persist);
  const warnings = [];
  const hostedUrls = [];
  for (const im of draft.images || []) {
    if (im.type === 'file') {
      const file = typeof readImageFile === 'function' ? await readImageFile(im.name) : null;
      if (!file) throw new Error(`Uploaded image "${im.name}" could not be read back for publishing.`);
      hostedUrls.push(await createImageFromFile(cfg, token, draft.sku, file.buffer, file.filename || im.name, file.contentType));
    } else if (im.url) {
      try {
        hostedUrls.push(await createImageFromUrl(cfg, token, draft.sku, im.url));
      } catch (e) {
        warnings.push(`Image ${im.url} could not be re-hosted on eBay (${e.message}); the original URL was used instead.`);
        hostedUrls.push(im.url);
      }
    }
  }
  const aspects = {};
  for (const [k, v] of Object.entries(draft.aspects || {})) {
    const vals = (Array.isArray(v) ? v : [v]).filter(Boolean).map(String);
    if (vals.length) aspects[k] = vals;
  }
  await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/inventory_item/${encodeURIComponent(draft.sku)}`, {
    method: 'PUT', token,
    json: {
      availability: { shipToLocationAvailability: { quantity: draft.quantity || 1 } },
      condition: draft.condition || 'NEW',
      product: {
        title: draft.title,
        description: draft.description || draft.title,
        aspects,
        imageUrls: hostedUrls,
      },
    },
  });
  const offerBody = {
    sku: draft.sku,
    marketplaceId: 'EBAY_US',
    format: 'FIXED_PRICE',
    availableQuantity: draft.quantity || 1,
    categoryId: String(draft.categoryId),
    listingDescription: draft.description || draft.title,
    listingPolicies: {
      fulfillmentPolicyId: String(draft.fulfillmentPolicyId),
      paymentPolicyId: String(draft.paymentPolicyId),
      returnPolicyId: String(draft.returnPolicyId),
    },
    pricingSummary: { price: { currency: 'USD', value: (draft.priceCents / 100).toFixed(2) } },
  };
  let offerId = draft.offerId || null;
  if (offerId) {
    await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/offer/${encodeURIComponent(offerId)}`, { method: 'PUT', token, json: offerBody });
  } else {
    const created = await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/offer`, { method: 'POST', token, json: offerBody });
    offerId = created && created.offerId ? String(created.offerId) : null;
    if (!offerId) throw new Error('eBay did not return an offer ID.');
  }
  const published = await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/offer/${encodeURIComponent(offerId)}/publish`, { method: 'POST', token, json: {} });
  const listingId = published && published.listingId ? String(published.listingId) : null;
  if (!listingId) throw new Error('eBay publish did not return a listing ID.');
  return {
    offerId,
    listingId,
    listingUrl: `https://www.ebay.com/itm/${listingId}`,
    hostedImageUrls: hostedUrls,
    warnings,
  };
}

/* ============================ eBay Pro suite =============================
 * Research Pro (ZIK-style) + Selling Pro (AutoDS-style) on top of the
 * pieces above. Every figure here comes from a real eBay response or a
 * stored snapshot of one; sold data keeps the source label it arrived
 * with. The repricer runs ONLY when explicitly invoked (a "Run now"
 * button) — there is no background job, and the UI says so. */

/* ------------------------- research aggregation -------------------------- */

function medianOf(nums) {
  const a = (nums || []).filter((n) => n != null && Number.isFinite(n)).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2);
}

/** ZIK-style aggregates over a Browse result set: how many active
 * listings, the price spread, and the sellers moving the most units
 * (from the sold quantities Browse reports on each listing, when it
 * reports them — `soldKnown` says whether the ranking rests on real
 * sold counts or just listing counts). */
function aggregateResearch(items, total) {
  const list = Array.isArray(items) ? items : [];
  const prices = list.map((i) => i.priceCents).filter((n) => n != null);
  const bySeller = new Map();
  for (const it of list) {
    if (!it.seller) continue;
    const cur = bySeller.get(it.seller) || { username: it.seller, soldTotal: 0, listings: 0, soldKnown: false };
    cur.listings += 1;
    if (it.soldQuantity != null) { cur.soldTotal += it.soldQuantity; cur.soldKnown = true; }
    bySeller.set(it.seller, cur);
  }
  const topSellers = [...bySeller.values()]
    .sort((a, b) => (b.soldTotal - a.soldTotal) || (b.listings - a.listings))
    .slice(0, 10);
  return {
    activeCount: total != null ? Number(total) : list.length,
    sampledListings: list.length,
    medianActiveCents: medianOf(prices),
    priceMinCents: prices.length ? Math.min(...prices) : null,
    priceMaxCents: prices.length ? Math.max(...prices) : null,
    topSellers,
  };
}

/** Sell-through estimate: sold listings ÷ (sold + active) — an
 * estimate by construction, labelled as such wherever it is shown. */
function sellThroughEstimate(soldCount, activeCount) {
  const s = Number(soldCount) || 0;
  const a = Number(activeCount) || 0;
  if (s + a <= 0) return null;
  return Math.round((s / (s + a)) * 1000) / 10;
}

/* --------------------------- research snapshots -------------------------- */

function snapshotRowOut(r) {
  if (!r) return null;
  return {
    id: r.id,
    keyword: r.keyword,
    activeCount: r.active_count,
    medianActiveCents: r.median_active_cents,
    priceMinCents: r.price_min_cents,
    priceMaxCents: r.price_max_cents,
    soldMedianCents: r.sold_median_cents,
    soldAvgCents: r.sold_avg_cents,
    soldCount: r.sold_count,
    soldSource: r.sold_source,
    sellThroughPct: r.sell_through_pct,
    topSellers: parseJsonSafe(r.top_sellers_json, []),
    capturedAt: r.created_at,
  };
}
function saveSnapshot(db, userId, snap) {
  const info = db.prepare(`INSERT INTO ebay_research_snapshots
    (owner_id, keyword, active_count, median_active_cents, price_min_cents, price_max_cents,
     sold_median_cents, sold_avg_cents, sold_count, sold_source, sell_through_pct, top_sellers_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(userId, String(snap.keyword || '').slice(0, 200), snap.activeCount, snap.medianActiveCents,
      snap.priceMinCents, snap.priceMaxCents, snap.soldMedianCents, snap.soldAvgCents,
      snap.soldCount, snap.soldSource || null, snap.sellThroughPct,
      JSON.stringify((snap.topSellers || []).slice(0, 10)));
  const row = db.prepare('SELECT * FROM ebay_research_snapshots WHERE id = ?').get(Number(info.lastInsertRowid));
  return snapshotRowOut(row);
}
function listSnapshots(db, userId, keyword) {
  return db.prepare('SELECT * FROM ebay_research_snapshots WHERE owner_id = ? AND keyword = ? ORDER BY id ASC')
    .all(userId, String(keyword || '')).map(snapshotRowOut);
}
function countSnapshots(db) {
  const r = db.prepare('SELECT COUNT(*) AS n FROM ebay_research_snapshots').get();
  return r ? Number(r.n) || 0 : 0;
}

/* ----------------------------- category tree ----------------------------- */

function parseCategoryTree(json, maxDepth = 2) {
  const root = json && json.categoryTreeRoot;
  if (!root) return [];
  const walk = (node, depth) => {
    const cat = node.category || {};
    const out = {
      categoryId: cat.categoryId != null ? String(cat.categoryId) : null,
      name: cat.categoryName || '',
      children: depth < maxDepth ? (node.childCategoryTreeNodes || []).map((n) => walk(n, depth + 1)) : [],
    };
    return out;
  };
  return (root.childCategoryTreeNodes || []).map((n) => walk(n, 1));
}
async function categoryTree(cfg) {
  const token = await getAppToken(cfg);
  const data = await ebayFetch(`${apiBase(cfg)}/commerce/taxonomy/v1/category_tree/0`, { token });
  return parseCategoryTree(data);
}

/* ----------------------------- SEO analyzer ------------------------------ */

const TITLE_FILLERS = new Set(['new', 'hot', 'sale', 'best', 'top', 'free', 'cheap', 'wow', 'sale!', 'oem']);
const MOTOR_MAKES = ['honda', 'toyota', 'ford', 'chevrolet', 'chevy', 'bmw', 'jeep', 'nissan', 'hyundai', 'kia', 'dodge', 'ram', 'gmc', 'audi', 'volkswagen', 'vw', 'mercedes', 'subaru', 'mazda', 'lexus', 'acura', 'cadillac', 'chrysler', 'mitsubishi', 'volvo', 'porsche', 'tesla'];

/**
 * Title/SEO analyzer. Deterministic scoring, 0–100 across five bands:
 * length use, keyword placement, ALL-CAPS discipline, stuffing /
 * duplicates, and Motors fitment signals (year, part-number-like
 * tokens, vehicle makes). The suggestion is the existing buildSeoTitle
 * output — de-duplicated and caps-normalized.
 */
function analyzeTitle(title, { keyword } = {}) {
  const raw = String(title || '').replace(/\s+/g, ' ').trim();
  const words = raw ? raw.split(' ') : [];
  const lower = words.map((w) => w.toLowerCase().replace(/^[^\w]+|[^\w%+.-]+$/g, ''));
  const breakdown = [];
  const issues = [];

  // Length use of the 140 characters eBay allows.
  const lenScore = Math.round(25 * Math.min(raw.length, 140) / 140);
  breakdown.push({ key: 'length', label: 'Length use', score: lenScore, max: 25, note: `${raw.length}/140 characters used.` });
  if (raw.length < 60) issues.push('The title is short — eBay allows 140 characters, and unused space is wasted search terms.');
  if (raw.length >= 140) issues.push('The title is at the 140-character limit — check nothing important was cut off.');

  // Keyword placement.
  const kwWords = String(keyword || '').toLowerCase().split(/\s+/).filter(Boolean);
  let kwScore;
  if (kwWords.length) {
    const present = kwWords.filter((w) => lower.includes(w));
    if (!present.length) {
      kwScore = 0;
      issues.push(`None of the target keyword words ("${keyword}") appear in the title.`);
    } else {
      const firstIdx = Math.min(...present.map((w) => lower.indexOf(w)));
      if (firstIdx <= 2) kwScore = 20;
      else if (firstIdx < words.length / 2) kwScore = 13;
      else { kwScore = 6; issues.push('The target keyword appears late in the title — eBay weighs the opening words most.'); }
      if (present.length < kwWords.length) issues.push('Only part of the target keyword phrase appears in the title.');
    }
    breakdown.push({ key: 'keyword', label: 'Keyword placement', score: kwScore, max: 20, note: kwScore >= 13 ? 'Target keyword sits near the front.' : 'Target keyword placement is weak.' });
  } else {
    const first = lower[0] || '';
    kwScore = first && !TITLE_FILLERS.has(first) ? 14 : 6;
    if (!first || TITLE_FILLERS.has(first)) issues.push('The title opens with a filler word — lead with the product keyword instead.');
    breakdown.push({ key: 'keyword', label: 'Keyword placement', score: kwScore, max: 20, note: 'No target keyword supplied — scored on the opening words only.' });
  }

  // ALL-CAPS discipline (acronyms and part codes are fine).
  const capsWords = words.filter((w) => /^[A-Z]{3,}$/.test(w) && !ACRONYMS.has(w) && !/^\d+$/.test(w));
  const capsScore = Math.max(0, 15 - capsWords.length * 3);
  breakdown.push({ key: 'caps', label: 'ALL-CAPS discipline', score: capsScore, max: 15, note: capsWords.length ? `Shouting words: ${capsWords.slice(0, 5).join(', ')}.` : 'No ALL-CAPS shouting.' });
  if (capsWords.length >= 3) issues.push('Several ALL-CAPS words read as spam and can suppress the listing — keep caps for acronyms and part codes only.');

  // Stuffing / duplicate words.
  const counts = new Map();
  for (const w of lower) { if (w.length >= 3) counts.set(w, (counts.get(w) || 0) + 1); }
  let stuffPenalty = 0;
  const stuffed = [];
  for (const [w, n] of counts) {
    if (n >= 3) { stuffPenalty += 5; stuffed.push(`${w} ×${n}`); }
    else if (n === 2) { stuffPenalty += 2; }
  }
  const stuffScore = Math.max(0, 15 - stuffPenalty);
  breakdown.push({ key: 'stuffing', label: 'No keyword stuffing', score: stuffScore, max: 15, note: stuffed.length ? `Repeated words: ${stuffed.join(', ')}.` : 'No word is repeated more than twice.' });
  if (stuffed.length) issues.push(`Keyword stuffing detected (${stuffed.join(', ')}) — repeated words do not help ranking and waste characters.`);

  // Motors fitment / part-number signals.
  const signals = [];
  if (/(19|20)\d{2}(\s*[-–]\s*(19|20)?\d{2})?/.test(raw)) signals.push('year');
  if (words.some((w) => /^(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9][A-Za-z0-9-]{3,}$/.test(w) || /^\d{3,5}$/.test(w))) signals.push('part number / size code');
  if (lower.some((w) => MOTOR_MAKES.includes(w))) signals.push('vehicle make');
  const fitScore = Math.min(15, signals.length * 5);
  breakdown.push({ key: 'fitment', label: 'Fitment signals (Motors)', score: fitScore, max: 15, note: signals.length ? `Found: ${signals.join(', ')}.` : 'No year, part-number or make signal found.' });
  if (!signals.length) issues.push('No fitment or part-number signal — Motors buyers search by year, make/model and part numbers, so add them when they apply.');

  // Structure.
  let structScore = 0;
  if (words.length >= 5) structScore += 5;
  if (!/[!*]{2,}/.test(raw) && !/^\W/.test(raw)) structScore += 5;
  else issues.push('Excessive punctuation (!!, ***) looks spammy to buyers and to eBay search.');
  breakdown.push({ key: 'structure', label: 'Structure', score: structScore, max: 10, note: words.length >= 5 ? 'Enough words to describe the part.' : 'Very few words — describe the part more fully.' });

  const score = Math.max(0, Math.min(100, breakdown.reduce((a, b) => a + b.score, 0)));
  const suggestion = buildSeoTitle({ keyword: keyword || '', title: raw });
  return { title: raw, length: raw.length, score, breakdown, issues, suggestion: suggestion !== raw ? suggestion : null };
}

function saveAnalysis(db, userId, a) {
  const info = db.prepare(`INSERT INTO ebay_title_analyses (owner_id, title, keyword, score, breakdown_json, issues_json, suggestion)
    VALUES (?,?,?,?,?,?,?)`)
    .run(userId, a.title, a.keyword || null, a.score, JSON.stringify(a.breakdown || []), JSON.stringify(a.issues || []), a.suggestion || null);
  return Number(info.lastInsertRowid);
}
function listAnalyses(db, userId, limit = 20) {
  return db.prepare('SELECT * FROM ebay_title_analyses WHERE owner_id = ? ORDER BY id DESC LIMIT ?')
    .all(userId, Math.min(100, Math.max(1, limit)))
    .map((r) => ({
      id: r.id, title: r.title, keyword: r.keyword, score: r.score,
      breakdown: parseJsonSafe(r.breakdown_json, []), issues: parseJsonSafe(r.issues_json, []),
      suggestion: r.suggestion, createdAt: r.created_at,
    }));
}

/* ------------------------------- CSV import ------------------------------ */

/** Minimal RFC-4180 CSV parser: quotes, escaped quotes, commas and
 * newlines inside quoted cells, CRLF. Returns rows of string cells. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; }
        else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell); cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      rows.push(row); row = [];
    } else cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

const CSV_KNOWN = new Set(['title', 'price', 'quantity', 'image_url', 'imageurl', 'image', 'category_id', 'categoryid', 'category', 'category_name', 'condition', 'description', 'specifics']);
function dollarsToCentsCsv(v) {
  const n = Number(String(v || '').replace(/[$,]/g, '').trim());
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * 100);
}
/**
 * Turn CSV text into validated draft values. Header row required.
 * Recognized columns: title, price (dollars), quantity, image_url,
 * category_id, category_name, condition, description, specifics (a
 * JSON object). Any OTHER column becomes an item specific of that
 * name. Every bad row is reported with its 1-based CSV row number —
 * nothing is silently dropped or invented.
 */
function csvToDrafts(text, defaults = {}) {
  const rows = parseCsv(text).filter((r) => r.some((c) => String(c).trim() !== ''));
  if (!rows.length) return { drafts: [], errors: [{ row: 1, message: 'The CSV is empty.' }] };
  const header = rows[0].map((h) => String(h).trim().toLowerCase().replace(/\s+/g, '_'));
  if (!header.includes('title')) return { drafts: [], errors: [{ row: 1, message: 'The CSV needs a "title" column.' }] };
  const drafts = [];
  const errors = [];
  rows.slice(1).forEach((cells, idx) => {
    const rowNo = idx + 2;
    const obj = {};
    header.forEach((h, i) => { obj[h] = String(cells[i] == null ? '' : cells[i]).trim(); });
    if (!obj.title) { errors.push({ row: rowNo, message: 'Missing title.' }); return; }
    const aspects = {};
    if (obj.specifics) {
      try {
        const parsed = JSON.parse(obj.specifics);
        if (parsed && typeof parsed === 'object') for (const [k, v] of Object.entries(parsed)) aspects[k] = Array.isArray(v) ? v : [v];
      } catch (e) { errors.push({ row: rowNo, message: 'The specifics column is not valid JSON.' }); return; }
    }
    for (const h of header) {
      if (CSV_KNOWN.has(h) || h === 'specifics') continue;
      if (obj[h]) aspects[rows[0][header.indexOf(h)]] = [obj[h]];
    }
    const input = {
      sourceType: 'import',
      title: obj.title,
      priceCents: obj.price ? dollarsToCentsCsv(obj.price) : null,
      quantity: obj.quantity ? Math.round(Number(obj.quantity)) : undefined,
      categoryId: obj.category_id || null,
      categoryName: obj.category_name || null,
      condition: obj.condition ? obj.condition.toUpperCase().replace(/[\s-]+/g, '_') : undefined,
      description: obj.description || '',
      aspects,
      images: obj.image_url && /^https?:\/\//i.test(obj.image_url) ? [{ type: 'url', url: obj.image_url }] : [],
    };
    if (obj.price && input.priceCents == null) { errors.push({ row: rowNo, message: `Price "${obj.price}" is not a number.` }); return; }
    if (obj.quantity && !Number.isFinite(input.quantity)) { errors.push({ row: rowNo, message: `Quantity "${obj.quantity}" is not a number.` }); return; }
    const cleaned = cleanListingInput(input, { condition: defaults.condition || 'NEW', quantity: defaults.quantity || 1 });
    if (cleaned.error) { errors.push({ row: rowNo, message: cleaned.error }); return; }
    drafts.push(cleaned.value);
  });
  return { drafts, errors };
}

/** Read an offer back and map its status onto the draft's status. */
async function syncListing({ cfg, conn, persist, draft }) {
  if (!draft.offerId) return { status: draft.status, listingId: draft.listingId, listingUrl: draft.listingUrl };
  const token = await getValidUserToken(cfg, conn, persist);
  const data = await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/offer/${encodeURIComponent(draft.offerId)}`, { token });
  const ebayStatus = data && data.status;
  const listingId = (data && data.listing && data.listing.listingId) || draft.listingId;
  const status = ebayStatus === 'PUBLISHED' ? 'live' : ebayStatus === 'ENDED' ? 'ended' : draft.status;
  return {
    status,
    listingId: listingId ? String(listingId) : null,
    listingUrl: listingId ? `https://www.ebay.com/itm/${listingId}` : draft.listingUrl,
    ebayStatus: ebayStatus || null,
  };
}

/* ------------------------------ store sync ------------------------------- */

function parseOffers(json) {
  return ((json && json.offers) || []).map((o) => ({
    offerId: o.offerId != null ? String(o.offerId) : null,
    sku: o.sku || null,
    status: o.status || null,
    marketplaceId: o.marketplaceId || null,
    priceCents: o.pricingSummary && o.pricingSummary.price && o.pricingSummary.price.value != null
      ? Math.round(Number(o.pricingSummary.price.value) * 100) : null,
    currency: (o.pricingSummary && o.pricingSummary.price && o.pricingSummary.price.currency) || 'USD',
    quantity: o.availableQuantity != null ? Number(o.availableQuantity) : null,
    listingId: o.listing && o.listing.listingId ? String(o.listing.listingId) : null,
  })).filter((o) => o.offerId);
}
async function fetchAllOffers(cfg, token, marketplaceId = 'EBAY_US') {
  const out = [];
  const limit = 100;
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ marketplace_id: marketplaceId, limit: String(limit), offset: String(offset) });
    const data = await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/offer?${params}`, { token });
    const offers = parseOffers(data);
    out.push(...offers);
    const total = data && data.total != null ? Number(data.total) : null;
    if (!offers.length || offers.length < limit || (total != null && out.length >= total)) break;
    offset += offers.length;
  }
  return out;
}
function parseInventoryItems(json) {
  const map = {};
  for (const it of (json && json.inventoryItems) || []) {
    if (!it.sku) continue;
    map[it.sku] = {
      title: (it.product && it.product.title) || '',
      imageUrl: (it.product && it.product.imageUrls && it.product.imageUrls[0]) || null,
    };
  }
  return map;
}
async function fetchInventoryItemMap(cfg, token) {
  const map = {};
  const limit = 100;
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    const data = await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/inventory_item?${params}`, { token });
    Object.assign(map, parseInventoryItems(data));
    const items = (data && data.inventoryItems) || [];
    const total = data && data.total != null ? Number(data.total) : null;
    if (!items.length || items.length < limit || (total != null && offset + items.length >= total)) break;
    offset += items.length;
  }
  return map;
}
/** Upsert the synced offers (joined with inventory titles/images) and
 * stamp the sync in app_settings. Returns live/ended/total counts. */
function syncStoreOffers(db, offers, itemMap = {}) {
  const up = db.prepare(`INSERT INTO ebay_store_offers
    (offer_id, sku, title, image_url, price_cents, currency, quantity, status, listing_id, listing_url, marketplace_id, synced_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?, datetime('now'))
    ON CONFLICT(offer_id) DO UPDATE SET sku = excluded.sku, title = excluded.title, image_url = excluded.image_url,
      price_cents = excluded.price_cents, currency = excluded.currency, quantity = excluded.quantity,
      status = excluded.status, listing_id = excluded.listing_id, listing_url = excluded.listing_url,
      marketplace_id = excluded.marketplace_id, synced_at = datetime('now')`);
  for (const o of offers) {
    const inv = itemMap[o.sku] || {};
    up.run(o.offerId, o.sku, inv.title || null, inv.imageUrl || null, o.priceCents, o.currency || 'USD',
      o.quantity, o.status, o.listingId, o.listingId ? `https://www.ebay.com/itm/${o.listingId}` : null, o.marketplaceId);
  }
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('ebay_store_sync', ?)")
    .run(JSON.stringify({ at: new Date().toISOString(), offers: offers.length }));
  return {
    total: offers.length,
    live: offers.filter((o) => o.status === 'PUBLISHED').length,
    ended: offers.filter((o) => o.status === 'ENDED').length,
  };
}
function storeOfferRowOut(r) {
  if (!r) return null;
  return {
    offerId: r.offer_id, sku: r.sku, title: r.title || '', imageUrl: r.image_url,
    priceCents: r.price_cents, currency: r.currency, quantity: r.quantity,
    status: r.status, listingId: r.listing_id, listingUrl: r.listing_url,
    marketplaceId: r.marketplace_id, syncedAt: r.synced_at,
  };
}
function listStoreOffers(db) {
  return db.prepare("SELECT * FROM ebay_store_offers ORDER BY (status = 'PUBLISHED') DESC, offer_id ASC").all().map(storeOfferRowOut);
}
function getStoreOffer(db, offerId) {
  const r = db.prepare('SELECT * FROM ebay_store_offers WHERE offer_id = ?').get(String(offerId));
  return r ? storeOfferRowOut(r) : null;
}
function lastStoreSync(db) {
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key='ebay_store_sync'").get();
    return row ? JSON.parse(row.value) : null;
  } catch (e) { return null; }
}

/* --------------------------------- orders -------------------------------- */

function maskBuyer(username) {
  if (!username) return null;
  const s = String(username);
  return s.length <= 2 ? `${s.charAt(0)}***` : `${s.slice(0, 2)}***`;
}
function parseOrders(json) {
  return ((json && json.orders) || []).map((o) => ({
    orderId: o.orderId != null ? String(o.orderId) : null,
    createdAt: o.creationDate || null,
    buyerMasked: maskBuyer(o.buyer && o.buyer.username),
    totalCents: o.pricingSummary && o.pricingSummary.total && o.pricingSummary.total.value != null
      ? Math.round(Number(o.pricingSummary.total.value) * 100) : null,
    currency: (o.pricingSummary && o.pricingSummary.total && o.pricingSummary.total.currency) || 'USD',
    fulfillmentStatus: o.orderFulfillmentStatus || null,
    paymentStatus: o.orderPaymentStatus || null,
    items: (o.lineItems || []).map((li) => ({
      lineItemId: li.lineItemId != null ? String(li.lineItemId) : null,
      title: li.title || '',
      quantity: li.quantity != null ? Number(li.quantity) : 1,
      totalCents: li.lineItemCost && li.lineItemCost.value != null ? Math.round(Number(li.lineItemCost.value) * 100) : null,
    })),
  })).filter((o) => o.orderId);
}
async function fetchOrders(cfg, token, { days = 30 } = {}) {
  const from = new Date(Date.now() - days * 86400000).toISOString();
  const to = new Date().toISOString();
  const out = [];
  const limit = 50;
  let offset = 0;
  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({ filter: `creationdate:[${from}..${to}]`, limit: String(limit), offset: String(offset) });
    const data = await ebayFetch(`${apiBase(cfg)}/sell/fulfillment/v1/order?${params}`, { token });
    const orders = parseOrders(data);
    out.push(...orders);
    const total = data && data.total != null ? Number(data.total) : null;
    if (!orders.length || orders.length < limit || (total != null && out.length >= total)) break;
    offset += orders.length;
  }
  return out;
}
async function fetchOrder(cfg, token, orderId) {
  const data = await ebayFetch(`${apiBase(cfg)}/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}`, { token });
  const parsed = parseOrders({ orders: [data] });
  return parsed[0] || null;
}
async function createShippingFulfillment(cfg, token, orderId, { lineItems, carrier, trackingNumber, shippedDate }) {
  const data = await ebayFetch(`${apiBase(cfg)}/sell/fulfillment/v1/order/${encodeURIComponent(orderId)}/shipping_fulfillment`, {
    method: 'POST', token,
    json: {
      lineItems: (lineItems || []).map((li) => ({ lineItemId: String(li.lineItemId), quantity: Number(li.quantity) || 1 })),
      shippedDate: shippedDate || new Date().toISOString(),
      shippingCarrierCode: String(carrier),
      trackingNumber: String(trackingNumber),
    },
  });
  return { fulfillmentId: data && data.fulfillmentId ? String(data.fulfillmentId) : null };
}
function upsertOrders(db, orders) {
  const up = db.prepare(`INSERT INTO ebay_orders
    (order_id, ebay_created_at, buyer_masked, total_cents, currency, fulfillment_status, payment_status, items_json, synced_at)
    VALUES (?,?,?,?,?,?,?,?, datetime('now'))
    ON CONFLICT(order_id) DO UPDATE SET ebay_created_at = excluded.ebay_created_at, buyer_masked = excluded.buyer_masked,
      total_cents = excluded.total_cents, currency = excluded.currency, fulfillment_status = excluded.fulfillment_status,
      payment_status = excluded.payment_status, items_json = excluded.items_json, synced_at = datetime('now')`);
  for (const o of orders) {
    up.run(o.orderId, o.createdAt, o.buyerMasked, o.totalCents, o.currency || 'USD',
      o.fulfillmentStatus, o.paymentStatus, JSON.stringify(o.items || []));
  }
  return orders.length;
}
function orderRowOut(r) {
  if (!r) return null;
  return {
    orderId: r.order_id, createdAt: r.ebay_created_at, buyerMasked: r.buyer_masked,
    totalCents: r.total_cents, currency: r.currency, fulfillmentStatus: r.fulfillment_status,
    paymentStatus: r.payment_status, items: parseJsonSafe(r.items_json, []), syncedAt: r.synced_at,
  };
}
function listOrders(db, { days = 30 } = {}) {
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare('SELECT * FROM ebay_orders WHERE ebay_created_at >= ? ORDER BY ebay_created_at DESC')
    .all(cutoff).map(orderRowOut);
}

/* -------------------------------- repricer ------------------------------- */

function cleanRepriceRule(input, base) {
  const b = base || {};
  const o = input || {};
  const out = {
    scope: b.scope || 'store',
    listingId: b.listingId != null ? b.listingId : null,
    floorCents: b.floorCents != null ? b.floorCents : 0,
    undercutType: b.undercutType || 'pct',
    undercutValue: b.undercutValue != null ? b.undercutValue : 1,
    enabled: b.enabled != null ? b.enabled : true,
  };
  if (o.scope != null) {
    if (!['store', 'listing'].includes(String(o.scope))) return { error: 'Rule scope must be "store" or "listing".' };
    out.scope = String(o.scope);
  }
  if (o.listingId !== undefined) out.listingId = o.listingId != null && o.listingId !== '' ? Math.round(Number(o.listingId)) || null : null;
  if (out.scope === 'listing' && !out.listingId) return { error: 'A per-listing rule needs a listing.' };
  if (o.floorCents != null) {
    const n = Math.round(Number(o.floorCents));
    if (!Number.isFinite(n) || n < 0) return { error: 'Floor price must be 0 or more.' };
    out.floorCents = n;
  }
  if (o.undercutType != null) {
    if (!['pct', 'fixed'].includes(String(o.undercutType))) return { error: 'Undercut type must be "pct" or "fixed".' };
    out.undercutType = String(o.undercutType);
  }
  if (o.undercutValue != null) {
    const n = Number(o.undercutValue);
    if (!Number.isFinite(n) || n < 0) return { error: 'Undercut value must be 0 or more.' };
    out.undercutValue = out.undercutType === 'pct' ? Math.min(90, n) : Math.round(n);
  }
  if (o.enabled != null) out.enabled = Boolean(o.enabled);
  return { value: out };
}
function repriceRuleRowOut(r) {
  if (!r) return null;
  return {
    id: r.id, scope: r.scope, listingId: r.listing_id, floorCents: r.floor_cents,
    undercutType: r.undercut_type, undercutValue: r.undercut_value,
    enabled: Boolean(r.enabled), createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function listRepriceRules(db, userId) {
  return db.prepare('SELECT * FROM ebay_reprice_rules WHERE owner_id = ? ORDER BY id DESC').all(userId).map(repriceRuleRowOut);
}
function createRepriceRule(db, userId, value) {
  const info = db.prepare(`INSERT INTO ebay_reprice_rules (owner_id, scope, listing_id, floor_cents, undercut_type, undercut_value, enabled)
    VALUES (?,?,?,?,?,?,?)`)
    .run(userId, value.scope, value.listingId, value.floorCents, value.undercutType, value.undercutValue, value.enabled ? 1 : 0);
  const row = db.prepare('SELECT * FROM ebay_reprice_rules WHERE id = ?').get(Number(info.lastInsertRowid));
  return repriceRuleRowOut(row);
}
function updateRepriceRule(db, userId, id, value) {
  db.prepare(`UPDATE ebay_reprice_rules SET scope = ?, listing_id = ?, floor_cents = ?, undercut_type = ?,
    undercut_value = ?, enabled = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?`)
    .run(value.scope, value.listingId, value.floorCents, value.undercutType, value.undercutValue, value.enabled ? 1 : 0, id, userId);
  const row = db.prepare('SELECT * FROM ebay_reprice_rules WHERE id = ? AND owner_id = ?').get(id, userId);
  return row ? repriceRuleRowOut(row) : null;
}
function deleteRepriceRule(db, userId, id) {
  const info = db.prepare('DELETE FROM ebay_reprice_rules WHERE id = ? AND owner_id = ?').run(id, userId);
  return Number(info.changes) > 0;
}
function logReprice(db, userId, entry) {
  const info = db.prepare(`INSERT INTO ebay_reprice_log
    (owner_id, listing_id, sku, action, old_price_cents, new_price_cents, competitor_price_cents, competitor_count, message)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(userId, entry.listingId || null, entry.sku || null, entry.action || 'skipped',
      entry.oldPriceCents != null ? entry.oldPriceCents : null,
      entry.newPriceCents != null ? entry.newPriceCents : null,
      entry.competitorPriceCents != null ? entry.competitorPriceCents : null,
      entry.competitorCount != null ? entry.competitorCount : null,
      entry.message ? String(entry.message).slice(0, 500) : null);
  const row = db.prepare('SELECT * FROM ebay_reprice_log WHERE id = ?').get(Number(info.lastInsertRowid));
  return repriceLogRowOut(row);
}
function repriceLogRowOut(r) {
  if (!r) return null;
  return {
    id: r.id, ownerId: r.owner_id, listingId: r.listing_id, sku: r.sku, action: r.action,
    oldPriceCents: r.old_price_cents, newPriceCents: r.new_price_cents,
    competitorPriceCents: r.competitor_price_cents, competitorCount: r.competitor_count,
    message: r.message, createdAt: r.created_at,
  };
}
function listRepriceLog(db, userId, limit = 50) {
  const lim = Math.min(200, Math.max(1, limit));
  const rows = userId == null
    ? db.prepare('SELECT * FROM ebay_reprice_log ORDER BY id DESC LIMIT ?').all(lim)
    : db.prepare('SELECT * FROM ebay_reprice_log WHERE owner_id = ? ORDER BY id DESC LIMIT ?').all(userId, lim);
  return rows.map(repriceLogRowOut);
}

/**
 * Pure repricing decision. Competitor prices are ACTIVE listing prices
 * for the same keyword (the store's own listings already excluded).
 * The floor always wins; a listing that is already the cheapest (or
 * whose computed target is not below its current price) is skipped,
 * never raised.
 */
function computeReprice({ currentCents, competitorPrices, rule }) {
  const prices = (competitorPrices || []).filter((n) => n != null && Number.isFinite(n) && n > 0);
  if (!prices.length) return { action: 'skipped', reason: 'No competing active listings found for this keyword.', competitorPriceCents: null, competitorCount: 0 };
  const min = Math.min(...prices);
  const base = { competitorPriceCents: min, competitorCount: prices.length };
  if (currentCents != null && currentCents <= min) {
    return { action: 'skipped', reason: 'Already the cheapest (or tied) among competing listings.', ...base };
  }
  let target = rule.undercutType === 'fixed'
    ? min - Math.round(Number(rule.undercutValue) || 0)
    : Math.floor(min * (1 - (Number(rule.undercutValue) || 0) / 100));
  if (target < rule.floorCents) target = rule.floorCents;
  if (currentCents != null && target >= currentCents) {
    return { action: 'skipped', reason: 'The computed target is not below the current price (floor price reached).', ...base };
  }
  return { action: 'update', newCents: target, ...base };
}

async function updateOfferPrice(cfg, token, { sku, offerId, priceCents, quantity }) {
  const data = await ebayFetch(`${apiBase(cfg)}/sell/inventory/v1/bulk_update_price`, {
    method: 'POST', token,
    json: { requests: [{ sku: String(sku), offers: [{ offerId: String(offerId), availableQuantity: quantity || 1, price: { currency: 'USD', value: (priceCents / 100).toFixed(2) } }] }] },
  });
  const resp = data && Array.isArray(data.responses) ? data.responses[0] : null;
  const code = resp && resp.statusCode != null ? Number(resp.statusCode) : null;
  if (code != null && (code < 200 || code >= 300)) {
    const msg = resp.errors && resp.errors[0] && (resp.errors[0].longMessage || resp.errors[0].message);
    throw new Error(msg || `eBay price update returned status ${code}.`);
  }
  return data;
}

/**
 * One manual repricer run over the user's LIVE listings. For each:
 * pick the listing rule over the store rule, pull competing active
 * listings for the listing's title keywords (excluding the connected
 * store's own listings), decide, and — only on 'update' — push the
 * new price to eBay and record it locally. Every outcome is logged.
 */
async function runRepricer({ db, cfg, conn, persist, userId }) {
  const token = await getValidUserToken(cfg, conn, persist);
  const rules = listRepriceRules(db, userId).filter((r) => r.enabled);
  const listings = listListings(db, userId).filter((l) => l.status === 'live' && l.offerId);
  const results = [];
  for (const l of listings) {
    const rule = rules.find((r) => r.scope === 'listing' && r.listingId === l.id) || rules.find((r) => r.scope === 'store');
    if (!rule) {
      results.push(logReprice(db, userId, { listingId: l.id, sku: l.sku, action: 'skipped', oldPriceCents: l.priceCents, message: 'No repricing rule applies to this listing.' }));
      continue;
    }
    let items = [];
    try {
      const r = await browseSearch(cfg, l.title, { limit: 50 });
      items = r.items;
    } catch (e) {
      results.push(logReprice(db, userId, { listingId: l.id, sku: l.sku, action: 'error', oldPriceCents: l.priceCents, message: e.message || 'Competitor search failed.' }));
      continue;
    }
    const competitors = items.filter((it) => it.priceCents != null && (!conn.username || it.seller !== conn.username));
    const decision = computeReprice({ currentCents: l.priceCents, competitorPrices: competitors.map((i) => i.priceCents), rule });
    if (decision.action !== 'update') {
      results.push(logReprice(db, userId, {
        listingId: l.id, sku: l.sku, action: 'skipped', oldPriceCents: l.priceCents,
        competitorPriceCents: decision.competitorPriceCents, competitorCount: decision.competitorCount, message: decision.reason,
      }));
      continue;
    }
    try {
      await updateOfferPrice(cfg, token, { sku: l.sku, offerId: l.offerId, priceCents: decision.newCents, quantity: l.quantity || 1 });
      db.prepare('UPDATE ebay_listings SET price_cents = ?, updated_at = ? WHERE id = ? AND owner_id = ?')
        .run(decision.newCents, new Date().toISOString(), l.id, userId);
      results.push(logReprice(db, userId, {
        listingId: l.id, sku: l.sku, action: 'updated', oldPriceCents: l.priceCents, newPriceCents: decision.newCents,
        competitorPriceCents: decision.competitorPriceCents, competitorCount: decision.competitorCount,
        message: `Undercut the cheapest competitor (${decision.competitorCount} competing listings).`,
      }));
    } catch (e) {
      results.push(logReprice(db, userId, {
        listingId: l.id, sku: l.sku, action: 'error', oldPriceCents: l.priceCents,
        competitorPriceCents: decision.competitorPriceCents, competitorCount: decision.competitorCount,
        message: e.message || 'Price update failed.',
      }));
    }
  }
  return results;
}

/* ------------------------------- pro stats ------------------------------- */

function proStats(db) {
  const one = (sql) => { try { const r = db.prepare(sql).get(); return r ? Number(r.n) || 0 : 0; } catch (e) { return 0; } };
  const sync = lastStoreSync(db);
  return {
    researchSnapshots: one('SELECT COUNT(*) AS n FROM ebay_research_snapshots'),
    titleAnalyses: one('SELECT COUNT(*) AS n FROM ebay_title_analyses'),
    repriceRules: one('SELECT COUNT(*) AS n FROM ebay_reprice_rules'),
    repriceLogEntries: one('SELECT COUNT(*) AS n FROM ebay_reprice_log'),
    storeOffers: one('SELECT COUNT(*) AS n FROM ebay_store_offers'),
    storeOffersLive: one("SELECT COUNT(*) AS n FROM ebay_store_offers WHERE status = 'PUBLISHED'"),
    storeOffersEnded: one("SELECT COUNT(*) AS n FROM ebay_store_offers WHERE status = 'ENDED'"),
    orders: one('SELECT COUNT(*) AS n FROM ebay_orders'),
    lastStoreSyncAt: sync ? sync.at : null,
  };
}

module.exports = {
  EBAY_SCHEMA,
  CONDITIONS, CONDITION_LABELS,
  DEFAULT_SETTINGS, cleanSettings,
  CALLBACK_URL, USER_SCOPES, INSIGHTS_SCOPE,
  apiBase, authBase, identityBase, isSandbox,
  consentUrl, exchangeCode, refreshUserToken, getValidUserToken, getAppToken,
  fetchUsername, ebayTest,
  loadConnection, saveConnection, clearConnection, publicConnection,
  setOauthState, takeOauthState, newOauthState,
  parseBrowseItems, browseSearch, browseSellerListings,
  parseCategorySuggestions, categorySuggestions,
  parseAspects, categoryAspects,
  insightsSold,
  parsePolicies, fetchPolicies,
  buildSeoTitle, clampTitle, buildDescription,
  cleanListingInput, cleanAspects, cleanImages,
  listListings, getListing, getListingRow, makeSku, createListing, updateListing, deleteListing,
  listingRowOut, usageStats,
  createImageFromUrl, createImageFromFile, publishListing, syncListing,
  // eBay Pro suite
  medianOf, aggregateResearch, sellThroughEstimate,
  snapshotRowOut, saveSnapshot, listSnapshots, countSnapshots,
  parseCategoryTree, categoryTree,
  analyzeTitle, saveAnalysis, listAnalyses,
  parseCsv, csvToDrafts,
  parseOffers, fetchAllOffers, parseInventoryItems, fetchInventoryItemMap,
  syncStoreOffers, storeOfferRowOut, listStoreOffers, getStoreOffer, lastStoreSync,
  maskBuyer, parseOrders, fetchOrders, fetchOrder, createShippingFulfillment, upsertOrders, orderRowOut, listOrders,
  cleanRepriceRule, repriceRuleRowOut, listRepriceRules, createRepriceRule, updateRepriceRule, deleteRepriceRule,
  logReprice, repriceLogRowOut, listRepriceLog, computeReprice, updateOfferPrice, runRepricer,
  proStats,
};
