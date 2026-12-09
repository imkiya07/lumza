'use strict';
/**
 * Shared Amazon auth — Login with Amazon (LWA) OAuth token exchange.
 * Reused from the ZemcoZone panel's verified connector code
 * (connectors/amazon-common.js); the only change is that the token URL
 * and API hosts are env-overridable so the test suite can point the app
 * at a local stub (the sibling apps' EBAY_API_BASE pattern). Production
 * defaults are Amazon's real endpoints.
 *
 * Each Amazon app (SP-API, Ads) has its own LWA Client ID / Client
 * Secret and a long-lived Refresh Token; the app exchanges the refresh
 * token for a 1-hour access token and caches it in memory until shortly
 * before expiry. Amazon error codes are mapped to readable messages —
 * an expired/revoked refresh token (invalid_grant) is the most common
 * failure and must never surface as a raw stack or JSON blob.
 */
const crypto = require('crypto');

function tokenUrl() {
  return (process.env.AMZ_TOKEN_URL || 'https://api.amazon.com/auth/o2/token').replace(/\/+$/, '');
}

const tokenCache = new Map(); // key -> { accessToken, expiresAt }

function cacheKey(creds) {
  return crypto
    .createHash('sha256')
    .update(`${creds.clientId || ''}|${creds.refreshToken || ''}`, 'utf8')
    .digest('hex');
}

/** Test hook: forget every cached access token. */
function clearTokenCache() {
  tokenCache.clear();
}

function buildTokenRequest(creds) {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: String(creds.refreshToken || ''),
    client_id: String(creds.clientId || ''),
    client_secret: String(creds.clientSecret || ''),
  });
  return {
    url: tokenUrl(),
    options: {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: body.toString(),
    },
  };
}

/** Map an LWA error response to a human-readable message. */
function mapTokenError(status, json) {
  const code = json && json.error ? String(json.error) : '';
  if (code === 'invalid_grant') {
    return 'Refresh token invalid or expired — re-authorize the app to generate a new refresh token, then save it here.';
  }
  if (code === 'invalid_client') {
    return 'Amazon rejected the LWA Client ID / Client Secret (invalid_client). Check the app credentials in the Amazon developer console.';
  }
  if (code === 'invalid_request') {
    return 'Amazon rejected the token request (invalid_request) — a required field is missing or malformed.';
  }
  const detail = json && json.error_description ? ` — ${json.error_description}` : '';
  return `Amazon token request failed (HTTP ${status})${detail}`;
}

async function doFetch(fetchImpl, req) {
  const res = await fetchImpl(req.url, req.options);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON response */
  }
  return { status: res.status, ok: res.ok, json, text };
}

/**
 * Exchange the refresh token for an access token (cached).
 * Returns { ok:true, accessToken } or { ok:false, message } — never
 * throws for HTTP errors, so callers can surface `message` directly.
 */
async function getAccessToken(creds, fetchImpl = fetch) {
  const key = cacheKey(creds);
  const cached = tokenCache.get(key);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return { ok: true, accessToken: cached.accessToken };
  }
  let r;
  try {
    r = await doFetch(fetchImpl, buildTokenRequest(creds));
  } catch (err) {
    return { ok: false, message: `Could not reach Amazon's token endpoint: ${err.message}` };
  }
  if (!r.ok || !r.json || !r.json.access_token) {
    return { ok: false, message: mapTokenError(r.status, r.json) };
  }
  const expiresInMs = (Number(r.json.expires_in) || 3600) * 1000;
  tokenCache.set(key, { accessToken: r.json.access_token, expiresAt: Date.now() + expiresInMs });
  return { ok: true, accessToken: r.json.access_token };
}

/** Names of the credential fields that are missing/empty, in order. */
function missingFields(creds, fields) {
  if (!creds) return fields.slice();
  return fields.filter((f) => !String(creds[f] || '').trim());
}

module.exports = {
  tokenUrl,
  buildTokenRequest,
  mapTokenError,
  getAccessToken,
  clearTokenCache,
  missingFields,
  doFetch,
};
