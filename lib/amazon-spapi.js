'use strict';
/**
 * Amazon SP-API client — Selling Partner API, North America.
 *
 * The SigV4 signing and LWA auth are reused from the ZemcoZone panel's
 * verified connector code (connectors/amazon-spapi.js). Changes vs the
 * panel version: the host is env-overridable (AMZ_SPAPI_BASE) so tests
 * can use a local stub, and the client adds the Catalog Items API
 * (2022-04-01) and Product Pricing API calls Lumza's research section
 * needs.
 *
 * Auth is two-layered, as Amazon requires:
 *   1. Login with Amazon (LWA): refresh token → access token
 *      (amazon-common.js), sent as the x-amz-access-token header.
 *   2. AWS SigV4: every request signed with the IAM user's AWS keys
 *      (service "execute-api", region us-east-1), hand-rolled with Node
 *      crypto — no AWS SDK dependency.
 *
 * creds: { clientId, clientSecret, refreshToken, awsAccessKeyId,
 *          awsSecretAccessKey, sellerId, marketplaceId }
 * marketplaceId defaults to the US marketplace (ATVPDKIKX0DER).
 *
 * DATA HONESTY: this client only normalizes what Amazon returns. A
 * field Amazon does not provide stays null — never estimated.
 */
const crypto = require('crypto');
const common = require('./amazon-common');

const DEFAULT_HOST = 'sellingpartnerapi-na.amazon.com';
const REGION = 'us-east-1';
const SERVICE = 'execute-api';
const DEFAULT_MARKETPLACE_ID = 'ATVPDKIKX0DER'; // Amazon.com (US)
const CATALOG_VERSION = '2022-04-01';
const CATALOG_DATA = 'attributes,images,salesRanks,summaries,dimensions';

const REQUIRED_FIELDS = [
  'clientId',
  'clientSecret',
  'refreshToken',
  'sellerId',
];

function baseUrl() {
  return (process.env.AMZ_SPAPI_BASE || `https://${DEFAULT_HOST}`).replace(/\/+$/, '');
}
function hostOf() {
  return new URL(baseUrl()).host;
}
function marketplaceIdOf(creds) {
  return String((creds && creds.marketplaceId) || '').trim() || DEFAULT_MARKETPLACE_ID;
}

/* ---------------- SigV4 signing ---------------- */

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data || '', 'utf8').digest('hex');
}
function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}
function uriEncode(str) {
  return encodeURIComponent(str).replace(/[!*'()]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
function canonicalQuerystring(query) {
  if (!query) return '';
  return Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(String(query[k]))}`)
    .join('&');
}

/**
 * Build a SigV4-signed SP-API request. Exported for tests: given a fixed
 * `date`, the Authorization header is fully deterministic.
 * args: { method, path, query?, body?, accessToken, date? }
 */
function buildSignedRequest(creds, args) {
  const method = (args.method || 'GET').toUpperCase();
  // Apps registered under Amazon's current policy do not use AWS signing:
  // the LWA access token alone authorizes the request. Only when the admin
  // has entered BOTH AWS keys (older app style) do we add the SigV4 layer.
  const hasAwsKeys = Boolean(
    String((creds && creds.awsAccessKeyId) || '').trim() &&
    String((creds && creds.awsSecretAccessKey) || '').trim()
  );
  if (!hasAwsKeys) {
    const qs = canonicalQuerystring(args.query);
    const body = args.body || '';
    return {
      url: baseUrl() + args.path + (qs ? `?${qs}` : ''),
      options: {
        method,
        headers: {
          'x-amz-access-token': String(args.accessToken || ''),
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body ? { body } : {}),
      },
    };
  }
  const date = args.date || new Date();
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const body = args.body || '';
  const payloadHash = sha256Hex(body);
  const host = hostOf();

  const headers = {
    host,
    'x-amz-access-token': String(args.accessToken || ''),
    'x-amz-date': amzDate,
  };
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h]}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = [
    method,
    args.path,
    canonicalQuerystring(args.query),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256Hex(canonicalRequest)].join('\n');

  const kDate = hmac('AWS4' + String(creds.awsSecretAccessKey || ''), dateStamp);
  const kRegion = hmac(kDate, REGION);
  const kService = hmac(kRegion, SERVICE);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign, 'utf8').digest('hex');

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${creds.awsAccessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const qs = canonicalQuerystring(args.query);
  return {
    url: baseUrl() + args.path + (qs ? `?${qs}` : ''),
    options: {
      method,
      headers: {
        Authorization: authorization,
        'x-amz-access-token': headers['x-amz-access-token'],
        'x-amz-date': amzDate,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body } : {}),
    },
  };
}

/* ---------------- error mapping ---------------- */

function mapApiError(status, json) {
  const first = json && Array.isArray(json.errors) && json.errors.length ? json.errors[0] : null;
  const detail = first ? ` — ${first.code || ''}${first.message ? `: ${first.message}` : ''}` : '';
  if (status === 401) return `SP-API rejected the access token (HTTP 401)${detail}`;
  if (status === 403) {
    return `SP-API access denied (HTTP 403)${detail}. Check that the app is authorized for this seller account and the credentials are correct.`;
  }
  if (status === 429) return 'SP-API rate limit hit (HTTP 429) — wait a moment and try again.';
  return `SP-API request failed (HTTP ${status})${detail}`;
}

/* ---------------- signed call helper ---------------- */

async function spapiCall(creds, fetchImpl, args) {
  const missing = common.missingFields(creds, REQUIRED_FIELDS);
  if (missing.length) throw new Error(`Missing credentials: ${missing.join(', ')}.`);
  const token = await common.getAccessToken(creds, fetchImpl);
  if (!token.ok) throw new Error(token.message);
  const r = await common.doFetch(fetchImpl, buildSignedRequest(creds, { ...args, accessToken: token.accessToken }));
  if (!r.ok) throw new Error(mapApiError(r.status, r.json));
  return r.json;
}

/* ---------------- connection test ---------------- */

function buildMarketplaceParticipationsRequest(creds, accessToken, date) {
  return buildSignedRequest(creds, {
    method: 'GET',
    path: '/sellers/v1/marketplaceParticipations',
    accessToken,
    date,
  });
}

async function testConnection(creds, fetchImpl = fetch) {
  const missing = common.missingFields(creds, REQUIRED_FIELDS);
  if (missing.length) {
    return { ok: false, message: `Missing credentials: ${missing.join(', ')}.` };
  }
  const token = await common.getAccessToken(creds, fetchImpl);
  if (!token.ok) {
    // Admin-only diagnostics: lengths/prefixes only, never secret content.
    // A real SP-API refresh token is a long string starting with "Atzr|";
    // anything else means the saved value was truncated or mis-pasted.
    const rt = String(creds.refreshToken || '');
    return {
      ok: false,
      message: token.message,
      debug: {
        refreshTokenLength: rt.length,
        refreshTokenStartsWithAtzr: rt.startsWith('Atzr|'),
        clientIdLength: String(creds.clientId || '').length,
        clientSecretLength: String(creds.clientSecret || '').length,
        sellerIdPresent: Boolean(String(creds.sellerId || '').trim()),
      },
    };
  }
  try {
    const r = await common.doFetch(
      fetchImpl,
      buildMarketplaceParticipationsRequest(creds, token.accessToken)
    );
    if (!r.ok) return { ok: false, message: mapApiError(r.status, r.json) };
    const list = (r.json && r.json.payload) || [];
    const names = list.map((p) => (p.marketplace && p.marketplace.name) || '').filter(Boolean);
    return {
      ok: true,
      message: `Connected — seller ${creds.sellerId} participates in ${list.length} marketplace(s)${names.length ? `: ${names.join(', ')}` : ''}.`,
    };
  } catch (err) {
    return { ok: false, message: `Could not reach SP-API: ${err.message}` };
  }
}

/* ---------------- Catalog Items API ---------------- */

function buildCatalogSearchRequest(creds, accessToken, keyword, pageSize, date) {
  return buildSignedRequest(creds, {
    method: 'GET',
    path: `/catalog/${CATALOG_VERSION}/items`,
    query: {
      keywords: keyword,
      marketplaceIds: marketplaceIdOf(creds),
      includedData: CATALOG_DATA,
      pageSize: String(pageSize || 20),
    },
    accessToken,
    date,
  });
}
function buildCatalogItemRequest(creds, accessToken, asin, date) {
  return buildSignedRequest(creds, {
    method: 'GET',
    path: `/catalog/${CATALOG_VERSION}/items/${encodeURIComponent(asin)}`,
    query: { marketplaceIds: marketplaceIdOf(creds), includedData: CATALOG_DATA },
    accessToken,
    date,
  });
}

function attrValue(attrs, key) {
  const arr = attrs && Array.isArray(attrs[key]) ? attrs[key] : [];
  const first = arr.find((a) => a && a.value != null);
  return first ? String(first.value) : null;
}
function moneyToCents(m) {
  if (!m || m.Amount == null) return null;
  const n = Number(m.Amount);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}
function pickImage(item, marketplaceId) {
  const groups = Array.isArray(item.images) ? item.images : [];
  const g = groups.find((x) => x.marketplaceId === marketplaceId) || groups[0];
  if (!g || !Array.isArray(g.images) || !g.images.length) return null;
  const main = g.images.find((i) => i.variant === 'MAIN') || g.images[0];
  return main && main.link ? String(main.link) : null;
}
function allImages(item, marketplaceId) {
  const groups = Array.isArray(item.images) ? item.images : [];
  const g = groups.find((x) => x.marketplaceId === marketplaceId) || groups[0];
  if (!g || !Array.isArray(g.images)) return [];
  return g.images.map((i) => i && i.link).filter(Boolean);
}
function pickRanks(item, marketplaceId) {
  const groups = Array.isArray(item.salesRanks) ? item.salesRanks : [];
  const g = groups.find((x) => x.marketplaceId === marketplaceId) || groups[0];
  if (!g) return { bestRank: null, bestRankTitle: null, ranks: [] };
  const ranks = [];
  for (const r of Array.isArray(g.displayGroupRanks) ? g.displayGroupRanks : []) {
    if (r && r.rank != null) ranks.push({ title: r.title || r.websiteDisplayGroup || '', rank: Number(r.rank) });
  }
  for (const r of Array.isArray(g.classificationRanks) ? g.classificationRanks : []) {
    if (r && r.rank != null) ranks.push({ title: r.title || '', rank: Number(r.rank) });
  }
  let best = null;
  for (const r of ranks) if (best == null || r.rank < best.rank) best = r;
  return { bestRank: best ? best.rank : null, bestRankTitle: best ? best.title : null, ranks };
}
function pickDimensions(item, marketplaceId) {
  const groups = Array.isArray(item.dimensions) ? item.dimensions : [];
  const g = groups.find((x) => x.marketplaceId === marketplaceId) || groups[0];
  if (!g) return null;
  const fmt = (d) => (d && d.value != null ? `${d.value} ${d.unit || ''}`.trim() : null);
  const dim = (o) => (o ? { length: fmt(o.length), width: fmt(o.width), height: fmt(o.height), weight: fmt(o.weight) } : null);
  return { item: dim(g.item), package: dim(g.package) };
}
function normalizeCatalogItem(item, marketplaceId) {
  if (!item || typeof item !== 'object' || !item.asin) return null;
  const attrs = item.attributes || {};
  const summaries = Array.isArray(item.summaries) ? item.summaries : [];
  const summary = summaries.find((s) => s.marketplaceId === marketplaceId) || summaries[0] || {};
  const ranks = pickRanks(item, marketplaceId);
  return {
    source: 'spapi',
    asin: String(item.asin),
    title: summary.itemName || attrValue(attrs, 'item_name') || '',
    brand: summary.brandName || attrValue(attrs, 'brand') || null,
    manufacturer: summary.manufacturer || null,
    modelNumber: summary.modelNumber || attrValue(attrs, 'model_number') || null,
    imageUrl: pickImage(item, marketplaceId),
    images: allImages(item, marketplaceId),
    bestRank: ranks.bestRank,
    bestRankTitle: ranks.bestRankTitle,
    ranks: ranks.ranks,
    dimensions: pickDimensions(item, marketplaceId),
    productUrl: `https://www.amazon.com/dp/${encodeURIComponent(String(item.asin))}`,
  };
}

async function catalogSearch(creds, keyword, pageSize, fetchImpl = fetch) {
  const json = await spapiCall(creds, fetchImpl, {
    method: 'GET',
    path: `/catalog/${CATALOG_VERSION}/items`,
    query: {
      keywords: keyword,
      marketplaceIds: marketplaceIdOf(creds),
      includedData: CATALOG_DATA,
      pageSize: String(Math.min(20, Math.max(1, pageSize || 20))),
    },
  });
  const mid = marketplaceIdOf(creds);
  const items = (Array.isArray(json && json.items) ? json.items : [])
    .map((it) => normalizeCatalogItem(it, mid))
    .filter(Boolean);
  return {
    items,
    total: json && json.numberOfResults != null ? Number(json.numberOfResults) : items.length,
  };
}
async function catalogGetItem(creds, asin, fetchImpl = fetch) {
  const json = await spapiCall(creds, fetchImpl, {
    method: 'GET',
    path: `/catalog/${CATALOG_VERSION}/items/${encodeURIComponent(asin)}`,
    query: { marketplaceIds: marketplaceIdOf(creds), includedData: CATALOG_DATA },
  });
  const item = normalizeCatalogItem(json, marketplaceIdOf(creds));
  if (!item) throw new Error('Amazon returned no catalog data for that ASIN.');
  return item;
}

/* ---------------- Product Pricing API ---------------- */

function buildCompetitivePricingRequest(creds, accessToken, asins, date) {
  return buildSignedRequest(creds, {
    method: 'GET',
    path: '/products/pricing/v0/competitivePrice',
    query: { MarketplaceId: marketplaceIdOf(creds), Asins: asins.join(','), ItemType: 'Asin' },
    accessToken,
    date,
  });
}
function buildItemOffersRequest(creds, accessToken, asin, date) {
  return buildSignedRequest(creds, {
    method: 'GET',
    path: `/products/pricing/v0/items/${encodeURIComponent(asin)}/offers`,
    query: { MarketplaceId: marketplaceIdOf(creds), ItemCondition: 'New' },
    accessToken,
    date,
  });
}

function normalizeCompetitiveEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const product = entry.Product || {};
  const cp = product.CompetitivePricing || {};
  const prices = Array.isArray(cp.CompetitivePrices) ? cp.CompetitivePrices : [];
  // Prefer the first price flagged as belonging to the requester, else the
  // first listed competitive price — both are real Amazon-returned prices.
  const chosen = prices.find((p) => p && p.belongsToRequester) || prices[0] || null;
  const offerCounts = {};
  let totalOffers = 0;
  for (const o of Array.isArray(cp.NumberOfOfferListings) ? cp.NumberOfOfferListings : []) {
    if (o && o.condition) { offerCounts[o.condition] = Number(o.count) || 0; totalOffers += Number(o.count) || 0; }
  }
  const rankings = (Array.isArray(product.SalesRankings) ? product.SalesRankings : [])
    .map((r) => ({ category: r.ProductCategoryId || '', rank: r.Rank != null ? Number(r.Rank) : null }))
    .filter((r) => r.rank != null);
  let bestRank = null;
  for (const r of rankings) if (bestRank == null || r.rank < bestRank) bestRank = r.rank;
  return {
    asin: entry.ASIN ? String(entry.ASIN) : null,
    status: entry.status || null,
    priceCents: chosen && chosen.Price ? moneyToCents(chosen.Price.LandedPrice || chosen.Price.ListingPrice) : null,
    listingPriceCents: chosen && chosen.Price ? moneyToCents(chosen.Price.ListingPrice) : null,
    shippingCents: chosen && chosen.Price ? moneyToCents(chosen.Price.Shipping) : null,
    currency: chosen && chosen.Price && chosen.Price.LandedPrice ? (chosen.Price.LandedPrice.CurrencyCode || 'USD') : 'USD',
    condition: chosen ? (chosen.condition || null) : null,
    offerCounts,
    totalOffers,
    bestRank,
  };
}
function normalizeCompetitivePricing(json) {
  const list = json && Array.isArray(json.payload) ? json.payload : [];
  const out = {};
  for (const e of list) {
    const n = normalizeCompetitiveEntry(e);
    if (n && n.asin) out[n.asin] = n;
  }
  return out;
}
async function competitivePricing(creds, asins, fetchImpl = fetch) {
  const clean = [...new Set((asins || []).map((a) => String(a || '').trim()).filter(Boolean))].slice(0, 20);
  if (!clean.length) return {};
  const json = await spapiCall(creds, fetchImpl, {
    method: 'GET',
    path: '/products/pricing/v0/competitivePrice',
    query: { MarketplaceId: marketplaceIdOf(creds), Asins: clean.join(','), ItemType: 'Asin' },
  });
  return normalizeCompetitivePricing(json);
}
function normalizeItemOffers(json) {
  const payload = (json && json.payload) || {};
  const summary = payload.Summary || {};
  const lowest = (Array.isArray(summary.LowestPrices) ? summary.LowestPrices : []).map((p) => ({
    condition: p.condition || null,
    fulfillmentChannel: p.fulfillmentChannel || null,
    landedPriceCents: moneyToCents(p.LandedPrice),
    listingPriceCents: moneyToCents(p.ListingPrice),
    shippingCents: moneyToCents(p.Shipping),
  }));
  const buyBox = (Array.isArray(summary.BuyBoxPrices) ? summary.BuyBoxPrices : []).map((p) => ({
    condition: p.condition || null,
    landedPriceCents: moneyToCents(p.LandedPrice),
    listingPriceCents: moneyToCents(p.ListingPrice),
    shippingCents: moneyToCents(p.Shipping),
  }));
  const offers = (Array.isArray(payload.Offers) ? payload.Offers : []).map((o) => ({
    sellerId: o.SellerId || null,
    isBuyBoxWinner: Boolean(o.IsBuyBoxWinner),
    isFulfilledByAmazon: Boolean(o.IsFulfilledByAmazon),
    condition: (o.SubCondition && o.SubCondition.value) || null,
    listingPriceCents: moneyToCents(o.ListingPrice),
    shippingCents: moneyToCents(o.Shipping),
  }));
  return {
    asin: payload.ASIN ? String(payload.ASIN) : null,
    totalOfferCount: summary.TotalOfferCount != null ? Number(summary.TotalOfferCount) : offers.length,
    lowestPrices: lowest,
    buyBoxPrices: buyBox,
    offers,
  };
}
async function itemOffers(creds, asin, fetchImpl = fetch) {
  const json = await spapiCall(creds, fetchImpl, {
    method: 'GET',
    path: `/products/pricing/v0/items/${encodeURIComponent(asin)}/offers`,
    query: { MarketplaceId: marketplaceIdOf(creds), ItemCondition: 'New' },
  });
  return normalizeItemOffers(json);
}

module.exports = {
  DEFAULT_MARKETPLACE_ID,
  REQUIRED_FIELDS,
  marketplaceIdOf,
  buildSignedRequest,
  buildMarketplaceParticipationsRequest,
  buildCatalogSearchRequest,
  buildCatalogItemRequest,
  buildCompetitivePricingRequest,
  buildItemOffersRequest,
  mapApiError,
  testConnection,
  catalogSearch,
  catalogGetItem,
  normalizeCatalogItem,
  competitivePricing,
  normalizeCompetitivePricing,
  normalizeCompetitiveEntry,
  itemOffers,
  normalizeItemOffers,
  moneyToCents,
};
