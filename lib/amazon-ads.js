'use strict';
/**
 * Amazon Ads API client (North America).
 *
 * The profiles/campaigns code is reused from the ZemcoZone panel's
 * verified connector (connectors/amazon-ads.js). Lumza adds:
 *   - campaign state updates (PUT /sp/campaigns — the one write the PPC
 *     UI exposes, behind a client-side confirm), and
 *   - Reporting v3: async report create → poll status → download the
 *     gzipped JSON result, for campaign and search-term reports.
 * The host is env-overridable (AMZ_ADS_BASE) for the test stub.
 *
 * Auth: Login with Amazon (LWA) refresh token → access token
 * (amazon-common.js). Ads calls carry the Bearer token plus the
 * Amazon-Advertising-API-ClientId header; profile-scoped calls also
 * carry Amazon-Advertising-API-Scope with the advertising Profile ID.
 *
 * creds: { clientId, clientSecret, refreshToken, profileId? }
 */
const zlib = require('zlib');
const common = require('./amazon-common');

function baseUrl() {
  return (process.env.AMZ_ADS_BASE || 'https://advertising-api.amazon.com').replace(/\/+$/, '');
}
const SP_CAMPAIGNS_MEDIA_TYPE = 'application/vnd.spCampaign.v3+json';
const REPORT_CREATE_MEDIA_TYPE = 'application/vnd.createasyncreportrequest.v3+json';
const REPORT_GET_MEDIA_TYPE = 'application/vnd.getasyncreportrequest.v3+json';

const REQUIRED_FIELDS = ['clientId', 'clientSecret', 'refreshToken'];

function baseHeaders(creds, accessToken) {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Amazon-Advertising-API-ClientId': String(creds.clientId || ''),
    Accept: 'application/json',
  };
}
function scopedHeaders(creds, accessToken, profileId, mediaType) {
  return {
    ...baseHeaders(creds, accessToken),
    'Amazon-Advertising-API-Scope': String(profileId),
    ...(mediaType ? { 'Content-Type': mediaType, Accept: mediaType } : {}),
  };
}

/* ---------------- request builders (exported for tests) ---------------- */

function buildProfilesRequest(creds, accessToken) {
  return {
    url: `${baseUrl()}/v2/profiles`,
    options: { method: 'GET', headers: baseHeaders(creds, accessToken) },
  };
}
function buildCampaignsRequest(creds, accessToken, profileId) {
  return {
    url: `${baseUrl()}/sp/campaigns/list`,
    options: {
      method: 'POST',
      headers: scopedHeaders(creds, accessToken, profileId, SP_CAMPAIGNS_MEDIA_TYPE),
      body: JSON.stringify({}),
    },
  };
}
function buildCampaignStateRequest(creds, accessToken, profileId, campaignId, state) {
  return {
    url: `${baseUrl()}/sp/campaigns`,
    options: {
      method: 'PUT',
      headers: scopedHeaders(creds, accessToken, profileId, SP_CAMPAIGNS_MEDIA_TYPE),
      body: JSON.stringify({ campaigns: [{ campaignId: String(campaignId), state }] }),
    },
  };
}

const REPORT_CONFIGS = {
  campaigns: {
    reportTypeId: 'spCampaigns',
    groupBy: ['campaign'],
    columns: ['campaignId', 'campaignName', 'impressions', 'clicks', 'cost', 'purchases7d', 'sales7d'],
  },
  searchTerms: {
    reportTypeId: 'spSearchTerm',
    groupBy: ['searchTerm'],
    columns: ['campaignId', 'campaignName', 'adGroupId', 'adGroupName', 'searchTerm', 'impressions', 'clicks', 'cost', 'purchases7d', 'sales7d'],
  },
};
function reportDateRange(days) {
  const end = new Date(Date.now() - 24 * 3600 * 1000); // yesterday — today's data is incomplete
  const start = new Date(end.getTime() - (days - 1) * 24 * 3600 * 1000);
  const iso = (d) => d.toISOString().slice(0, 10);
  return { startDate: iso(start), endDate: iso(end) };
}
function buildReportCreateRequest(creds, accessToken, profileId, type, days) {
  const cfg = REPORT_CONFIGS[type];
  const { startDate, endDate } = reportDateRange(days);
  return {
    url: `${baseUrl()}/reporting/reports`,
    options: {
      method: 'POST',
      headers: scopedHeaders(creds, accessToken, profileId, REPORT_CREATE_MEDIA_TYPE),
      body: JSON.stringify({
        name: `Lumza ${cfg.reportTypeId} last ${days}d`,
        startDate,
        endDate,
        configuration: {
          adProduct: 'SPONSORED_PRODUCTS',
          groupBy: cfg.groupBy,
          columns: cfg.columns,
          reportTypeId: cfg.reportTypeId,
          timeUnit: 'SUMMARY',
          format: 'GZIP_JSON',
        },
      }),
    },
  };
}
function buildReportStatusRequest(creds, accessToken, profileId, reportId) {
  return {
    url: `${baseUrl()}/reporting/reports/${encodeURIComponent(reportId)}`,
    options: {
      method: 'GET',
      headers: scopedHeaders(creds, accessToken, profileId, REPORT_GET_MEDIA_TYPE),
    },
  };
}

/* ---------------- error mapping ---------------- */

function mapApiError(status, json) {
  const detail =
    json && (json.message || json.details)
      ? ` — ${json.message || json.details}`
      : json && json.error
        ? ` — ${json.error}`
        : '';
  if (status === 401) return `Amazon Ads rejected the access token (HTTP 401)${detail}`;
  if (status === 403) {
    return `Amazon Ads access denied (HTTP 403)${detail}. The profile may not be an advertiser profile, or the Ads app lacks access to it.`;
  }
  if (status === 429) return 'Amazon Ads rate limit hit (HTTP 429) — wait a moment and try again.';
  return `Amazon Ads request failed (HTTP ${status})${detail}`;
}

/* ---------------- profiles & campaigns ---------------- */

function slimProfile(p) {
  return {
    profileId: p.profileId,
    countryCode: p.countryCode || '',
    currencyCode: p.currencyCode || '',
    timezone: p.timezone || '',
    accountName: (p.accountInfo && p.accountInfo.name) || '',
    accountType: (p.accountInfo && p.accountInfo.type) || '',
  };
}
async function fetchProfiles(creds, fetchImpl, accessToken) {
  const r = await common.doFetch(fetchImpl, buildProfilesRequest(creds, accessToken));
  if (!r.ok) throw new Error(mapApiError(r.status, r.json));
  return Array.isArray(r.json) ? r.json.map(slimProfile) : [];
}
async function authedToken(creds, fetchImpl) {
  const missing = common.missingFields(creds, REQUIRED_FIELDS);
  if (missing.length) throw new Error(`Missing credentials: ${missing.join(', ')}.`);
  const token = await common.getAccessToken(creds, fetchImpl);
  if (!token.ok) throw new Error(token.message);
  return token.accessToken;
}
async function resolveProfileId(creds, fetchImpl, accessToken, profileId) {
  const wanted = String(profileId || (creds && creds.profileId) || '').trim();
  if (wanted) return wanted;
  const profiles = await fetchProfiles(creds, fetchImpl, accessToken);
  if (!profiles.length) throw new Error('No advertising profiles found for this app.');
  return String(profiles[0].profileId);
}

async function testConnection(creds, fetchImpl = fetch) {
  const missing = common.missingFields(creds, REQUIRED_FIELDS);
  if (missing.length) {
    return { ok: false, message: `Missing credentials: ${missing.join(', ')}.` };
  }
  const token = await common.getAccessToken(creds, fetchImpl);
  if (!token.ok) return { ok: false, message: token.message };
  try {
    const profiles = await fetchProfiles(creds, fetchImpl, token.accessToken);
    if (!profiles.length) {
      return { ok: false, message: 'Connected to Amazon Ads, but no advertising profiles were returned for this app.' };
    }
    // Report the first profile's identity in full — name, ID, country,
    // currency and timezone — so the owner can confirm at a glance
    // that the credentials point at the right advertiser account.
    const f = profiles[0];
    const bits = [`ID ${f.profileId}`];
    if (f.countryCode) bits.push(f.countryCode);
    if (f.currencyCode) bits.push(f.currencyCode);
    if (f.timezone) bits.push(f.timezone);
    const who = `“${f.accountName || f.profileId}” (${bits.join(' · ')})`;
    return {
      ok: true,
      message: profiles.length === 1
        ? `Connected — advertising profile ${who}.`
        : `Connected — ${profiles.length} advertising profiles found. First: ${who}.`,
      profiles,
    };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

async function listProfiles(creds, fetchImpl = fetch) {
  const accessToken = await authedToken(creds, fetchImpl);
  return fetchProfiles(creds, fetchImpl, accessToken);
}

function normalizeCampaign(c) {
  return {
    id: c.campaignId,
    name: c.name || '',
    state: c.state || '',
    targetingType: c.targetingType || null,
    budget: c.budget && typeof c.budget === 'object'
      ? (c.budget.budget ?? null)
      : (c.dailyBudget ?? null),
    budgetType: c.budget && typeof c.budget === 'object' ? (c.budget.budgetType || '') : (c.dailyBudget ? 'DAILY' : ''),
    startDate: c.startDate || null,
    endDate: c.endDate || null,
  };
}
async function listCampaigns(creds, profileId, fetchImpl = fetch) {
  const accessToken = await authedToken(creds, fetchImpl);
  const pid = await resolveProfileId(creds, fetchImpl, accessToken, profileId);
  const r = await common.doFetch(fetchImpl, buildCampaignsRequest(creds, accessToken, pid));
  if (!r.ok) throw new Error(mapApiError(r.status, r.json));
  const list = (r.json && (r.json.campaigns || r.json)) || [];
  return { profileId: pid, campaigns: (Array.isArray(list) ? list : []).map(normalizeCampaign) };
}

/**
 * The one Ads write Lumza exposes: enable/pause a Sponsored Products
 * campaign. The UI confirms with the user before calling this.
 */
async function setCampaignState(creds, profileId, campaignId, state, fetchImpl = fetch) {
  if (state !== 'ENABLED' && state !== 'PAUSED') throw new Error('State must be ENABLED or PAUSED.');
  const accessToken = await authedToken(creds, fetchImpl);
  const pid = await resolveProfileId(creds, fetchImpl, accessToken, profileId);
  const r = await common.doFetch(fetchImpl, buildCampaignStateRequest(creds, accessToken, pid, campaignId, state));
  if (!r.ok) throw new Error(mapApiError(r.status, r.json));
  const body = r.json || {};
  const inner = body.campaigns || body;
  const errors = Array.isArray(inner.error) ? inner.error : [];
  if (errors.length) {
    const first = errors[0] || {};
    throw new Error(`Amazon Ads could not update that campaign${first.errorMessage ? `: ${first.errorMessage}` : ''}.`);
  }
  return { profileId: pid, campaignId: String(campaignId), state };
}

/* ---------------- Reporting v3 ---------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeReportRow(row, type) {
  if (!row || typeof row !== 'object') return null;
  const num = (v) => (v == null || v === '' ? 0 : Number(v) || 0);
  const out = {
    campaignId: row.campaignId != null ? String(row.campaignId) : '',
    campaignName: row.campaignName || '',
    impressions: num(row.impressions),
    clicks: num(row.clicks),
    cost: num(row.cost),
    orders: num(row.purchases7d),
    sales: num(row.sales7d),
  };
  if (type === 'searchTerms') {
    out.adGroupId = row.adGroupId != null ? String(row.adGroupId) : '';
    out.adGroupName = row.adGroupName || '';
    out.searchTerm = row.searchTerm || '';
  }
  return out;
}

/**
 * Create a report, poll until COMPLETED, download and parse the gzipped
 * JSON. Poll cadence is env-tunable (ADS_REPORT_POLL_MS /
 * ADS_REPORT_POLL_MAX) so tests run instantly against a stub. Throws a
 * readable error on FAILURE status or timeout.
 */
async function fetchReport(creds, profileId, type, days, fetchImpl = fetch) {
  if (!REPORT_CONFIGS[type]) throw new Error('Unknown report type.');
  const dayCount = [7, 30, 60].includes(Number(days)) ? Number(days) : 30;
  const accessToken = await authedToken(creds, fetchImpl);
  const pid = await resolveProfileId(creds, fetchImpl, accessToken, profileId);

  const createRes = await common.doFetch(fetchImpl, buildReportCreateRequest(creds, accessToken, pid, type, dayCount));
  if (!createRes.ok || !createRes.json || !createRes.json.reportId) {
    throw new Error(mapApiError(createRes.status, createRes.json));
  }
  const reportId = String(createRes.json.reportId);

  const pollMs = Math.max(0, Number(process.env.ADS_REPORT_POLL_MS) || 3000);
  const pollMax = Math.max(1, Number(process.env.ADS_REPORT_POLL_MAX) || 30);
  let downloadUrl = null;
  let lastStatus = createRes.json.status || 'PENDING';
  for (let i = 0; i < pollMax && !downloadUrl; i++) {
    if (i > 0 || lastStatus === 'PENDING' || lastStatus === 'PROCESSING') {
      if (pollMs) await sleep(pollMs);
      const st = await common.doFetch(fetchImpl, buildReportStatusRequest(creds, accessToken, pid, reportId));
      if (!st.ok || !st.json) throw new Error(mapApiError(st.status, st.json));
      lastStatus = st.json.status || lastStatus;
      if (lastStatus === 'COMPLETED') downloadUrl = st.json.url || null;
      else if (lastStatus === 'FAILURE') {
        throw new Error(`Amazon Ads report failed${st.json.failureReason ? `: ${st.json.failureReason}` : ''}.`);
      }
    }
  }
  if (!downloadUrl) {
    throw new Error(`Amazon Ads report is still ${lastStatus.toLowerCase()} after waiting — try again in a minute.`);
  }

  const dl = await fetchImpl(downloadUrl);
  if (!dl.ok) throw new Error(`Could not download the Amazon Ads report (HTTP ${dl.status}).`);
  const buf = Buffer.from(await dl.arrayBuffer());
  let text;
  try {
    text = zlib.gunzipSync(buf).toString('utf8');
  } catch (e) {
    text = buf.toString('utf8'); // tolerate a non-gzipped body (stub / edge cases)
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error('Amazon Ads returned a report that could not be parsed.');
  }
  const rows = (Array.isArray(parsed) ? parsed : []).map((r) => normalizeReportRow(r, type)).filter(Boolean);
  const { startDate, endDate } = reportDateRange(dayCount);
  return { profileId: pid, reportId, type, days: dayCount, startDate, endDate, rows };
}

module.exports = {
  REQUIRED_FIELDS,
  SP_CAMPAIGNS_MEDIA_TYPE,
  REPORT_CONFIGS,
  baseUrl,
  buildProfilesRequest,
  buildCampaignsRequest,
  buildCampaignStateRequest,
  buildReportCreateRequest,
  buildReportStatusRequest,
  reportDateRange,
  mapApiError,
  testConnection,
  listProfiles,
  listCampaigns,
  normalizeCampaign,
  setCampaignState,
  fetchReport,
  normalizeReportRow,
};
