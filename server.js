'use strict';
/*
 * Lumza — Amazon product research + PPC tool powered by the official
 * Amazon Selling Partner API (Catalog + Product Pricing) and the Amazon
 * Ads API (profiles, campaigns, Reporting v3), with optional Bright Data
 * enrichment for ratings/review counts (Adbiyas Inc, Queens, New York,
 * USA). Node + Express + libSQL. No build step. The brand name is a DB
 * site setting (seeded "Lumza") — renaming it is an admin action, not a
 * code change.
 *
 * Three areas: public site / customer workspace (real login) / separate
 * admin.
 *
 * DATA HONESTY (a design rule, not a disclaimer): this app has NO Amazon
 * data of its own and seeds none. Every product, price and ad number
 * shown comes from a live call to Amazon using the admin's own API
 * credentials (lib/amazon-*.js). An unconnected provider answers a plain
 * generic "temporarily unavailable" state on the customer side — public
 * pages never mention admin or API-key state. The Opportunity Score is
 * a rule-based ESTIMATE computed from real API fields; it is labeled as
 * an estimate everywhere it appears, with its factors shown.
 */
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { db, DATA_DIR } = require('./lib/db');
const providersLib = require('./lib/providers');
const spapi = require('./lib/amazon-spapi');
const adsApi = require('./lib/amazon-ads');
const feesLib = require('./lib/fees');
const historyLib = require('./lib/history');
const productLib = require('./lib/product');
const productsLib = require('./lib/products');
const plansLib = require('./lib/plans');
const codesLib = require('./lib/codes');
const reportsLib = require('./lib/reports');
const offersLib = require('./lib/offers');
const dealsLib = require('./lib/deals');
const arbitrageLib = require('./lib/arbitrage');
const ebayLib = require('./lib/ebay');
const dsLib = require('./lib/aliexpress-ds');
const federatedLib = require('./lib/federated');

const PORT = process.env.PORT || 3000;

/* ---------------------------------- plans ---------------------------------- */
/* DB-driven (app_settings key 'plans'), seeded from these defaults on
 * first boot. liveCallsPerMonth caps live Amazon API actions (research
 * searches, ASIN lookups, enrichments, PPC reports). */
const DEFAULT_PLANS = {
  free:    { name: 'Free',    priceCents: 0,    liveCallsPerMonth: 10,  watchlistLimit: 5 },
  starter: { name: 'Starter', priceCents: 1900, liveCallsPerMonth: 100, watchlistLimit: 25 },
  growth:  { name: 'Growth',  priceCents: 4900, liveCallsPerMonth: 500, watchlistLimit: 100 },
  pro:     { name: 'Pro',     priceCents: 9900, liveCallsPerMonth: 2000, watchlistLimit: 500 },
};

function loadPlans() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key='plans'").get();
  if (row) {
    try {
      const parsed = JSON.parse(row.value);
      const out = {};
      for (const k of Object.keys(DEFAULT_PLANS)) {
        const p = parsed[k] || {};
        out[k] = {
          name: typeof p.name === 'string' && p.name ? p.name : DEFAULT_PLANS[k].name,
          priceCents: Number.isInteger(p.priceCents) && p.priceCents >= 0 ? p.priceCents : DEFAULT_PLANS[k].priceCents,
          liveCallsPerMonth: Number.isInteger(p.liveCallsPerMonth) && p.liveCallsPerMonth >= 0 ? p.liveCallsPerMonth : DEFAULT_PLANS[k].liveCallsPerMonth,
          watchlistLimit: Number.isInteger(p.watchlistLimit) && p.watchlistLimit >= 0 ? p.watchlistLimit : DEFAULT_PLANS[k].watchlistLimit,
        };
      }
      return out;
    } catch (e) { /* fall through to defaults */ }
  }
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('plans', ?)").run(JSON.stringify(DEFAULT_PLANS));
  return JSON.parse(JSON.stringify(DEFAULT_PLANS));
}
let PLANS = loadPlans();
function savePlans(next) {
  PLANS = next;
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('plans', ?)").run(JSON.stringify(PLANS));
}

/* ----------------------------- site settings ------------------------------- */
const DEFAULT_SITE = { brandName: 'Lumza', registrationOpen: true, maintenanceMode: false, announcement: '', supportEmail: 'info@adbiyas.com' };
function loadSite() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key='site'").get();
  if (row) {
    try {
      const p = JSON.parse(row.value) || {};
      return {
        brandName: typeof p.brandName === 'string' && p.brandName ? p.brandName : DEFAULT_SITE.brandName,
        registrationOpen: typeof p.registrationOpen === 'boolean' ? p.registrationOpen : DEFAULT_SITE.registrationOpen,
        maintenanceMode: typeof p.maintenanceMode === 'boolean' ? p.maintenanceMode : DEFAULT_SITE.maintenanceMode,
        announcement: typeof p.announcement === 'string' ? p.announcement.slice(0, 200) : DEFAULT_SITE.announcement,
        supportEmail: typeof p.supportEmail === 'string' && p.supportEmail ? p.supportEmail : DEFAULT_SITE.supportEmail,
      };
    } catch (e) { /* fall through to defaults */ }
  }
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('site', ?)").run(JSON.stringify(DEFAULT_SITE));
  return { ...DEFAULT_SITE };
}
let SITE = loadSite();
function saveSite(next) {
  SITE = next;
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('site', ?)").run(JSON.stringify(SITE));
}

/* ------------------------- arbitrage settings ------------------------------ */
/* Arbitrage Finder thresholds (app_settings key 'arbitrage'): eBay fee
 * %, per-order fee, shipping estimate, the opportunity bar and the
 * eBay/Walmart fetch-cache window. Admin-editable in Admin → Arbitrage;
 * validated by lib/arbitrage.js cleanSettings. */
function loadArbitrageSettings() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key='arbitrage'").get();
  if (row) {
    try {
      const p = JSON.parse(row.value);
      if (p && typeof p === 'object') return arbitrageLib.cleanSettings(p, arbitrageLib.DEFAULT_SETTINGS);
    } catch (e) { /* fall through to defaults */ }
  }
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('arbitrage', ?)")
    .run(JSON.stringify(arbitrageLib.DEFAULT_SETTINGS));
  return { ...arbitrageLib.DEFAULT_SETTINGS };
}
let ARB_SETTINGS = loadArbitrageSettings();
function saveArbitrageSettings(next) {
  ARB_SETTINGS = next;
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('arbitrage', ?)").run(JSON.stringify(ARB_SETTINGS));
}

/* ---------------------------- eBay settings ------------------------------ */
/* eBay module defaults (app_settings key 'ebay_settings'): the draft
 * condition/quantity preselects and the SEO title template. The
 * developer keys live in PROVIDER_CFG.ebay (Admin → Providers) and the
 * client store's OAuth tokens in app_settings 'ebay_connection'
 * (lib/ebay.js) — neither is ever exposed to customers. */
function loadEbaySettings() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key='ebay_settings'").get();
  if (row) {
    try {
      const p = JSON.parse(row.value);
      if (p && typeof p === 'object') return ebayLib.cleanSettings(p, ebayLib.DEFAULT_SETTINGS);
    } catch (e) { /* fall through to defaults */ }
  }
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('ebay_settings', ?)")
    .run(JSON.stringify(ebayLib.DEFAULT_SETTINGS));
  return { ...ebayLib.DEFAULT_SETTINGS };
}
let EBAY_SETTINGS = loadEbaySettings();
function saveEbaySettings(next) {
  EBAY_SETTINGS = next;
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('ebay_settings', ?)").run(JSON.stringify(EBAY_SETTINGS));
}

/* ---------------------------- provider settings ---------------------------- */
/* Provider API keys live ONLY here (app_settings key 'providers'), server
 * side. API responses expose per-field {set, last4} for secrets — never
 * the value. Config shapes:
 *   spapi:      { clientId, clientSecret, refreshToken, awsAccessKeyId,
 *                 awsSecretAccessKey, sellerId, marketplaceId }
 *   ads:        { clientId, clientSecret, refreshToken, profileId }
 *   brightdata: { apiToken, datasetId }                                  */
function loadProviderConfig() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key='providers'").get();
  if (row) {
    try {
      const p = JSON.parse(row.value);
      if (p && typeof p === 'object') return p;
    } catch (e) { /* fall through */ }
  }
  return {};
}
let PROVIDER_CFG = loadProviderConfig();
function saveProviderConfig(next) {
  PROVIDER_CFG = next;
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('providers', ?)").run(JSON.stringify(PROVIDER_CFG));
}
/* Last connection-test outcome per provider (app_settings key
 * 'provider_tests'): { ok, at, message }. Written by the admin Test
 * action; the customer UI uses it to distinguish "credentials saved"
 * from "connection verified" — a provider only counts as connected
 * for the PPC shell once a Test has passed. The message stored is the
 * tester's own readable result (profile names/IDs are not secrets). */
function loadProviderTests() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key='provider_tests'").get();
  if (row) {
    try {
      const p = JSON.parse(row.value);
      if (p && typeof p === 'object') return p;
    } catch (e) { /* fall through */ }
  }
  return {};
}
let PROVIDER_TESTS = loadProviderTests();
function recordProviderTest(id, result) {
  PROVIDER_TESTS = {
    ...PROVIDER_TESTS,
    [id]: { ok: Boolean(result && result.ok), at: new Date().toISOString(), message: String((result && (result.message || result.detail)) || '').slice(0, 300) },
  };
  db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('provider_tests', ?)").run(JSON.stringify(PROVIDER_TESTS));
}
function providerStatusList() {
  /* Customer-facing list: adminOnly providers (the Arbitrage Finder's
   * reader proxy) are internal fetch helpers, not data sources a
   * customer connects — they never appear here. Admin sees all of them
   * via providerAdminList(). */
  return providersLib.PROVIDER_DEFS.filter((def) => !def.adminOnly).map((def) => ({
    id: def.id, name: def.name, kind: def.kind,
    configured: providersLib.isConfigured(def, PROVIDER_CFG[def.id] || {}),
    testOk: PROVIDER_TESTS[def.id] ? PROVIDER_TESTS[def.id].ok : null,
    testedAt: PROVIDER_TESTS[def.id] ? PROVIDER_TESTS[def.id].at : null,
  }));
}
function providerAdminList() {
  return providersLib.PROVIDER_DEFS.map((def) => {
    const cfg = PROVIDER_CFG[def.id] || {};
    return {
      id: def.id, name: def.name, kind: def.kind,
      configured: providersLib.isConfigured(def, cfg),
      guide: Array.isArray(def.guide) ? def.guide : null,
      lastTest: PROVIDER_TESTS[def.id] || null,
      fields: def.fields.map((f) => {
        const v = typeof cfg[f.key] === 'string' ? cfg[f.key] : '';
        if (f.type === 'select') {
          return { key: f.key, label: f.label, type: 'select', options: f.options || [], set: true, value: v || f.default || '' };
        }
        return f.secret
          ? { key: f.key, label: f.label, type: 'password', set: v.length > 0, last4: v ? v.slice(-4) : '' }
          : { key: f.key, label: f.label, type: 'text', set: v.length > 0, value: v };
      }),
    };
  });
}
/* Customer-facing "not connected" error: deliberately generic. Public
 * pages must never mention admin screens or API keys (standing rule). */
const NOT_CONNECTED_MESSAGE = 'This feature is temporarily unavailable right now. Please try again later.';
function requireProvider(providerId) {
  const def = providersLib.providerDef(providerId);
  if (!def) throw new Error('That data provider is not available.');
  const cfg = PROVIDER_CFG[def.id] || {};
  if (!providersLib.isConfigured(def, cfg)) {
    const err = new Error(NOT_CONNECTED_MESSAGE);
    err.status = 503;
    err.code = 'NOT_CONNECTED';
    throw err;
  }
  return { def, cfg };
}

/* --------------------------------- helpers --------------------------------- */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const isEmail = (v) => typeof v === 'string' && v.length <= 160 && EMAIL_RE.test(v.trim());
const cleanEmail = (v) => String(v || '').trim().toLowerCase();
const newToken = () => crypto.randomBytes(32).toString('hex');
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const escHtml = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const intOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const centsOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Math.round(Number(v)));
const ASIN_RE = /^[A-Z0-9]{10}$/;
const cleanAsin = (v) => {
  const s = String(v || '').trim().toUpperCase();
  return ASIN_RE.test(s) ? s : null;
};

function makeSession(kind, accountId) {
  const token = newToken();
  const expires = Date.now() + 7 * 24 * 60 * 60 * 1000;
  db.prepare('INSERT INTO sessions (token, kind, account_id, expires_at) VALUES (?,?,?,?)').run(token, kind, accountId, expires);
  return token;
}
function sessionTokenFrom(req) {
  const m = /(?:^|;\s*)es_session=([^;]+)/.exec(req.headers.cookie || '');
  return m ? decodeURIComponent(m[1]) : null;
}
function sessionFrom(req, kind) {
  const token = sessionTokenFrom(req);
  if (!token) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token=? AND kind=?').get(token, kind);
  if (!s || s.expires_at < Date.now()) return null;
  return s;
}
function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie', `es_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`);
}
function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'es_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}
function requireCustomer(req, res, next) {
  const s = sessionFrom(req, 'customer');
  if (!s) return res.status(401).json({ error: 'Please log in to continue.' });
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(s.account_id);
  if (!u) return res.status(401).json({ error: 'Please log in to continue.' });
  if (u.status === 'suspended') return res.status(403).json({ error: 'This account is suspended. Please contact support.' });
  req.user = u;
  next();
}
function requireAdmin(req, res, next) {
  const s = sessionFrom(req, 'admin');
  if (!s) return res.status(401).json({ error: 'Please log in to continue.' });
  const a = db.prepare('SELECT * FROM admins WHERE id=?').get(s.account_id);
  if (!a) return res.status(401).json({ error: 'Please log in to continue.' });
  req.admin = a;
  next();
}
/* Machine auth for the ingest endpoint ONLY (POST /api/admin/ingest):
 * when the LUMZA_INGEST_KEY env var is set, a request carrying an
 * `x-ingest-key` header equal to it is accepted without an admin
 * session — so the daily ingest cron can grow the product database
 * without holding the admin password. The compare is constant-time.
 * An unset env var disables this path entirely; a present-but-wrong
 * key is refused outright (no fall-through to session auth); every
 * other admin route still requires a real admin session. */
function requireAdminOrIngestKey(req, res, next) {
  const given = req.get('x-ingest-key');
  if (given != null) {
    const expected = process.env.LUMZA_INGEST_KEY || '';
    const a = Buffer.from(String(given));
    const b = Buffer.from(expected);
    if (expected && a.length === b.length && crypto.timingSafeEqual(a, b)) {
      req.ingestKeyAuth = true;
      return next();
    }
    return res.status(401).json({ error: 'Invalid ingest key.' });
  }
  return requireAdmin(req, res, next);
}
/* Either an admin session OR a customer session (the VA works from the
 * customer workspace; the owner manages from admin). Used only by the
 * eBay connect-link endpoint — generating the link needs no secrets and
 * the link itself is useless without the store owner's eBay sign-in. */
function requireAdminOrCustomer(req, res, next) {
  const as = sessionFrom(req, 'admin');
  if (as) {
    const a = db.prepare('SELECT * FROM admins WHERE id=?').get(as.account_id);
    if (a) { req.admin = a; return next(); }
  }
  const cs = sessionFrom(req, 'customer');
  if (cs) {
    const u = db.prepare('SELECT * FROM users WHERE id=?').get(cs.account_id);
    if (u && u.status !== 'suspended') { req.user = u; return next(); }
  }
  return res.status(401).json({ error: 'Please log in to continue.' });
}
function publicUser(u) {
  const info = plansLib.planInfo(u, PLANS);
  return {
    id: u.id, email: u.email, name: u.name, plan: u.plan, planStatus: u.plan_status,
    planExpiresAt: u.plan_expires_at,
    planRequested: u.plan_requested, createdAt: u.created_at,
    planRequestPriceCents: u.plan_request_price_cents,
    planDiscountCents: u.plan_discount_cents || 0,
    effectivePlan: info.effectivePlan,
    compPlan: info.compPlan, compUntil: info.compUntil, compActive: info.compActive,
    discountPct: info.discountPct,
  };
}
function callsThisMonth(ownerId) {
  return db.prepare("SELECT COUNT(*) AS n FROM search_calls WHERE owner_id=? AND created_at >= datetime('now','start of month')").get(ownerId).n;
}
function watchlistCount(ownerId) {
  return db.prepare('SELECT COUNT(*) AS n FROM watchlist WHERE owner_id=?').get(ownerId).n;
}

/* --------------------------- plan activation ------------------------------- */
function activatePlan(userId, planKey, durationDays) {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  if (!user || !PLANS[planKey]) return null;
  let expiresAt = null;
  if (durationDays && Number(durationDays) > 0) {
    expiresAt = new Date(Date.now() + Number(durationDays) * 24 * 3600 * 1000).toISOString();
  }
  db.prepare(`UPDATE users SET plan=?, plan_status='active', plan_expires_at=?,
    plan_requested=NULL, plan_request_price_cents=NULL, plan_requested_at=NULL
    WHERE id=?`).run(planKey, expiresAt, userId);
  return db.prepare('SELECT * FROM users WHERE id=?').get(userId);
}

/* ---------------------------- password reset ------------------------------- */
/* Same pattern as the sibling apps: the raw token is SHA-256-hashed at
 * rest, links expire in 1 hour and are single-use, and /forgot ALWAYS
 * answers the same generic 200 (no account enumeration). v1 has no email
 * delivery wired: the reset link is logged server-side for the operator.
 * When EXPOSE_RESET_TOKEN=1 (tests only) the token is also returned in
 * the JSON so the flow can be exercised end-to-end. */
function publicBase(req) {
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0];
  return `${proto}://${req.headers.host}`;
}
function createReset(kind, email) {
  const table = kind === 'admin' ? 'admins' : 'users';
  const acct = db.prepare(`SELECT * FROM ${table} WHERE email=?`).get(email);
  if (!acct) return null;
  const raw = newToken();
  db.prepare('DELETE FROM password_resets WHERE kind=? AND account_id=? AND used_at IS NULL').run(kind, acct.id);
  db.prepare('INSERT INTO password_resets (kind, account_id, token_hash, expires_at) VALUES (?,?,?,?)')
    .run(kind, acct.id, sha256(raw), Date.now() + 60 * 60 * 1000);
  return raw;
}
function deliverResetLink(req, kind, email, raw) {
  const link = `${publicBase(req)}/#/${kind === 'admin' ? 'admin-reset' : 'reset'}/${raw}`;
  console.log(`[password-reset] ${kind} reset link for ${email}: ${link} (email delivery is not configured in v1 — link logged for the operator)`);
}
function consumeReset(kind, token, newPassword) {
  const minLen = kind === 'admin' ? 10 : 8;
  if (typeof newPassword !== 'string' || newPassword.length < minLen || newPassword.length > 72) {
    return { error: `Password must be ${minLen}–72 characters.` };
  }
  const row = token
    ? db.prepare('SELECT * FROM password_resets WHERE token_hash=? AND kind=?').get(sha256(token), kind)
    : null;
  if (!row || row.used_at || row.expires_at < Date.now()) {
    return { error: 'This reset link is invalid or has expired. Please request a new one.' };
  }
  const table = kind === 'admin' ? 'admins' : 'users';
  db.prepare(`UPDATE ${table} SET password_hash=? WHERE id=?`).run(bcrypt.hashSync(newPassword, 10), row.account_id);
  db.prepare("UPDATE password_resets SET used_at=datetime('now') WHERE id=?").run(row.id);
  db.prepare('DELETE FROM sessions WHERE kind=? AND account_id=?').run(kind, row.account_id);
  return { ok: true };
}

/* ---------------------------------- app ------------------------------------ */
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));

/* ------------------------------ public API --------------------------------- */
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.get('/api/site', (req, res) => res.json({
  brandName: SITE.brandName, supportEmail: SITE.supportEmail,
  announcement: SITE.announcement, registrationOpen: SITE.registrationOpen,
  providers: providerStatusList(),
}));
app.get('/api/plans', (req, res) => res.json({ plans: PLANS }));
/* Public fee-reference tables for the standalone Profit Calculator.
 * These are the PUBLISHED Amazon fee schedules transcribed in
 * lib/fees.js — no secrets, no account data. The client reuses them
 * for manual (no-ASIN) profit estimates; every figure derived from
 * them is labelled "estimate" by the caller. */
app.get('/api/calc/reference', (req, res) => res.json({
  label: 'estimate',
  basis: 'Amazon published fee schedule (US, 2025) — estimate',
  referral: {
    rules: feesLib.REFERRAL_RULES.map((r) => ({ category: r.category, match: r.match, pct: r.pct, minFeeCents: r.minFeeCents, ...(r.lowPrice ? { lowPrice: r.lowPrice } : {}) })),
    default: feesLib.REFERRAL_DEFAULT,
  },
  fba: {
    dimWeightDivisor: 139,
    sizeTierLimits: feesLib.SIZE_TIER_LIMITS,
    smallStandardBands: feesLib.SMALL_STANDARD_BANDS,
    largeStandardBands: feesLib.LARGE_STANDARD_BANDS,
    largeStandardAbove3Lb: feesLib.FBA_FORMULAS.largeStandardAbove3Lb,
    largeBulky: feesLib.FBA_FORMULAS.largeBulky,
    extraLarge: feesLib.FBA_FORMULAS.extraLarge,
  },
}));
app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(`User-agent: *\nAllow: /\nSitemap: ${publicBase(req)}/sitemap.xml\n`);
});
app.get('/sitemap.xml', (req, res) => {
  const base = publicBase(req);
  const urls = ['/', '/#/pricing', '/#/signup', '/#/login', '/#/privacy', '/#/terms', '/#/refund', '/#/app/research', '/#/app/finder', '/#/app/finder/deals', '/#/app/calculator', '/#/app/arbitrage', '/#/app/ebay', '/#/app/ebay-pro', '/#/app/deals', '/#/app/reports'];
  res.type('application/xml').send(
    '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls.map((u) => `  <url><loc>${base}${u}</loc></url>`).join('\n') + '\n</urlset>\n');
});

/* ------------------------------ customer auth ------------------------------ */
app.post('/api/auth/signup', (req, res) => {
  if (!SITE.registrationOpen) return res.status(403).json({ error: 'Registration is currently closed.' });
  const name = String((req.body && req.body.name) || '').trim().slice(0, 80);
  const email = cleanEmail(req.body && req.body.email);
  const password = req.body && req.body.password;
  if (!isEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
    return res.status(400).json({ error: 'Password must be 8–72 characters.' });
  }
  if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) {
    return res.status(409).json({ error: 'An account with this email already exists. Please log in.' });
  }
  const info = db.prepare('INSERT INTO users (email, name, password_hash) VALUES (?,?,?)')
    .run(email, name, bcrypt.hashSync(password, 10));
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(info.lastInsertRowid);
  setSessionCookie(res, makeSession('customer', user.id));
  res.status(201).json({ user: publicUser(user) });
});
app.post('/api/auth/login', (req, res) => {
  const email = cleanEmail(req.body && req.body.email);
  const password = String((req.body && req.body.password) || '');
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  if (!u || !bcrypt.compareSync(password, u.password_hash)) {
    if (!u && db.prepare('SELECT id FROM admins WHERE email=?').get(email)) {
      return res.status(401).json({ error: 'This email is registered as an admin account — please use the admin login instead.' });
    }
    return res.status(401).json({ error: 'Email or password does not match our records.' });
  }
  if (u.status === 'suspended') return res.status(403).json({ error: 'This account is suspended. Please contact support.' });
  setSessionCookie(res, makeSession('customer', u.id));
  res.json({ user: publicUser(u) });
});
app.post('/api/auth/logout', (req, res) => {
  const t = sessionTokenFrom(req);
  if (t) db.prepare("DELETE FROM sessions WHERE token=? AND kind='customer'").run(t);
  clearSessionCookie(res);
  res.json({ ok: true });
});
app.get('/api/auth/me', requireCustomer, (req, res) => res.json({ user: publicUser(req.user) }));
app.post('/api/auth/forgot', (req, res) => {
  const email = cleanEmail(req.body && req.body.email);
  const raw = isEmail(email) ? createReset('customer', email) : null;
  if (raw) deliverResetLink(req, 'customer', email, raw);
  const out = { ok: true, message: 'If an account exists for that email, a password reset link has been created.' };
  if (raw && process.env.EXPOSE_RESET_TOKEN === '1') out.devResetToken = raw;
  res.json(out);
});
app.post('/api/auth/reset', (req, res) => {
  const r = consumeReset('customer', req.body && req.body.token, req.body && req.body.password);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ ok: true });
});
app.post('/api/auth/change-password', requireCustomer, (req, res) => {
  const cur = String((req.body && req.body.currentPassword) || '');
  const next = req.body && req.body.newPassword;
  if (!bcrypt.compareSync(cur, req.user.password_hash)) return res.status(400).json({ error: 'Current password is incorrect.' });
  if (typeof next !== 'string' || next.length < 8 || next.length > 72) return res.status(400).json({ error: 'New password must be 8–72 characters.' });
  db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(next, 10), req.user.id);
  res.json({ ok: true });
});

/* ------------------------- live-call allowance ----------------------------- */
function callState(user) {
  const plan = PLANS[plansLib.effectivePlanKey(user)] || PLANS.free;
  const used = callsThisMonth(user.id);
  return { used, cap: plan.liveCallsPerMonth, remaining: Math.max(0, plan.liveCallsPerMonth - used), planName: plan.name };
}
function capError(st) {
  return {
    status: 402,
    body: {
      error: `You have used all ${st.cap} live Amazon calls included in your ${st.planName} plan this month (${st.used}/${st.cap}). The allowance resets on the 1st, or upgrade your plan for more.`,
      code: 'CALL_LIMIT', calls: st,
    },
  };
}
function checkCap(req, res) {
  const st = callState(req.user);
  if (st.remaining <= 0) { const c = capError(st); res.status(c.status).json(c.body); return null; }
  return st;
}
function recordCall(userId, provider, keyword) {
  db.prepare('INSERT INTO search_calls (owner_id, provider, keyword) VALUES (?,?,?)').run(userId, provider, keyword || '');
}
function providerOr503(req, res, providerId) {
  try { return requireProvider(providerId); } catch (e) {
    res.status(e.status || 503).json({ error: e.message, code: e.code });
    return null;
  }
}

app.get('/api/overview', requireCustomer, (req, res) => {
  const effKey = plansLib.effectivePlanKey(req.user);
  const plan = PLANS[effKey] || PLANS.free;
  res.json({
    user: publicUser(req.user),
    plan: { key: effKey, ...plan },
    planInfo: plansLib.planInfo(req.user, PLANS),
    calls: callState(req.user),
    watchlist: { count: watchlistCount(req.user.id), limit: plan.watchlistLimit },
    providers: providerStatusList(),
  });
});

/* -------------------------------- research --------------------------------- */
/*
 * Keyword research: SP-API Catalog search, then ONE batched Competitive
 * Pricing call for the page's ASINs (price, offer counts, pricing-side
 * sales ranks). The Opportunity Score merges the two — every input is a
 * real API field; the score itself is a labeled estimate.
 */
app.post('/api/research/keyword', requireCustomer, async (req, res) => {
  const b = req.body || {};
  const keyword = String(b.keyword || '').trim().slice(0, 120);
  if (!keyword) return res.status(400).json({ error: 'Enter a keyword to search.' });
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return;
  if (!checkCap(req, res)) return;
  const pageSize = Math.min(20, Math.max(1, intOrNull(b.pageSize) || 20));
  try {
    const found = await spapi.catalogSearch(provider.cfg, keyword, pageSize);
    let pricing = {};
    if (found.items.length) {
      try {
        pricing = await spapi.competitivePricing(provider.cfg, found.items.map((i) => i.asin));
      } catch (e) { pricing = {}; /* catalog results still stand on their own */ }
    }
    const items = found.items.map((it) => {
      const p = pricing[it.asin] || null;
      const priceCents = p ? p.priceCents : null;
      const totalOffers = p ? p.totalOffers : null;
      const bestRank = it.bestRank != null ? it.bestRank : (p ? p.bestRank : null);
      return {
        ...it,
        priceCents,
        listingPriceCents: p ? p.listingPriceCents : null,
        shippingCents: p ? p.shippingCents : null,
        currency: p ? p.currency : 'USD',
        totalOffers,
        offerCounts: p ? p.offerCounts : null,
        bestRank,
        opportunity: providersLib.opportunityScore({ bestRank, bestRankTitle: it.bestRankTitle, reviewCount: null, totalOffers, priceCents }),
      };
    });
    // Grow the product index with everything this live search saw, so
    // the Finder can browse it later without another Amazon call. An
    // ingestion failure must never fail the research response.
    try {
      const mid = spapi.marketplaceIdOf(provider.cfg);
      productsLib.upsertProducts(db, items.map((it) => productsLib.rowFromItem(it, it)), 'spapi', mid);
    } catch (e) { /* index update is best-effort */ }
    recordCall(req.user.id, 'spapi', keyword);
    res.json({ keyword, total: found.total, items, calls: callState(req.user) });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon request failed.' });
  }
});

/* Query-string money for the profit calculator: dollars in the URL
 * (?cost=12.50&ship=2&prep=0.50&storage=0.20), cents inside the app. */
const dollarsToCents = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};

/* ASIN lookup: full catalog record + competitive pricing + item offers,
 * assembled into the unified product model (lib/product.js) with the
 * SellerAmp-style analysis block and the Keepa-style history summary.
 * Viewing the page also records a history snapshot from the SAME live
 * responses — no extra Amazon calls. Optional ?cost=&ship=&prep=
 * &storage= (dollars) make the server compute the profit block too. */
app.get('/api/research/asin/:asin', requireCustomer, async (req, res) => {
  const asin = cleanAsin(req.params.asin);
  if (!asin) return res.status(400).json({ error: 'That does not look like a valid ASIN (10 letters/digits).' });
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return;
  if (!checkCap(req, res)) return;
  try {
    const item = await spapi.catalogGetItem(provider.cfg, asin);
    let pricing = null;
    let offers = null;
    try {
      const batch = await spapi.competitivePricing(provider.cfg, [asin]);
      pricing = batch[asin] || null;
    } catch (e) { pricing = null; }
    try {
      offers = await spapi.itemOffers(provider.cfg, asin);
    } catch (e) { offers = null; }
    const mergedItem = {
      ...item,
      bestRank: item.bestRank != null ? item.bestRank : (pricing ? pricing.bestRank : null),
    };
    const product = productLib.buildProductModel(mergedItem, pricing, offers);
    const mid = spapi.marketplaceIdOf(provider.cfg);
    // History snapshot from the live values just fetched (throttled
    // against identical repeats inside lib/history.js).
    historyLib.recordSnapshot(db, asin, mid, historyLib.extractSnapshotValues(mergedItem, pricing, offers));
    // Offers & Buy Box cache from the SAME live offers response — no
    // extra Amazon call; /api/research/asin/:asin/offers serves this
    // as "cached" inside its freshness window.
    if (offers) {
      try { offersLib.recordOfferSnapshot(db, asin, mid, offers); } catch (e) { /* offers cache is best-effort */ }
    }
    // The viewed product also joins the product index (best-effort).
    try {
      productsLib.upsertProducts(db, [productsLib.rowFromProductModel(product)], 'spapi', mid);
    } catch (e) { /* index update is best-effort */ }
    product.history = historyLib.historySummary(db, asin, mid);
    product.tracked = historyLib.isTracked(db, req.user.id, asin, mid);
    // SellerAmp-style profit, computed server-side when the request
    // supplies the seller's own cost inputs (dollars in the query).
    const costCents = dollarsToCents(req.query.cost);
    if (costCents != null && product.currentPrice != null) {
      product.analysis.profit = feesLib.calculateProfit({
        priceCents: product.currentPrice,
        costCents,
        shippingCents: dollarsToCents(req.query.ship) || 0,
        prepCents: dollarsToCents(req.query.prep) || 0,
        storageCents: dollarsToCents(req.query.storage) || 0,
        referralPct: product.analysis.referralPct,
        referralMinCents: product.analysis.referralMinCents,
        fbaFeeCents: product.analysis.fbaFeeCents || 0,
      });
      product.analysis.costInputs = {
        costCents,
        shippingCents: dollarsToCents(req.query.ship) || 0,
        prepCents: dollarsToCents(req.query.prep) || 0,
        storageCents: dollarsToCents(req.query.storage) || 0,
      };
    }
    product.opportunity = providersLib.opportunityScore({
      bestRank: product.bestRank, bestRankTitle: product.bestRankTitle,
      reviewCount: null, totalOffers: product.totalOffers, priceCents: product.currentPrice,
    });
    recordCall(req.user.id, 'spapi', asin);
    res.json({
      product,
      enrichment: { available: providersLib.isConfigured(providersLib.providerDef('brightdata'), PROVIDER_CFG.brightdata || {}) },
      calls: callState(req.user),
    });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon request failed.' });
  }
});

/* ------------------------- Offers & Buy Box ------------------------------ */
/*
 * GET /api/research/asin/:asin/offers — the featured (Buy Box) price,
 * the offer count, the lowest price and the seller offers list for one
 * ASIN, from the Pricing API's Item Offers response.
 *
 * Cache rule (lib/offers.js): a stored snapshot younger than 10
 * minutes is served as source "cached" with NO Amazon call and NO plan
 * allowance used. An older/missing snapshot — or ?refresh=1 — makes
 * one live Item Offers call (cap-checked, recorded), stores it, and
 * serves it as source "live". A field Amazon did not return is null
 * and renders as unavailable — never inferred from another price.
 */
app.get('/api/research/asin/:asin/offers', requireCustomer, async (req, res) => {
  const asin = cleanAsin(req.params.asin);
  if (!asin) return res.status(400).json({ error: 'That does not look like a valid ASIN (10 letters/digits).' });
  const mid = currentMarketplaceId();
  const force = req.query.refresh === '1' || req.query.refresh === 'true';
  const cached = offersLib.latestOfferSnapshot(db, asin, mid);
  if (cached && !force && offersLib.isFresh(cached)) {
    return res.json({ ...cached, source: 'cached', calls: callState(req.user) });
  }
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return;
  if (!checkCap(req, res)) return;
  try {
    const offers = await spapi.itemOffers(provider.cfg, asin);
    offersLib.recordOfferSnapshot(db, asin, mid, offers);
    recordCall(req.user.id, 'spapi', asin);
    const fresh = offersLib.latestOfferSnapshot(db, asin, mid);
    if (!fresh) {
      // Amazon answered but returned no offer data at all for this
      // ASIN — an honest empty state, not a fabricated Buy Box.
      return res.json({
        asin, marketplaceId: mid, capturedAt: null, source: 'live',
        buyBox: null, totalOfferCount: null, lowestPriceCents: null, offers: [],
        calls: callState(req.user),
      });
    }
    res.json({ ...fresh, source: 'live', calls: callState(req.user) });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon request failed.' });
  }
});

/* ------------------------- tracking & history ------------------------------ */
/*
 * Keepa-style tracking: POST /api/tracked starts tracking an ASIN (and
 * records a snapshot when the caller passes the live values it just
 * saw); GET /api/tracked lists the customer's tracked ASINs with their
 * latest snapshot; DELETE stops tracking (history is kept — it is
 * marketplace fact, shared by everyone tracking the ASIN).
 * GET /api/asin/:asin/history returns the snapshot series for charts.
 * History begins at first capture — nothing is backfilled.
 */
function currentMarketplaceId() {
  return spapi.marketplaceIdOf(PROVIDER_CFG.spapi || {});
}
app.post('/api/tracked', requireCustomer, (req, res) => {
  const b = req.body || {};
  const asin = cleanAsin(b.asin);
  if (!asin) return res.status(400).json({ error: 'A valid ASIN is required.' });
  const mid = currentMarketplaceId();
  const { row, alreadyTracked } = historyLib.addTracked(db, req.user.id, asin, mid, { title: b.title, imageUrl: b.imageUrl });
  const values = {
    priceCents: centsOrNull(b.priceCents),
    buyboxCents: centsOrNull(b.buyBoxCents != null ? b.buyBoxCents : b.buyboxCents),
    lowestCents: centsOrNull(b.lowestCents),
    totalOffers: intOrNull(b.totalOffers),
    bestRank: intOrNull(b.bestRank),
    bestRankTitle: b.bestRankTitle ? String(b.bestRankTitle).slice(0, 160) : null,
  };
  if (Object.values(values).some((v) => v != null)) {
    historyLib.recordSnapshot(db, asin, mid, values);
  }
  res.status(alreadyTracked ? 200 : 201).json({ tracked: historyLib.trackedRowOut(db, row), alreadyTracked });
});
app.get('/api/tracked', requireCustomer, (req, res) => {
  res.json({ items: historyLib.listTracked(db, req.user.id) });
});
app.delete('/api/tracked/:asin', requireCustomer, (req, res) => {
  const asin = cleanAsin(req.params.asin);
  if (!asin) return res.status(400).json({ error: 'A valid ASIN is required.' });
  if (!historyLib.removeTracked(db, req.user.id, asin, currentMarketplaceId())) {
    return res.status(404).json({ error: 'That ASIN is not in your tracked list.' });
  }
  res.json({ ok: true });
});
app.get('/api/asin/:asin/history', requireCustomer, (req, res) => {
  const asin = cleanAsin(req.params.asin);
  if (!asin) return res.status(400).json({ error: 'That does not look like a valid ASIN (10 letters/digits).' });
  const mid = currentMarketplaceId();
  res.json({
    asin,
    marketplaceId: mid,
    points: historyLib.getSnapshots(db, asin, mid),
    summary: historyLib.historySummary(db, asin, mid),
  });
});

/* ---------------------------- product index ------------------------------ */
/*
 * Our own accumulated product database (lib/products.js). The Finder
 * browses THIS — server-side search, filters and pagination over every
 * product live research, ASIN views and bulk ingestion have ever seen —
 * instead of being limited to the 20 results of one live SP-API call.
 * Browsing the index costs no live call and no plan allowance.
 */
app.get('/api/products/search', requireCustomer, (req, res) => {
  const q = req.query || {};
  const out = productsLib.searchProducts(db, {
    q: typeof q.q === 'string' ? q.q.slice(0, 200) : '',
    brand: typeof q.brand === 'string' ? q.brand.slice(0, 160) : '',
    category: typeof q.category === 'string' ? q.category.slice(0, 160) : '',
    marketplaceId: typeof q.marketplace === 'string' ? q.marketplace.slice(0, 40) : '',
    minPriceCents: dollarsToCents(q.minPrice),
    maxPriceCents: dollarsToCents(q.maxPrice),
    maxRank: intOrNull(q.maxRank),
    sort: typeof q.sort === 'string' ? q.sort : 'rank',
    page: intOrNull(q.page),
    pageSize: intOrNull(q.pageSize),
    // Cursor mode (keyset pagination) engages when the client sends
    // ?cursor= — '' starts the walk, the returned nextCursor continues
    // it. Absent entirely = the classic page mode.
    ...(typeof q.cursor === 'string' ? { cursor: q.cursor.slice(0, 512) } : {}),
  });
  // Same labelled estimate the live research cards show, computed from
  // the indexed (real) fields — the score itself is never stored.
  for (const it of out.items) {
    it.opportunity = providersLib.opportunityScore({
      bestRank: it.bestRank, bestRankTitle: it.category,
      reviewCount: it.reviewCount, totalOffers: it.totalOffers, priceCents: it.priceCents,
    });
  }
  res.json(out);
});
app.get('/api/products/facets', requireCustomer, (req, res) => {
  const q = req.query || {};
  res.json(productsLib.productFacets(db, {
    q: typeof q.q === 'string' ? q.q.slice(0, 200) : '',
    brand: typeof q.brand === 'string' ? q.brand.slice(0, 160) : '',
    category: typeof q.category === 'string' ? q.category.slice(0, 160) : '',
    marketplaceId: typeof q.marketplace === 'string' ? q.marketplace.slice(0, 40) : '',
    minPriceCents: dollarsToCents(q.minPrice),
    maxPriceCents: dollarsToCents(q.maxPrice),
    maxRank: intOrNull(q.maxRank),
  }));
});
app.get('/api/products/stats', requireCustomer, (req, res) => {
  res.json(productsLib.productStats(db));
});
/* Federated LIVE search (lib/federated.js): the local index plus a
 * live Amazon catalog search, eBay Browse and the AliExpress page
 * fetch in one merged, source-labelled list. The Amazon leg is a real
 * live call, so it is cap-checked and recorded exactly like keyword
 * research; its results are upserted into the index (the local layer
 * grows with every live search). When SP-API is not connected the
 * Amazon leg simply reports 'off' — the other sources still answer,
 * and the customer copy never mentions keys or admin screens. */
app.get('/api/products/live-search', requireCustomer, async (req, res) => {
  const q = typeof (req.query || {}).q === 'string' ? req.query.q.trim().slice(0, 200) : '';
  if (!q) return res.status(400).json({ error: 'Enter a keyword to search.' });
  const limit = Math.min(50, Math.max(1, intOrNull((req.query || {}).limit) || 24));
  let amazonSearch = null;
  let amazonOff = null;
  const spDef = providersLib.providerDef('spapi');
  if (spDef && providersLib.isConfigured(spDef, PROVIDER_CFG.spapi || {})) {
    if (callState(req.user).remaining <= 0) {
      // Cap exhausted: the free sources still answer; only the live
      // Amazon leg sits this one out, labelled honestly.
      amazonOff = { status: 'limit', message: 'Live Amazon search paused — this month’s live-call allowance is used up' };
    } else {
      const cfg = PROVIDER_CFG.spapi;
      amazonSearch = async (query, n) => {
        const found = await spapi.catalogSearch(cfg, query, n);
        let pricing = {};
        if (found.items.length) {
          try { pricing = await spapi.competitivePricing(cfg, found.items.map((i) => i.asin)); } catch (e) { pricing = {}; }
        }
        const items = found.items.map((it) => {
          const p = pricing[it.asin] || null;
          return {
            ...it,
            priceCents: p ? p.priceCents : null,
            totalOffers: p ? p.totalOffers : null,
            bestRank: it.bestRank != null ? it.bestRank : (p ? p.bestRank : null),
          };
        });
        try {
          const mid = spapi.marketplaceIdOf(cfg);
          productsLib.upsertProducts(db, items.map((it) => productsLib.rowFromItem(it, it)), 'spapi', mid);
        } catch (e) { /* index update is best-effort */ }
        recordCall(req.user.id, 'spapi', query);
        return items;
      };
    }
  }
  const out = await federatedLib.liveSearch(db, {
    q, limit,
    amazonSearch,
    amazonOff,
    ebayCfg: PROVIDER_CFG.ebay || null,
    proxyKey: readerProxyKey(),
  });
  res.json({ ...out, calls: callState(req.user) });
});

/* Deals over the product index (lib/deals.js): products whose current
 * price is below a price Lumza previously recorded for them in
 * asin_snapshots, or whose lowest offer undercuts their Buy Box. No
 * list price exists anywhere in Lumza, so no discount is ever shown
 * against one. The response carries per-category DEAL counts
 * (facets) computed with the same qualification, so the Finder strip
 * can browse deals category-wise. Browsing costs no live call. */
app.get('/api/finder/deals', requireCustomer, (req, res) => {
  const q = req.query || {};
  const out = dealsLib.searchDeals(db, {
    q: typeof q.q === 'string' ? q.q.slice(0, 200) : '',
    category: typeof q.category === 'string' ? q.category.slice(0, 160) : '',
    marketplaceId: typeof q.marketplace === 'string' ? q.marketplace.slice(0, 40) : '',
    sort: typeof q.sort === 'string' ? q.sort : 'biggest_drop',
    page: intOrNull(q.page),
    pageSize: intOrNull(q.pageSize),
  });
  for (const it of out.rows) {
    it.opportunity = providersLib.opportunityScore({
      bestRank: it.bestRank, bestRankTitle: it.category,
      reviewCount: it.reviewCount, totalOffers: it.totalOffers, priceCents: it.priceCents,
    });
  }
  res.json(out);
});

/* --------------------------- reports & CSV export -------------------------- */
/*
 * Downloads built by lib/reports.js from data Lumza actually holds:
 *   GET  /api/export/finder.csv   — the accumulated product index,
 *                                   same filters as the Finder.
 *   GET  /api/export/tracked.csv  — every recorded snapshot for the
 *                                   customer's tracked ASINs.
 *   POST /api/export/search.csv   — one LIVE keyword search, exported.
 *                                   Cap-checked and recorded exactly
 *                                   like /api/research/keyword.
 * Every file carries a Source column (live / stored provider /
 * snapshot); money blanks mean "never returned", never zero.
 */
function sendCsv(res, namePrefix, csv) {
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="lumza-${namePrefix}-${stamp}.csv"`);
  res.send(csv);
}
function finderOptsFromQuery(q) {
  return {
    q: typeof q.q === 'string' ? q.q.slice(0, 200) : '',
    brand: typeof q.brand === 'string' ? q.brand.slice(0, 160) : '',
    category: typeof q.category === 'string' ? q.category.slice(0, 160) : '',
    minPriceCents: dollarsToCents(q.minPrice),
    maxPriceCents: dollarsToCents(q.maxPrice),
    maxRank: intOrNull(q.maxRank),
    sort: typeof q.sort === 'string' ? q.sort : 'rank',
  };
}
app.get('/api/export/finder.csv', requireCustomer, (req, res) => {
  sendCsv(res, 'finder', reportsLib.finderCsv(db, finderOptsFromQuery(req.query || {})));
});
app.get('/api/export/tracked.csv', requireCustomer, (req, res) => {
  sendCsv(res, 'tracked-history', reportsLib.trackedCsv(db, req.user.id));
});
app.post('/api/export/search.csv', requireCustomer, async (req, res) => {
  const b = req.body || {};
  const keyword = String(b.keyword || '').trim().slice(0, 120);
  if (!keyword) return res.status(400).json({ error: 'Enter a keyword to search.' });
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return;
  if (!checkCap(req, res)) return;
  const pageSize = Math.min(20, Math.max(1, intOrNull(b.pageSize) || 20));
  try {
    const found = await spapi.catalogSearch(provider.cfg, keyword, pageSize);
    let pricing = {};
    if (found.items.length) {
      try {
        pricing = await spapi.competitivePricing(provider.cfg, found.items.map((i) => i.asin));
      } catch (e) { pricing = {}; /* catalog results still stand on their own */ }
    }
    const items = found.items.map((it) => {
      const p = pricing[it.asin] || null;
      return {
        ...it,
        priceCents: p ? p.priceCents : null,
        listingPriceCents: p ? p.listingPriceCents : null,
        shippingCents: p ? p.shippingCents : null,
        totalOffers: p ? p.totalOffers : null,
        bestRank: it.bestRank != null ? it.bestRank : (p ? p.bestRank : null),
      };
    });
    try {
      const mid = spapi.marketplaceIdOf(provider.cfg);
      productsLib.upsertProducts(db, items.map((it) => productsLib.rowFromItem(it, it)), 'spapi', mid);
    } catch (e) { /* index update is best-effort */ }
    recordCall(req.user.id, 'spapi', keyword);
    sendCsv(res, 'search', reportsLib.searchResultsCsv(items, keyword));
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon request failed.' });
  }
});

/* Bulk ingestion (admin): walk the Catalog Items API's pagination for
 * one keyword and upsert every page into the product index, with one
 * batched Pricing call per page. Stops cleanly at the last page, at
 * the requested page budget, or on the first API error — whatever was
 * already ingested stays ingested and is reported honestly. Auth: an
 * admin session, or the LUMZA_INGEST_KEY machine key (this endpoint
 * only — see requireAdminOrIngestKey). */
app.post('/api/admin/ingest', requireAdminOrIngestKey, async (req, res) => {
  const b = req.body || {};
  const keyword = String(b.keyword || '').trim().slice(0, 120);
  if (!keyword) return res.status(400).json({ error: 'A keyword is required.' });
  const pages = Math.min(50, Math.max(1, intOrNull(b.pages) || 1));
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return;
  const mid = spapi.marketplaceIdOf(provider.cfg);
  let ingested = 0;
  let pagesFetched = 0;
  let stoppedReason = 'complete';
  let pageToken = null;
  for (let i = 0; i < pages; i++) {
    let page;
    try {
      page = await spapi.catalogSearchPage(provider.cfg, { keywords: keyword, pageSize: 20, pageToken });
    } catch (e) {
      stoppedReason = `error: ${e.message || 'Amazon request failed.'}`;
      break;
    }
    pagesFetched++;
    let pricing = {};
    if (page.items.length) {
      try {
        pricing = await spapi.competitivePricing(provider.cfg, page.items.map((x) => x.asin));
      } catch (e) { pricing = {}; /* catalog rows still ingest */ }
    }
    const pageRows = page.items.map((it) => productsLib.rowFromItem(it, pricing[it.asin] || null));
    try {
      ingested += productsLib.upsertProducts(db, pageRows, 'spapi', mid);
    } catch (e) {
      stoppedReason = `error: ${e.message || 'Database write failed.'}`;
      break;
    }
    /* History growth: each ingested product also leaves a snapshot
     * point (the same recordSnapshot mechanism ASIN views use, with
     * its identical-repeat throttle intact), so the NEXT ingest can
     * prove a price drop against today's recorded price — that is
     * what feeds the Deals view (lib/deals.js). Best-effort and
     * per-row: a snapshot failure never fails the ingest, and the
     * throttle keeps repeat pages from flooding the series. */
    for (const row of pageRows) {
      try {
        historyLib.recordSnapshot(db, row.asin, mid, {
          priceCents: row.priceCents,
          buyboxCents: row.buyboxCents,
          lowestCents: row.lowestCents,
          totalOffers: row.totalOffers,
          bestRank: row.bestRank,
          bestRankTitle: null,
        });
      } catch (e) { /* snapshot recording is best-effort */ }
    }
    if (!page.nextToken) { stoppedReason = 'complete'; break; }
    pageToken = page.nextToken;
    if (i === pages - 1) stoppedReason = 'page-limit';
  }
  res.json({
    keyword,
    ingested,
    pagesFetched,
    stoppedReason,
    totalInDb: productsLib.productStats(db).totalProducts,
  });
});

/* Optional Bright Data enrichment: rating + review count for one ASIN —
 * the two fields SP-API does not provide. Honest not-configured state
 * when the admin has not connected Bright Data. */
app.post('/api/research/asin/:asin/enrich', requireCustomer, async (req, res) => {
  const asin = cleanAsin(req.params.asin);
  if (!asin) return res.status(400).json({ error: 'That does not look like a valid ASIN (10 letters/digits).' });
  const provider = providerOr503(req, res, 'brightdata');
  if (!provider) return;
  if (!checkCap(req, res)) return;
  try {
    const enrichment = await providersLib.brightDataEnrich(provider.cfg, asin);
    recordCall(req.user.id, 'brightdata', asin);
    res.json({ asin, enrichment, calls: callState(req.user) });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Enrichment request failed.' });
  }
});

/* ----------------------------------- PPC ----------------------------------- */
app.get('/api/ppc/profiles', requireCustomer, async (req, res) => {
  const provider = providerOr503(req, res, 'ads');
  if (!provider) return;
  try {
    const profiles = await adsApi.listProfiles(provider.cfg);
    res.json({ profiles, configuredProfileId: provider.cfg.profileId || '' });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon Ads request failed.' });
  }
});
app.get('/api/ppc/campaigns', requireCustomer, async (req, res) => {
  const provider = providerOr503(req, res, 'ads');
  if (!provider) return;
  try {
    const out = await adsApi.listCampaigns(provider.cfg, req.query.profileId || undefined);
    res.json(out);
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon Ads request failed.' });
  }
});
/* The one Ads write: enable/pause a campaign. The frontend confirms with
 * the user before calling; the server re-validates the state value. */
app.post('/api/ppc/campaigns/state', requireCustomer, async (req, res) => {
  const b = req.body || {};
  const campaignId = String(b.campaignId || '').trim();
  const state = String(b.state || '').toUpperCase();
  if (!campaignId) return res.status(400).json({ error: 'A campaign id is required.' });
  if (state !== 'ENABLED' && state !== 'PAUSED') return res.status(400).json({ error: 'State must be ENABLED or PAUSED.' });
  const provider = providerOr503(req, res, 'ads');
  if (!provider) return;
  try {
    const out = await adsApi.setCampaignState(provider.cfg, b.profileId || undefined, campaignId, state);
    res.json({ ok: true, ...out });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon Ads request failed.' });
  }
});
/*
 * Performance report (Reporting v3): creates the report, polls until
 * Amazon finishes it, downloads and computes CTR/CPC/ACOS/ROAS. For
 * search-term reports it also derives the Wasted Spend list and the
 * Winners list. Bid suggestions are rule-based SUGGESTIONS — labelled as
 * such, never applied.
 */
app.post('/api/ppc/report', requireCustomer, async (req, res) => {
  const b = req.body || {};
  const type = b.type === 'searchTerms' ? 'searchTerms' : 'campaigns';
  const days = [7, 30, 60].includes(Number(b.days)) ? Number(b.days) : 30;
  const targetAcosPct = Math.min(200, Math.max(1, Number(b.targetAcosPct) || 30));
  const wasteThresholdCents = Math.max(0, centsOrNull(b.wasteThresholdCents) != null ? centsOrNull(b.wasteThresholdCents) : 1000);
  const provider = providerOr503(req, res, 'ads');
  if (!provider) return;
  if (!checkCap(req, res)) return;
  try {
    const report = await adsApi.fetchReport(provider.cfg, b.profileId || undefined, type, days);
    recordCall(req.user.id, 'ads', `report:${type}:${days}d`);
    const rows = report.rows.map(providersLib.withMetrics);
    const summary = providersLib.summarizeRows(report.rows);
    const out = {
      type, days, startDate: report.startDate, endDate: report.endDate,
      profileId: report.profileId, summary, rows,
      targetAcosPct,
      calls: callState(req.user),
    };
    if (type === 'searchTerms') {
      out.wasted = providersLib.wastedSpend(report.rows, wasteThresholdCents / 100);
      out.winners = providersLib.winners(report.rows, targetAcosPct);
    } else {
      out.suggestions = rows.map((r) => ({
        campaignId: r.campaignId, campaignName: r.campaignName,
        ...providersLib.bidSuggestion(r, targetAcosPct),
      }));
    }
    res.json(out);
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon Ads report failed.' });
  }
});

/* ------------------------------- watchlist --------------------------------- */
function watchlistOut(w) {
  const change = (snap, last) => (snap != null && last != null ? last - snap : null);
  return {
    id: w.id, asin: w.external_id, title: w.title,
    imageUrl: w.image_url, productUrl: w.product_url, brand: w.brand,
    priceSnapshotCents: w.price_snapshot_cents, rankSnapshot: w.rank_snapshot,
    priceLastCents: w.price_last_cents, rankLast: w.rank_last,
    priceChangeCents: change(w.price_snapshot_cents, w.price_last_cents),
    rankChange: change(w.rank_snapshot, w.rank_last),
    lastCheckedAt: w.last_checked_at, createdAt: w.created_at,
  };
}
app.get('/api/watchlist', requireCustomer, (req, res) => {
  const rows = db.prepare('SELECT * FROM watchlist WHERE owner_id=? ORDER BY created_at DESC').all(req.user.id);
  const plan = PLANS[plansLib.effectivePlanKey(req.user)] || PLANS.free;
  res.json({ items: rows.map(watchlistOut), count: rows.length, limit: plan.watchlistLimit });
});
app.post('/api/watchlist', requireCustomer, (req, res) => {
  const b = req.body || {};
  const asin = cleanAsin(b.asin || b.externalId);
  if (!asin) return res.status(400).json({ error: 'A valid ASIN is required.' });
  const existing = db.prepare('SELECT * FROM watchlist WHERE owner_id=? AND external_id=?').get(req.user.id, asin);
  if (existing) return res.json({ item: watchlistOut(existing), alreadySaved: true });
  const plan = PLANS[plansLib.effectivePlanKey(req.user)] || PLANS.free;
  if (watchlistCount(req.user.id) >= plan.watchlistLimit) {
    return res.status(402).json({
      error: `Your ${plan.name} plan watchlist holds up to ${plan.watchlistLimit} ASINs. Remove one or upgrade to save more.`,
      code: 'WATCHLIST_LIMIT',
    });
  }
  const info = db.prepare(`INSERT INTO watchlist
    (owner_id, external_id, title, image_url, product_url, brand,
     price_snapshot_cents, rank_snapshot, price_last_cents, rank_last, last_checked_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,datetime('now'))`)
    .run(req.user.id, asin, String(b.title || '').slice(0, 300),
      b.imageUrl ? String(b.imageUrl).slice(0, 1000) : null,
      `https://www.amazon.com/dp/${asin}`,
      b.brand ? String(b.brand).slice(0, 120) : null,
      centsOrNull(b.priceCents), intOrNull(b.bestRank),
      centsOrNull(b.priceCents), intOrNull(b.bestRank));
  res.status(201).json({ item: watchlistOut(db.prepare('SELECT * FROM watchlist WHERE id=?').get(info.lastInsertRowid)) });
});
app.post('/api/watchlist/:id/refresh', requireCustomer, async (req, res) => {
  const w = db.prepare('SELECT * FROM watchlist WHERE id=? AND owner_id=?').get(req.params.id, req.user.id);
  if (!w) return res.status(404).json({ error: 'Watchlist item not found.' });
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return;
  try {
    const batch = await spapi.competitivePricing(provider.cfg, [w.external_id]);
    const p = batch[w.external_id] || null;
    db.prepare(`UPDATE watchlist SET price_last_cents=COALESCE(?, price_last_cents),
      rank_last=COALESCE(?, rank_last), last_checked_at=datetime('now') WHERE id=?`)
      .run(p ? p.priceCents : null, p ? p.bestRank : null, w.id);
    res.json({ item: watchlistOut(db.prepare('SELECT * FROM watchlist WHERE id=?').get(w.id)) });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon request failed.' });
  }
});
app.delete('/api/watchlist/:id', requireCustomer, (req, res) => {
  const info = db.prepare('DELETE FROM watchlist WHERE id=? AND owner_id=?').run(req.params.id, req.user.id);
  if (!info.changes) return res.status(404).json({ error: 'Watchlist item not found.' });
  res.json({ ok: true });
});

/* --------------------------- Arbitrage Finder ------------------------------ */
/* Amazon/AliExpress/Walmart buy price vs eBay SOLD price gap (lib/arbitrage.js).
 * Amazon side: Lumza's OWN data first — the product index, then a live
 * SP-API lookup (cap-counted like every other live call). eBay sold and
 * Walmart prices are public-page fetches with an honest blocked state;
 * the customer's manual prices are the labelled fallback. Profit is an
 * ESTIMATE from real figures — the UI says so. */
function readerProxyKey() {
  const cfg = PROVIDER_CFG.readerproxy || {};
  return typeof cfg.apiKey === 'string' && cfg.apiKey ? cfg.apiKey : null;
}
/* AliExpress DS context for the Arbitrage Finder: the saved provider
 * config plus a currently-valid access token. Token refreshes are
 * persisted back into the provider config (the ONLY place tokens
 * live). Returns null when the DS app keys are not saved at all;
 * { cfg, token: null } when keys exist but authorization is missing
 * or the token could not be refreshed — compareOne then records the
 * honest 'no_token'/'off' source status and the scrape stands alone. */
function persistDsTokens(partial) {
  const next = JSON.parse(JSON.stringify(PROVIDER_CFG));
  next.aliexpressds = { ...(next.aliexpressds || {}), ...partial };
  saveProviderConfig(next);
}
async function aliexpressDsContext() {
  const cfg = PROVIDER_CFG.aliexpressds || {};
  if (!dsLib.dsConfigured(cfg)) return null;
  if (!cfg.accessToken) return { cfg, token: null };
  try {
    const token = await dsLib.getValidAccessToken(cfg, persistDsTokens);
    return { cfg: (PROVIDER_CFG.aliexpressds || cfg), token };
  } catch (e) {
    return { cfg, token: null };
  }
}
/* Resolve the Amazon side for a search into compare-ready candidates.
 * Sends the response itself and returns null when a cap/Amazon error
 * already answered the request. */
async function arbitrageCandidates(req, res, q) {
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return null;
  const mid = spapi.marketplaceIdOf(provider.cfg);
  const asin = cleanAsin(q);
  if (asin) {
    const row = db.prepare('SELECT * FROM products WHERE marketplace_id=? AND asin=?').get(mid, asin);
    if (row) return { candidates: [{ ...productsLib.productRowOut(row), amazonSource: 'index' }] };
    if (!checkCap(req, res)) return null;
    let item;
    try {
      item = await spapi.catalogGetItem(provider.cfg, asin);
    } catch (e) {
      res.status(502).json({ error: e.message || 'Amazon request failed.' });
      return null;
    }
    if (!item) { res.status(404).json({ error: 'That ASIN was not found on Amazon.' }); return null; }
    let pricing = {};
    try { pricing = await spapi.competitivePricing(provider.cfg, [asin]); } catch (e) { pricing = {}; }
    const p = pricing[asin] || null;
    const merged = { ...item, priceCents: p ? p.priceCents : null, totalOffers: p ? p.totalOffers : null, bestRank: item.bestRank != null ? item.bestRank : (p ? p.bestRank : null) };
    try { productsLib.upsertProducts(db, [productsLib.rowFromItem(merged, merged)], 'spapi', mid); } catch (e) { /* best-effort */ }
    recordCall(req.user.id, 'spapi', asin);
    return { candidates: [{ asin, title: item.title || '', brand: item.brand || null, imageUrl: item.imageUrl || null, priceCents: merged.priceCents, totalOffers: merged.totalOffers, bestRank: merged.bestRank, amazonSource: 'live' }] };
  }
  const found = productsLib.searchProducts(db, { q, pageSize: 8, sort: 'rank' });
  if (found.items.length) {
    return { candidates: found.items.map((it) => ({ ...it, amazonSource: 'index' })) };
  }
  if (!checkCap(req, res)) return null;
  try {
    const live = await spapi.catalogSearch(provider.cfg, q, 8);
    let pricing = {};
    if (live.items.length) {
      try { pricing = await spapi.competitivePricing(provider.cfg, live.items.map((i) => i.asin)); } catch (e) { pricing = {}; }
    }
    const items = live.items.map((it) => {
      const p = pricing[it.asin] || null;
      return { ...it, priceCents: p ? p.priceCents : null, totalOffers: p ? p.totalOffers : null, bestRank: it.bestRank != null ? it.bestRank : (p ? p.bestRank : null) };
    });
    try { productsLib.upsertProducts(db, items.map((it) => productsLib.rowFromItem(it, it)), 'spapi', mid); } catch (e) { /* best-effort */ }
    recordCall(req.user.id, 'spapi', q);
    return { candidates: items.map((it) => ({ asin: it.asin, title: it.title || '', brand: it.brand || null, imageUrl: it.imageUrl || null, priceCents: it.priceCents, totalOffers: it.totalOffers, bestRank: it.bestRank, amazonSource: 'live' })) };
  } catch (e) {
    res.status(502).json({ error: e.message || 'Amazon request failed.' });
    return null;
  }
}
app.post('/api/arbitrage/search', requireCustomer, async (req, res) => {
  const q = String((req.body && req.body.query) || '').trim().slice(0, 200);
  if (!q) return res.status(400).json({ error: 'Enter a keyword or an ASIN to compare.' });
  const resolved = await arbitrageCandidates(req, res, q);
  if (!resolved) return;
  const manual = arbitrageLib.manualMap(db, req.user.id);
  const ds = await aliexpressDsContext();
  const results = [];
  for (const c of resolved.candidates.slice(0, 6)) {
    results.push(await arbitrageLib.compareOne(db, {
      candidate: c, settings: ARB_SETTINGS, proxyKey: readerProxyKey(), manual: manual[c.asin] || null, ds,
    }));
  }
  res.json({ query: q, results, settings: ARB_SETTINGS, calls: callState(req.user) });
});
app.get('/api/arbitrage/watchlist', requireCustomer, (req, res) => {
  const plan = PLANS[plansLib.effectivePlanKey(req.user)] || PLANS.free;
  res.json({ items: arbitrageLib.listWatch(db, req.user.id), limit: plan.watchlistLimit });
});
app.post('/api/arbitrage/watchlist', requireCustomer, (req, res) => {
  const b = req.body || {};
  const asin = cleanAsin(b.asin);
  if (!asin) return res.status(400).json({ error: 'A valid ASIN is required.' });
  const existing = db.prepare('SELECT id FROM arbitrage_watch WHERE owner_id=? AND asin=?').get(req.user.id, asin);
  if (!existing) {
    const plan = PLANS[plansLib.effectivePlanKey(req.user)] || PLANS.free;
    if (arbitrageLib.countWatch(db, req.user.id) >= plan.watchlistLimit) {
      return res.status(402).json({
        error: `Your ${plan.name} plan watchlist holds up to ${plan.watchlistLimit} ASINs. Remove one or upgrade to save more.`,
        code: 'WATCHLIST_LIMIT',
      });
    }
  }
  /* Profit is recomputed server-side from the raw figures — the client
   * never gets to invent the gap it claims to have seen. AliExpress
   * enters as its delivered cost (price + the shipping the client saw,
   * or the admin's default estimate when none was shown). */
  const amazonCents = centsOrNull(b.amazonCents);
  const walmartCents = centsOrNull(b.walmartCents);
  const aliexpressCents = centsOrNull(b.aliexpressCents);
  const aliShipCents = centsOrNull(b.aliexpressShippingCents);
  const aliCostCents = aliexpressCents != null
    ? aliexpressCents + (aliShipCents != null ? aliShipCents : ARB_SETTINGS.aliShippingCents)
    : null;
  const ebayMedianCents = centsOrNull(b.ebayMedianCents);
  const best = arbitrageLib.bestSourceOf(amazonCents, walmartCents, aliCostCents);
  const math = arbitrageLib.computeGap({ ebayMedianCents, sourceCents: best.cents, settings: ARB_SETTINGS });
  const cmp = {
    asin, query: String(b.query || '').slice(0, 200) || null,
    title: String(b.title || '').slice(0, 300), imageUrl: b.imageUrl ? String(b.imageUrl).slice(0, 1000) : null,
    amazon: { priceCents: amazonCents }, walmart: { priceCents: walmartCents },
    aliexpress: { priceCents: aliexpressCents },
    bestSource: best.source,
    ebay: { medianCents: ebayMedianCents, avgCents: centsOrNull(b.ebayAvgCents), count: intOrNull(b.ebayCount), status: String(b.ebayStatus || '').slice(0, 20) || null },
    profitCents: math.profitCents, marginPct: math.marginPct, overBar: math.overBar,
  };
  const id = arbitrageLib.addWatch(db, req.user.id, cmp);
  res.status(existing ? 200 : 201).json({ item: arbitrageLib.watchRowOut(arbitrageLib.getWatch(db, req.user.id, id)), alreadySaved: !!existing });
});
app.post('/api/arbitrage/watchlist/:id/recheck', requireCustomer, async (req, res) => {
  const row = arbitrageLib.getWatch(db, req.user.id, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Watchlist item not found.' });
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return;
  /* Fresh Amazon price: live Pricing first (like the ASIN watchlist
   * refresh — not cap-counted), the index row as the fallback. */
  let amazonCents = row.amazon_last_cents;
  let amazonSource = 'index';
  const mid = spapi.marketplaceIdOf(provider.cfg);
  const prow = db.prepare('SELECT * FROM products WHERE marketplace_id=? AND asin=?').get(mid, row.asin);
  if (prow && prow.price_cents != null) amazonCents = prow.price_cents;
  try {
    const pricing = await spapi.competitivePricing(provider.cfg, [row.asin]);
    const p = pricing[row.asin] || null;
    if (p && p.priceCents != null) {
      amazonCents = p.priceCents;
      amazonSource = 'live';
      try {
        productsLib.upsertProducts(db, [productsLib.rowFromItem(
          { asin: row.asin, title: row.title || '', brand: null, imageUrl: row.image_url, bestRank: p.bestRank },
          { priceCents: p.priceCents, totalOffers: p.totalOffers, bestRank: p.bestRank })], 'spapi', mid);
      } catch (e) { /* best-effort */ }
    }
  } catch (e) { /* index price stands */ }
  const manual = arbitrageLib.manualMap(db, req.user.id);
  const cmp = await arbitrageLib.compareOne(db, {
    candidate: { asin: row.asin, title: row.title || '', imageUrl: row.image_url, priceCents: amazonCents, amazonSource },
    settings: ARB_SETTINGS, proxyKey: readerProxyKey(), manual: manual[row.asin] || null, force: true,
    ds: await aliexpressDsContext(),
  });
  const updated = arbitrageLib.applyRecheck(db, row, cmp);
  res.json({ item: arbitrageLib.watchRowOut(updated), compare: cmp });
});
app.delete('/api/arbitrage/watchlist/:id', requireCustomer, (req, res) => {
  if (!arbitrageLib.removeWatch(db, req.user.id, Number(req.params.id))) {
    return res.status(404).json({ error: 'Watchlist item not found.' });
  }
  res.json({ ok: true });
});
app.get('/api/arbitrage/manual', requireCustomer, (req, res) => {
  res.json({ manual: arbitrageLib.manualMap(db, req.user.id) });
});
app.post('/api/arbitrage/manual', requireCustomer, (req, res) => {
  const b = req.body || {};
  const asin = cleanAsin(b.asin);
  if (!asin) return res.status(400).json({ error: 'A valid ASIN is required.' });
  const entry = arbitrageLib.setManual(db, req.user.id, asin, {
    walmartCents: dollarsToCents(b.walmartPrice),
    aliexpressCents: dollarsToCents(b.aliexpressPrice),
    ebayMedianCents: dollarsToCents(b.ebayMedianPrice),
    ebayCount: intOrNull(b.ebayCount),
  });
  res.json({ asin, manual: entry });
});
/* One-click bridge to the eBay module: turn a comparison into a listing
 * DRAFT prefilled from a fresh server-side comparison of the same ASIN
 * (fetches hit the search cache, so this is the same data the customer
 * just saw). Title goes through the eBay module's SEO generator, the
 * suggested price is the eBay sold median, and the draft records its
 * origin (source_type 'arbitrage', source_ref = ASIN). Publishing stays
 * behind the eBay module's existing gates — this only prefills. */
app.post('/api/arbitrage/draft', requireCustomer, async (req, res) => {
  const asin = cleanAsin((req.body || {}).asin);
  if (!asin) return res.status(400).json({ error: 'A valid ASIN is required.' });
  const provider = providerOr503(req, res, 'spapi');
  if (!provider) return;
  const mid = spapi.marketplaceIdOf(provider.cfg);
  const row = db.prepare('SELECT * FROM products WHERE marketplace_id=? AND asin=?').get(mid, asin);
  if (!row) return res.status(404).json({ error: 'Compare this product in the Arbitrage Finder first — the draft is prefilled from that comparison.' });
  const candidate = { ...productsLib.productRowOut(row), amazonSource: 'index' };
  const manual = arbitrageLib.manualMap(db, req.user.id);
  const cmp = await arbitrageLib.compareOne(db, {
    candidate, settings: ARB_SETTINGS, proxyKey: readerProxyKey(), manual: manual[asin] || null,
  });
  const title = ebayLib.buildSeoTitle({
    keyword: '', brand: candidate.brand || '', title: cmp.title || '',
    template: EBAY_SETTINGS.titleTemplate,
  });
  const description = ebayLib.buildDescription({
    title, conditionLabel: ebayLib.CONDITION_LABELS[EBAY_SETTINGS.defaultCondition] || EBAY_SETTINGS.defaultCondition,
  }).split('{storePolicies}').join('Shipping, payment and returns follow the policies selected for this listing on eBay.');
  const imageUrl = cmp.imageUrl || (cmp.aliexpress && cmp.aliexpress.imageUrl) || null;
  const cleaned = ebayLib.cleanListingInput({
    sourceType: 'arbitrage', sourceRef: asin,
    title, priceCents: cmp.ebay.medianCents, description,
    images: imageUrl ? [{ type: 'url', url: imageUrl }] : [],
  }, { condition: EBAY_SETTINGS.defaultCondition, quantity: EBAY_SETTINGS.defaultQuantity });
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  const item = ebayLib.createListing(db, req.user.id, cleaned.value, ebayLib.makeSku(db, req.user.id));
  res.status(201).json({ item, compare: cmp });
});

/* ---------------------------------- eBay ---------------------------------- */
/* Client-store connection + research + auto-listing (lib/ebay.js).
 * The connected account is a CLIENT's eBay store, granted through
 * eBay's official OAuth consent flow — the store owner signs in on
 * eBay's own page; no password is collected anywhere. Tokens stay
 * server-side (app_settings 'ebay_connection'); every response below
 * exposes only ebayLib.publicConnection(). Publishing is hard-gated:
 * developer keys + connected store + chosen policies + a confirmed,
 * fresh preview — in that order — before any Sell API call is made. */
function ebayKeys() {
  const def = providersLib.providerDef('ebay');
  const cfg = PROVIDER_CFG.ebay || {};
  return providersLib.isConfigured(def, cfg) ? { def, cfg } : null;
}
/* eBay error states — distinct and honest, never the generic
 * "temporarily unavailable": public research needs ONLY the developer
 * keys (an application token); store features additionally need the
 * client's OAuth connection. Each failure names its real cause. */
const EBAY_KEYS_MESSAGE = 'eBay research is not switched on yet — this part is still being set up. Please check back soon.';
const EBAY_STORE_MESSAGE = "The client's eBay store is not connected yet — research still works without it, but store features (publishing, store sync, orders and repricing) need the client to connect their store first.";
function ebayKeysMissing(res) {
  return res.status(503).json({ error: EBAY_KEYS_MESSAGE, code: 'EBAY_KEYS_NOT_CONFIGURED' });
}
function ebayStoreMissing(res, status) {
  return res.status(status || 503).json({ error: EBAY_STORE_MESSAGE, code: 'EBAY_STORE_NOT_CONNECTED' });
}
function ebayApiFailure(res, e, fallback) {
  return res.status(502).json({
    error: (e && e.message) || fallback || 'eBay request failed.',
    code: 'EBAY_API_ERROR',
    upstreamStatus: (e && e.status) || null,
  });
}
const loadEbayConn = () => ebayLib.loadConnection(db);
const persistEbayConn = (conn) => ebayLib.saveConnection(db, conn);
const EBAY_IMG_DIR = path.join(DATA_DIR, 'ebay-images');

function ebayHtmlPage(title, bodyHtml) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escHtml(title)} — ${escHtml(SITE.brandName)}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:560px;margin:60px auto;padding:0 20px;line-height:1.55"><h1>${escHtml(title)}</h1>${bodyHtml}</body></html>`;
}

app.get('/api/ebay/status', requireCustomer, (req, res) => {
  res.json({
    keysConfigured: Boolean(ebayKeys()),
    connection: ebayLib.publicConnection(loadEbayConn()),
    defaults: {
      condition: EBAY_SETTINGS.defaultCondition,
      quantity: EBAY_SETTINGS.defaultQuantity,
      titleTemplate: EBAY_SETTINGS.titleTemplate,
      conditions: ebayLib.CONDITIONS.map((c) => ({ value: c, label: ebayLib.CONDITION_LABELS[c] })),
    },
  });
});
app.get('/api/ebay/connect-url', requireAdminOrCustomer, (req, res) => {
  const keys = ebayKeys();
  if (!keys) return res.status(400).json({ error: 'eBay developer keys are not configured yet. Add them in Admin → Providers → eBay first.', code: 'EBAY_KEYS_MISSING' });
  const state = ebayLib.newOauthState();
  ebayLib.setOauthState(db, state);
  res.json({ url: ebayLib.consentUrl(keys.cfg, state), callbackUrl: ebayLib.CALLBACK_URL });
});
/* OAuth callback — hit by the STORE OWNER's browser straight from
 * eBay, so it cannot require a Lumza session. The single-use state
 * (30-minute window) is the guard. Answers with a plain HTML page. */
app.get('/api/ebay/callback', async (req, res) => {
  const fail = (msg) => res.status(400).type('html').send(ebayHtmlPage('Connection not completed', `<p>${escHtml(msg)}</p><p>You can close this tab and ask for a fresh authorization link.</p>`));
  const keys = ebayKeys();
  if (!keys) return fail('The eBay developer keys are not configured on Lumza yet, so the connection cannot be finished.');
  const code = String(req.query.code || '');
  const state = String(req.query.state || '');
  if (!code) return fail('eBay did not return an authorization code. The grant may have been declined.');
  if (!ebayLib.takeOauthState(db, state)) return fail('This authorization link has expired or was already used.');
  try {
    const tokens = await ebayLib.exchangeCode(keys.cfg, code);
    let username = null;
    try { username = await ebayLib.fetchUsername(keys.cfg, tokens.accessToken); } catch (e) { /* identity is best-effort; the tokens are the connection */ }
    ebayLib.saveConnection(db, {
      ...tokens,
      username,
      connectedAt: new Date().toISOString(),
      env: keys.cfg.env || 'production',
    });
    res.type('html').send(ebayHtmlPage('eBay store connected ✅',
      `<p>Thank you — your eBay store${username ? ` (<b>${escHtml(username)}</b>)` : ''} is now connected to ${escHtml(SITE.brandName)}.</p><p>You can close this tab.</p>`));
  } catch (e) {
    fail(`eBay could not complete the connection: ${e.message || 'unknown error'}`);
  }
});
async function ebayDisconnect(req, res) {
  const conn = loadEbayConn();
  const keys = ebayKeys();
  if (conn && keys) {
    // Best-effort revoke at eBay; local clearing happens regardless.
    try {
      await fetch(`${ebayLib.apiBase(keys.cfg)}/identity/v1/oauth2/revoke`, {
        method: 'POST',
        headers: { Authorization: 'Basic ' + Buffer.from(`${keys.cfg.appId}:${keys.cfg.certId}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: conn.refreshToken, token_type_hint: 'refresh_token' }).toString(),
      });
    } catch (e) { /* revoke is best-effort */ }
  }
  ebayLib.clearConnection(db);
  res.json({ ok: true, connection: ebayLib.publicConnection(null) });
}
app.post('/api/ebay/disconnect', requireAdmin, ebayDisconnect);

/* ------------------------------- research -------------------------------- */
/* Sold data for a keyword: Marketplace Insights first (limited-release
 * scope). When eBay has not granted it, fall back to the Arbitrage
 * Finder's sold route — the source label travels with the numbers. */
async function ebaySoldFor(keys, q) {
  const sold = await ebayLib.insightsSold(keys.cfg, q);
  if (sold.status === 'ok') return sold;
  const arb = await arbitrageLib.fetchEbaySold(db, q, {
    proxyKey: (PROVIDER_CFG.readerproxy || {}).apiKey,
    cacheMinutes: ARB_SETTINGS.cacheMinutes,
  });
  return {
    status: arb.status, source: 'ebay_sold_pages',
    count: arb.count, medianCents: arb.medianCents, avgCents: arb.avgCents,
    listings: (arb.listings || []).slice(0, 10),
    note: 'Marketplace Insights is not granted to this eBay app, so sold figures come from eBay sold-listing pages (Arbitrage Finder route).',
  };
}
app.get('/api/ebay/research/search', requireCustomer, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Enter a keyword to research.' });
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  let items = [];
  let total = 0;
  let browseError = null;
  try {
    const r = await ebayLib.browseSearch(keys.cfg, q, { limit: intOrNull(req.query.limit) || 20 });
    items = r.items;
    total = r.total;
  } catch (e) { browseError = e.message || 'eBay Browse search failed.'; }
  let categories = [];
  try { categories = await ebayLib.categorySuggestions(keys.cfg, q); } catch (e) { /* suggestions are best-effort */ }
  const sold = await ebaySoldFor(keys, q);
  /* Research Pro: ZIK-style aggregates + a snapshot row, so the trend
   * view builds from real runs. Snapshot failure never fails research. */
  const aggregates = ebayLib.aggregateResearch(items, total);
  const sellThroughPct = sold && sold.status === 'ok'
    ? ebayLib.sellThroughEstimate(sold.count, aggregates.activeCount) : null;
  let snapshot = null;
  try {
    snapshot = ebayLib.saveSnapshot(db, req.user.id, {
      keyword: q,
      activeCount: aggregates.activeCount,
      medianActiveCents: aggregates.medianActiveCents,
      priceMinCents: aggregates.priceMinCents,
      priceMaxCents: aggregates.priceMaxCents,
      soldMedianCents: sold && sold.status === 'ok' ? sold.medianCents : null,
      soldAvgCents: sold && sold.status === 'ok' ? sold.avgCents : null,
      soldCount: sold && sold.status === 'ok' ? sold.count : null,
      soldSource: sold ? sold.source : null,
      sellThroughPct,
      topSellers: aggregates.topSellers,
    });
  } catch (e) { /* snapshot is best-effort */ }
  res.json({ query: q, items, total, categories, sold, browseError, aggregates, sellThroughPct, snapshot });
});
app.get('/api/ebay/research/categories', requireCustomer, async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Enter a keyword.' });
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  try {
    res.json({ categories: await ebayLib.categorySuggestions(keys.cfg, q) });
  } catch (e) { ebayApiFailure(res, e, 'Category suggestions failed.'); }
});
app.get('/api/ebay/research/aspects', requireCustomer, async (req, res) => {
  const categoryId = String(req.query.categoryId || '').trim();
  if (!categoryId) return res.status(400).json({ error: 'A category ID is required.' });
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  try {
    res.json({ aspects: await ebayLib.categoryAspects(keys.cfg, categoryId) });
  } catch (e) { ebayApiFailure(res, e, 'Item specifics lookup failed.'); }
});
/* --------------------- Research Pro (ZIK-style) -------------------------- */
app.get('/api/ebay/research/trend', requireCustomer, (req, res) => {
  const keyword = String(req.query.keyword || '').trim();
  if (!keyword) return res.status(400).json({ error: 'Enter a keyword.' });
  if (!ebayKeys()) return ebayKeysMissing(res);
  res.json({ keyword, snapshots: ebayLib.listSnapshots(db, req.user.id, keyword) });
});
app.get('/api/ebay/research/seller', requireCustomer, async (req, res) => {
  const username = String(req.query.username || '').trim();
  const keyword = String(req.query.keyword || '').trim();
  if (!username && !keyword) return res.status(400).json({ error: 'Enter a seller username or a keyword.' });
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  try {
    if (username) {
      /* A seller's active listings are public Browse data — no store
       * consent is needed to research a competitor. */
      const r = await ebayLib.browseSellerListings(keys.cfg, username, { limit: 50 });
      return res.json({ mode: 'seller', username, items: r.items, total: r.total, aggregates: ebayLib.aggregateResearch(r.items, r.total) });
    }
    const r = await ebayLib.browseSearch(keys.cfg, keyword, { limit: 50 });
    const aggregates = ebayLib.aggregateResearch(r.items, r.total);
    return res.json({ mode: 'keyword', keyword, items: r.items, total: r.total, aggregates, topSellers: aggregates.topSellers });
  } catch (e) { return ebayApiFailure(res, e, 'Competitor research failed.'); }
});
app.get('/api/ebay/research/category-tree', requireCustomer, async (req, res) => {
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  try {
    res.json({ tree: await ebayLib.categoryTree(keys.cfg) });
  } catch (e) { ebayApiFailure(res, e, 'Category tree failed.'); }
});
/* Category aggregates reuse the keyword-research machinery scoped to
 * the category; results are cached briefly (the trend snapshot is
 * saved on a fresh fetch only, so the trend stays honest). */
const ebayCategoryCache = new Map();
app.get('/api/ebay/research/category', requireCustomer, async (req, res) => {
  const categoryId = String(req.query.categoryId || '').trim();
  const name = String(req.query.name || '').trim();
  if (!categoryId || !name) return res.status(400).json({ error: 'A category ID and name are required.' });
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  const cacheKey = `${categoryId}|${name.toLowerCase()}`;
  const hit = ebayCategoryCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 10 * 60000) return res.json({ ...hit.data, cached: true });
  try {
    const r = await ebayLib.browseSearch(keys.cfg, name, { limit: 50, categoryIds: [categoryId] });
    const sold = await ebaySoldFor(keys, name);
    const aggregates = ebayLib.aggregateResearch(r.items, r.total);
    const sellThroughPct = sold && sold.status === 'ok' ? ebayLib.sellThroughEstimate(sold.count, aggregates.activeCount) : null;
    try {
      ebayLib.saveSnapshot(db, req.user.id, {
        keyword: name, activeCount: aggregates.activeCount, medianActiveCents: aggregates.medianActiveCents,
        priceMinCents: aggregates.priceMinCents, priceMaxCents: aggregates.priceMaxCents,
        soldMedianCents: sold && sold.status === 'ok' ? sold.medianCents : null,
        soldAvgCents: sold && sold.status === 'ok' ? sold.avgCents : null,
        soldCount: sold && sold.status === 'ok' ? sold.count : null,
        soldSource: sold ? sold.source : null, sellThroughPct, topSellers: aggregates.topSellers,
      });
    } catch (e) { /* best-effort */ }
    const data = { categoryId, name, items: r.items, total: r.total, aggregates, sold, sellThroughPct };
    ebayCategoryCache.set(cacheKey, { at: Date.now(), data });
    res.json({ ...data, cached: false });
  } catch (e) { ebayApiFailure(res, e, 'Category research failed.'); }
});
app.post('/api/ebay/research/analyze-title', requireCustomer, (req, res) => {
  const b = req.body || {};
  const title = String(b.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Paste a title to analyze.' });
  const keyword = typeof b.keyword === 'string' ? b.keyword.trim() : '';
  const analysis = ebayLib.analyzeTitle(title, { keyword });
  const id = ebayLib.saveAnalysis(db, req.user.id, { title: analysis.title, keyword, ...analysis });
  res.status(201).json({ analysis: { id, ...analysis } });
});
app.get('/api/ebay/research/analyses', requireCustomer, (req, res) => {
  res.json({ items: ebayLib.listAnalyses(db, req.user.id, intOrNull(req.query.limit) || 20) });
});

app.get('/api/ebay/policies', requireCustomer, async (req, res) => {
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  const conn = loadEbayConn();
  if (!conn) return ebayStoreMissing(res, 409);
  try {
    const token = await ebayLib.getValidUserToken(keys.cfg, conn, persistEbayConn);
    res.json({ policies: await ebayLib.fetchPolicies(keys.cfg, token, EBAY_SETTINGS.marketplaceId) });
  } catch (e) { ebayApiFailure(res, e, 'Could not load the account policies.'); }
});

/* ------------------------------- listings -------------------------------- */
app.get('/api/ebay/listings', requireCustomer, (req, res) => {
  res.json({ items: ebayLib.listListings(db, req.user.id), connection: ebayLib.publicConnection(loadEbayConn()) });
});
app.post('/api/ebay/listings', requireCustomer, (req, res) => {
  const b = { ...(req.body || {}) };
  if (typeof b.title === 'string' && b.title.length > 140) b.title = ebayLib.clampTitle(b.title, 140);
  const cleaned = ebayLib.cleanListingInput(b, {
    condition: EBAY_SETTINGS.defaultCondition,
    quantity: EBAY_SETTINGS.defaultQuantity,
  });
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  const item = ebayLib.createListing(db, req.user.id, cleaned.value, ebayLib.makeSku(db, req.user.id));
  res.status(201).json({ item });
});
app.get('/api/ebay/listings/:id', requireCustomer, (req, res) => {
  const item = ebayLib.getListing(db, req.user.id, Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Listing draft not found.' });
  res.json({ item });
});
app.put('/api/ebay/listings/:id', requireCustomer, (req, res) => {
  const row = ebayLib.getListingRow(db, req.user.id, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Listing draft not found.' });
  if (row.status === 'live') return res.status(409).json({ error: 'This listing is live on eBay — end it on eBay before editing the draft.' });
  const cleaned = ebayLib.cleanListingInput(req.body || {}, ebayLib.listingRowOut(row));
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  res.json({ item: ebayLib.updateListing(db, req.user.id, row.id, cleaned.value) });
});
app.delete('/api/ebay/listings/:id', requireCustomer, (req, res) => {
  const row = ebayLib.getListingRow(db, req.user.id, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Listing draft not found.' });
  if (!ebayLib.deleteListing(db, req.user.id, row.id)) {
    return res.status(409).json({ error: 'Only draft listings can be deleted here.' });
  }
  res.json({ ok: true });
});
app.post('/api/ebay/listings/:id/title', requireCustomer, (req, res) => {
  const item = ebayLib.getListing(db, req.user.id, Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Listing draft not found.' });
  const b = req.body || {};
  const title = ebayLib.buildSeoTitle({
    keyword: typeof b.keyword === 'string' ? b.keyword : '',
    brand: typeof b.brand === 'string' ? b.brand : (item.aspects.Brand && item.aspects.Brand[0]) || '',
    title: item.title,
    aspects: item.aspects,
    template: EBAY_SETTINGS.titleTemplate,
  });
  res.json({ title, length: title.length });
});
app.post('/api/ebay/listings/:id/description-template', requireCustomer, (req, res) => {
  const item = ebayLib.getListing(db, req.user.id, Number(req.params.id));
  if (!item) return res.status(404).json({ error: 'Listing draft not found.' });
  const description = ebayLib.buildDescription({
    title: item.title, aspects: item.aspects, conditionLabel: item.conditionLabel,
  }).split('{storePolicies}').join('Shipping, payment and returns follow the policies selected for this listing on eBay.');
  res.json({ description });
});
function ebayDraftOr404(req, res) {
  const row = ebayLib.getListingRow(db, req.user.id, Number(req.params.id));
  if (!row) { res.status(404).json({ error: 'Listing draft not found.' }); return null; }
  if (row.status === 'live') { res.status(409).json({ error: 'This listing is live on eBay — end it on eBay before editing the draft.' }); return null; }
  return row;
}
app.post('/api/ebay/listings/:id/images', requireCustomer, (req, res) => {
  const row = ebayDraftOr404(req, res);
  if (!row) return;
  const url = String((req.body && req.body.url) || '').trim();
  if (!/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Image URL must start with http:// or https://.' });
  const item = ebayLib.listingRowOut(row);
  const cleaned = ebayLib.cleanListingInput({ images: [...item.images, { type: 'url', url }] }, item);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  res.json({ item: ebayLib.updateListing(db, req.user.id, row.id, cleaned.value) });
});
app.post('/api/ebay/listings/:id/images/upload', requireCustomer, (req, res) => {
  const row = ebayDraftOr404(req, res);
  if (!row) return;
  const b = req.body || {};
  const contentType = String(b.contentType || '');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[contentType];
  if (!ext) return res.status(400).json({ error: 'Only JPG, PNG, WebP or GIF images can be uploaded.' });
  const buf = Buffer.from(String(b.dataBase64 || ''), 'base64');
  if (!buf.length || buf.length > 700 * 1024) return res.status(400).json({ error: 'Image must be between 1 byte and 700 KB.' });
  fs.mkdirSync(EBAY_IMG_DIR, { recursive: true });
  const name = `${crypto.randomBytes(16).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(EBAY_IMG_DIR, name), buf);
  const item = ebayLib.listingRowOut(row);
  const cleaned = ebayLib.cleanListingInput({ images: [...item.images, { type: 'file', name, url: `/api/ebay/images/${name}` }] }, item);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  res.status(201).json({ item: ebayLib.updateListing(db, req.user.id, row.id, cleaned.value) });
});
app.delete('/api/ebay/listings/:id/images/:idx', requireCustomer, (req, res) => {
  const row = ebayDraftOr404(req, res);
  if (!row) return;
  const item = ebayLib.listingRowOut(row);
  const idx = Number(req.params.idx);
  if (!Number.isInteger(idx) || idx < 0 || idx >= item.images.length) return res.status(400).json({ error: 'Image index out of range.' });
  const images = item.images.filter((_, i) => i !== idx);
  const cleaned = ebayLib.cleanListingInput({ images }, item);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  res.json({ item: ebayLib.updateListing(db, req.user.id, row.id, cleaned.value) });
});
/* Uploaded listing images are served back so the preview can show
 * them; the filename is an unguessable random hex name. */
app.get('/api/ebay/images/:name', (req, res) => {
  const name = String(req.params.name || '');
  if (!/^[a-f0-9]{32}\.(jpg|png|webp|gif)$/.test(name)) return res.status(404).json({ error: 'Not found.' });
  const file = path.join(EBAY_IMG_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: 'Not found.' });
  res.sendFile(file);
});
app.post('/api/ebay/listings/:id/preview-confirm', requireCustomer, (req, res) => {
  const row = ebayDraftOr404(req, res);
  if (!row) return;
  db.prepare("UPDATE ebay_listings SET preview_confirmed_at = ? WHERE id = ? AND owner_id = ?").run(new Date().toISOString(), row.id, req.user.id);
  res.json({ item: ebayLib.getListing(db, req.user.id, row.id) });
});
/* The publish gates, in order, as a list — the single-publish route
 * reports the first failure; the bulk preview reports them all. The
 * gates are identical for one listing or a batch: keys → connected
 * store → complete draft → policies chosen → fresh confirmed preview. */
function ebayPublishGateAll(item, keys, conn) {
  const gates = [];
  if (!keys) gates.push({ error: 'eBay developer keys are not configured yet. Add them in Admin → Providers → eBay first.', code: 'EBAY_KEYS_MISSING' });
  if (!conn) gates.push({ error: 'No client eBay account is connected yet. Send the client the authorization link first — research still works without the store connection.', code: 'EBAY_STORE_NOT_CONNECTED' });
  const missing = [];
  if (!item.title) missing.push('a title');
  if (!item.categoryId) missing.push('a category');
  if (item.priceCents == null) missing.push('a price');
  if (!(item.images || []).length) missing.push('at least one image');
  if (missing.length) gates.push({ error: `The listing still needs ${missing.join(', ')}.`, code: 'EBAY_INCOMPLETE' });
  if (!item.fulfillmentPolicyId || !item.paymentPolicyId || !item.returnPolicyId) {
    gates.push({ error: 'Choose the fulfillment, payment and return policies from the connected account before publishing.', code: 'EBAY_POLICIES_MISSING' });
  }
  if (!item.previewFresh) {
    gates.push({ error: 'Review the listing preview and confirm it before publishing.', code: 'EBAY_PREVIEW_REQUIRED' });
  }
  return gates;
}
/* Shared single-listing publish used by the single route AND the bulk
 * route, so a batch can never bypass a gate a single publish enforces. */
async function ebayPublishOne(req, row) {
  if (row.status === 'live') {
    return { ok: false, status: 409, error: 'This listing is already live on eBay.', code: 'EBAY_ALREADY_LIVE', item: ebayLib.listingRowOut(row) };
  }
  const keys = ebayKeys();
  const conn = loadEbayConn();
  const item = ebayLib.listingRowOut(row);
  const gate = ebayPublishGateAll(item, keys, conn)[0];
  if (gate) return { ok: false, status: 400, error: gate.error, code: gate.code, item };
  try {
    const result = await ebayLib.publishListing({
      cfg: keys.cfg, conn, persist: persistEbayConn, draft: item,
      readImageFile: async (name) => {
        if (!/^[a-f0-9]{32}\.(jpg|png|webp|gif)$/.test(String(name))) return null;
        const file = path.join(EBAY_IMG_DIR, String(name));
        if (!fs.existsSync(file)) return null;
        const ext = path.extname(file).slice(1).toLowerCase();
        return { buffer: fs.readFileSync(file), filename: path.basename(file), contentType: { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' }[ext] || 'image/jpeg' };
      },
    });
    db.prepare(`UPDATE ebay_listings SET status = 'live', offer_id = ?, listing_id = ?, listing_url = ?,
      images_json = ?, last_error = NULL, last_synced_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ? AND owner_id = ?`)
      .run(result.offerId, result.listingId, result.listingUrl,
        JSON.stringify(result.hostedImageUrls.map((u) => ({ type: 'url', url: u }))), row.id, req.user.id);
    return { ok: true, item: ebayLib.getListing(db, req.user.id, row.id), warnings: result.warnings };
  } catch (e) {
    db.prepare("UPDATE ebay_listings SET status = 'error', last_error = ?, updated_at = datetime('now') WHERE id = ? AND owner_id = ?")
      .run(String(e.message || 'Publish failed.').slice(0, 500), row.id, req.user.id);
    return { ok: false, status: 502, error: e.message || 'Publishing to eBay failed.', item: ebayLib.getListing(db, req.user.id, row.id) };
  }
}
app.post('/api/ebay/listings/:id/publish', requireCustomer, async (req, res) => {
  const row = ebayLib.getListingRow(db, req.user.id, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Listing draft not found.' });
  const r = await ebayPublishOne(req, row);
  if (r.ok) return res.json({ item: r.item, warnings: r.warnings });
  if (r.status === 502) return res.status(502).json({ error: r.error, item: r.item });
  return res.status(r.status).json({ error: r.error, code: r.code });
});
app.post('/api/ebay/listings/:id/sync', requireCustomer, async (req, res) => {
  const row = ebayLib.getListingRow(db, req.user.id, Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Listing draft not found.' });
  const keys = ebayKeys();
  if (!keys) return res.status(400).json({ error: 'eBay developer keys are not configured yet.', code: 'EBAY_KEYS_MISSING' });
  const conn = loadEbayConn();
  if (!conn) return res.status(400).json({ error: EBAY_STORE_MESSAGE, code: 'EBAY_STORE_NOT_CONNECTED' });
  try {
    const r = await ebayLib.syncListing({ cfg: keys.cfg, conn, persist: persistEbayConn, draft: ebayLib.listingRowOut(row) });
    db.prepare(`UPDATE ebay_listings SET status = ?, listing_id = ?, listing_url = ?, last_synced_at = datetime('now') WHERE id = ? AND owner_id = ?`)
      .run(r.status, r.listingId, r.listingUrl, row.id, req.user.id);
    res.json({ item: ebayLib.getListing(db, req.user.id, row.id), ebayStatus: r.ebayStatus });
  } catch (e) { res.status(502).json({ error: e.message || 'Sync failed.' }); }
});

/* --------------------------------- billing --------------------------------- */
/* Manual activation only: the customer requests a plan, the admin
 * activates it after payment is arranged off-platform. No fake checkout. */
app.post('/api/billing/request-plan', requireCustomer, (req, res) => {
  const planKey = String((req.body && req.body.plan) || '');
  if (!PLANS[planKey] || planKey === 'free') return res.status(400).json({ error: 'Choose a paid plan to request.' });
  // A per-customer discount (admin-granted) applies to the recorded
  // price too, so the amount the admin charges matches the discount.
  const pct = plansLib.clampDiscount(req.user.discount_pct);
  const finalPriceCents = Math.round(PLANS[planKey].priceCents * (100 - pct) / 100);
  // A fresh request replaces the old one, so any fixed-code discount
  // recorded against the previous request resets with it.
  db.prepare(`UPDATE users SET plan_requested=?, plan_request_price_cents=?, plan_discount_cents=0, plan_requested_at=datetime('now') WHERE id=?`)
    .run(planKey, finalPriceCents, req.user.id);
  res.json({ ok: true, plan: planKey, finalPriceCents });
});

/* Redeem a discount code (lib/codes.js owns the rules + grant math).
 * Rate-limited per customer + IP: codes are short, so guessing must be
 * expensive — 10 attempts per 15 minutes, then 429. The limiter counts
 * every attempt (valid or not), which is the point. */
const redeemLimiter = codesLib.createRateLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
app.post('/api/billing/redeem', requireCustomer, (req, res) => {
  const ip = req.ip || (req.connection && req.connection.remoteAddress) || '';
  if (redeemLimiter.hit(`${req.user.id}|${ip}`)) {
    return res.status(429).json({ error: 'Too many code attempts. Please wait a few minutes and try again.' });
  }
  const codeText = codesLib.normalizeCode(req.body && req.body.code);
  if (!codeText) return res.status(400).json({ error: 'Enter a discount code.' });
  try {
    const r = codesLib.redeem(db, codeText, req.user.id);
    const fresh = db.prepare('SELECT * FROM users WHERE id=?').get(req.user.id);
    res.json({ ok: true, granted: r.granted, code: { code: r.code.code, type: r.code.type }, user: publicUser(fresh), planInfo: plansLib.planInfo(fresh, PLANS) });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong redeeming that code. Please try again.' });
  }
});

/* ---------------------------------- admin ---------------------------------- */
app.get('/api/admin/status', (req, res) => {
  const n = db.prepare('SELECT COUNT(*) AS n FROM admins').get().n;
  res.json({ setupRequired: n === 0 });
});
app.post('/api/admin/setup', (req, res) => {
  const n = db.prepare('SELECT COUNT(*) AS n FROM admins').get().n;
  if (n > 0) return res.status(403).json({ error: 'Admin setup is already complete.' });
  const email = cleanEmail(req.body && req.body.email);
  const password = req.body && req.body.password;
  if (!isEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (typeof password !== 'string' || password.length < 10 || password.length > 72) {
    return res.status(400).json({ error: 'Admin password must be 10–72 characters.' });
  }
  const info = db.prepare('INSERT INTO admins (email, password_hash) VALUES (?,?)').run(email, bcrypt.hashSync(password, 10));
  setSessionCookie(res, makeSession('admin', info.lastInsertRowid));
  res.status(201).json({ ok: true });
});
app.post('/api/admin/login', (req, res) => {
  const email = cleanEmail(req.body && req.body.email);
  const password = String((req.body && req.body.password) || '');
  const a = db.prepare('SELECT * FROM admins WHERE email=?').get(email);
  if (!a || !bcrypt.compareSync(password, a.password_hash)) {
    if (!a && db.prepare('SELECT id FROM users WHERE email=?').get(email)) {
      return res.status(401).json({ error: 'This email is registered as a customer account — please use the customer login instead.' });
    }
    return res.status(401).json({ error: 'Email or password does not match our records.' });
  }
  setSessionCookie(res, makeSession('admin', a.id));
  res.json({ ok: true, email: a.email });
});
app.post('/api/admin/logout', requireAdmin, (req, res) => {
  const t = sessionTokenFrom(req);
  if (t) db.prepare("DELETE FROM sessions WHERE token=? AND kind='admin'").run(t);
  clearSessionCookie(res);
  res.json({ ok: true });
});
app.get('/api/admin/me', requireAdmin, (req, res) => res.json({ email: req.admin.email }));
app.post('/api/admin/forgot', (req, res) => {
  const email = cleanEmail(req.body && req.body.email);
  const raw = isEmail(email) ? createReset('admin', email) : null;
  if (raw) deliverResetLink(req, 'admin', email, raw);
  const out = { ok: true, message: 'If an account exists for that email, a password reset link has been created.' };
  if (raw && process.env.EXPOSE_RESET_TOKEN === '1') out.devResetToken = raw;
  res.json(out);
});
app.post('/api/admin/reset', (req, res) => {
  const r = consumeReset('admin', req.body && req.body.token, req.body && req.body.password);
  if (r.error) return res.status(400).json({ error: r.error });
  res.json({ ok: true });
});
app.post('/api/admin/change-password', requireAdmin, (req, res) => {
  const cur = String((req.body && req.body.currentPassword) || '');
  const next = req.body && req.body.newPassword;
  if (!bcrypt.compareSync(cur, req.admin.password_hash)) return res.status(400).json({ error: 'Current password is incorrect.' });
  if (typeof next !== 'string' || next.length < 10 || next.length > 72) return res.status(400).json({ error: 'New password must be 10–72 characters.' });
  db.prepare('UPDATE admins SET password_hash=? WHERE id=?').run(bcrypt.hashSync(next, 10), req.admin.id);
  res.json({ ok: true });
});
/* Add another admin (the /api/admin/setup route stays first-run-only;
 * this is the authenticated path for additional admins). Same email +
 * password rules and the same bcrypt hashing as setup. Audited in
 * admin_actions with target_user_id 0 (not a customer action). */
app.post('/api/admin/admins', requireAdmin, (req, res) => {
  const email = cleanEmail(req.body && req.body.email);
  const password = req.body && req.body.password;
  if (!isEmail(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (typeof password !== 'string' || password.length < 10 || password.length > 72) {
    return res.status(400).json({ error: 'Admin password must be 10–72 characters.' });
  }
  if (db.prepare('SELECT id FROM admins WHERE email=?').get(email)) {
    return res.status(409).json({ error: 'An admin with that email already exists.' });
  }
  const info = db.prepare('INSERT INTO admins (email, password_hash) VALUES (?,?)').run(email, bcrypt.hashSync(password, 10));
  logAdminAction(req, 0, 'admin_create', { email });
  res.status(201).json({ ok: true, admin: { id: info.lastInsertRowid, email } });
});
app.get('/api/admin/admins', requireAdmin, (req, res) => {
  const rows = db.prepare('SELECT id, email, created_at FROM admins ORDER BY id').all();
  res.json({ admins: rows.map((a) => ({ id: a.id, email: a.email, createdAt: a.created_at })) });
});
app.get('/api/admin/stats', requireAdmin, (req, res) => {
  const users = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const paidUsers = db.prepare("SELECT COUNT(*) AS n FROM users WHERE plan<>'free' AND plan_status='active'").get().n;
  const callsMonth = db.prepare("SELECT COUNT(*) AS n FROM search_calls WHERE created_at >= datetime('now','start of month')").get().n;
  const watchlistItems = db.prepare('SELECT COUNT(*) AS n FROM watchlist').get().n;
  const pendingRequests = db.prepare('SELECT COUNT(*) AS n FROM users WHERE plan_requested IS NOT NULL').get().n;
  const arbUsage = arbitrageLib.usageStats(db);
  const ebayUsage = ebayLib.usageStats(db);
  res.json({
    users, paidUsers, liveCallsThisMonth: callsMonth, watchlistItems,
    pendingPlanRequests: pendingRequests,
    arbitrageWatchItems: arbUsage.watchItems,
    arbitrageManualPrices: arbUsage.manualPrices,
    ebayDrafts: ebayUsage.drafts,
    ebayLiveListings: ebayUsage.live,
    ebayConnected: ebayLib.publicConnection(loadEbayConn()).connected,
    providers: providerStatusList(),
  });
});
/* Database status (Admin → Database): REAL counts only — every
 * number is a COUNT(*) over the live tables or the product index's
 * own stats; the file size is the local database file (in Turso
 * replica mode that is the embedded replica's size, labelled as
 * such). Nothing is estimated. See docs/SCHEMA.md for the schema. */
app.get('/api/admin/database', requireAdmin, (req, res) => {
  const count = (t) => {
    try { return db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n; } catch (e) { return null; }
  };
  const tables = {};
  for (const t of ['users', 'admins', 'sessions', 'password_resets', 'app_settings', 'search_calls', 'watchlist', 'tracked_asins', 'asin_snapshots', 'offer_snapshots', 'products', 'admin_actions', 'discount_codes', 'code_redemptions', 'arbitrage_watch', 'arbitrage_manual', 'arbitrage_cache', 'arbitrage_source_status', 'ebay_listings', 'ebay_research_snapshots', 'ebay_title_analyses', 'ebay_store_offers', 'ebay_orders', 'ebay_reprice_rules', 'ebay_reprice_log']) {
    tables[t] = count(t);
  }
  let dbFileBytes = null;
  try { dbFileBytes = fs.statSync(path.join(DATA_DIR, 'lumza.db')).size; } catch (e) { /* file not stat-able in this environment */ }
  res.json({
    products: productsLib.productStats(db),
    snapshots: { priceRank: tables.asin_snapshots, offers: tables.offer_snapshots },
    tracked: tables.tracked_asins,
    users: tables.users,
    watchlist: tables.watchlist,
    liveCalls: tables.search_calls,
    tables,
    dbFileBytes,
    storage: process.env.TURSO_DATABASE_URL ? 'turso-replica' : 'local-file',
    generatedAt: new Date().toISOString(),
  });
});
/* Audit trail for admin customer actions (comp grants, plan changes,
 * discounts). Written for every mutation below; an audit failure must
 * never break the action itself, but in practice it is a plain INSERT
 * into a local table and simply succeeds. */
function logAdminAction(req, targetUserId, action, detail) {
  try {
    db.prepare('INSERT INTO admin_actions (admin_email, target_user_id, action, detail) VALUES (?,?,?,?)')
      .run(req.admin ? req.admin.email : '', Number(targetUserId), action, JSON.stringify(detail || {}));
  } catch (e) { /* never fail the admin action on an audit write */ }
}
function adminCustomerRow(u) {
  const info = plansLib.planInfo(u, PLANS);
  const last = db.prepare('SELECT MAX(created_at) AS t FROM search_calls WHERE owner_id=?').get(u.id);
  return {
    id: u.id, email: u.email, name: u.name, plan: u.plan, planStatus: u.plan_status,
    status: u.status, planExpiresAt: u.plan_expires_at,
    planRequested: u.plan_requested, planRequestPriceCents: u.plan_request_price_cents,
    planDiscountCents: u.plan_discount_cents || 0,
    adminNote: u.admin_note, createdAt: u.created_at,
    callsThisMonth: callsThisMonth(u.id), watchlistCount: watchlistCount(u.id),
    basePlan: info.basePlan, effectivePlan: info.effectivePlan,
    compPlan: info.compPlan, compUntil: info.compUntil, compActive: info.compActive,
    discountPct: info.discountPct,
    lastActivityAt: last ? last.t : null,
  };
}
app.get('/api/admin/customers', requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const limit = Math.min(200, Math.max(1, intOrNull(req.query.limit) || 50));
  const offset = Math.max(0, intOrNull(req.query.offset) || 0);
  const where = q ? 'WHERE email LIKE ? OR name LIKE ?' : '';
  const args = q ? [`%${q}%`, `%${q}%`] : [];
  const total = db.prepare(`SELECT COUNT(*) AS n FROM users ${where}`).get(...args).n;
  const rows = db.prepare(`SELECT * FROM users ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  res.json({ customers: rows.map(adminCustomerRow), total, limit, offset });
});
app.get('/api/admin/customers/:id', requireAdmin, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'Customer not found.' });
  res.json({ customer: adminCustomerRow(u) });
});
app.post('/api/admin/customers/:id/plan', requireAdmin, (req, res) => {
  const planKey = String((req.body && req.body.plan) || '');
  if (!PLANS[planKey]) return res.status(400).json({ error: 'Unknown plan.' });
  const durationDays = req.body && req.body.durationDays != null ? Number(req.body.durationDays) : null;
  const updated = activatePlan(Number(req.params.id), planKey, durationDays);
  if (!updated) return res.status(404).json({ error: 'Customer not found.' });
  logAdminAction(req, updated.id, 'plan_change', { plan: planKey, durationDays });
  res.json({ customer: adminCustomerRow(updated) });
});
/* Complimentary plan: overrides the effective plan (lib/plans.js) until
 * comp_until; the base plan underneath is untouched, so revoking (or
 * expiry) falls straight back to it. Grant by {plan, days} or
 * {plan, until}. */
app.post('/api/admin/customers/:id/comp', requireAdmin, (req, res) => {
  const b = req.body || {};
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  const planKey = String(b.plan || '');
  if (!PLANS[planKey]) return res.status(400).json({ error: 'Unknown plan.' });
  let until = null;
  if (b.days != null && b.days !== '') {
    const days = Number(b.days);
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      return res.status(400).json({ error: 'Days must be a whole number between 1 and 3650.' });
    }
    until = new Date(Date.now() + days * 24 * 3600 * 1000).toISOString();
  } else if (b.until != null && b.until !== '') {
    const t = Date.parse(String(b.until));
    if (!Number.isFinite(t)) return res.status(400).json({ error: 'Until must be a valid date.' });
    if (t <= Date.now()) return res.status(400).json({ error: 'Until must be in the future.' });
    until = new Date(t).toISOString();
  } else {
    return res.status(400).json({ error: 'Provide days or until for the complimentary plan.' });
  }
  db.prepare('UPDATE users SET comp_plan=?, comp_until=? WHERE id=?').run(planKey, until, user.id);
  logAdminAction(req, user.id, 'comp_grant', { plan: planKey, until });
  res.json({ customer: adminCustomerRow(db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) });
});
app.post('/api/admin/customers/:id/comp/revoke', requireAdmin, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  const previous = { plan: user.comp_plan, until: user.comp_until };
  db.prepare('UPDATE users SET comp_plan=NULL, comp_until=NULL WHERE id=?').run(user.id);
  logAdminAction(req, user.id, 'comp_revoke', previous);
  res.json({ customer: adminCustomerRow(db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) });
});
/* Per-customer discount: 0–90% off the base plan's price (display and
 * recorded plan-request price — there is no live checkout to charge).
 * 0 clears the discount. */
app.post('/api/admin/customers/:id/discount', requireAdmin, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  const raw = req.body ? req.body.pct : null;
  const pct = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(pct) || pct < 0 || pct > 90) {
    return res.status(400).json({ error: 'Discount must be a whole number between 0 and 90.' });
  }
  db.prepare('UPDATE users SET discount_pct=? WHERE id=?').run(pct, user.id);
  logAdminAction(req, user.id, 'discount_set', { pct });
  res.json({ customer: adminCustomerRow(db.prepare('SELECT * FROM users WHERE id=?').get(user.id)) });
});
app.get('/api/admin/customers/:id/actions', requireAdmin, (req, res) => {
  const user = db.prepare('SELECT id FROM users WHERE id=?').get(Number(req.params.id));
  if (!user) return res.status(404).json({ error: 'Customer not found.' });
  const rows = db.prepare('SELECT * FROM admin_actions WHERE target_user_id=? ORDER BY id DESC LIMIT 100').all(user.id);
  res.json({
    actions: rows.map((r) => {
      let detail = {};
      try { detail = JSON.parse(r.detail || '{}'); } catch (e) { detail = {}; }
      return { id: r.id, adminEmail: r.admin_email, action: r.action, detail, createdAt: r.created_at };
    }),
  });
});
app.post('/api/admin/customers/:id/status', requireAdmin, (req, res) => {
  const status = req.body && req.body.status === 'suspended' ? 'suspended' : 'active';
  const info = db.prepare('UPDATE users SET status=? WHERE id=?').run(status, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Customer not found.' });
  if (status === 'suspended') db.prepare("DELETE FROM sessions WHERE kind='customer' AND account_id=?").run(req.params.id);
  res.json({ ok: true, status });
});
app.post('/api/admin/customers/:id/note', requireAdmin, (req, res) => {
  const note = String((req.body && req.body.note) || '').slice(0, 500);
  const info = db.prepare('UPDATE users SET admin_note=? WHERE id=?').run(note, req.params.id);
  if (!info.changes) return res.status(404).json({ error: 'Customer not found.' });
  res.json({ ok: true });
});
app.delete('/api/admin/customers/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM watchlist WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM arbitrage_watch WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM arbitrage_manual WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM ebay_listings WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM ebay_research_snapshots WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM ebay_title_analyses WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM ebay_reprice_rules WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM ebay_reprice_log WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM tracked_asins WHERE user_id=?').run(id);
  db.prepare('DELETE FROM search_calls WHERE owner_id=?').run(id);
  db.prepare('DELETE FROM code_redemptions WHERE user_id=?').run(id);
  db.prepare("DELETE FROM sessions WHERE kind='customer' AND account_id=?").run(id);
  const info = db.prepare('DELETE FROM users WHERE id=?').run(id);
  if (!info.changes) return res.status(404).json({ error: 'Customer not found.' });
  res.json({ ok: true });
});

/* --------------------------- discount codes ------------------------------ */
/* Admin-issued promo codes (lib/codes.js owns the schema, validation
 * and grant math). Mutations are audited in admin_actions with
 * target_user_id 0 — they are not customer actions. */
app.post('/api/admin/discount-codes', requireAdmin, (req, res) => {
  const v = codesLib.validateCodeInput(req.body || {}, PLANS);
  if (v.error) return res.status(400).json({ error: v.error });
  let codeText = v.value.code;
  if (!codeText) {
    // Auto-generate, retrying on the (astronomically unlikely) collision.
    for (let i = 0; i < 5 && !codeText; i++) {
      const candidate = codesLib.generateCode();
      if (!db.prepare('SELECT id FROM discount_codes WHERE code=?').get(candidate)) codeText = candidate;
    }
    if (!codeText) return res.status(500).json({ error: 'Could not generate a unique code. Please try again.' });
  } else if (db.prepare('SELECT id FROM discount_codes WHERE code=?').get(codeText)) {
    return res.status(409).json({ error: 'A code with that text already exists.' });
  }
  const info = db.prepare(`INSERT INTO discount_codes (code, type, value, plan_key, max_redemptions, per_user_once, expires_at, active, created_by)
    VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(codeText, v.value.type, v.value.value, v.value.planKey, v.value.maxRedemptions, v.value.perUserOnce, v.value.expiresAt, 1, req.admin.email);
  logAdminAction(req, 0, 'code_create', { codeId: info.lastInsertRowid, code: codeText, type: v.value.type, value: v.value.value, planKey: v.value.planKey });
  res.status(201).json({ code: codesLib.getCode(db, info.lastInsertRowid) });
});
app.get('/api/admin/discount-codes', requireAdmin, (req, res) => {
  res.json({ codes: codesLib.listCodes(db) });
});
app.get('/api/admin/discount-codes/:id', requireAdmin, (req, res) => {
  const c = codesLib.getCode(db, req.params.id);
  if (!c) return res.status(404).json({ error: 'Code not found.' });
  res.json({ code: c });
});
app.patch('/api/admin/discount-codes/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM discount_codes WHERE id=?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Code not found.' });
  const v = codesLib.validateCodePatch(req.body || {});
  if (v.error) return res.status(400).json({ error: v.error });
  const sets = [];
  const args = [];
  if ('active' in v.value) { sets.push('active=?'); args.push(v.value.active); }
  if ('maxRedemptions' in v.value) { sets.push('max_redemptions=?'); args.push(v.value.maxRedemptions); }
  if ('expiresAt' in v.value) { sets.push('expires_at=?'); args.push(v.value.expiresAt); }
  sets.push("updated_at=datetime('now')");
  args.push(row.id);
  db.prepare(`UPDATE discount_codes SET ${sets.join(', ')} WHERE id=?`).run(...args);
  logAdminAction(req, 0, 'code_update', { codeId: row.id, code: row.code, changes: v.value });
  res.json({ code: codesLib.getCode(db, row.id) });
});
app.delete('/api/admin/discount-codes/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM discount_codes WHERE id=?').get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Code not found.' });
  db.prepare('DELETE FROM code_redemptions WHERE code_id=?').run(row.id);
  db.prepare('DELETE FROM discount_codes WHERE id=?').run(row.id);
  logAdminAction(req, 0, 'code_delete', { codeId: row.id, code: row.code });
  res.json({ ok: true });
});
app.get('/api/admin/discount-codes/:id/redemptions', requireAdmin, (req, res) => {
  const c = codesLib.getCode(db, req.params.id);
  if (!c) return res.status(404).json({ error: 'Code not found.' });
  res.json({ code: c, redemptions: codesLib.listRedemptions(db, c.id) });
});
app.get('/api/admin/plans', requireAdmin, (req, res) => res.json({ plans: PLANS }));
app.put('/api/admin/plans', requireAdmin, (req, res) => {
  const incoming = (req.body && req.body.plans) || {};
  const next = {};
  for (const k of Object.keys(DEFAULT_PLANS)) {
    const p = incoming[k];
    if (!p) return res.status(400).json({ error: `Missing plan "${k}".` });
    const clean = {
      name: String(p.name || '').trim().slice(0, 40),
      priceCents: Math.round(Number(p.priceCents)),
      liveCallsPerMonth: Math.round(Number(p.liveCallsPerMonth)),
      watchlistLimit: Math.round(Number(p.watchlistLimit)),
    };
    if (!clean.name) return res.status(400).json({ error: `Plan "${k}" needs a name.` });
    for (const f of ['priceCents', 'liveCallsPerMonth', 'watchlistLimit']) {
      if (!Number.isFinite(clean[f]) || clean[f] < 0) return res.status(400).json({ error: `Plan "${k}" field ${f} must be a number, 0 or more.` });
    }
    next[k] = clean;
  }
  savePlans(next);
  res.json({ plans: PLANS });
});
app.get('/api/admin/site', requireAdmin, (req, res) => res.json({ site: SITE }));
app.put('/api/admin/site', requireAdmin, (req, res) => {
  const b = (req.body && req.body.site) || {};
  const next = {
    brandName: typeof b.brandName === 'string' && b.brandName.trim() ? b.brandName.trim().slice(0, 60) : SITE.brandName,
    supportEmail: typeof b.supportEmail === 'string' && isEmail(b.supportEmail) ? cleanEmail(b.supportEmail) : SITE.supportEmail,
    announcement: typeof b.announcement === 'string' ? b.announcement.slice(0, 200) : SITE.announcement,
    registrationOpen: typeof b.registrationOpen === 'boolean' ? b.registrationOpen : SITE.registrationOpen,
    maintenanceMode: typeof b.maintenanceMode === 'boolean' ? b.maintenanceMode : SITE.maintenanceMode,
  };
  saveSite(next);
  res.json({ site: SITE });
});
/* --------------------- Selling Pro (AutoDS-style) ------------------------ */
const EBAY_CSV_MAX = 2 * 1024 * 1024;
app.post('/api/ebay/listings/import-csv', requireCustomer, express.text({ type: ['text/csv', 'text/plain', 'application/octet-stream'], limit: EBAY_CSV_MAX }), (req, res) => {
  const text = typeof req.body === 'string' ? req.body : '';
  if (!text.trim()) return res.status(400).json({ error: 'The CSV upload is empty.' });
  const { drafts, errors } = ebayLib.csvToDrafts(text, { condition: 'NEW', quantity: 1 });
  if (drafts.length > 200) return res.status(400).json({ error: 'One CSV import is limited to 200 rows.' });
  const created = drafts.map((d) => ebayLib.createListing(db, req.user.id, d, ebayLib.makeSku(db, req.user.id)));
  res.status(201).json({ created: created.length, items: created, errors });
});
app.post('/api/ebay/listings/bulk', requireCustomer, (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 100) : [];
  if (!ids.length) return res.status(400).json({ error: 'Select at least one listing.' });
  const action = String(b.action || '');
  const results = [];
  if (action === 'price-adjust') {
    const mode = String(b.mode || '');
    const amount = Number(b.amount);
    if (!['pct', 'fixed'].includes(mode) || !Number.isFinite(amount)) {
      return res.status(400).json({ error: 'Price adjust needs a mode ("pct" or "fixed") and a numeric amount (percent, or cents for "fixed").' });
    }
    for (const id of ids) {
      const cur = ebayLib.getListing(db, req.user.id, id);
      if (!cur) { results.push({ id, ok: false, error: 'Listing not found.' }); continue; }
      if (cur.priceCents == null) { results.push({ id, ok: false, error: 'The listing has no price yet.' }); continue; }
      const next = mode === 'pct' ? Math.round(cur.priceCents * (1 + amount / 100)) : cur.priceCents + Math.round(amount);
      if (next < 0) { results.push({ id, ok: false, error: 'The adjusted price would be negative.' }); continue; }
      ebayLib.updateListing(db, req.user.id, id, { ...cur, priceCents: next });
      results.push({ id, ok: true, priceCents: next });
    }
  } else if (action === 'set-quantity') {
    const qty = Math.round(Number(b.quantity));
    if (!Number.isFinite(qty) || qty < 0 || qty > 10000) return res.status(400).json({ error: 'Quantity must be between 0 and 10000.' });
    for (const id of ids) {
      const cur = ebayLib.getListing(db, req.user.id, id);
      if (!cur) { results.push({ id, ok: false, error: 'Listing not found.' }); continue; }
      ebayLib.updateListing(db, req.user.id, id, { ...cur, quantity: qty });
      results.push({ id, ok: true, quantity: qty });
    }
  } else if (action === 'delete') {
    for (const id of ids) {
      const cur = ebayLib.getListing(db, req.user.id, id);
      if (!cur) { results.push({ id, ok: false, error: 'Listing not found.' }); continue; }
      if (cur.status === 'live') { results.push({ id, ok: false, error: 'Live listings cannot be deleted here — end the offer on eBay first.' }); continue; }
      ebayLib.deleteListing(db, req.user.id, id);
      results.push({ id, ok: true, deleted: true });
    }
  } else {
    return res.status(400).json({ error: 'Unknown bulk action. Use price-adjust, set-quantity or delete.' });
  }
  res.json({ action, results, items: ebayLib.listListings(db, req.user.id) });
});
/* Bulk publish: the preview lists every listing that WOULD go live
 * with its per-listing gate results; the publish call additionally
 * demands an explicit confirm flag for the batch, then publishes
 * through the same ebayPublishOne as the single route — the gates
 * cannot be bypassed. */
app.post('/api/ebay/listings/bulk-publish/preview', requireCustomer, (req, res) => {
  const b = req.body || {};
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 50) : [];
  if (!ids.length) return res.status(400).json({ error: 'Select at least one listing.' });
  const keys = ebayKeys();
  const conn = loadEbayConn();
  const preview = ids.map((id) => {
    const row = ebayLib.getListingRow(db, req.user.id, id);
    if (!row) return { id, found: false, ready: false, reasons: ['Listing not found.'] };
    const item = ebayLib.listingRowOut(row);
    const reasons = [];
    if (item.status === 'live') reasons.push('Already live on eBay.');
    for (const g of ebayPublishGateAll(item, keys, conn)) reasons.push(g.error);
    return {
      id, found: true, ready: item.status !== 'live' && reasons.length === 0,
      title: item.title, priceCents: item.priceCents, reasons,
    };
  });
  res.json({ preview, readyCount: preview.filter((p) => p.ready).length });
});
app.post('/api/ebay/listings/bulk-publish', requireCustomer, async (req, res) => {
  const b = req.body || {};
  if (b.confirm !== true) {
    return res.status(400).json({ error: 'Bulk publish needs an explicit batch confirmation (confirm: true) after reviewing the batch preview.', code: 'EBAY_BATCH_CONFIRM_REQUIRED' });
  }
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 50) : [];
  if (!ids.length) return res.status(400).json({ error: 'Select at least one listing.' });
  const results = [];
  for (const id of ids) {
    const row = ebayLib.getListingRow(db, req.user.id, id);
    if (!row) { results.push({ id, ok: false, error: 'Listing not found.' }); continue; }
    const r = await ebayPublishOne(req, row);
    results.push({ id, ok: r.ok, error: r.ok ? undefined : r.error, code: r.code, item: r.item, warnings: r.warnings });
  }
  res.json({ results, items: ebayLib.listListings(db, req.user.id) });
});

/* ------------------------- store sync + dashboard ------------------------ */
app.post('/api/ebay/store/sync', requireCustomer, async (req, res) => {
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  const conn = loadEbayConn();
  if (!conn) return ebayStoreMissing(res);
  try {
    const token = await ebayLib.getValidUserToken(keys.cfg, conn, persistEbayConn);
    const offers = await ebayLib.fetchAllOffers(keys.cfg, token, 'EBAY_US');
    let itemMap = {};
    try { itemMap = await ebayLib.fetchInventoryItemMap(keys.cfg, token); } catch (e) { /* titles are best-effort */ }
    const summary = ebayLib.syncStoreOffers(db, offers, itemMap);
    res.json({ summary, syncedAt: new Date().toISOString() });
  } catch (e) { ebayApiFailure(res, e, 'Store sync failed.'); }
});
app.get('/api/ebay/store/listings', requireCustomer, (req, res) => {
  const offers = ebayLib.listStoreOffers(db);
  /* Best-effort arbitrage flag: a store listing is flagged when the
   * arbitrage watchlist knows the same product (linked via a Lumza
   * draft's source ASIN, or a title-word match) and the store price
   * sits below the eBay sold median Lumza last saw for it — i.e. the
   * listing is priced under the market bar. Always labelled. */
  const watch = db.prepare('SELECT * FROM arbitrage_watch WHERE owner_id = ?').all(req.user.id);
  const draftByAsin = new Map();
  for (const l of ebayLib.listListings(db, req.user.id)) {
    if (l.sourceType === 'arbitrage' && l.sourceRef) draftByAsin.set(String(l.sourceRef).toUpperCase(), l);
  }
  const enriched = offers.map((o) => {
    let flag = null;
    let match = null;
    for (const w of watch) {
      let linked = false;
      if (w.asin && draftByAsin.has(String(w.asin).toUpperCase()) && draftByAsin.get(String(w.asin).toUpperCase()).sku === o.sku) linked = true;
      if (!linked && o.title && w.keyword) {
        const titleTokens = new Set(o.title.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3));
        const kwTokens = String(w.keyword).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
        linked = kwTokens.length > 0 && kwTokens.every((t) => titleTokens.has(t));
      }
      if (linked && w.ebay_median_last != null && o.priceCents != null && o.priceCents < w.ebay_median_last) {
        flag = 'below_arbitrage_bar';
        match = { keyword: w.keyword, asin: w.asin, ebayMedianCents: w.ebay_median_last, barCents: w.over_bar_last };
        break;
      }
    }
    return { ...o, arbitrageFlag: flag, arbitrageMatch: match };
  });
  res.json({ items: enriched, lastSync: ebayLib.lastStoreSync(db) });
});
app.post('/api/ebay/store/relist', requireCustomer, (req, res) => {
  const offerId = String((req.body || {}).offerId || '');
  const offer = offerId ? ebayLib.getStoreOffer(db, offerId) : null;
  if (!offer) return res.status(404).json({ error: 'Synced offer not found. Run a store sync first.' });
  if (offer.status !== 'ENDED') return res.status(400).json({ error: 'Only ENDED offers can be relisted as a draft.' });
  const item = ebayLib.createListing(db, req.user.id, {
    sourceType: 'relist',
    sourceRef: null,
    title: offer.title || '',
    categoryId: null,
    categoryName: null,
    condition: (EBAY_SETTINGS && EBAY_SETTINGS.defaultCondition) || 'NEW',
    priceCents: offer.priceCents,
    quantity: offer.quantity != null ? offer.quantity : 1,
    description: '',
    aspects: {},
    images: offer.imageUrl ? [{ type: 'url', url: offer.imageUrl }] : [],
    fulfillmentPolicyId: null,
    paymentPolicyId: null,
    returnPolicyId: null,
  }, ebayLib.makeSku(db, req.user.id));
  res.status(201).json({ item });
});
app.get('/api/ebay/store/dashboard', requireCustomer, (req, res) => {
  const offers = ebayLib.listStoreOffers(db);
  const live = offers.filter((o) => o.status === 'PUBLISHED');
  const listedValueCents = live.reduce((a, o) => a + (o.priceCents || 0) * (o.quantity || 0), 0);
  const orders30 = ebayLib.listOrders(db, { days: 30 });
  const orders7 = ebayLib.listOrders(db, { days: 7 });
  const revenue = (list) => list.reduce((a, o) => a + (o.totalCents || 0), 0);
  let opportunities = 0;
  try { opportunities = Number(db.prepare('SELECT COUNT(*) AS n FROM arbitrage_watch WHERE owner_id = ? AND over_bar_last = 1').get(req.user.id).n) || 0; } catch (e) { /* table always exists */ }
  res.json({
    liveListings: live.length,
    endedListings: offers.filter((o) => o.status === 'ENDED').length,
    listedValueCents,
    orders7d: orders7.length,
    orders30d: orders30.length,
    revenue7dCents: revenue(orders7),
    revenue30dCents: revenue(orders30),
    arbitrageOpportunities: opportunities,
    lastSync: ebayLib.lastStoreSync(db),
  });
});

/* --------------------------------- orders -------------------------------- */
app.get('/api/ebay/orders', requireCustomer, async (req, res) => {
  const days = Math.min(90, Math.max(1, intOrNull(req.query.days) || 30));
  const keys = ebayKeys();
  if (!keys) return res.json({ items: ebayLib.listOrders(db, { days }), scopeMissing: false, note: 'eBay developer keys are not configured yet, so only previously synced orders are shown.' });
  const conn = loadEbayConn();
  if (!conn) return res.json({ items: ebayLib.listOrders(db, { days }), scopeMissing: false, note: 'No client eBay account is connected yet, so only previously synced orders are shown.' });
  try {
    const token = await ebayLib.getValidUserToken(keys.cfg, conn, persistEbayConn);
    const orders = await ebayLib.fetchOrders(keys.cfg, token, { days });
    ebayLib.upsertOrders(db, orders);
    res.json({ items: ebayLib.listOrders(db, { days }), scopeMissing: false });
  } catch (e) {
    const msg = String((e && e.message) || '');
    if ((e && e.status === 403) || /scope|permission|forbidden|insufficient/i.test(msg)) {
      return res.json({
        items: ebayLib.listOrders(db, { days }),
        scopeMissing: true,
        note: 'The connected account did not grant the orders (Sell Fulfillment) scope, so live orders cannot be read. Reconnect the client account and approve all requested scopes to enable orders.',
      });
    }
    res.status(502).json({ error: msg || 'Orders fetch failed.' });
  }
});
app.post('/api/ebay/orders/:orderId/tracking', requireCustomer, async (req, res) => {
  const b = req.body || {};
  if (b.confirm !== true) return res.status(400).json({ error: 'Uploading a tracking number needs an explicit confirmation (confirm: true).' });
  const carrier = String(b.carrier || '').trim();
  const trackingNumber = String(b.trackingNumber || '').trim();
  if (!carrier || !trackingNumber) return res.status(400).json({ error: 'A carrier and a tracking number are required.' });
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  const conn = loadEbayConn();
  if (!conn) return ebayStoreMissing(res);
  const orderId = String(req.params.orderId);
  try {
    const token = await ebayLib.getValidUserToken(keys.cfg, conn, persistEbayConn);
    let lineItems = Array.isArray(b.lineItems) ? b.lineItems : null;
    if (!lineItems || !lineItems.length) {
      const order = await ebayLib.fetchOrder(keys.cfg, token, orderId);
      if (!order) return res.status(404).json({ error: 'Order not found on eBay.' });
      lineItems = order.items.map((i) => ({ lineItemId: i.lineItemId, quantity: i.quantity }));
    }
    const result = await ebayLib.createShippingFulfillment(keys.cfg, token, orderId, { lineItems, carrier, trackingNumber });
    res.json({ ok: true, fulfillmentId: result.fulfillmentId });
  } catch (e) { ebayApiFailure(res, e, 'Tracking upload failed.'); }
});

/* ------------------------------- repricing ------------------------------- */
app.get('/api/ebay/reprice-rules', requireCustomer, (req, res) => {
  res.json({ items: ebayLib.listRepriceRules(db, req.user.id) });
});
app.post('/api/ebay/reprice-rules', requireCustomer, (req, res) => {
  const cleaned = ebayLib.cleanRepriceRule(req.body || {});
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  res.status(201).json({ item: ebayLib.createRepriceRule(db, req.user.id, cleaned.value) });
});
app.put('/api/ebay/reprice-rules/:id', requireCustomer, (req, res) => {
  const existing = ebayLib.listRepriceRules(db, req.user.id).find((r) => r.id === Number(req.params.id));
  if (!existing) return res.status(404).json({ error: 'Rule not found.' });
  const cleaned = ebayLib.cleanRepriceRule(req.body || {}, existing);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  res.json({ item: ebayLib.updateRepriceRule(db, req.user.id, existing.id, cleaned.value) });
});
app.delete('/api/ebay/reprice-rules/:id', requireCustomer, (req, res) => {
  if (!ebayLib.deleteRepriceRule(db, req.user.id, Number(req.params.id))) return res.status(404).json({ error: 'Rule not found.' });
  res.json({ ok: true });
});
app.post('/api/ebay/reprice-rules/run', requireCustomer, async (req, res) => {
  const keys = ebayKeys();
  if (!keys) return ebayKeysMissing(res);
  const conn = loadEbayConn();
  if (!conn) return ebayStoreMissing(res);
  try {
    const results = await ebayLib.runRepricer({ db, cfg: keys.cfg, conn, persist: persistEbayConn, userId: req.user.id });
    res.json({ results, log: ebayLib.listRepriceLog(db, req.user.id, 50) });
  } catch (e) { ebayApiFailure(res, e, 'Repricer run failed.'); }
});
app.get('/api/ebay/reprice-log', requireCustomer, (req, res) => {
  res.json({ items: ebayLib.listRepriceLog(db, req.user.id, intOrNull(req.query.limit) || 50) });
});

/* Arbitrage Finder admin (Admin → Arbitrage): thresholds, usage counts
 * and the last eBay/Walmart fetch outcome per source. The reader-proxy
 * key itself lives in Admin → Providers with the other credentials. */
app.get('/api/admin/arbitrage-settings', requireAdmin, (req, res) => {
  res.json({
    settings: ARB_SETTINGS,
    usage: arbitrageLib.usageStats(db),
    sourceStatus: arbitrageLib.sourceStatus(db),
  });
});
app.put('/api/admin/arbitrage-settings', requireAdmin, (req, res) => {
  const next = arbitrageLib.cleanSettings((req.body && req.body.settings) || {}, ARB_SETTINGS);
  saveArbitrageSettings(next);
  res.json({ settings: ARB_SETTINGS });
});
/* eBay module admin (Admin → eBay): connection status (tokens are
 * never exposed — only ebayLib.publicConnection), listing counts and
 * the default listing preferences. Developer keys live in
 * Admin → Providers → eBay. */
app.get('/api/admin/ebay', requireAdmin, (req, res) => {
  res.json({
    keysConfigured: Boolean(ebayKeys()),
    connection: ebayLib.publicConnection(loadEbayConn()),
    settings: EBAY_SETTINGS,
    usage: ebayLib.usageStats(db),
    callbackUrl: ebayLib.CALLBACK_URL,
    conditions: ebayLib.CONDITIONS.map((c) => ({ value: c, label: ebayLib.CONDITION_LABELS[c] })),
    pro: ebayLib.proStats(db),
    repriceLog: ebayLib.listRepriceLog(db, null, 25),
  });
});
app.put('/api/admin/ebay-settings', requireAdmin, (req, res) => {
  const next = ebayLib.cleanSettings((req.body && req.body.settings) || {}, EBAY_SETTINGS);
  saveEbaySettings(next);
  res.json({ settings: EBAY_SETTINGS });
});
app.post('/api/admin/ebay/disconnect', requireAdmin, ebayDisconnect);
app.get('/api/admin/providers', requireAdmin, (req, res) => res.json({ providers: providerAdminList() }));
app.put('/api/admin/providers', requireAdmin, (req, res) => {
  const incoming = (req.body && req.body.providers) || {};
  const next = JSON.parse(JSON.stringify(PROVIDER_CFG));
  for (const def of providersLib.PROVIDER_DEFS) {
    const inc = incoming[def.id];
    if (!inc || typeof inc !== 'object') continue;
    next[def.id] = next[def.id] || {};
    for (const f of def.fields) {
      if (!(f.key in inc)) continue;
      const v = String(inc[f.key] == null ? '' : inc[f.key]).trim();
      // An empty secret on save keeps the stored value (sibling pattern):
      // the admin UI never receives the real secret to send it back.
      if (f.secret && v === '') continue;
      if (f.type === 'select' && !(f.options || []).includes(v)) continue;
      next[def.id][f.key] = v.slice(0, 500);
    }
  }
  saveProviderConfig(next);
  res.json({ providers: providerAdminList() });
});
const PROVIDER_TESTERS = {
  spapi: (cfg) => spapi.testConnection(cfg),
  ads: (cfg) => adsApi.testConnection(cfg),
  brightdata: (cfg) => providersLib.brightDataTest(cfg),
  readerproxy: (cfg) => providersLib.readerProxyTest(cfg),
  ebay: (cfg) => providersLib.ebayTest(cfg),
  aliexpressds: (cfg) => providersLib.aliexpressDsTest(cfg, persistDsTokens),
};
/* AliExpress DS OAuth helpers (Admin → Providers → AliExpress DS).
 * The authorize URL is built from the saved App Key + the callback
 * URL registered for the app; the code that lands on that callback is
 * pasted back here and exchanged server-side. Token VALUES never
 * leave the server — responses carry only status + expiry. */
app.get('/api/admin/providers/aliexpressds/authorize-url', requireAdmin, (req, res) => {
  const cfg = PROVIDER_CFG.aliexpressds || {};
  if (!cfg.appKey) return res.status(400).json({ error: 'Save the AliExpress DS App Key first, then get the authorize link.' });
  res.json({ url: dsLib.authorizeUrl(cfg), redirectUri: cfg.redirectUri || dsLib.DEFAULT_REDIRECT_URI });
});
app.post('/api/admin/providers/aliexpressds/exchange', requireAdmin, async (req, res) => {
  const cfg = PROVIDER_CFG.aliexpressds || {};
  if (!dsLib.dsConfigured(cfg)) return res.status(400).json({ error: 'Save the AliExpress DS App Key and App Secret first.' });
  const code = String((req.body && req.body.code) || '').trim();
  if (!code) return res.status(400).json({ error: 'Paste the authorization code from the callback page first.' });
  try {
    const tokens = await dsLib.exchangeCode(cfg, code);
    persistDsTokens({
      accessToken: tokens.accessToken,
      tokenExpiresAt: String(tokens.accessExpiresAt || ''),
      ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
    });
    res.json({ ok: true, expiresAt: tokens.accessExpiresAt || null, userNick: tokens.userNick || null });
  } catch (e) {
    res.status(502).json({ ok: false, error: e.message || 'AliExpress did not accept that code. Codes expire quickly and work once — authorize again and exchange the fresh code.' });
  }
});
app.post('/api/admin/providers/:id/test', requireAdmin, async (req, res) => {
  const tester = PROVIDER_TESTERS[req.params.id];
  if (!tester) return res.status(404).json({ error: 'That data provider is not available.' });
  let provider;
  try { provider = requireProvider(req.params.id); } catch (e) { return res.status(e.status || 503).json({ error: e.message }); }
  try {
    const result = await tester(provider.cfg);
    recordProviderTest(req.params.id, result);
    res.json(result);
  } catch (e) {
    recordProviderTest(req.params.id, { ok: false, message: e.message || 'Connection test failed.' });
    res.status(502).json({ ok: false, error: e.message || 'Connection test failed.' });
  }
});

/* ------------------------------ static / SPA ------------------------------- */
const INDEX_PATH = path.join(__dirname, 'public', 'index.html');
let indexTemplate = '';
try { indexTemplate = fs.readFileSync(INDEX_PATH, 'utf8'); } catch (e) { indexTemplate = '<!doctype html><title>{{BRAND}}</title>'; }
function renderIndex(req, res) {
  const base = publicBase(req);
  const html = indexTemplate
    .split('{{BRAND}}').join(escHtml(SITE.brandName))
    .split('{{BASE}}').join(base)
    .split('{{SUPPORT_EMAIL}}').join(escHtml(SITE.supportEmail));
  res.type('html').send(html);
}
app.get('/', renderIndex);
app.use(express.static(path.join(__dirname, 'public'), { index: false, maxAge: '1h' }));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  renderIndex(req, res);
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`Lumza listening on :${PORT} (brand: ${SITE.brandName})`));
}
module.exports = app;
