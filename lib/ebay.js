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
      buyingOptions: Array.isArray(it.buyingOptions) ? it.buyingOptions : [],
      source: 'browse',
    };
  });
}

async function browseSearch(cfg, query, { limit = 20 } = {}) {
  const token = await getAppToken(cfg);
  const params = new URLSearchParams({ q: String(query), limit: String(Math.min(50, Math.max(1, limit))) });
  const data = await ebayFetch(`${apiBase(cfg)}/buy/browse/v1/item_summary/search?${params}`, {
    token, headers: { 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' },
  });
  return { items: parseBrowseItems(data), total: (data && data.total) || 0 };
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
  if (o.sourceType != null && ['manual', 'research', 'arbitrage'].includes(String(o.sourceType))) out.sourceType = String(o.sourceType);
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
  parseBrowseItems, browseSearch,
  parseCategorySuggestions, categorySuggestions,
  parseAspects, categoryAspects,
  insightsSold,
  parsePolicies, fetchPolicies,
  buildSeoTitle, clampTitle, buildDescription,
  cleanListingInput, cleanAspects, cleanImages,
  listListings, getListing, getListingRow, makeSku, createListing, updateListing, deleteListing,
  listingRowOut, usageStats,
  createImageFromUrl, createImageFromFile, publishListing, syncListing,
};
