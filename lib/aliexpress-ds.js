'use strict';
/*
 * AliExpress Dropshipping (DS) API client — lib/aliexpress-ds.js.
 *
 * The owner's own DS developer app ("Adbiyas DS") talks to the
 * Singapore gateway:
 *   Business calls:  POST https://api-sg.aliexpress.com/sync
 *   Token calls:     POST https://api-sg.aliexpress.com/rest/auth/token/create
 *                    POST https://api-sg.aliexpress.com/rest/auth/token/refresh
 *   Authorize page:  https://api-sg.aliexpress.com/oauth/authorize
 * (Gateway base is env-overridable via ALIEXPRESS_DS_API_BASE for tests,
 * the same pattern as AMZ_SPAPI_BASE / EBAY_API_BASE.)
 *
 * Signing (per the AliExpress Open Platform docs for this gateway):
 * HMAC-SHA256, uppercase hex digest. The string to sign is the API
 * path prefix ('' for /sync calls — the method name is itself a signed
 * parameter; '/auth/token/create' or '/auth/token/refresh' for the
 * /rest token calls) followed by every parameter name+value
 * concatenated with no separator, parameter names sorted in ASCII
 * order, the `sign` parameter itself and empty values omitted. Object
 * business parameters are JSON-serialized BEFORE signing and the exact
 * serialized string is what is sent. System parameters on every call:
 * method (business calls), app_key, sign_method='sha256', timestamp
 * (millisecond epoch); the access token travels as `session`.
 *
 * Credentials live ONLY in app_settings ('providers' → aliexpressds),
 * entered by the owner in Admin → Providers. Nothing in this module
 * logs a secret or a token, and no function returns one to a caller
 * that would expose it — token values move between this module and
 * server.js's provider-config store only.
 *
 * CALLBACK CONSTRAINT: an AliExpress app has exactly ONE registered
 * callback URL. "Adbiyas DS" is registered with
 * https://dropscout-inx3.onrender.com/callback, so authorization codes
 * are delivered THERE, not to Lumza. The admin flow therefore pastes
 * the code from that callback page into Admin → Providers → AliExpress
 * DS and exchanges it here server-side. Pointing the app's callback at
 * Lumza instead would break DropScout's use of the same app — the
 * redirect URI stays configurable in the admin for exactly that
 * reason, and changing it is the owner's call in the AliExpress
 * console, never something this code does silently.
 *
 * DATA HONESTY: same contract as the rest of Lumza. A DS response
 * field AliExpress did not return stays null; a product with no
 * readable price is dropped, never estimated. DS product.get carries
 * no freight figure, so DS items report shippingCents null and the
 * Arbitrage Finder's existing labelled shipping estimate applies.
 */

const crypto = require('crypto');

const DEFAULT_REDIRECT_URI = 'https://dropscout-inx3.onrender.com/callback';

function dsBase() {
  return String(process.env.ALIEXPRESS_DS_API_BASE || 'https://api-sg.aliexpress.com').replace(/\/+$/, '');
}

/* ------------------------------- signing --------------------------------- */

/** Serialize one parameter value exactly as it will be sent. */
function paramValue(v) {
  if (v == null) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/**
 * HMAC-SHA256 signature for a parameter set. `apiPath` is '' for /sync
 * business calls and the /rest path (e.g. '/auth/token/create') for
 * token calls. Pure — exported for tests.
 */
function signParams(params, apiPath, appSecret) {
  const keys = Object.keys(params || {})
    .filter((k) => k !== 'sign' && paramValue(params[k]) !== '')
    .sort();
  let toSign = String(apiPath || '');
  for (const k of keys) toSign += k + paramValue(params[k]);
  return crypto.createHmac('sha256', String(appSecret || '')).update(toSign, 'utf8').digest('hex').toUpperCase();
}

/* ------------------------------ transport -------------------------------- */

async function dsPost(url, params) {
  const body = new URLSearchParams();
  for (const k of Object.keys(params)) body.set(k, paramValue(params[k]));
  let r;
  try {
    r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: body.toString(),
    });
  } catch (e) {
    throw new Error(`Network error calling AliExpress: ${e.message || e}`);
  }
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* leave null */ }
  if (json && json.error_response) {
    const er = json.error_response;
    const msg = er.sub_msg || er.msg || er.message || 'AliExpress returned an error.';
    const err = new Error(`AliExpress request failed: ${msg}`);
    err.code = er.code || null;
    err.subCode = er.sub_code || null;
    throw err;
  }
  if (!r.ok) throw new Error(`AliExpress request failed: HTTP ${r.status}`);
  if (!json) throw new Error('AliExpress returned an unreadable response.');
  return json;
}

/** One signed business call against /sync. Returns the method envelope. */
async function syncCall(cfg, method, business, token) {
  const params = {
    method,
    app_key: String((cfg && cfg.appKey) || ''),
    sign_method: 'sha256',
    timestamp: String(Date.now()),
    ...(token ? { session: String(token) } : {}),
  };
  for (const k of Object.keys(business || {})) {
    if (business[k] != null && business[k] !== '') params[k] = business[k];
  }
  params.sign = signParams(params, '', cfg && cfg.appSecret);
  const json = await dsPost(`${dsBase()}/sync`, params);
  const envelopeKey = `${String(method).replace(/\./g, '_')}_response`;
  const envelope = json[envelopeKey];
  if (!envelope || typeof envelope !== 'object') {
    // System-level failures (bad signature, invalid session, unknown
    // app) come back OUTSIDE the method envelope, as a bare
    // { code, message } — surface them instead of a generic error.
    if (json && (json.code || json.message)) {
      throw new Error(`AliExpress request failed: ${json.code ? `${json.code}: ` : ''}${json.message || 'unknown error'}`);
    }
    throw new Error(`AliExpress returned no ${envelopeKey} envelope for ${method}.`);
  }
  return envelope;
}

/** One signed token call against /rest (create / refresh). */
async function tokenCall(cfg, path, business) {
  const params = {
    app_key: String((cfg && cfg.appKey) || ''),
    sign_method: 'sha256',
    timestamp: String(Date.now()),
    ...(business || {}),
  };
  params.sign = signParams(params, path, cfg && cfg.appSecret);
  return dsPost(`${dsBase()}/rest${path}`, params);
}

/* -------------------------------- OAuth ---------------------------------- */

/** The URL the owner opens to authorize the app on AliExpress's own
 * page. The code comes back to the app's registered callback URL. */
function authorizeUrl(cfg, state) {
  const redirectUri = String((cfg && cfg.redirectUri) || DEFAULT_REDIRECT_URI);
  const params = new URLSearchParams({
    response_type: 'code',
    force_auth: 'true',
    client_id: String((cfg && cfg.appKey) || ''),
    redirect_uri: redirectUri,
  });
  if (state) params.set('state', String(state));
  return `${dsBase()}/oauth/authorize?${params.toString()}`;
}

function tokensFromResponse(data) {
  if (!data || !data.access_token) {
    throw new Error('AliExpress did not return an access token for that authorization code.');
  }
  const now = Date.now();
  return {
    accessToken: String(data.access_token),
    accessExpiresAt: Number(data.expire_time) > 0
      ? Number(data.expire_time)
      : now + (Number(data.expires_in) || 0) * 1000,
    refreshToken: data.refresh_token ? String(data.refresh_token) : null,
    refreshExpiresAt: Number(data.refresh_token_valid_time) > 0
      ? Number(data.refresh_token_valid_time)
      : (Number(data.refresh_expires_in) > 0 ? now + Number(data.refresh_expires_in) * 1000 : null),
    userNick: data.user_nick ? String(data.user_nick) : null,
  };
}

/** Exchange an authorization code for access + refresh tokens. */
async function exchangeCode(cfg, code) {
  const data = await tokenCall(cfg, '/auth/token/create', { code: String(code || '') });
  return tokensFromResponse(data);
}

/** Refresh the access token. AliExpress returns a fresh refresh token
 * here too; the caller persists whatever comes back. */
async function refreshAccessToken(cfg, refreshToken) {
  const data = await tokenCall(cfg, '/auth/token/refresh', { refresh_token: String(refreshToken || '') });
  return tokensFromResponse(data);
}

/**
 * Return a usable access token for the stored config, refreshing (and
 * persisting via `persist`, an async/sync callback receiving the new
 * token fields) when the stored one is expired or about to expire.
 * Mirrors lib/ebay.js getValidUserToken.
 */
async function getValidAccessToken(cfg, persist) {
  if (!cfg || !cfg.accessToken) throw new Error('AliExpress DS is not authorized yet — complete the Authorize step in Admin → Providers first.');
  if (Number(cfg.tokenExpiresAt) > Date.now() + 60000) return String(cfg.accessToken);
  if (!cfg.refreshToken) {
    throw new Error('The AliExpress DS access token has expired and no refresh token is stored — authorize again in Admin → Providers.');
  }
  const fresh = await refreshAccessToken(cfg, cfg.refreshToken);
  if (typeof persist === 'function') {
    await persist({
      accessToken: fresh.accessToken,
      tokenExpiresAt: String(fresh.accessExpiresAt || ''),
      ...(fresh.refreshToken ? { refreshToken: fresh.refreshToken } : {}),
    });
  }
  return fresh.accessToken;
}

/* ---------------------------- normalization ------------------------------ */

const numOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const moneyToCents = (v) => {
  const n = numOrNull(v);
  return n == null ? null : Math.round(n * 100);
};
/** TOP-style list fields arrive either as an array or wrapped:
 * { <singular>: [...] } / { string: [...] }. Unwrap defensively. */
function unwrapList(node, singularKey) {
  if (Array.isArray(node)) return node;
  if (node && typeof node === 'object') {
    if (singularKey && Array.isArray(node[singularKey])) return node[singularKey];
    if (Array.isArray(node.string)) return node.string;
    const keys = Object.keys(node);
    if (keys.length === 1 && Array.isArray(node[keys[0]])) return node[keys[0]];
  }
  return [];
}

/** Normalize one DS feed / image-search product into the Arbitrage
 * Finder item shape (same shape lib/arbitrage.js parseAliExpressItems
 * returns). Null when no price can be read — never estimated. */
function normalizeDsProduct(p) {
  if (!p || typeof p !== 'object') return null;
  const id = p.product_id != null ? String(p.product_id) : (p.productId != null ? String(p.productId) : null);
  if (!id) return null;
  const priceCents = moneyToCents(p.target_sale_price != null ? p.target_sale_price
    : (p.sale_price != null ? p.sale_price
      : (p.min_price != null ? p.min_price : p.offer_sale_price)));
  if (priceCents == null) return null;
  const rating = numOrNull(p.evaluation_rate != null ? p.evaluation_rate : p.evaluate_rate);
  const orders = numOrNull(p.lastest_volume != null ? p.lastest_volume : p.volume);
  return {
    id,
    title: String(p.product_title || p.subject || p.title || '').slice(0, 200),
    priceCents,
    shippingCents: null, // DS feed carries no per-item freight figure
    rating: rating != null ? Math.round(rating * 10) / 10 : null,
    ordersCount: orders != null ? Math.round(orders) : null,
    imageUrl: p.product_main_image_url || p.image_url || p.productMainImageUrl || null,
    url: p.product_detail_url || `https://www.aliexpress.com/item/${id}.html`,
  };
}

function normalizeDsProductList(result) {
  const products = unwrapList(result && result.products, 'product');
  return products.map(normalizeDsProduct).filter(Boolean);
}

/* ------------------------------ DS methods ------------------------------- */

/** Available recommended-feed names for the authorized account. */
async function feedNames(cfg, token) {
  const env = await syncCall(cfg, 'aliexpress.ds.feedname.get', {}, token);
  const result = env.result || {};
  const raw = unwrapList(result.promotion_name_list || result.feed_name_list || result, 'string');
  return raw.map((x) => (typeof x === 'string' ? x : (x && (x.feed_name || x.name)) || '')).filter(Boolean);
}

/** One page of a recommended feed. Returns { items, total }. */
async function recommendFeed(cfg, token, feedName, opts = {}) {
  const env = await syncCall(cfg, 'aliexpress.ds.recommend.feed.get', {
    feed_name: String(feedName || ''),
    page_no: String(Math.max(1, Number(opts.pageNo) || 1)),
    page_size: String(Math.min(50, Math.max(1, Number(opts.pageSize) || 20))),
    target_currency: 'USD',
    target_language: 'en_US',
    country: 'US',
  }, token);
  const result = env.result || {};
  return {
    items: normalizeDsProductList(result),
    total: numOrNull(result.total_count) != null ? Math.round(numOrNull(result.total_count)) : null,
  };
}

/** Find AliExpress products matching an image URL (the DS image
 * search). Items normalized like the feed. */
async function imageSearch(cfg, token, imageUrl, opts = {}) {
  const env = await syncCall(cfg, 'aliexpress.ds.image.search', {
    image_url: String(imageUrl || ''),
    ship_to_country: 'US',
    target_currency: 'USD',
    target_language: 'en_US',
    sort: 'SALE_PRICE_ASC',
    page_size: String(Math.min(50, Math.max(1, Number(opts.pageSize) || 20))),
  }, token);
  return normalizeDsProductList(env.result || {});
}

/** Authoritative detail for one product ID. Price = the cheapest SKU
 * sale price AliExpress returns. Freight is NOT part of this response,
 * so shippingCents stays null. Null when the product has no readable
 * price. */
async function productGet(cfg, token, productId) {
  const env = await syncCall(cfg, 'aliexpress.ds.product.get', {
    product_id: String(productId || ''),
    ship_to_country: 'US',
    target_currency: 'USD',
    target_language: 'en_US',
  }, token);
  const result = env.result || {};
  const base = result.ae_item_base_info_dto || {};
  const skus = unwrapList(result.ae_item_sku_info_dtos, 'ae_item_sku_info_d_t_o');
  let best = null;
  for (const sku of skus) {
    if (!sku || typeof sku !== 'object') continue;
    const cents = moneyToCents(sku.offer_sale_price != null ? sku.offer_sale_price : sku.sku_price);
    if (cents != null && (best == null || cents < best)) best = cents;
  }
  if (best == null) return null;
  const images = String((result.multimedia_info_dto && result.multimedia_info_dto.image_urls) || '')
    .split(';').map((s) => s.trim()).filter(Boolean);
  const id = base.product_id != null ? String(base.product_id) : String(productId || '');
  const rating = numOrNull(base.avg_evaluation_rating);
  const orders = numOrNull(base.sales_count);
  return {
    id,
    title: String(base.subject || '').slice(0, 200),
    priceCents: best,
    shippingCents: null,
    // Surfaced only when the response actually carries them.
    rating: rating != null ? Math.round(rating * 10) / 10 : null,
    ordersCount: orders != null ? Math.round(orders) : null,
    imageUrl: images[0] || result.product_main_image_url || null,
    url: base.detail_url || `https://www.aliexpress.com/item/${id}.html`,
  };
}

/* --------------------------- connection test ----------------------------- */

/**
 * Admin "Test connection" for the DS provider. Proves, in order: the
 * app keys sign correctly, the stored token is accepted, and a real DS
 * feed answers with products. Reports counts only — never a secret.
 * `persist` is forwarded to getValidAccessToken so a refresh during
 * the test is stored.
 */
async function aliexpressDsTest(cfg, persist) {
  if (!cfg || !cfg.appKey || !cfg.appSecret) {
    return { ok: false, detail: 'Save the App Key and App Secret first, then run the test again.' };
  }
  if (!cfg.accessToken) {
    return { ok: false, detail: 'App keys are saved, but no access token yet — use the Authorize link below, then paste the code from the callback page into "Exchange code".' };
  }
  const token = await getValidAccessToken(cfg, persist);
  const names = await feedNames(cfg, token);
  if (!names.length) {
    return { ok: true, detail: 'AliExpress DS accepted the app keys and access token, but the account has no recommended feeds available right now.' };
  }
  const feed = await recommendFeed(cfg, token, names[0], { pageSize: 5 });
  return {
    ok: true,
    detail: `AliExpress DS connected — feed “${names[0]}” answered with ${feed.items.length} products on the first page${feed.total != null ? ` (${feed.total} in the feed)` : ''}. The Arbitrage Finder will use the DS API alongside its page fetch.`,
  };
}

function dsConfigured(cfg) {
  return Boolean(cfg && cfg.appKey && cfg.appSecret);
}

module.exports = {
  DEFAULT_REDIRECT_URI,
  dsBase,
  signParams,
  paramValue,
  authorizeUrl,
  exchangeCode,
  refreshAccessToken,
  getValidAccessToken,
  feedNames,
  recommendFeed,
  imageSearch,
  productGet,
  normalizeDsProduct,
  normalizeDsProductList,
  aliexpressDsTest,
  dsConfigured,
};
