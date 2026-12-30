'use strict';
/* Lumza SPA — hash-routed, no build step. All marketplace data comes
 * from the server, which calls Amazon live; this file renders honest
 * empty / not-available states and never fabricates numbers. The
 * Opportunity Score is always labeled as an estimate (আনুমানিক স্কোর). */
const view = document.getElementById('view');
const $ = (s, r) => (r || document).querySelector(s);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (cents) => (cents == null ? '—' : `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const usd = (n) => (n == null ? '—' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const pct = (n) => (n == null ? '—' : `${n}%`);
const num = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));

let SITE = { brandName: 'Lumza', supportEmail: '', announcement: '', providers: [] };
let PLANS = {};
let me = null;
let adminMe = null;

/* Phase 1: light/dark theme, persisted in localStorage, default dark.
 * The <head> inline script in index.html applies the saved theme
 * before first paint; this keeps the toggle in sync afterwards. */
function currentTheme() {
  try { return localStorage.getItem('lumza-theme') || 'dark'; } catch (e) { return 'dark'; }
}
function applyTheme(t) {
  const theme = t === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', theme);
  try { localStorage.setItem('lumza-theme', theme); } catch (e) { /* ignore */ }
  const btn = $('#themeToggle');
  if (btn) btn.innerHTML = theme === 'light' ? '☀️ <span>Light theme</span>' : '🌙 <span>Dark theme</span>';
}
const SIDEBAR_STORAGE_KEY = 'lumza_sidebar';
let sidebarState = null;
let sidebarResizeWired = false;
function sidebarPreference() {
  try {
    const value = localStorage.getItem(SIDEBAR_STORAGE_KEY);
    return value === 'collapsed' || value === 'expanded' ? value : null;
  } catch (e) { return null; }
}
function defaultSidebarCollapsed() {
  if (typeof window !== 'undefined' && window.matchMedia) return window.matchMedia('(max-width: 1023px)').matches;
  return typeof window !== 'undefined' ? window.innerWidth < 1024 : false;
}
function sidebarCollapsed() {
  if (sidebarState !== null) return sidebarState;
  const preference = sidebarPreference();
  return preference ? preference === 'collapsed' : defaultSidebarCollapsed();
}
function sidebarBackdropEl() {
  const backdrop = $('#sidebarBackdrop');
  if (backdrop && !backdrop.dataset.wired) {
    backdrop.dataset.wired = '1';
    backdrop.addEventListener('click', () => applySidebarCollapsed(true));
  }
  return backdrop;
}
function syncSidebarChrome() {
  const collapsed = document.body.classList.contains('sidebar-collapsed');
  const btn = $('#sbCollapse');
  if (btn) {
    const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-expanded', String(!collapsed));
  }
  const backdrop = sidebarBackdropEl();
  if (backdrop) {
    backdrop.hidden = !(document.body.classList.contains('app-layout') && !collapsed && window.innerWidth <= 760);
  }
  if (!sidebarResizeWired && typeof window !== 'undefined') {
    sidebarResizeWired = true;
    window.addEventListener('resize', syncSidebarChrome);
  }
}
function applySidebarCollapsed(collapsed, persist) {
  sidebarState = Boolean(collapsed);
  document.body.classList.toggle('sidebar-collapsed', sidebarState);
  if (persist) {
    try { localStorage.setItem(SIDEBAR_STORAGE_KEY, sidebarState ? 'collapsed' : 'expanded'); } catch (e) { /* ignore */ }
  }
  syncSidebarChrome();
}

async function api(path, opts) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...(opts || {}) });
  let json = null;
  try { json = await r.json(); } catch (e) { /* ignore */ }
  if (!r.ok) {
    const err = new Error((json && json.error) || `Request failed (HTTP ${r.status})`);
    err.code = json && json.code;
    err.data = json;
    throw err;
  }
  return json;
}
function errBox(e) { return `<div class="err">${esc(e.message || e)}</div>`; }
/* Download a CSV export endpoint as a file. Uses fetch (not a plain
 * link) so a JSON error body (401 / 402 / 503) surfaces as a readable
 * message instead of downloading an error page. */
async function downloadCsv(path, opts, filename) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...(opts || {}) });
  if (!r.ok) {
    let msg = `Request failed (HTTP ${r.status})`;
    try { const j = await r.json(); if (j && j.error) msg = j.error; } catch (e) { /* keep default */ }
    const err = new Error(msg);
    throw err;
  }
  const blob = await r.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'lumza-export.csv';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function providerConfigured(id) {
  const p = (SITE.providers || []).find((x) => x.id === id);
  return Boolean(p && p.configured);
}
function unavailableBox() {
  return `<div class="notice">This feature is temporarily unavailable right now. Please try again later.</div>`;
}
/* eBay pages: the server names the real blocker — developer keys not
 * configured, the client's store not connected, or an eBay API
 * failure — so render that specific message in a notice banner
 * instead of the generic "temporarily unavailable". Any other error
 * (a true 500) keeps the standard error box. */
const EBAY_ERROR_CODES = ['EBAY_KEYS_NOT_CONFIGURED', 'EBAY_STORE_NOT_CONNECTED', 'EBAY_API_ERROR'];
function ebayErrBox(err) {
  if (err && EBAY_ERROR_CODES.includes(err.code)) return `<div class="notice">${esc(err.message || err)}</div>`;
  return errBox(err);
}
function ebayKeysBox() {
  return `<div class="notice">eBay research is not switched on yet — this part is still being set up. Please check back soon.</div>`;
}

/* MarketLens nav groups for the app sidebar (Phase 1). */
const SIDEBAR_GROUPS = [
  ['WORKSPACE', [
    ['#/app', 'Dashboard', '▦'],
    ['#/app/research', 'Product Analysis', '🔎'],
    ['#/app/finder', 'Product Finder', '🧭'],
    ['#/app/finder/deals', 'Deals', '🔥'],
    ['#/app/deals', 'Deals Finder', '📉'],
  ]],
  ['SOURCING', [
    ['#/app/calculator', 'Profit Calculator', '🧮'],
    ['#/app/arbitrage', 'Arbitrage Finder', '⚖️'],
    ['#/app/ebay', 'eBay Listings', '🛒'],
    ['#/app/ebay-pro', 'eBay Research Pro', '📊'],
    ['#/app/watchlist', 'Watchlist', '⭐'],
    ['#/app/tracked', 'Tracked', '📈'],
  ]],
  ['MANAGEMENT', [
    ['#/app/ppc', 'PPC', '🎯'],
    ['#/app/reports', 'Reports & Export', '📄'],
    ['#/app/billing', 'Billing', '💳'],
    ['#/app/settings', 'Settings', '⚙️'],
  ]],
];
function sidebarActiveKey() {
  const parts = (location.hash || '#/').replace(/^#\//, '').split('/');
  if (parts[0] !== 'app') return '#/app';
  if (parts[1] === 'asin') return '#/app/research';
  return `#/app${parts[1] ? '/' + parts[1] : ''}`;
}
function sidebarHtml(collapsed) {
  const active = sidebarActiveKey();
  const b = esc(SITE.brandName);
  const toggleLabel = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
  return `<div class="sb-head"><a class="logo" href="#/app">${b.replace(/(\w+)$/, '<span>$1</span>')}</a>
    <button id="sbCollapse" class="sb-btn" title="${toggleLabel}" aria-label="${toggleLabel}" aria-expanded="${String(!collapsed)}">☰</button></div>
  <nav class="sb-nav">${SIDEBAR_GROUPS.map(([group, links]) => `<div class="sb-group">${group}</div>${links.map(([h, label, ico]) => `<a href="${h}" title="${label}" class="${h === active ? 'on' : ''}"><span class="sb-ico">${ico}</span><span class="sb-label">${label}</span></a>`).join('')}`).join('')}</nav>
  <div class="sb-foot">
    <button id="themeToggle" class="sb-btn wide" title="Toggle theme" aria-label="Toggle theme">${currentTheme() === 'light' ? '☀️ <span>Light theme</span>' : '🌙 <span>Dark theme</span>'}</button>
    <a href="#" id="sbLogout">Log out (${esc(me ? me.email : '')})</a>
  </div>`;
}
async function doLogout() {
  await api('/api/auth/logout', { method: 'POST' });
  me = null;
  sidebarState = null;
  document.body.classList.remove('app-layout', 'sidebar-collapsed');
  const backdrop = $('#sidebarBackdrop');
  if (backdrop) backdrop.hidden = true;
  location.hash = '#/';
  route();
}

function renderChrome() {
  const b = esc(SITE.brandName);
  const appRoute = Boolean(me) && (location.hash || '#/').indexOf('#/app') === 0;
  document.body.classList.toggle('app-layout', appRoute);
  const sb = document.getElementById('sidebar');
  if (appRoute) {
    sb.hidden = false;
    const collapsed = sidebarCollapsed();
    sb.innerHTML = sidebarHtml(collapsed);
    applySidebarCollapsed(collapsed, false);
    $('#sbCollapse').addEventListener('click', () => applySidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'), true));
    sb.querySelectorAll('.sb-nav a').forEach((link) => link.addEventListener('click', () => {
      if (window.innerWidth <= 760) applySidebarCollapsed(true, false);
    }));
    $('#themeToggle').addEventListener('click', () => applyTheme(currentTheme() === 'light' ? 'dark' : 'light'));
    $('#sbLogout').addEventListener('click', async (e) => { e.preventDefault(); await doLogout(); });
    $('#topbar').innerHTML = `<header class="site">
      <a class="logo" href="#/app">${b.replace(/(\w+)$/, '<span>$1</span>')}</a>
      <nav class="main"><span class="small muted">${esc(me.email)}</span><a href="#" id="logoutLink">Log out</a></nav></header>`;
  } else {
    sb.hidden = true;
    sb.innerHTML = '';
    const backdrop = $('#sidebarBackdrop');
    if (backdrop) backdrop.hidden = true;
    $('#topbar').innerHTML = `<header class="site">
    <a class="logo" href="#/">${b.replace(/(\w+)$/, '<span>$1</span>')}</a>
    <nav class="main">
      <a href="#/">Home</a><a href="#/pricing">Pricing</a>
      ${me ? `<a href="#/app">Dashboard</a><a href="#/app/research">Research</a><a href="#/app/ppc">PPC</a><a href="#" id="logoutLink">Log out (${esc(me.email)})</a>`
           : `<a href="#/login">Log in</a><a class="btn small" href="#/signup">Start free</a>`}
    </nav></header>`;
  }
  const lo = $('#logoutLink');
  if (lo) lo.addEventListener('click', async (e) => { e.preventDefault(); await doLogout(); });
  $('#sitefoot').innerHTML = `<footer class="site"><div class="wrap">
    <p><b>${b}</b> — Amazon product research &amp; PPC, powered by live data from the official Amazon SP-API and Ads API.</p>
    <p><a href="#/privacy">Privacy Policy</a> · <a href="#/terms">Terms of Service</a> · <a href="#/refund">Refund &amp; Cancellation</a> · Support: <a href="mailto:${esc(SITE.supportEmail)}">${esc(SITE.supportEmail)}</a></p>
  </div></footer>`;
  const ann = $('#announce');
  if (SITE.announcement) { ann.hidden = false; ann.textContent = SITE.announcement; } else { ann.hidden = true; }
}

/* --------------------------------- public --------------------------------- */
function planCards() {
  return `<div class="grid">${Object.entries(PLANS).map(([k, p]) => `<div class="card"><h3>${esc(p.name)}</h3>
    <p class="price">${p.priceCents ? money(p.priceCents) + '<span class="small muted">/mo</span>' : 'Free'}</p>
    <p>${num(p.liveCallsPerMonth)} live Amazon calls / month<br>Watchlist up to ${num(p.watchlistLimit)} ASINs</p>
    <p style="margin-top:12px"><a class="btn small" href="#/signup">Get ${esc(p.name)}</a></p></div>`).join('')}</div>`;
}
function homePage() {
  view.innerHTML = `<div class="wrap">
    <div class="hero"><h1>Amazon research &amp; PPC,<br>from Amazon's own data.</h1>
    <p>${esc(SITE.brandName)} connects to the official Amazon SP-API and Ads API: live catalog, pricing and sales-rank research, plus campaign analytics that surface wasted spend and winning search terms. No demo data — every number comes from a live Amazon response.</p>
    <a class="btn" href="#/signup">Start researching free</a> <a class="btn ghost" href="#/pricing">See plans</a></div>
    <div class="grid">
      <div class="card"><h3>🔎 Product research</h3><p>Keyword and ASIN lookup in the live Amazon catalog with competitive pricing, offer counts and sales ranks.</p></div>
      <div class="card"><h3>📊 Opportunity score</h3><p>A transparent, rule-based <b>estimate</b> (আনুমানিক স্কোর) from demand, competition and price room — factors always shown, never invented sales figures.</p></div>
      <div class="card"><h3>🎯 PPC analytics</h3><p>Campaign and search-term reports with CTR, CPC, ACOS and ROAS computed from Amazon Ads reporting.</p></div>
      <div class="card"><h3>💸 Wasted spend finder</h3><p>Search terms that spent past your threshold with zero orders — summed up so you can act on them.</p></div>
      <div class="card"><h3>🏆 Winners list</h3><p>Search terms converting below your target ACOS, with exact-match keyword suggestions.</p></div>
      <div class="card"><h3>⭐ Ratings enrichment</h3><p>Optional Bright Data enrichment adds the rating and review counts SP-API doesn't provide.</p></div>
    </div>
    <h2 style="margin-top:36px">Plans</h2>${planCards()}
    <div class="faq"><h2>Frequently asked questions</h2>
      <details><summary>What does ${esc(SITE.brandName)} do?</summary><p>${esc(SITE.brandName)} is an Amazon product research and PPC analytics tool. It looks up live catalog, pricing and sales-rank data for keywords and ASINs, scores each product with a transparent estimated Opportunity Score, tracks price and rank history for ASINs you follow, and analyses your Amazon Ads campaigns for wasted spend and winning search terms.</p></details>
      <details><summary>Where does the data come from?</summary><p>Every Amazon figure comes live from the official Amazon Selling Partner API (SP-API) and Amazon Ads API, using the seller's own connected Amazon accounts. ${esc(SITE.brandName)} never invents sales figures or backfills history.</p></details>
      <details><summary>How does price and rank history work?</summary><p>History starts the day you first track or view an ASIN. Each new snapshot is recorded from a live Amazon response. Past data is never backfilled or estimated.</p></details>
      <details><summary>How much does it cost?</summary><p>${esc(SITE.brandName)} has a free plan with a monthly allowance of live Amazon calls, and paid plans with higher call limits and larger watchlists. Paid plans are activated manually — no card is charged on this site. See the <a href="#/pricing">Pricing page</a> for current plans.</p></details>
    </div>
  </div>`;
}
function legalPage(kind) {
  const b = esc(SITE.brandName);
  const docs = {
    privacy: ['Privacy Policy', `<p>${b} stores your account details and the ASINs you save to your watchlist. Amazon data is fetched live from Amazon's official APIs using the service operator's credentials and is shown only to you. We do not sell personal data. Contact ${esc(SITE.supportEmail)} for data requests.</p>`],
    terms: ['Terms of Service', `<p>By using ${b} you agree to use Amazon data in line with Amazon's own policies. Research figures come from live API responses; the Opportunity Score is an estimate, not a guarantee of sales or profit. Accounts found abusing the service may be suspended.</p>`],
    refund: ['Refund & Cancellation', `<p>Paid plans are activated manually. If a paid plan was activated in error or the service is unavailable for an extended period, contact ${esc(SITE.supportEmail)} within 14 days for a full refund. You may cancel at any time; access continues until the end of the paid period.</p>`],
  };
  const d = docs[kind] || docs.privacy;
  view.innerHTML = `<div class="wrap"><h1>${d[0]}</h1><div class="card">${d[1]}</div></div>`;
}
function pricingPage() {
  view.innerHTML = `<div class="wrap"><h1>Pricing</h1><p class="muted">Paid plans are activated manually after you request one from your dashboard — no card is charged on this site.</p>${planCards()}</div>`;
}

/* ---------------------------------- auth ---------------------------------- */
function authForm(title, fields, submitLabel, footHtml) {
  view.innerHTML = `<div class="wrap"><form class="form" id="af">
    <h1 style="margin-top:0">${esc(title)}</h1><div id="aerr"></div>${fields}
    <p style="margin-top:16px"><button class="btn" type="submit" style="width:100%">${esc(submitLabel)}</button></p>${footHtml || ''}
  </form></div>`;
  return $('#af');
}
function loginPage() {
  const f = authForm('Log in',
    `<label>Email</label><input name="email" type="email" required>
     <label>Password</label><input name="password" type="password" required>`,
    'Log in',
    `<p class="small muted" style="margin-top:14px">New here? <a href="#/signup">Create an account</a> · <a href="#/forgot">Forgot password?</a></p>`);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ email: f.email.value, password: f.password.value }) }); me = r.user; location.hash = '#/app'; route(); }
    catch (err) { $('#aerr').innerHTML = errBox(err); }
  });
}
function signupPage() {
  const f = authForm('Create your account',
    `<label>Name</label><input name="name" type="text">
     <label>Email</label><input name="email" type="email" required>
     <label>Password (8+ characters)</label><input name="password" type="password" required>`,
    'Create account',
    `<p class="small muted" style="margin-top:14px">Already have an account? <a href="#/login">Log in</a></p>`);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await api('/api/auth/signup', { method: 'POST', body: JSON.stringify({ name: f.name.value, email: f.email.value, password: f.password.value }) }); me = r.user; location.hash = '#/app'; route(); }
    catch (err) { $('#aerr').innerHTML = errBox(err); }
  });
}
function forgotPage(admin) {
  const f = authForm('Forgot password',
    `<label>Email</label><input name="email" type="email" required>`,
    'Request reset link',
    `<p class="small muted" style="margin-top:14px"><a href="#/${admin ? 'admin' : 'login'}">Back to log in</a></p>`);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await api(`/api/${admin ? 'admin' : 'auth'}/forgot`, { method: 'POST', body: JSON.stringify({ email: f.email.value }) }); $('#aerr').innerHTML = `<div class="ok">${esc(r.message)}</div>`; }
    catch (err) { $('#aerr').innerHTML = errBox(err); }
  });
}
function resetPage(token, admin) {
  const f = authForm('Set a new password',
    `<label>New password (${admin ? '10' : '8'}+ characters)</label><input name="password" type="password" required>`,
    'Update password');
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api(`/api/${admin ? 'admin' : 'auth'}/reset`, { method: 'POST', body: JSON.stringify({ token, password: f.password.value }) }); $('#aerr').innerHTML = `<div class="ok">Password updated. <a href="#/${admin ? 'admin' : 'login'}">Log in</a></div>`; }
    catch (err) { $('#aerr').innerHTML = errBox(err); }
  });
}

/* ------------------------------- dashboard -------------------------------- */
/* Phase 1: the in-page tab bar was replaced by the left sidebar
 * (renderChrome). Kept as a no-op so older page code stays valid. */
function dashTabs(active) { return ''; }
function callsLine(calls) {
  return calls ? `<span class="small muted">Live Amazon calls this month: <b>${calls.used}/${calls.cap}</b> (${esc(calls.planName)})</span>` : '';
}
async function overviewPage() {
  view.innerHTML = `<div class="wrap"><h1>Overview</h1><div id="ov"><p class="muted">Loading…</p></div></div>`;
  try {
    const o = await api('/api/overview');
    const prov = (o.providers || []).map((p) => `<span class="badge ${p.configured ? 'up' : 'down'}">${esc(p.name)}: ${p.configured ? 'live' : 'unavailable'}</span>`).join(' ');
    $('#ov').innerHTML = `<div class="cols">
      <div class="card"><h3>Your plan</h3><p class="kpi">${esc(o.plan.name)}</p>
        <p>Live Amazon calls this month: <b>${o.calls.used}/${o.calls.cap}</b></p>
        ${o.planInfo && o.planInfo.compActive ? `<p class="small" style="margin-top:6px"><b>Complimentary (free)${o.planInfo.compUntil ? ` until ${esc(String(o.planInfo.compUntil).slice(0, 10))}` : ''}</b></p>` : ''}
        ${o.planInfo && o.planInfo.discountPct > 0 ? `<p class="small" style="margin-top:6px">${num(o.planInfo.discountPct)}% discount on your plan price: <b>${money(o.planInfo.priceCents)}/mo</b></p>` : ''}
        <p style="margin-top:10px"><a class="btn small" href="#/app/billing">Manage plan</a></p></div>
      <div class="card"><h3>Watchlist</h3><p class="kpi">${o.watchlist.count}<span class="small muted"> / ${o.watchlist.limit}</span></p>
        <p>ASINs you are tracking for price and rank changes.</p>
        <p style="margin-top:10px"><a class="btn small ghost" href="#/app/watchlist">Open watchlist</a></p></div>
      <div class="card"><h3>Data sources</h3><p>${prov}</p>
        <p class="small muted" style="margin-top:8px">Every figure in ${esc(SITE.brandName)} comes from a live Amazon response — nothing is pre-filled or estimated except the clearly labeled Opportunity Score.</p></div>
    </div>`;
  } catch (e) { $('#ov').innerHTML = errBox(e); }
}

/* ------------------------------- research --------------------------------- */
function scoreHtml(opp) {
  if (!opp || opp.score == null) return '<span class="muted small">Score unavailable — not enough live data.</span>';
  const cls = opp.score >= 65 ? 'hi' : opp.score >= 40 ? 'mid' : 'lo';
  const factors = (opp.factors || []).map((f) => `<li>${esc(f.label)}: <b>${f.score}/100</b>${f.detail ? ` — ${esc(f.detail)}` : ''}</li>`).join('');
  return `<span class="score ${cls}">${opp.score}</span> <span class="est-note">আনুমানিক স্কোর (estimate)</span>
    ${factors ? `<ul class="factors">${factors}</ul>` : ''}`;
}
function researchCard(it) {
  return `<div class="card">
    ${it.imageUrl ? `<img class="pimg" src="${esc(it.imageUrl)}" alt="">` : ''}
    <h3><a href="#/app/asin/${encodeURIComponent(it.asin)}" style="color:var(--text)">${esc(it.title || it.asin)}</a></h3>
    <p class="small">${esc(it.brand || '')} · ASIN ${esc(it.asin)}</p>
    <p class="price">${money(it.priceCents)}${it.shippingCents ? ` <span class="small muted">+ ${money(it.shippingCents)} shipping</span>` : ''}</p>
    <div class="stats">
      <span>Best rank: <b>${it.bestRank != null ? '#' + num(it.bestRank) : '—'}</b>${it.bestRankTitle ? ` (${esc(it.bestRankTitle)})` : ''}</span>
      <span>Offers: <b>${it.totalOffers != null ? num(it.totalOffers) : '—'}</b></span>
    </div>
    <div style="margin-top:10px">${scoreHtml(it.opportunity)}</div>
    <p style="margin-top:10px"><a class="btn small" href="#/app/asin/${encodeURIComponent(it.asin)}">Details</a>
    <button class="btn small ghost" data-save="${esc(it.asin)}">Watch</button></p></div>`;
}
/* Finder card for a Deals row (GET /api/finder/deals): the usual
 * product facts plus the deal evidence — current price, the recorded
 * was-price struck through, a −N% badge, and a source note naming
 * exactly which Lumza data proves the saving. No list price is ever
 * shown: Lumza does not hold one. */
function dealCard(it) {
  const d = it.deal || {};
  const badges = [];
  if (d.drop_pct != null) badges.push(`<span class="badge up">−${d.drop_pct}%</span>`);
  if (d.below_buybox_pct != null) badges.push(`<span class="badge new">−${d.below_buybox_pct}% below Buy Box</span>`);
  const notes = [];
  if (d.drop_pct != null) notes.push(`Price drop vs Lumza snapshot${d.drop_since ? ` ${esc(String(d.drop_since).slice(0, 10))}` : ''} — was ${money(d.was_cents)}`);
  if (d.below_buybox_pct != null) notes.push(`Lowest offer ${money(it.lowestCents)} is below the Buy Box ${money(it.buyboxCents)} — lowest offer below Buy Box`);
  return `<div class="card">
    ${it.imageUrl ? `<img class="pimg" src="${esc(it.imageUrl)}" alt="">` : ''}
    <h3><a href="#/app/asin/${encodeURIComponent(it.asin)}" style="color:var(--text)">${esc(it.title || it.asin)}</a></h3>
    <p class="small">${esc(it.brand || '')} · ASIN ${esc(it.asin)}</p>
    <p class="price">${money(it.priceCents)}${d.was_cents != null ? ` <s class="was-price">${money(d.was_cents)}</s>` : ''}${badges.length ? ` ${badges.join(' ')}` : ''}</p>
    <div class="stats">
      <span>Best rank: <b>${it.bestRank != null ? '#' + num(it.bestRank) : '—'}</b>${it.bestRankTitle ? ` (${esc(it.bestRankTitle)})` : ''}</span>
      <span>Offers: <b>${it.totalOffers != null ? num(it.totalOffers) : '—'}</b></span>
    </div>
    ${notes.length ? `<p class="small muted deal-note">${notes.join('<br>')}</p>` : ''}
    <div style="margin-top:10px">${scoreHtml(it.opportunity)}</div>
    <p style="margin-top:10px"><a class="btn small" href="#/app/asin/${encodeURIComponent(it.asin)}">Details</a>
    <button class="btn small ghost" data-save="${esc(it.asin)}">Watch</button></p></div>`;
}
function wireSaveButtons(box, itemsByAsin) {
  box.querySelectorAll('[data-save]').forEach((btn) => btn.addEventListener('click', async () => {
    const it = itemsByAsin[btn.getAttribute('data-save')];
    if (!it) return;
    btn.disabled = true;
    try {
      await api('/api/watchlist', { method: 'POST', body: JSON.stringify({ asin: it.asin, title: it.title, imageUrl: it.imageUrl, brand: it.brand, priceCents: it.priceCents, bestRank: it.bestRank }) });
      btn.textContent = 'Watching ✓';
    } catch (e) { btn.disabled = false; alert(e.message); }
  }));
}
async function researchPage() {
  view.innerHTML = `<div class="wrap"><h1>Amazon product research</h1>
    ${providerConfigured('spapi') ? '' : unavailableBox()}
    <form id="sf" class="card"><div class="filters">
      <div class="f grow"><label>Keyword</label><input name="keyword" required placeholder="e.g. silicone kitchen utensils set"></div>
      <div class="f"><label>&nbsp;</label><button class="btn" type="submit">Search live</button></div>
    </div><p class="small muted">Live SP-API catalog search with batched competitive pricing. Counts as one live call.</p></form>
    <form id="af2" class="card" style="margin-top:14px"><div class="filters">
      <div class="f grow"><label>ASIN lookup</label><input name="asin" required placeholder="e.g. B08N5WRWNW" maxlength="10" style="text-transform:uppercase"></div>
      <div class="f"><label>&nbsp;</label><button class="btn ghost" type="submit">Look up ASIN</button></div>
    </div></form>
    <div id="res" style="margin-top:18px"></div></div>`;
  $('#af2').addEventListener('submit', (e) => {
    e.preventDefault();
    const asin = e.target.asin.value.trim().toUpperCase();
    if (asin) location.hash = `#/app/asin/${encodeURIComponent(asin)}`;
  });
  $('#sf').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kw = e.target.keyword.value.trim();
    const box = $('#res');
    box.innerHTML = '<p class="muted">Searching Amazon live…</p>';
    try {
      const r = await api('/api/research/keyword', { method: 'POST', body: JSON.stringify({ keyword: kw }) });
      const byAsin = {};
      r.items.forEach((it) => { byAsin[it.asin] = it; });
      box.innerHTML = `<p class="small muted">${num(r.total)} catalog matches for “${esc(kw)}” — showing ${r.items.length}. ${callsLine(r.calls)}</p>
        ${r.items.length ? `<div class="grid">${r.items.map(researchCard).join('')}</div>` : '<p>No products found for that keyword.</p>'}`;
      wireSaveButtons(box, byAsin);
    } catch (err) { box.innerHTML = err.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(err); }
  });
}
/* --------------------------- Product Finder ------------------------------- */
/* Default view = browse OUR product database (GET /api/products/search):
 * every product live research, ASIN views and bulk ingestion have ever
 * seen, with server-side search, filters and REAL pagination — not just
 * the 20 results of one live call. Browsing the database costs no live
 * call. "Search live on Amazon" runs the live keyword research (which
 * also adds its results to the database) and labels them as live.
 * Categories are first-class: the strip lists each category with its
 * REAL product count from the database, and clicking one browses that
 * category with the same filters, sort and pagination.
 * Index rows carry no fulfillment (FBA/FBM) data — that only exists on
 * an ASIN's detail page — so no fulfillment filter is offered. */
async function finderPage(opts) {
  const startDeals = Boolean(opts && opts.deals);
  view.innerHTML = `<div class="wrap"><h1>Product Finder</h1>
    <p class="small muted" id="dbLine">Loading the product database…</p>
    <div id="catStrip" style="margin:12px 0"></div>
    <form id="ff" class="card"><div class="filters">
      <div class="f grow"><label>Search the database</label><input id="fQ" placeholder="Title, brand, category or ASIN"></div>
      <div class="f"><label>Brand</label><select id="fBrand"><option value="">All brands</option></select></div>
      <div class="f"><label>Category</label><select id="fCategory"><option value="">All categories</option></select></div>
      <div class="f"><label>Min price ($)</label><input id="fMinPrice" type="number" min="0" step="0.01" placeholder="any"></div>
      <div class="f"><label>Max price ($)</label><input id="fMaxPrice" type="number" min="0" step="0.01" placeholder="any"></div>
      <div class="f"><label>Max BSR</label><input id="fMaxBsr" type="number" min="1" step="1" placeholder="any"></div>
      <div class="f"><label>Sort by</label><select id="fSort"><option value="rank">Best rank</option><option value="price-asc">Price: low to high</option><option value="price-desc">Price: high to low</option><option value="newest">Recently updated</option></select></div>
      <div class="f"><label>&nbsp;</label><button class="btn" type="submit">Search database</button></div>
    </div><p class="small muted" id="fNote">Database results are products Lumza has collected from real Amazon responses. The Opportunity Score on each card is an estimate.</p></form>
    <div id="fres" style="margin-top:18px"></div>
    <form id="lf" class="card" style="margin-top:22px"><div class="filters">
      <div class="f grow"><label>Search live on Amazon</label><input name="keyword" placeholder="e.g. silicone kitchen utensils set"></div>
      <div class="f"><label>&nbsp;</label><button class="btn ghost" type="submit">Search live on Amazon</button></div>
    </div><p class="small muted">One live call. Live results are also added to the product database above.</p></form>
    <div id="lres" style="margin-top:18px"></div>
    <form id="gf" class="card" style="margin-top:22px"><div class="filters">
      <div class="f grow"><label>Search everywhere (live)</label><input name="keyword" placeholder="One keyword — the database, Amazon, eBay and AliExpress searched together"></div>
      <div class="f"><label>&nbsp;</label><button class="btn ghost" type="submit">Search everywhere</button></div>
    </div><p class="small muted">One merged list with every result labelled by where it came from. The database part is instant; the live parts are searched fresh.</p></form>
    <div id="gres" style="margin-top:18px"></div></div>`;

  const PAGE_SIZE = 24;
  const state = { page: 1, category: '', deals: startDeals, dealTotal: null, dealFacets: null };
  const $f = (id) => document.getElementById(id);
  let lastFacets = null;

  /* The categories strip is mode-aware. Normal mode: the FIRST chip is
   * "🔥 Deals" with the live deal count (from GET /api/finder/deals),
   * then the usual category chips with product counts. Deals mode:
   * the strip stays visible but every count is a DEAL count from the
   * deals response facets — "🔥 All deals" (total) first, then one
   * chip per category with its qualifying-deal count — plus a way
   * back to all products. */
  function renderStrip(facets) {
    if (facets) lastFacets = facets;
    const strip = $('#catStrip');
    const chip = (name, label, count, active) => `<button type="button" class="btn small ${active ? '' : 'ghost'}" data-cat="${esc(name)}" style="margin:0 6px 6px 0">${label}${count != null ? ` <span class="muted">(${num(count)})</span>` : ''}</button>`;
    if (state.deals) {
      const f = state.dealFacets || { total: state.dealTotal || 0, categories: [] };
      strip.innerHTML = `<div class="card"><h3 style="margin-top:0">🔥 Deals by category</h3>`
        + chip('', '🔥 All deals', f.total, !state.category)
        + (f.categories || []).map((c) => chip(c.category, esc(c.category), c.count, state.category === c.category)).join('')
        + `<button type="button" class="btn small ghost" data-exit-deals="1" style="margin:0 6px 6px 0">← All products</button></div>`;
    } else {
      const cats = (lastFacets && lastFacets.categories) || [];
      const dealsChip = `<button type="button" class="btn small ghost" data-deals="1" style="margin:0 6px 6px 0">🔥 Deals${state.dealTotal != null ? ` <span class="muted">(${num(state.dealTotal)})</span>` : ''}</button>`;
      strip.innerHTML = (cats.length || state.dealTotal != null)
        ? `<div class="card"><h3 style="margin-top:0">Categories</h3>${dealsChip}${chip('', 'All categories', null, !state.category)}${cats.map((c) => chip(c.category, esc(c.category), c.count, state.category === c.category)).join('')}</div>`
        : dealsChip;
    }
    strip.querySelectorAll('[data-cat]').forEach((btn) => btn.addEventListener('click', () => {
      state.category = btn.getAttribute('data-cat') || '';
      state.page = 1;
      $f('fCategory').value = state.category;
      loadDb();
      if (!state.deals) loadFacets();
    }));
    const dBtn = strip.querySelector('[data-deals]');
    if (dBtn) dBtn.addEventListener('click', enterDeals);
    const xBtn = strip.querySelector('[data-exit-deals]');
    if (xBtn) xBtn.addEventListener('click', exitDeals);
  }
  /* Mode UI: deals mode swaps the sort options for the deals sorts
   * (biggest drop first) and disables the filters the deals endpoint
   * does not take (brand / price range / BSR), so nothing on screen
   * pretends to filter when it cannot. */
  function syncModeUi() {
    const sortSel = $f('fSort');
    if (state.deals) {
      sortSel.innerHTML = '<option value="biggest_drop">Biggest drop</option><option value="price_low">Price: low to high</option><option value="price_high">Price: high to low</option><option value="rank">Best rank</option>';
      sortSel.value = 'biggest_drop';
      $f('fNote').textContent = 'Deals are products in the database whose current price is below a price Lumza previously recorded for them, or whose lowest offer undercuts the Buy Box. Lumza holds no list prices, so no discount is ever shown against one.';
    } else {
      sortSel.innerHTML = '<option value="rank">Best rank</option><option value="price-asc">Price: low to high</option><option value="price-desc">Price: high to low</option><option value="newest">Recently updated</option>';
      sortSel.value = 'rank';
      $f('fNote').textContent = 'Database results are products Lumza has collected from real Amazon responses. The Opportunity Score on each card is an estimate.';
    }
    ['fBrand', 'fMinPrice', 'fMaxPrice', 'fMaxBsr'].forEach((id) => { $f(id).disabled = state.deals; });
  }
  function enterDeals() {
    state.deals = true;
    state.page = 1;
    state.category = '';
    $f('fCategory').value = '';
    syncModeUi();
    loadDb();
  }
  function exitDeals() {
    state.deals = false;
    state.page = 1;
    state.category = '';
    state.dealFacets = null;
    syncModeUi();
    loadFacets();
    loadDb();
  }
  async function loadDealCount() {
    try {
      const r = await api('/api/finder/deals?pageSize=1');
      state.dealTotal = r.facets ? r.facets.total : r.total;
      if (!state.deals) renderStrip(null);
    } catch (e) { /* the chip simply shows no count */ }
  }
  function renderDealCategorySelect(facets) {
    const catSel = $f('fCategory');
    const cats = (facets && facets.categories) || [];
    catSel.innerHTML = '<option value="">All categories</option>' + cats.map((c) => `<option value="${esc(c.category)}">${esc(c.category)} (${num(c.count)})</option>`).join('');
    catSel.value = state.category;
  }
  async function loadDeals() {
    const box = $('#fres');
    box.innerHTML = '<p class="muted">Finding deals…</p>';
    const params = new URLSearchParams();
    const q = $f('fQ').value.trim();
    if (q) params.set('q', q);
    if (state.category) params.set('category', state.category);
    params.set('sort', $f('fSort').value);
    params.set('page', String(state.page));
    params.set('pageSize', String(PAGE_SIZE));
    try {
      const r = await api(`/api/finder/deals?${params.toString()}`);
      state.dealFacets = r.facets || null;
      state.dealTotal = r.facets ? r.facets.total : r.total;
      renderStrip(null);
      renderDealCategorySelect(r.facets);
      const totalPages = Math.max(1, r.pages || Math.ceil(r.total / r.pageSize));
      if (state.page > totalPages) { state.page = totalPages; return loadDeals(); }
      const from = r.total === 0 ? 0 : (r.page - 1) * r.pageSize + 1;
      const to = Math.min(r.total, r.page * r.pageSize);
      const pageBtns = [];
      for (let p = 1; p <= totalPages; p++) {
        if (p === 1 || p === totalPages || Math.abs(p - r.page) <= 2) pageBtns.push(p);
        else if (pageBtns[pageBtns.length - 1] !== '…') pageBtns.push('…');
      }
      const pager = r.total > r.pageSize ? `<div style="margin-top:14px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <button type="button" class="btn small ghost" data-page="${r.page - 1}" ${r.page <= 1 ? 'disabled' : ''}>← Prev</button>
        ${pageBtns.map((p) => p === '…' ? '<span class="muted">…</span>' : `<button type="button" class="btn small ${p === r.page ? '' : 'ghost'}" data-page="${p}">${p}</button>`).join('')}
        <button type="button" class="btn small ghost" data-page="${r.page + 1}" ${r.page >= totalPages ? 'disabled' : ''}>Next →</button></div>` : '';
      const byAsin = {};
      (r.rows || []).forEach((it) => { byAsin[it.asin] = it; });
      box.innerHTML = r.total === 0
        ? `<div class="card"><h3>No deals yet</h3><p>No deals found yet in the current index — deals appear when a tracked/ingested price drops or an offer undercuts the Buy Box.</p></div>`
        : `<p class="small muted">Showing ${num(from)}–${num(to)} of ${num(r.total)} deals${state.category ? ` in “${esc(state.category)}”` : ''} — from the Lumza database (no live call used).</p>
          <div class="grid" style="margin-top:12px">${r.rows.map(dealCard).join('')}</div>${pager}`;
      wireSaveButtons(box, byAsin);
      box.querySelectorAll('[data-page]').forEach((btn) => btn.addEventListener('click', () => {
        const p = Number(btn.getAttribute('data-page'));
        if (p >= 1 && p <= totalPages && p !== state.page) { state.page = p; loadDeals(); }
      }));
    } catch (err) { box.innerHTML = errBox(err); }
  }
  async function loadFacets() {
    try {
      const facets = await api('/api/products/facets');
      const brandSel = $f('fBrand');
      const curBrand = brandSel.value;
      brandSel.innerHTML = '<option value="">All brands</option>' + (facets.brands || []).map((b) => `<option value="${esc(b.brand)}">${esc(b.brand)} (${num(b.count)})</option>`).join('');
      brandSel.value = curBrand;
      const catSel = $f('fCategory');
      catSel.innerHTML = '<option value="">All categories</option>' + (facets.categories || []).map((c) => `<option value="${esc(c.category)}">${esc(c.category)} (${num(c.count)})</option>`).join('');
      catSel.value = state.category;
      renderStrip(facets);
    } catch (e) { /* facets are decorative; the search below still works */ }
    loadDealCount();
  }
  async function loadStats() {
    try {
      const s = await api('/api/products/stats');
      $('#dbLine').innerHTML = `<b>${num(s.totalProducts)}</b> products in the Lumza database — growing daily. Browse them below, or search live to add more.`;
      return s.totalProducts;
    } catch (e) { $('#dbLine').textContent = ''; return null; }
  }
  /* Database browse = a cursor walk (keyset pagination, see
   * lib/products.js): the first load fetches page one with an empty
   * cursor; scrolling near the bottom (IntersectionObserver) or the
   * Load more button appends the next batch using the returned
   * nextCursor. Any filter/sort/category change restarts the walk via
   * loadDb(). This stays O(page) per batch at any database size —
   * the old numbered pager deep-OFFSETed its way through the table. */
  const dbWalk = { cursor: '', total: 0, shown: 0, loading: false, done: false };
  let dbObserver = null;
  function dbParams(cursor) {
    const params = new URLSearchParams();
    const q = $f('fQ').value.trim();
    if (q) params.set('q', q);
    if ($f('fBrand').value) params.set('brand', $f('fBrand').value);
    if (state.category) params.set('category', state.category);
    if ($f('fMinPrice').value) params.set('minPrice', $f('fMinPrice').value);
    if ($f('fMaxPrice').value) params.set('maxPrice', $f('fMaxPrice').value);
    if ($f('fMaxBsr').value) params.set('maxRank', $f('fMaxBsr').value);
    params.set('sort', $f('fSort').value);
    params.set('cursor', cursor || '');
    params.set('pageSize', String(PAGE_SIZE));
    return params;
  }
  function renderDbHead() {
    const head = $('#fHead');
    if (!head) return;
    head.innerHTML = `<div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><p class="small muted" style="flex:1;min-width:220px">Showing ${num(dbWalk.shown)} of ${num(dbWalk.total)} products${state.category ? ` in “${esc(state.category)}”` : ''} — from the Lumza database (no live call used).${dbWalk.done ? '' : ' Keep scrolling (or tap “Load more”) for the next batch.'}</p>
      <button type="button" class="btn small ghost" id="fExport">⬇ Export these results (CSV)</button></div><div id="fExportOut"></div>`;
    const expBtn = $('#fExport');
    if (expBtn) expBtn.addEventListener('click', async () => {
      expBtn.disabled = true;
      try {
        const ep = dbParams('');
        ep.delete('cursor'); ep.delete('pageSize');
        await downloadCsv(`/api/export/finder.csv${ep.toString() ? `?${ep.toString()}` : ''}`, null, 'lumza-finder.csv');
        $('#fExportOut').innerHTML = '<div class="ok">CSV downloaded — all matching products, not just the ones shown.</div>';
      } catch (err) { $('#fExportOut').innerHTML = errBox(err); }
      expBtn.disabled = false;
    });
  }
  async function loadDb() {
    if (state.deals) return loadDeals();
    dbWalk.cursor = ''; dbWalk.total = 0; dbWalk.shown = 0; dbWalk.done = false; dbWalk.loading = false;
    if (dbObserver) { dbObserver.disconnect(); dbObserver = null; }
    $('#fres').innerHTML = '<p class="muted">Searching the database…</p>';
    await loadMoreDb(true);
  }
  async function loadMoreDb(first) {
    if (dbWalk.loading || (dbWalk.done && !first)) return;
    dbWalk.loading = true;
    const box = $('#fres');
    try {
      const r = await api(`/api/products/search?${dbParams(dbWalk.cursor).toString()}`);
      dbWalk.total = r.total;
      dbWalk.shown += (r.items || []).length;
      dbWalk.cursor = r.nextCursor || '';
      dbWalk.done = !r.hasMore;
      if (first) {
        if (r.total === 0) {
          box.innerHTML = `<div class="card"><h3>Nothing in the database matches — yet</h3><p>No collected product fits those filters. Loosen a filter, or run a live search below: every live result is added to the database, so the next browse finds more.</p></div>`;
          return;
        }
        box.innerHTML = `<div id="fHead"></div><div id="fGrid"></div>
          <div id="fMore" style="margin-top:16px;text-align:center"><button type="button" class="btn ghost" id="fMoreBtn">Load more products</button><p class="small muted" id="fMoreNote" style="margin-top:8px"></p></div>`;
        const mb = $('#fMoreBtn');
        if (mb) mb.addEventListener('click', () => loadMoreDb(false));
        if ('IntersectionObserver' in window) {
          dbObserver = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) loadMoreDb(false); }, { rootMargin: '600px' });
          dbObserver.observe($('#fMore'));
        }
      }
      const grid = $('#fGrid');
      if (grid && (r.items || []).length) {
        const batch = document.createElement('div');
        batch.className = 'grid';
        batch.style.marginTop = '12px';
        batch.innerHTML = r.items.map(researchCard).join('');
        grid.appendChild(batch);
        const byAsin = {};
        r.items.forEach((it) => { byAsin[it.asin] = it; });
        wireSaveButtons(batch, byAsin);
      }
      renderDbHead();
      const moreBtn = $('#fMoreBtn');
      if (moreBtn) moreBtn.style.display = dbWalk.done ? 'none' : '';
      const note = $('#fMoreNote');
      if (note) note.textContent = dbWalk.done ? `All ${num(dbWalk.total)} matching products are shown.` : '';
      if (dbWalk.done && dbObserver) { dbObserver.disconnect(); dbObserver = null; }
    } catch (err) {
      if (first) box.innerHTML = errBox(err);
    } finally { dbWalk.loading = false; }
  }

  $('#ff').addEventListener('submit', (e) => { e.preventDefault(); state.category = $f('fCategory').value; state.page = 1; loadDb(); if (!state.deals) loadFacets(); });
  ['fBrand', 'fSort'].forEach((id) => $f(id).addEventListener('change', () => { state.page = 1; loadDb(); }));
  $f('fCategory').addEventListener('change', () => { state.category = $f('fCategory').value; state.page = 1; loadDb(); if (!state.deals) loadFacets(); });

  $('#lf').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kw = e.target.keyword.value.trim();
    if (!kw) return;
    const box = $('#lres');
    box.innerHTML = '<p class="muted">Searching Amazon live…</p>';
    try {
      const r = await api('/api/research/keyword', { method: 'POST', body: JSON.stringify({ keyword: kw }) });
      const byAsin = {};
      (r.items || []).forEach((it) => { byAsin[it.asin] = it; });
      box.innerHTML = `<p class="small muted"><b>Live from Amazon</b> — ${num(r.total)} catalog matches for “${esc(kw)}”, showing ${(r.items || []).length}. These results were also added to the product database. ${callsLine(r.calls)}</p>
        ${(r.items || []).length ? `<div class="grid">${r.items.map(researchCard).join('')}</div>` : '<p>No products found for that keyword.</p>'}`;
      wireSaveButtons(box, byAsin);
      loadStats(); if (!state.deals) loadFacets(); state.page = 1; loadDb();
    } catch (err) { box.innerHTML = err.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(err); }
  });
  /* "Search everywhere": the federated live search — database +
   * Amazon + eBay + AliExpress merged, each card badged with the
   * source it came from and a per-source status line up top. Plain
   * product language only; no provider/API talk on this surface. */
  function fedCard(it) {
    const badgeCls = { database: 'new', amazon: 'amz', ebay: 'cj', aliexpress: 'ae' }[it.source] || 'est';
    const asinLink = it.asin ? `#/app/asin/${encodeURIComponent(it.asin)}` : null;
    const href = asinLink || it.productUrl || '#';
    return `<div class="card">
      ${it.imageUrl ? `<img class="pimg" src="${esc(it.imageUrl)}" alt="">` : ''}
      <p><span class="badge ${badgeCls}">${esc(it.sourceLabel || it.source || '')}</span></p>
      <h3><a href="${esc(href)}" ${asinLink ? '' : 'target="_blank" rel="noopener"'} style="color:var(--text)">${esc(it.title || it.externalId || '')}</a></h3>
      <p class="price">${money(it.priceCents)}${it.shippingCents ? ` <span class="small muted">+ ${money(it.shippingCents)} shipping</span>` : ''}</p>
      <div class="stats">
        ${it.bestRank != null ? `<span>Best rank: <b>#${num(it.bestRank)}</b></span>` : ''}
        ${it.rating != null ? `<span>Rating: <b>${it.rating}</b></span>` : ''}
        ${it.ordersCount != null ? `<span>Sold: <b>${num(it.ordersCount)}</b></span>` : ''}
        ${it.totalOffers != null ? `<span>Offers: <b>${num(it.totalOffers)}</b></span>` : ''}
      </div></div>`;
  }
  $('#gf').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kw = e.target.keyword.value.trim();
    if (!kw) return;
    const box = $('#gres');
    box.innerHTML = '<p class="muted">Searching every source…</p>';
    try {
      const r = await api(`/api/products/live-search?q=${encodeURIComponent(kw)}&limit=36`);
      const chips = (r.sources || []).map((s) => `<span class="badge ${s.status === 'ok' ? 'up' : (s.status === 'empty' ? 'est' : 'down')}" title="${esc(s.message || '')}">${esc(s.source)}: ${esc(s.status)}${s.count ? ` (${num(s.count)})` : ''}</span>`).join(' ');
      box.innerHTML = `<p class="small muted"><b>Everywhere search</b> — ${num(r.total)} products merged from all sources for “${esc(kw)}”. ${callsLine(r.calls)}</p>
        <p style="margin:8px 0">${chips}</p>
        ${(r.items || []).length ? `<div class="grid">${r.items.map(fedCard).join('')}</div>` : '<p>No products found in any source for that keyword.</p>'}`;
      loadStats();
      if (!state.deals) loadFacets();
    } catch (err) { box.innerHTML = errBox(err); }
  });

  const total = await loadStats();
  if (state.deals) {
    syncModeUi();
    loadDb();
  } else {
    await loadFacets();
    if (total === 0) {
      $('#fres').innerHTML = `<div class="card"><h3>The product database is still empty</h3><p>It fills up from real Amazon data: run a live search below, open any ASIN, and every product seen is collected here for fast browsing later. Nothing is pre-filled or invented.</p></div>`;
    } else {
      loadDb();
    }
  }
}

/* ---------------------------- Deals Finder -------------------------------- */
/* Price drops across tracked ASINs, measured against each ASIN's FIRST
 * recorded snapshot. History starts the day tracking begins and is
 * never backfilled — a drop only shows when two real snapshots exist. */
async function dealsPage() {
  view.innerHTML = `<div class="wrap"><h1>Deals Finder</h1>
    <p class="small muted">Price drops across the ASINs you track, measured against each ASIN's first recorded snapshot. History starts the day tracking begins — it is never backfilled, so a drop is only shown when two real snapshots exist.</p>
    <div id="dl"><p class="muted">Loading tracked ASINs…</p></div></div>`;
  const box = $('#dl');
  try {
    const t = await api('/api/tracked');
    if (!t.items.length) {
      box.innerHTML = `<div class="card"><h3>No price history yet</h3><p>No price history yet — track an ASIN and history builds from today. Open any ASIN and tap “Track price &amp; rank”, then come back here: the first snapshot is recorded today, and later snapshots are compared against it.</p><p style="margin-top:10px"><a class="btn small" href="#/app/research">Research an ASIN</a></p></div>`;
      return;
    }
    const rows = [];
    let withHistory = 0;
    for (const item of t.items) {
      let h;
      try { h = await api(`/api/asin/${encodeURIComponent(item.asin)}/history`); } catch (e) { continue; }
      const pts = (h.points || []).filter((p) => p != null);
      if (pts.length < 2) continue;
      withHistory++;
      const first = pts[0];
      const last = pts[pts.length - 1];
      const firstPrice = first.priceCents != null ? first.priceCents : first.buyboxCents;
      const lastPrice = last.priceCents != null ? last.priceCents : last.buyboxCents;
      if (firstPrice == null || lastPrice == null) continue;
      const dropCents = firstPrice - lastPrice;
      const dropPct = firstPrice > 0 ? Math.round((dropCents / firstPrice) * 10000) / 100 : null;
      const rankChange = (first.bestRank != null && last.bestRank != null) ? last.bestRank - first.bestRank : null;
      rows.push({ item, first, last, firstPrice, lastPrice, dropCents, dropPct, rankChange });
    }
    if (!withHistory) {
      box.innerHTML = `<div class="card"><h3>No price history yet</h3><p>No price history yet — track an ASIN and history builds from today. Your tracked ASINs have only one snapshot each so far; a second snapshot is recorded the next time one is viewed or re-tracked.</p></div>`;
      return;
    }
    const drops = rows.filter((r) => r.dropCents > 0).sort((a, b) => (b.dropPct || 0) - (a.dropPct || 0));
    const flat = rows.filter((r) => r.dropCents <= 0);
    const rowHtml = (r) => `<tr><td><a href="#/app/asin/${encodeURIComponent(r.item.asin)}">${esc(r.item.title || r.item.asin)}</a><br><span class="small muted">ASIN ${esc(r.item.asin)}</span></td>
      <td class="num">${money(r.firstPrice)}<br><span class="small muted">${esc(String(r.first.capturedAt || '').slice(0, 10))}</span></td>
      <td class="num">${money(r.lastPrice)}<br><span class="small muted">${esc(String(r.last.capturedAt || '').slice(0, 10))}</span></td>
      <td class="num">${r.dropCents > 0 ? `<span class="growth-up">▼ ${money(r.dropCents)} (${r.dropPct}%)</span>` : r.dropCents < 0 ? `<span class="growth-down">▲ ${money(-r.dropCents)}</span>` : '<span class="muted">no change</span>'}</td>
      <td class="num">${r.rankChange == null ? '—' : r.rankChange < 0 ? `<span class="growth-up">▼ ${num(-r.rankChange)} (better)</span>` : r.rankChange > 0 ? `<span class="growth-down">▲ ${num(r.rankChange)}</span>` : 'no change'}</td></tr>`;
    box.innerHTML = `${drops.length ? `<div class="card" style="margin-bottom:16px"><h3>📉 Price drops — ${drops.length}</h3>
      <table class="tbl"><tr><th>ASIN</th><th class="num">First price</th><th class="num">Current price</th><th class="num">Drop</th><th class="num">Rank change</th></tr>${drops.map(rowHtml).join('')}</table></div>`
      : `<div class="card"><h3>No price drops yet</h3><p>No tracked ASIN is cheaper than its first recorded price. History is compared against each ASIN's first snapshot — nothing is backfilled, so drops only appear as real snapshots accumulate.</p></div>`}
    ${flat.length ? `<div class="card"><h3>Tracked, no drop</h3><table class="tbl"><tr><th>ASIN</th><th class="num">First price</th><th class="num">Current price</th><th class="num">Change</th><th class="num">Rank change</th></tr>${flat.map(rowHtml).join('')}</table></div>` : ''}`;
  } catch (e) { box.innerHTML = errBox(e); }
}

/* -------------------------- Profit Calculator ----------------------------- */
/* Client-side reuse of the server's published fee tables
 * (GET /api/calc/reference): the same referral matching and the same
 * size-tier / weight-band rules as lib/fees.js, so manual estimates
 * agree with the server's ASIN estimates. Everything is an estimate. */
let CALC_REF = null;
async function calcReference() {
  if (CALC_REF) return CALC_REF;
  CALC_REF = await api('/api/calc/reference');
  return CALC_REF;
}
function referralFromReference(ref, categoryName, priceCents) {
  const rules = (ref && ref.referral && ref.referral.rules) || [];
  const hay = String(categoryName || '').toLowerCase();
  for (const r of rules) {
    if ((r.match || []).some((m) => hay.includes(String(m).toLowerCase()))) {
      let pct = r.pct;
      if (r.lowPrice && priceCents != null && priceCents <= r.lowPrice.thresholdCents) pct = r.lowPrice.pct;
      return { pct, category: r.category, minFeeCents: r.minFeeCents, matched: true };
    }
  }
  const d = (ref && ref.referral && ref.referral.default) || { pct: 15, minFeeCents: 30, category: 'Most categories (default)' };
  return { pct: d.pct, category: d.category, minFeeCents: d.minFeeCents, matched: false };
}
function fbaFeeFromReference(ref, dims) {
  const f = ref && ref.fba;
  if (!f) return { feeCents: null, tier: null, reason: 'Fee tables are unavailable right now.' };
  const L = Number(dims.lengthIn), W = Number(dims.widthIn), H = Number(dims.heightIn), wt = Number(dims.weightLb);
  if (![L, W, H, wt].every((v) => Number.isFinite(v) && v > 0)) {
    return { feeCents: null, tier: null, reason: 'Enter length, width, height and weight to estimate the FBA fee.' };
  }
  const lim = f.sizeTierLimits || {};
  const ss = lim.smallStandard || {}, ls = lim.largeStandard || {}, lb = lim.largeBulky || {};
  const sorted = [L, W, H].sort((a, b) => b - a);
  const [longest, median, shortest] = sorted;
  const dimWeightLb = Math.round(((L * W * H) / (f.dimWeightDivisor || 139)) * 1000) / 1000;
  let tier;
  if (longest <= ss.longestIn && median <= ss.medianIn && shortest <= ss.shortestIn && wt <= ss.maxWeightLb) tier = 'small-standard';
  else if (longest <= ls.longestIn && median <= ls.medianIn && shortest <= ls.shortestIn && wt <= ls.maxWeightLb) tier = 'large-standard';
  else if (longest <= lb.longestIn && wt <= lb.maxWeightLb) tier = 'large-bulky';
  else if (wt <= 50) tier = 'extra-large-0-50';
  else if (wt <= 70) tier = 'extra-large-50-70';
  else if (wt <= 150) tier = 'extra-large-70-150';
  else tier = 'extra-large-150-plus';
  const billable = tier === 'small-standard' ? wt : Math.max(wt, dimWeightLb);
  const band = (bands, v) => { for (const [max, fee] of bands || []) if (v <= max) return fee; return null; };
  let fee = null;
  if (tier === 'small-standard') fee = band(f.smallStandardBands, billable);
  else if (tier === 'large-standard') {
    fee = band(f.largeStandardBands, billable);
    if (fee == null && billable <= 20) fee = f.largeStandardAbove3Lb.baseCents + f.largeStandardAbove3Lb.perHalfLbCents * Math.ceil((billable - 3) / 0.5);
  } else if (tier === 'large-bulky') {
    fee = f.largeBulky.baseCents + (billable > f.largeBulky.freeLb ? f.largeBulky.perLbCents * Math.ceil(billable - f.largeBulky.freeLb) : 0);
  } else {
    const fm = (f.extraLarge || {})[tier.replace('extra-large-', '')];
    if (fm) fee = fm.baseCents + (billable > fm.freeLb ? fm.perLbCents * Math.ceil(billable - fm.freeLb) : 0);
  }
  if (fee == null) return { feeCents: null, tier, billableWeightLb: billable, reason: 'This item falls outside the published FBA fee bands.' };
  return { feeCents: fee, tier, billableWeightLb: billable, dimWeightLb, reason: null };
}
function profitResultHtml(pr) {
  if (!pr) return '<p class="small muted">No live price, so profit cannot be estimated.</p>';
  const cls = pr.netProfit >= 0 ? 'growth-up' : 'growth-down';
  return `<div class="stats">
    <span>Net profit (estimate): <b class="${cls}">${money(pr.netProfit)}</b></span>
    <span>Margin (estimate): <b>${pr.marginPct != null ? pr.marginPct + '%' : '—'}</b></span>
    <span>ROI (estimate): <b>${pr.roiPct != null ? pr.roiPct + '%' : '—'}</b></span>
    <span>Break-even price (estimate): <b>${money(pr.breakEvenPriceCents)}</b></span>
    <span>Max buying cost @ 20% margin (estimate): <b>${money(pr.maxCostForTargetMargin)}</b></span></div>`;
}
async function calculatorPage() {
  view.innerHTML = `<div class="wrap"><h1>Profit Calculator</h1>
    <p class="small muted">All figures are <b>estimates</b> from Amazon's published 2025 fee schedule — your exact fees are in Seller Central.</p>
    <div class="card"><h3>Mode A — From a live ASIN</h3>
      <p class="small muted">Fetches the ASIN live and the server computes the profit block. Counts as one live call.</p>
      <form id="calcA" class="formrow">
        <label>ASIN<input name="asin" required placeholder="B08N5WRWNW" maxlength="10" style="text-transform:uppercase"></label>
        <label>Your cost $<input name="cost" type="number" min="0" step="0.01" placeholder="0.00"></label>
        <label>Inbound shipping $<input name="ship" type="number" min="0" step="0.01" placeholder="0.00"></label>
        <label>Prep $<input name="prep" type="number" min="0" step="0.01" placeholder="0.00"></label>
        <label>Storage $<input name="storage" type="number" min="0" step="0.01" placeholder="0.00"></label>
        <label>&nbsp;<button class="btn small" type="submit">Calculate from live ASIN</button></label>
      </form>
      <div id="calcAOut"></div></div>
    <div class="card" style="margin-top:16px"><h3>Mode B — Manual</h3>
      <p class="small muted">No Amazon call — fees come from the published fee tables (<span id="calcRefState">loading…</span>).</p>
      <form id="calcB">
        <div class="formrow">
          <label>Selling price $<input name="price" type="number" min="0" step="0.01" required placeholder="29.99"></label>
          <label>Category<select name="category" id="calcCat"><option value="">Most categories (default)</option></select></label>
        </div>
        <div class="formrow">
          <label>Length (in)<input name="len" type="number" min="0" step="0.01" placeholder="13.5"></label>
          <label>Width (in)<input name="wid" type="number" min="0" step="0.01" placeholder="5.2"></label>
          <label>Height (in)<input name="hei" type="number" min="0" step="0.01" placeholder="3.1"></label>
          <label>Weight (lb)<input name="wt" type="number" min="0" step="0.01" placeholder="1.8"></label>
        </div>
        <div class="formrow">
          <label>Your cost $<input name="cost" type="number" min="0" step="0.01" placeholder="0.00"></label>
          <label>Inbound shipping $<input name="ship" type="number" min="0" step="0.01" placeholder="0.00"></label>
          <label>Prep $<input name="prep" type="number" min="0" step="0.01" placeholder="0.00"></label>
          <label>Storage $<input name="storage" type="number" min="0" step="0.01" placeholder="0.00"></label>
        </div>
        <p style="margin-top:12px"><button class="btn small" type="submit">Calculate estimate</button></p>
      </form>
      <div id="calcBOut"><p class="small muted">Enter a price and your costs to see the estimated profit, margin, ROI, break-even price and max buying cost.</p></div></div>
  </div>`;
  $('#calcA').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const asin = f.asin.value.trim().toUpperCase();
    const q = new URLSearchParams();
    const add = (k, v) => { const n = Number(v); if (Number.isFinite(n) && n > 0) q.set(k, String(n)); };
    add('cost', f.cost.value); add('ship', f.ship.value); add('prep', f.prep.value); add('storage', f.storage.value);
    const out = $('#calcAOut');
    out.innerHTML = '<p class="muted small">Fetching the ASIN live…</p>';
    try {
      const r = await api(`/api/research/asin/${encodeURIComponent(asin)}${q.toString() ? `?${q.toString()}` : ''}`);
      const p = r.product; const a = p.analysis || {};
      const pr = a.profit;
      out.innerHTML = `<p><b>${esc(p.title || asin)}</b> · ASIN ${esc(asin)} · live price ${money(p.currentPrice)}</p>
        <table class="tbl">
          <tr><td>Referral fee (estimate)${a.referralPct != null ? ` (${a.referralPct}% · ${esc(a.referralCategory || '')})` : ''}</td><td class="num">${a.referralFeeCents != null ? '−' + money(a.referralFeeCents) : '—'}</td></tr>
          <tr><td>FBA fulfillment fee (estimate)${a.fbaTier ? ` (${esc(a.fbaTier)})` : ''}</td><td class="num">${a.fbaFeeCents != null ? '−' + money(a.fbaFeeCents) : '—'}</td></tr>
          ${a.fbaFeeCents == null && a.fbaFeeReason ? `<tr><td colspan="2" class="small muted">${esc(a.fbaFeeReason)}</td></tr>` : ''}
        </table>
        ${pr ? profitResultHtml(pr) : '<p class="small muted">Enter your cost above to see the estimated net profit, margin, ROI, break-even price and max buying cost.</p>'}
        <p class="small muted">Fees are estimates from Amazon's published fee schedule (2025). Profit = price − referral − FBA − storage − cost − shipping − prep.</p>`;
    } catch (err) { out.innerHTML = err.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(err); }
  });
  try {
    const ref = await calcReference();
    const sel = $('#calcCat');
    sel.innerHTML = `<option value="">Most categories (default)</option>` + (ref.referral.rules || []).map((r) => `<option value="${esc(r.category)}">${esc(r.category)} — ${r.pct}%</option>`).join('');
    $('#calcRefState').textContent = 'published fee tables loaded';
  } catch (err) {
    $('#calcRefState').textContent = 'fee tables unavailable — manual mode cannot run';
  }
  $('#calcB').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const out = $('#calcBOut');
    const dollars = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0; };
    const priceCents = dollars(f.price.value);
    if (!priceCents) { out.innerHTML = '<p class="small muted">Enter a selling price to calculate.</p>'; return; }
    let ref;
    try { ref = await calcReference(); } catch (err) { out.innerHTML = errBox(err); return; }
    const referral = referralFromReference(ref, f.category.value, priceCents);
    const referralFee = Math.max(referral.minFeeCents, Math.round(priceCents * referral.pct / 100));
    const fba = fbaFeeFromReference(ref, { lengthIn: f.len.value, widthIn: f.wid.value, heightIn: f.hei.value, weightLb: f.wt.value });
    const pr = profitCalc(priceCents, dollars(f.cost.value), dollars(f.ship.value), dollars(f.prep.value), dollars(f.storage.value), referral.pct, referral.minFeeCents, fba.feeCents || 0);
    out.innerHTML = `<table class="tbl">
        <tr><td>Referral fee (estimate) (${referral.pct}% · ${esc(referral.category)}${referral.matched ? '' : ' — default, category not matched'})</td><td class="num">−${money(referralFee)}</td></tr>
        <tr><td>FBA fulfillment fee (estimate)${fba.tier ? ` (${esc(fba.tier)})` : ''}</td><td class="num">${fba.feeCents != null ? '−' + money(fba.feeCents) : '—'}</td></tr>
        ${fba.feeCents == null && fba.reason ? `<tr><td colspan="2" class="small muted">${esc(fba.reason)} The profit below is estimated without an FBA fee.</td></tr>` : ''}
      </table>
      ${profitResultHtml(pr)}
      <p class="small muted">Fees are estimates from Amazon's published fee schedule (2025) via /api/calc/reference. Profit = price − referral − FBA − storage − cost − shipping − prep.</p>`;
  });
}

/* Client-side mirror of lib/fees.js calculateProfit — same formulas,
 * so the profit panel recomputes instantly as the seller types, using
 * the referral % / FBA fee the server derived from the published fee
 * schedule. The server computes the same block when cost params are
 * passed to the ASIN endpoint (?cost=&ship=&prep=&storage=, dollars). */
function profitCalc(priceCents, costCents, shipCents, prepCents, storageCents, referralPct, referralMinCents, fbaFeeCents) {
  if (priceCents == null || priceCents < 0) return null;
  const pctv = referralPct == null ? 15 : Math.min(100, Math.max(0, referralPct));
  const referralFee = priceCents > 0 ? Math.max(referralMinCents == null ? 30 : referralMinCents, Math.round(priceCents * pctv / 100)) : 0;
  const fba = fbaFeeCents || 0;
  const totalFees = referralFee + fba + (storageCents || 0);
  const totalCosts = (costCents || 0) + (shipCents || 0) + (prepCents || 0);
  const net = priceCents - totalFees - totalCosts;
  const fixed = (costCents || 0) + (shipCents || 0) + (prepCents || 0) + fba + (storageCents || 0);
  return {
    referralFee, fbaFee: fba, totalFees, totalCosts, netProfit: net,
    marginPct: priceCents > 0 ? Math.round((net / priceCents) * 10000) / 100 : null,
    roiPct: totalCosts > 0 ? Math.round((net / totalCosts) * 10000) / 100 : null,
    breakEvenPriceCents: pctv < 100 ? Math.round(fixed / (1 - pctv / 100)) : null,
    maxCostForTargetMargin: Math.round(priceCents * (1 - pctv / 100 - 0.20) - (fba + (storageCents || 0) + (shipCents || 0) + (prepCents || 0))),
  };
}
function lineChartSvg(points, getVal, color, formatVal) {
  const pts = (points || []).map((p) => ({ t: p.capturedAt, v: getVal(p) })).filter((p) => p.v != null);
  if (pts.length < 2) return '';
  const w = 520, h = 110, pad = 10;
  const vs = pts.map((p) => p.v);
  const min = Math.min(...vs), max = Math.max(...vs);
  const span = (max - min) || 1;
  const x = (i) => pad + (i * (w - 2 * pad)) / (pts.length - 1);
  const y = (v) => h - pad - ((v - min) / span) * (h - 2 * pad);
  const coords = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
  const dots = pts.map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="2.5" fill="${color}"/>`).join('');
  return `<svg class="chart" viewBox="0 0 ${w} ${h}"><polyline fill="none" stroke="${color}" stroke-width="2" points="${coords}"/>${dots}</svg>
    <p class="small muted">${formatVal(min)} – ${formatVal(max)} · ${esc(String(pts[0].t).slice(0, 10))} → ${esc(String(pts[pts.length - 1].t).slice(0, 10))}</p>`;
}
async function asinPage(asin) {
  view.innerHTML = `<div class="wrap"><p><a href="#/app/research">← Back to research</a></p><h1>ASIN ${esc(asin)}</h1><div id="pd"><p class="muted">Loading live data…</p></div></div>`;
  try {
    const r = await api(`/api/research/asin/${encodeURIComponent(asin)}`);
    const p = r.product;
    const a = p.analysis || {};
    const dims = p.dimensionsText && p.dimensionsText.package
      ? Object.entries(p.dimensionsText.package).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`).join(' · ')
      : (p.dimensions ? `${p.dimensions.lengthIn != null ? p.dimensions.lengthIn + ' in' : '—'} × ${p.dimensions.widthIn != null ? p.dimensions.widthIn + ' in' : '—'} × ${p.dimensions.heightIn != null ? p.dimensions.heightIn + ' in' : '—'} · ${p.dimensions.weightLb != null ? p.dimensions.weightLb + ' lb' : '—'}` : '—');
    const estSales = a.estimatedMonthlySales || {};
    $('#pd').innerHTML = `<div class="cols">
      <div class="card">${p.imageUrl ? `<img class="pimg" src="${esc(p.imageUrl)}" alt="">` : ''}
        <h3>${esc(p.title || '')}</h3>
        <p class="small">${esc(p.brand || '')}${p.modelNumber ? ` · Model ${esc(p.modelNumber)}` : ''}</p>
        <p><a href="${esc(p.productUrl)}" target="_blank" rel="noopener">View on Amazon ↗</a></p>
        <p style="margin-top:10px"><button class="btn small" id="saveBtn">Watch this ASIN</button>
        <button class="btn small ghost" id="trackBtn">${p.tracked ? 'Tracking ✓ — stop' : 'Track price & rank'}</button></p>
        <div id="enrichBox" style="margin-top:14px"></div></div>
      <div class="card"><h3>Pricing (live)</h3>
        <p class="price">${money(p.currentPrice != null ? p.currentPrice : (p.pricing ? p.pricing.priceCents : null))}${p.pricing && p.pricing.shippingCents ? ` <span class="small muted">+ ${money(p.pricing.shippingCents)} shipping</span>` : ''}</p>
        <div class="stats">
          <span>Buy Box: <b>${money(p.buyBoxPrice)}</b></span>
          <span>Lowest: <b>${money(p.lowestPrice)}</b></span>
          <span>Total offers: <b>${p.offerCount != null ? num(p.offerCount) : '—'}</b></span>
          <span>Best rank: <b>${p.bestRank != null ? '#' + num(p.bestRank) : '—'}</b>${p.bestRankTitle ? ` (${esc(p.bestRankTitle)})` : ''}</span>
        </div>
        <p class="small muted" style="margin-top:8px">Package: ${esc(dims)}</p>
        <h3 style="margin-top:16px">Opportunity score</h3>${scoreHtml(p.opportunity)}
        <p class="small muted">Rule-based estimate from the live fields above — not a sales guarantee.</p></div>
    </div>
    <div class="card" style="margin-top:16px"><h3>Profit analysis <span class="badge est">estimate</span></h3>
      <table class="tbl">
        <tr><td>Selling price</td><td class="num">${money(p.currentPrice)}</td></tr>
        <tr><td>Referral fee${a.referralPct != null ? ` (${a.referralPct}% · ${esc(a.referralCategory || '')})` : ''}</td><td class="num">${a.referralFeeCents != null ? '−' + money(a.referralFeeCents) : '—'}</td></tr>
        <tr><td>FBA fulfillment fee${a.fbaTier ? ` (${esc(a.fbaTier)})` : ''}</td><td class="num">${a.fbaFeeCents != null ? '−' + money(a.fbaFeeCents) : '—'}</td></tr>
        ${a.fbaFeeCents == null && a.fbaFeeReason ? `<tr><td colspan="2" class="small muted">${esc(a.fbaFeeReason)}</td></tr>` : ''}
        <tr><td>Estimated monthly sales (BSR model)</td><td class="num">${estSales.estimate != null ? '~' + num(estSales.estimate) + ' / mo' : '—'} <span class="badge est">estimate</span></td></tr>
      </table>
      <div class="formrow">
        <label>Your cost $<input id="paCost" type="number" min="0" step="0.01" placeholder="0.00"></label>
        <label>Inbound shipping $<input id="paShip" type="number" min="0" step="0.01" placeholder="0.00"></label>
        <label>Prep $<input id="paPrep" type="number" min="0" step="0.01" placeholder="0.00"></label>
        <label>Storage $<input id="paStorage" type="number" min="0" step="0.01" placeholder="0.00"></label>
      </div>
      <div id="paOut"><p class="small muted">Enter your cost to see net profit, margin, ROI, break-even price and the max cost for a 20% margin.</p></div>
      <p class="small muted">Fees come from Amazon's published fee schedule (2025) and are estimates — your exact fees are in Seller Central. Profit = price − referral − FBA − storage − cost − shipping − prep.</p></div>
    <div class="card" style="margin-top:16px"><h3>Price &amp; rank history</h3><div id="histBox"><p class="muted small">Loading history…</p></div></div>
    <div class="card" style="margin-top:16px"><h3>Offers &amp; Buy Box</h3><div id="offersBox"><p class="muted small">Loading offers…</p></div></div>`;
    /* Offers & Buy Box: served from the offers cache when a snapshot
     * younger than 10 minutes exists (labelled "cached"), otherwise
     * fetched live (labelled "live"). A missing Buy Box price is shown
     * as unavailable — never inferred from another price. */
    async function loadOffers(force) {
      const box = $('#offersBox');
      if (!box) return;
      try {
        const o = await api(`/api/research/asin/${encodeURIComponent(asin)}/offers${force ? '?refresh=1' : ''}`);
        const srcBadge = o.source === 'live' ? '<span class="badge up">live</span>' : '<span class="badge est">cached</span>';
        const when = o.capturedAt ? ` · captured ${esc(String(o.capturedAt).slice(0, 16).replace('T', ' '))} UTC` : '';
        const bb = o.buyBox;
        const offerRows = (o.offers || []).length
          ? o.offers.map((of) => `<tr><td>${esc(of.sellerId || '—')}</td><td>${of.isBuyBoxWinner ? '🏆 Buy Box' : ''}${of.isFulfilledByAmazon ? ' · FBA' : ''}</td><td>${esc(of.condition || '—')}</td><td class="num">${money(of.listingPriceCents)}</td><td class="num">${money(of.shippingCents)}</td><td class="num">${money(of.landedPriceCents)}</td></tr>`).join('')
          : '<tr><td colspan="6" class="muted">Amazon returned no individual seller offers for this ASIN.</td></tr>';
        box.innerHTML = `<div class="stats">
            <span>Buy Box price: <b>${bb ? money(bb.landedPriceCents) : 'unavailable'}</b></span>
            <span>Buy Box seller: <b>${bb && bb.sellerId ? esc(bb.sellerId) : '—'}</b></span>
            <span>Total offers: <b>${o.totalOfferCount != null ? num(o.totalOfferCount) : '—'}</b></span>
            <span>Lowest price: <b>${money(o.lowestPriceCents)}</b></span>
          </div>
          ${bb ? '' : '<p class="small muted" style="margin-top:8px">Amazon did not return a Buy Box (featured offer) price for this ASIN in the latest response — it is shown as unavailable rather than guessed from the lowest offer.</p>'}
          <div class="tbl-wrap"><table class="tbl"><tr><th>Seller</th><th></th><th>Condition</th><th class="num">Price</th><th class="num">Shipping</th><th class="num">Landed</th></tr>${offerRows}</table></div>
          <p class="small muted" style="margin-top:8px">${srcBadge} Source: Amazon Pricing API (Item Offers)${when}. Cached snapshots are reused for up to 10 minutes so repeat views do not burn live calls.
          <button class="btn small ghost" id="offersRefresh" style="margin-left:8px">Refresh offers (live)</button></p>`;
        const rb = $('#offersRefresh');
        if (rb) rb.addEventListener('click', () => { rb.disabled = true; box.querySelector('p.small').insertAdjacentHTML('beforeend', ' · refreshing…'); loadOffers(true); });
      } catch (err) { box.innerHTML = err.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(err); }
    }
    loadOffers(false);
    $('#saveBtn').addEventListener('click', async (e2) => {
      e2.target.disabled = true;
      try {
        await api('/api/watchlist', { method: 'POST', body: JSON.stringify({ asin: p.asin, title: p.title, imageUrl: p.imageUrl, brand: p.brand, priceCents: p.pricing ? p.pricing.priceCents : null, bestRank: p.bestRank }) });
        e2.target.textContent = 'Watching ✓';
      } catch (err) { e2.target.disabled = false; alert(err.message); }
    });
    const trackBtn = $('#trackBtn');
    let isTracked = Boolean(p.tracked);
    const paintTrack = () => { trackBtn.textContent = isTracked ? 'Tracking ✓ — stop' : 'Track price & rank'; };
    trackBtn.addEventListener('click', async () => {
      trackBtn.disabled = true;
      try {
        if (isTracked) {
          await api(`/api/tracked/${encodeURIComponent(p.asin)}`, { method: 'DELETE' });
          isTracked = false;
        } else {
          await api('/api/tracked', { method: 'POST', body: JSON.stringify({ asin: p.asin, title: p.title, imageUrl: p.imageUrl, priceCents: p.currentPrice, buyBoxCents: p.buyBoxPrice, lowestCents: p.lowestPrice, totalOffers: p.offerCount, bestRank: p.bestRank, bestRankTitle: p.bestRankTitle }) });
          isTracked = true;
        }
        paintTrack();
        loadHistory();
      } catch (err) { alert(err.message); }
      trackBtn.disabled = false;
    });
    /* Profit panel: live recompute with the same formulas as the server. */
    const paIds = ['paCost', 'paShip', 'paPrep', 'paStorage'];
    const centsOf = (id) => { const v = Number(document.getElementById(id).value); return Number.isFinite(v) && v > 0 ? Math.round(v * 100) : 0; };
    const renderProfit = () => {
      const out = $('#paOut');
      const cost = centsOf('paCost');
      if (!cost) { out.innerHTML = '<p class="small muted">Enter your cost to see net profit, margin, ROI, break-even price and the max cost for a 20% margin.</p>'; return; }
      const pr = profitCalc(p.currentPrice, cost, centsOf('paShip'), centsOf('paPrep'), centsOf('paStorage'), a.referralPct, a.referralMinCents, a.fbaFeeCents);
      if (!pr) { out.innerHTML = '<p class="small muted">No live price for this ASIN, so profit cannot be computed.</p>'; return; }
      const cls = pr.netProfit >= 0 ? 'growth-up' : 'growth-down';
      out.innerHTML = `<div class="stats">
        <span>Net profit: <b class="${cls}">${money(pr.netProfit)}</b></span>
        <span>Margin: <b>${pr.marginPct != null ? pr.marginPct + '%' : '—'}</b></span>
        <span>ROI: <b>${pr.roiPct != null ? pr.roiPct + '%' : '—'}</b></span>
        <span>Break-even price: <b>${money(pr.breakEvenPriceCents)}</b></span>
        <span>Max cost @ 20% margin: <b>${money(pr.maxCostForTargetMargin)}</b></span></div>`;
    };
    paIds.forEach((id) => { const el = document.getElementById(id); if (el) el.addEventListener('input', renderProfit); });
    if (a.costInputs) {
      const setV = (id, cents) => { const el = document.getElementById(id); if (el && cents) el.value = (cents / 100).toFixed(2); };
      setV('paCost', a.costInputs.costCents); setV('paShip', a.costInputs.shippingCents);
      setV('paPrep', a.costInputs.prepCents); setV('paStorage', a.costInputs.storageCents);
      renderProfit();
    }
    /* History: charts from recorded snapshots only — never backfilled. */
    async function loadHistory() {
      const box = $('#histBox');
      if (!box) return;
      try {
        const h = await api(`/api/asin/${encodeURIComponent(asin)}/history`);
        const priceChart = lineChartSvg(h.points, (pt) => pt.priceCents != null ? pt.priceCents : pt.buyboxCents, '#23b7f2', (v) => money(v));
        const rankChart = lineChartSvg(h.points, (pt) => pt.bestRank, '#f5a623', (v) => '#' + num(v));
        if (priceChart || rankChart) {
          box.innerHTML = `${priceChart ? `<p class="small" style="margin-top:10px"><b>Price</b></p>${priceChart}` : ''}
            ${rankChart ? `<p class="small" style="margin-top:12px"><b>Sales rank</b> <span class="muted">(lower is better)</span></p>${rankChart}` : ''}
            <p class="small muted" style="margin-top:8px">${h.summary.points} snapshot(s) recorded since ${esc(String(h.summary.firstCapturedAt || '').slice(0, 10))}. History is recorded when this ASIN is viewed or tracked — it starts at the first capture and is never backfilled.</p>`;
        } else {
          box.innerHTML = `<p class="small muted">History is building — ${h.summary.points} snapshot(s) recorded so far${h.summary.firstCapturedAt ? `, starting ${esc(String(h.summary.firstCapturedAt).slice(0, 10))}` : ''}. Charts appear once a few snapshots with prices or ranks have been collected. History only exists from when tracking started — past data is never backfilled or invented.</p>`;
        }
      } catch (err) { box.innerHTML = errBox(err); }
    }
    loadHistory();
    const eb = $('#enrichBox');
    if (r.enrichment && r.enrichment.available) {
      eb.innerHTML = `<button class="btn small ghost" id="enrichBtn">⭐ Load rating &amp; reviews (Bright Data)</button>
        <p class="small muted">SP-API doesn't provide ratings — this optional enrichment fetches them live. Counts as one live call.</p><div id="enrichOut"></div>`;
      $('#enrichBtn').addEventListener('click', async (e2) => {
        e2.target.disabled = true;
        $('#enrichOut').innerHTML = '<p class="muted small">Collecting… this can take a moment.</p>';
        try {
          const er = await api(`/api/research/asin/${encodeURIComponent(asin)}/enrich`, { method: 'POST', body: '{}' });
          $('#enrichOut').innerHTML = `<p>⭐ <b>${er.enrichment.rating != null ? er.enrichment.rating : '—'}</b> · ${num(er.enrichment.reviewCount)} reviews <span class="small muted">(via Bright Data)</span></p>`;
        } catch (err) { $('#enrichOut').innerHTML = errBox(err); e2.target.disabled = false; }
      });
    } else {
      eb.innerHTML = `<p class="small muted">⭐ Rating &amp; review enrichment is not available right now.</p>`;
    }
  } catch (e) { $('#pd').innerHTML = e.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(e); }
}

/* ---------------------------------- PPC ----------------------------------- */
async function ppcPage() {
  const adsProvider = (SITE.providers || []).find((x) => x.id === 'ads') || {};
  if (!adsProvider.configured) {
    /* Honest not-connected state: no forms, no placeholder campaigns —
     * the module lights up only when real Ads credentials are saved
     * in Admin → Providers (by the account owner) and a Test passes. */
    view.innerHTML = `<div class="wrap"><h1>PPC — Amazon Ads</h1>
      <div class="card"><h3>Amazon Ads is not connected yet</h3>
      <p>The PPC module shows your real Sponsored Products campaigns, reports, wasted spend and winners — but only from your own Amazon Ads account, and it is not connected yet, so there is nothing to show here. No demo or placeholder campaigns are ever displayed.</p>
      <p style="margin-top:10px">Connection happens once, by the account owner, in <b>Admin → Providers → Amazon Ads API (PPC)</b>: paste the LWA Client ID, Client Secret, Refresh Token and Profile ID there and press <b>Test connection</b> — a step-by-step guide (Seller Central থেকে কীভাবে Ads API app তৈরি করবেন) is on that page. As soon as a Test passes, this page lists your live campaigns.</p></div></div>`;
    return;
  }
  view.innerHTML = `<div class="wrap"><h1>PPC — Amazon Ads</h1>
    ${adsProvider.testOk === true ? '' : `<div class="notice">Ads credentials are saved, but the connection has not been verified by a successful Test yet. If the calls below fail, ask the account owner to run <b>Test connection</b> in Admin → Providers.</div>`}
    <div class="card"><h3>Campaigns</h3>
      <div class="formrow">
        <label>Profile<select id="profSel"></select></label>
        <label>&nbsp;<button class="btn small" id="loadCamp">Load campaigns</button></label>
      </div>
      <div id="campBox"><p class="muted small">Load a profile's Sponsored Products campaigns.</p></div></div>
    <div class="card" style="margin-top:16px"><h3>Performance report (Reporting v3)</h3>
      <div class="formrow">
        <label>Report<select id="repType"><option value="campaigns">Campaigns</option><option value="searchTerms">Search terms</option></select></label>
        <label>Period<select id="repDays"><option value="7">Last 7 days</option><option value="30" selected>Last 30 days</option><option value="60">Last 60 days</option></select></label>
        <label>Target ACOS %<input id="repAcos" type="number" value="30" min="1" max="200"></label>
        <label>Wasted-spend threshold $<input id="repWaste" type="number" value="10" min="0" step="0.01"></label>
        <label>&nbsp;<button class="btn small" id="runRep">Run report</button></label>
      </div>
      <p class="small muted">Amazon builds the report asynchronously — this can take a minute. Counts as one live call.</p>
      <div id="repBox"></div></div>
  </div>`;
  const sel = $('#profSel');
  try {
    const r = await api('/api/ppc/profiles');
    sel.innerHTML = r.profiles.map((p) => `<option value="${esc(p.profileId)}" ${String(p.profileId) === String(r.configuredProfileId) ? 'selected' : ''}>${esc(p.accountName || p.profileId)} (${esc(p.countryCode)})</option>`).join('');
  } catch (e) { $('#campBox').innerHTML = e.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(e); }
  $('#loadCamp').addEventListener('click', async () => {
    const box = $('#campBox');
    box.innerHTML = '<p class="muted small">Loading campaigns…</p>';
    try {
      const r = await api(`/api/ppc/campaigns?profileId=${encodeURIComponent(sel.value)}`);
      if (!r.campaigns.length) { box.innerHTML = '<p class="small muted">No Sponsored Products campaigns found for this profile.</p>'; return; }
      box.innerHTML = `<table class="tbl"><tr><th>Campaign</th><th>State</th><th class="num">Daily budget</th><th></th></tr>
        ${r.campaigns.map((c) => `<tr><td>${esc(c.name)}<br><span class="small muted">${esc(c.id)}</span></td>
          <td><span class="badge ${c.state === 'ENABLED' ? 'up' : 'down'}">${esc(c.state)}</span></td>
          <td class="num">${c.budget != null ? usd(c.budget) : '—'}</td>
          <td><button class="btn small ${c.state === 'ENABLED' ? 'danger' : ''}" data-toggle="${esc(c.id)}" data-state="${c.state === 'ENABLED' ? 'PAUSED' : 'ENABLED'}">${c.state === 'ENABLED' ? 'Pause' : 'Enable'}</button></td></tr>`).join('')}</table>`;
      box.querySelectorAll('[data-toggle]').forEach((btn) => btn.addEventListener('click', async () => {
        const next = btn.getAttribute('data-state');
        const name = btn.closest('tr').querySelector('td').textContent;
        if (!confirm(`${next === 'PAUSED' ? 'Pause' : 'Enable'} the campaign “${name}”? This changes your live Amazon Ads account.`)) return;
        btn.disabled = true;
        try {
          await api('/api/ppc/campaigns/state', { method: 'POST', body: JSON.stringify({ profileId: sel.value, campaignId: btn.getAttribute('data-toggle'), state: next }) });
          $('#loadCamp').click();
        } catch (err) { alert(err.message); btn.disabled = false; }
      }));
    } catch (err) { box.innerHTML = err.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(err); }
  });
  $('#runRep').addEventListener('click', async () => {
    const box = $('#repBox');
    box.innerHTML = '<p class="muted small">Asking Amazon for the report… polling until it is ready.</p>';
    try {
      const r = await api('/api/ppc/report', {
        method: 'POST',
        body: JSON.stringify({
          profileId: sel.value,
          type: $('#repType').value,
          days: Number($('#repDays').value),
          targetAcosPct: Number($('#repAcos').value) || 30,
          wasteThresholdCents: Math.round((Number($('#repWaste').value) || 0) * 100),
        }),
      });
      const s = r.summary;
      const kpis = `<div class="kpis">
        <div class="kpi"><span>Impressions</span><b>${num(s.impressions)}</b></div>
        <div class="kpi"><span>Clicks</span><b>${num(s.clicks)}</b></div>
        <div class="kpi"><span>CTR</span><b>${pct(s.ctr)}</b></div>
        <div class="kpi"><span>Spend</span><b>${usd(s.cost)}</b></div>
        <div class="kpi"><span>Sales</span><b>${usd(s.sales)}</b></div>
        <div class="kpi"><span>Orders</span><b>${num(s.orders)}</b></div>
        <div class="kpi"><span>CPC</span><b>${usd(s.cpc)}</b></div>
        <div class="kpi"><span>ACOS</span><b>${pct(s.acos)}</b></div>
        <div class="kpi"><span>ROAS</span><b>${s.roas != null ? s.roas + '×' : '—'}</b></div></div>
        <p class="small muted">${esc(r.startDate)} → ${esc(r.endDate)} · ${callsLine(r.calls)}</p>`;
      let html = kpis;
      if (r.type === 'campaigns') {
        const sugg = {};
        (r.suggestions || []).forEach((x) => { sugg[x.campaignId] = x; });
        html += `<table class="tbl"><tr><th>Campaign</th><th class="num">Clicks</th><th class="num">Spend</th><th class="num">Sales</th><th class="num">ACOS</th><th>Bid suggestion (not applied)</th></tr>
          ${r.rows.map((row) => `<tr><td>${esc(row.campaignName)}</td><td class="num">${num(row.clicks)}</td><td class="num">${usd(row.cost)}</td><td class="num">${usd(row.sales)}</td><td class="num">${pct(row.acos)}</td><td class="small">${esc((sugg[row.campaignId] || {}).text || '')}</td></tr>`).join('')}</table>`;
      } else {
        html += `<table class="tbl"><tr><th>Search term</th><th>Campaign</th><th class="num">Clicks</th><th class="num">Spend</th><th class="num">Orders</th><th class="num">ACOS</th></tr>
          ${r.rows.slice(0, 100).map((row) => `<tr><td>${esc(row.searchTerm)}</td><td class="small">${esc(row.campaignName)}</td><td class="num">${num(row.clicks)}</td><td class="num">${usd(row.cost)}</td><td class="num">${num(row.orders)}</td><td class="num">${pct(row.acos)}</td></tr>`).join('')}</table>`;
        if (r.wasted) {
          html += `<div class="card waste" style="margin-top:16px"><h3>💸 Wasted spend — ${usd(r.wasted.totalWasted)}</h3>
            <p class="small">${r.wasted.terms.length} search term(s) spent at least ${usd(r.wasted.threshold)} with <b>zero orders</b> in this period. Consider negatives or lower bids — suggestions only, nothing is changed automatically.</p>
            ${r.wasted.terms.slice(0, 25).map((t) => `<p class="small">“${esc(t.searchTerm)}” — ${usd(t.cost)} spent, ${num(t.clicks)} clicks (${esc(t.campaignName)})</p>`).join('')}</div>`;
        }
        if (r.winners) {
          html += `<div class="card win" style="margin-top:16px"><h3>🏆 Winners — below your ${r.targetAcosPct}% target ACOS</h3>
            ${r.winners.length ? r.winners.slice(0, 25).map((w) => `<p class="small">${esc(w.suggestion)}</p>`).join('') : '<p class="small muted">No search terms met the winners rule (2+ orders and ACOS below target) in this period.</p>'}</div>`;
        }
      }
      box.innerHTML = html;
    } catch (err) { box.innerHTML = err.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(err); }
  });
}

/* ---------------------------- Arbitrage Finder ---------------------------- */
/* Amazon/AliExpress/Walmart buy price vs eBay SOLD price. Amazon prices
 * come from Lumza's own index / live SP-API; eBay medians come from real
 * sold listings; when a source cannot be fetched the cell says so plainly
 * and the customer's own manual price (labelled) is the fallback.
 * AliExpress compares on delivered cost (price + its shipping).
 * Profit is an estimate computed from those real figures. */
const ARB_SOURCE_LABELS = { amazon: 'Amazon', aliexpress: 'AliExpress', walmart: 'Walmart' };
function arbSourceBadge(source) {
  if (source === 'manual') return ' <span class="badge est">manual</span>';
  if (source === 'live') return ' <span class="badge new">live</span>';
  if (source === 'index') return ' <span class="badge est">Lumza index</span>';
  return '';
}
async function arbitragePage() {
  view.innerHTML = `<div class="wrap"><h1>Arbitrage Finder</h1>
    <p class="muted">Find price gaps: what a product costs on Amazon, AliExpress or Walmart vs what it actually <b>sells for</b> on eBay (sold listings, last 90 days). Amazon prices come from Lumza's own product index and live SP-API pricing; AliExpress is compared on delivered cost (price + shipping). Profit below is an estimate from real figures — eBay fees and a shipping estimate are deducted.</p>
    ${providerConfigured('spapi') ? '' : unavailableBox()}
    <form id="arbSf" class="card"><div class="filters">
      <div class="f grow"><label>Keyword or ASIN</label><input name="query" required placeholder="e.g. silicone kitchen utensils set — or B08N5WRWNW"></div>
      <div class="f"><label>&nbsp;</label><button class="btn" type="submit">Compare prices</button></div>
    </div><p class="small muted" id="arbMath"></p></form>
    <div id="arbRes" style="margin-top:18px"></div>
    <h2 style="margin-top:34px">Arbitrage watchlist</h2>
    <div id="arbWl"><p class="muted">Loading…</p></div></div>`;

  let lastResults = [];
  let lastQuery = '';

  function ebayCell(r) {
    const e = r.ebay;
    if (e.medianCents == null) {
      return e.status === 'manual'
        ? '—'
        : '<span class="muted">eBay sold data is temporarily unavailable for this search.</span>';
    }
    const src = e.status === 'manual' ? ' <span class="badge est">manual</span>'
      : ` <span class="badge ebay">sold${e.fromCache ? ' · cached' : ''}</span>`;
    return `<b>${money(e.medianCents)}</b> median${src}<br><span class="small muted">avg ${money(e.avgCents)} · ${num(e.count || 0)} sold (90 days)</span>`
      + (e.listings && e.listings.length ? `<br><button class="btn small ghost" data-sales="${r.asin}">View sales</button>` : '');
  }
  function walmartCell(r) {
    const w = r.walmart;
    if (w.priceCents == null) {
      return w.fetchStatus === 'blocked'
        ? '<span class="muted">—</span><br><span class="small muted">Walmart price unavailable right now — set it manually below.</span>'
        : '<span class="muted">No Walmart match found.</span>';
    }
    const link = w.url ? ` <a href="${esc(w.url)}" target="_blank" rel="noopener">view</a>` : '';
    return `<b>${money(w.priceCents)}</b>${arbSourceBadge(w.source)}${w.source === 'live' ? link : ''}`
      + (w.title ? `<br><span class="small muted">${esc(w.title)}</span>` : '')
      + (w.fetchedAt ? `<br><span class="small muted">fetched ${esc(w.fetchedAt)}</span>` : '');
  }
  function aliCell(r) {
    const a = r.aliexpress || {};
    if (a.priceCents == null) {
      return a.fetchStatus === 'blocked'
        ? '<span class="muted">—</span><br><span class="small muted">AliExpress price unavailable right now — set it manually below.</span>'
        : '<span class="muted">No AliExpress match found.</span>';
    }
    const link = a.url ? ` <a href="${esc(a.url)}" target="_blank" rel="noopener">view</a>` : '';
    const ship = a.shippingCents === 0 ? 'free shipping'
      : `+ ${money(a.shippingCents)} shipping${a.shippingEstimated ? ' (estimate)' : ''}`;
    const meta = [
      a.rating != null ? `★ ${a.rating}` : '',
      a.ordersCount != null ? `${num(a.ordersCount)} sold` : '',
    ].filter(Boolean).join(' · ');
    return `<b>${money(a.priceCents)}</b>${arbSourceBadge(a.source)}${a.source === 'live' ? link : ''}<br><span class="small muted">${ship} → <b>${money(a.costCents)}</b> delivered</span>`
      + (a.title ? `<br><span class="small muted">${esc(a.title)}</span>` : '')
      + (meta ? `<br><span class="small muted">${esc(meta)}</span>` : '')
      + (a.fetchedAt ? `<br><span class="small muted">fetched ${esc(a.fetchedAt)}</span>` : '');
  }
  function renderResults(resp) {
    const box = $('#arbRes');
    const s = resp.settings || {};
    $('#arbMath').textContent = `Math: eBay fees ${s.feePct}% + ${money(s.feeFixedCents)} per order · shipping estimate ${money(s.shippingCents)} · AliExpress shipping estimate ${money(s.aliShippingCents)} when a listing shows none · opportunity = at least ${money(s.minProfitCents)} profit and ${s.minMarginPct}% margin.`;
    lastResults = resp.results || [];
    if (!lastResults.length) {
      box.innerHTML = '<p>No products found for that search in Lumza\'s index or live on Amazon.</p>';
      return;
    }
    const rows = lastResults.map((r, i) => {
      const profit = r.profitCents == null ? '<span class="muted">—</span>'
        : `<span class="${r.profitCents >= 0 ? 'growth-up' : 'growth-down'}">${money(r.profitCents)}</span>`;
      const listings = (r.ebay.listings || []).map((l) => `<div class="small" style="padding:3px 0;border-bottom:1px solid var(--line)"><a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.title || 'eBay listing')}</a> — <b>${money(l.priceCents)}</b>${l.soldDate ? ` · sold ${esc(l.soldDate)}` : ''}</div>`).join('');
      const ps = r.perSource || {};
      const perSource = ['amazon', 'aliexpress', 'walmart'].map((k) => {
        const g = ps[k] || {};
        return `<div class="small" style="padding:3px 0;border-bottom:1px solid var(--line)">Buy on ${ARB_SOURCE_LABELS[k]}: ${g.profitCents == null ? '<span class="muted">no price / no sold data — cannot compute</span>' : `est. profit <b class="${g.profitCents >= 0 ? 'growth-up' : 'growth-down'}">${money(g.profitCents)}</b> · margin ${g.marginPct == null ? '—' : g.marginPct + '%'}${g.overBar ? ' · <span class="badge up">OVER THE BAR</span>' : ''}`}</div>`;
      }).join('');
      return `<tr class="${r.overBar ? 'opp' : ''}">
        <td>${r.imageUrl ? `<img class="thumb" src="${esc(r.imageUrl)}" alt=""> ` : ''}<a href="#/app/asin/${encodeURIComponent(r.asin)}" style="color:var(--text)"><b>${esc(r.title || r.asin)}</b></a><br><span class="small muted">ASIN ${esc(r.asin)}</span>${r.overBar ? ' <span class="badge up">OPPORTUNITY</span>' : ''}</td>
        <td class="num${r.bestSource === 'amazon' ? ' best' : ''}"><b>${money(r.amazon.priceCents)}</b>${arbSourceBadge(r.amazon.source)}</td>
        <td class="${r.bestSource === 'aliexpress' ? 'best' : ''}">${aliCell(r)}</td>
        <td class="${r.bestSource === 'walmart' ? 'best' : ''}">${walmartCell(r)}</td>
        <td>${ebayCell(r)}</td>
        <td class="num">${r.bestSource ? `${ARB_SOURCE_LABELS[r.bestSource]}<br><b>${money(r.bestSourceCents)}</b>` : '—'}</td>
        <td class="num">${profit}${r.feeCents != null ? `<br><span class="small muted">fees ${money(r.feeCents)}</span>` : ''}</td>
        <td class="num">${r.marginPct == null ? '—' : r.marginPct + '%'}</td>
        <td><button class="btn small" data-awatch="${i}">Watch</button> <button class="btn small ghost" data-amanual="${i}">Set prices</button> <button class="btn small ghost" data-adraft="${i}">Create eBay draft</button></td>
      </tr>
      <tr class="arbx" id="arbx-${i}" hidden><td colspan="9">
        <div style="margin-bottom:12px"><b class="small">Profit by source</b>${perSource}</div>
        ${listings ? `<div style="margin-bottom:12px"><b class="small">Recent eBay sales</b>${listings}</div>` : ''}
        <form class="arbm" data-arbm="${i}"><div class="filters">
          <div class="f"><label>Walmart price ($)</label><input name="walmartPrice" type="number" min="0" step="0.01" placeholder="e.g. 24.97"></div>
          <div class="f"><label>AliExpress price ($)</label><input name="aliexpressPrice" type="number" min="0" step="0.01" placeholder="e.g. 12.99"></div>
          <div class="f"><label>eBay median sold ($)</label><input name="ebayMedianPrice" type="number" min="0" step="0.01" placeholder="e.g. 45.00"></div>
          <div class="f"><label>eBay sold count</label><input name="ebayCount" type="number" min="0" step="1" placeholder="optional"></div>
          <div class="f"><label>&nbsp;</label><button class="btn small" type="submit">Save my prices</button></div>
        </div><p class="small muted">Your own prices for ASIN ${esc(r.asin)} — used (and labelled “manual”) whenever a live fetch cannot be read. The AliExpress price is the product price; shipping is added on top (the listing's own shipping when one was read, otherwise the standard estimate). Leave a field empty to clear it.</p></form>
      </td></tr>`;
    }).join('');
    box.innerHTML = `<p class="small muted">${lastResults.length} product(s) compared for “${esc(resp.query)}”. ${callsLine(resp.calls)}</p>
      <div class="tbl-wrap"><table class="tbl"><thead><tr>
      <th>Product</th><th class="num">Amazon</th><th>AliExpress</th><th>Walmart</th><th>eBay sold</th><th class="num">Best buy</th><th class="num">Est. profit</th><th class="num">Margin</th><th></th>
      </tr></thead><tbody>${rows}</tbody></table></div>`;
    box.querySelectorAll('[data-sales]').forEach((btn) => btn.addEventListener('click', () => {
      const r = lastResults.find((x) => x.asin === btn.getAttribute('data-sales'));
      const i = lastResults.indexOf(r);
      const row = $(`#arbx-${i}`);
      if (row) row.hidden = !row.hidden;
    }));
    box.querySelectorAll('[data-amanual]').forEach((btn) => btn.addEventListener('click', () => {
      const row = $(`#arbx-${Number(btn.getAttribute('data-amanual'))}`);
      if (row) row.hidden = !row.hidden;
    }));
    box.querySelectorAll('[data-awatch]').forEach((btn) => btn.addEventListener('click', async () => {
      const r = lastResults[Number(btn.getAttribute('data-awatch'))];
      btn.disabled = true;
      try {
        await api('/api/arbitrage/watchlist', { method: 'POST', body: JSON.stringify({
          asin: r.asin, query: lastQuery, title: r.title, imageUrl: r.imageUrl,
          amazonCents: r.amazon.priceCents, walmartCents: r.walmart.priceCents,
          aliexpressCents: r.aliexpress.priceCents, aliexpressShippingCents: r.aliexpress.shippingCents,
          ebayMedianCents: r.ebay.medianCents, ebayAvgCents: r.ebay.avgCents,
          ebayCount: r.ebay.count, ebayStatus: r.ebay.status,
        }) });
        btn.textContent = 'Watching ✓';
        loadArbWatchlist();
      } catch (e) { alert(e.message); btn.disabled = false; }
    }));
    box.querySelectorAll('[data-adraft]').forEach((btn) => btn.addEventListener('click', async () => {
      const r = lastResults[Number(btn.getAttribute('data-adraft'))];
      btn.disabled = true;
      btn.textContent = 'Creating…';
      try {
        const created = await api('/api/arbitrage/draft', { method: 'POST', body: JSON.stringify({ asin: r.asin }) });
        /* The eBay page opens this draft in its builder on load. */
        try { sessionStorage.setItem('lumza_open_draft', String(created.item.id)); } catch (e) { /* ignore */ }
        location.hash = '#/app/ebay';
      } catch (e) { alert(e.message); btn.disabled = false; btn.textContent = 'Create eBay draft'; }
    }));
    box.querySelectorAll('form.arbm').forEach((f) => f.addEventListener('submit', async (e) => {
      e.preventDefault();
      const r = lastResults[Number(f.getAttribute('data-arbm'))];
      const fd = new FormData(f);
      try {
        await api('/api/arbitrage/manual', { method: 'POST', body: JSON.stringify({
          asin: r.asin,
          walmartPrice: fd.get('walmartPrice') === '' ? null : Number(fd.get('walmartPrice')),
          aliexpressPrice: fd.get('aliexpressPrice') === '' ? null : Number(fd.get('aliexpressPrice')),
          ebayMedianPrice: fd.get('ebayMedianPrice') === '' ? null : Number(fd.get('ebayMedianPrice')),
          ebayCount: fd.get('ebayCount') === '' ? null : Number(fd.get('ebayCount')),
        }) });
        if (lastQuery) runArbSearch(lastQuery);
      } catch (err) { alert(err.message); }
    }));
  }
  async function runArbSearch(q) {
    const box = $('#arbRes');
    box.innerHTML = '<p class="muted">Comparing Amazon, AliExpress, Walmart and eBay sold prices…</p>';
    try {
      const resp = await api('/api/arbitrage/search', { method: 'POST', body: JSON.stringify({ query: q }) });
      lastQuery = q;
      renderResults(resp);
    } catch (err) { box.innerHTML = err.code === 'NOT_CONNECTED' ? unavailableBox() : errBox(err); }
  }
  $('#arbSf').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = e.target.query.value.trim();
    if (q) runArbSearch(q);
  });

  async function loadArbWatchlist() {
    const box = $('#arbWl');
    if (!box) return;
    try {
      const r = await api('/api/arbitrage/watchlist');
      box.innerHTML = `<p class="small muted">${r.items.length} / ${r.limit} ASINs</p>` + (r.items.length ? `<div class="grid">${r.items.map((w) => `<div class="card">
        ${w.imageUrl ? `<img class="pimg" src="${esc(w.imageUrl)}" alt="">` : ''}
        <h3><a href="#/app/asin/${encodeURIComponent(w.asin)}" style="color:var(--text)">${esc(w.title || w.asin)}</a></h3>
        <p class="small">ASIN ${esc(w.asin)}</p>
        ${w.newlyOverBar ? '<p><span class="badge new">NEWLY OVER THE BAR</span></p>' : ''}${w.overBarLast ? '<p><span class="badge up">OPPORTUNITY</span></p>' : ''}
        <div class="stats">
          <span>Amazon: <b>${money(w.amazonSnapshotCents)}</b> → <b>${money(w.amazonLastCents)}</b></span>
          <span>AliExpress: <b>${money(w.aliexpressSnapshotCents)}</b> → <b>${money(w.aliexpressLastCents)}</b></span>
          <span>Walmart: <b>${money(w.walmartSnapshotCents)}</b> → <b>${money(w.walmartLastCents)}</b></span>
          <span>Best buy: <b>${w.bestSourceLast ? esc(ARB_SOURCE_LABELS[w.bestSourceLast] || w.bestSourceLast) : '—'}</b>${w.bestSourceSnapshot && w.bestSourceSnapshot !== w.bestSourceLast ? ` (was ${esc(ARB_SOURCE_LABELS[w.bestSourceSnapshot] || w.bestSourceSnapshot)})` : ''}</span>
          <span>eBay median: <b>${money(w.ebayMedianSnapshotCents)}</b> → <b>${money(w.ebayMedianLastCents)}</b>${w.ebayStatusLast === 'blocked' ? ' <span class="badge est">eBay unavailable at last check</span>' : ''}</span>
          <span>Sold: <b>${w.ebayCountLast != null ? num(w.ebayCountLast) : '—'}</b></span>
        </div>
        <p class="price">${money(w.profitLastCents)} ${changeBadge(w.profitChangeCents)}</p>
        <p class="small muted">Margin now: <b>${w.marginLast == null ? '—' : w.marginLast + '%'}</b> (saved at ${w.marginSnapshot == null ? '—' : w.marginSnapshot + '%'}) · Last checked: ${esc(w.lastCheckedAt || '—')}</p>
        <p style="margin-top:10px"><button class="btn small" data-arecheck="${w.id}">Re-check</button>
        <button class="btn small ghost" data-adel="${w.id}">Remove</button></p></div>`).join('')}</div>`
        : '<p>Nothing watched yet — compare a product above and tap “Watch”.</p>');
      box.querySelectorAll('[data-arecheck]').forEach((btn) => btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { await api(`/api/arbitrage/watchlist/${btn.getAttribute('data-arecheck')}/recheck`, { method: 'POST', body: '{}' }); loadArbWatchlist(); }
        catch (e) { alert(e.message); btn.disabled = false; }
      }));
      box.querySelectorAll('[data-adel]').forEach((btn) => btn.addEventListener('click', async () => {
        try { await api(`/api/arbitrage/watchlist/${btn.getAttribute('data-adel')}`, { method: 'DELETE' }); loadArbWatchlist(); }
        catch (e) { alert(e.message); }
      }));
    } catch (e) { box.innerHTML = errBox(e); }
  }
  loadArbWatchlist();
}

/* ------------------------------ eBay module ------------------------------ */
/* Client-store connection + research + auto-listing. The client
 * connects their own eBay store through eBay's official consent link
 * (they sign in on eBay's own page — no password is shared). Listings
 * are drafts here first; publishing needs the store connected, the
 * account's policies chosen and the preview confirmed — the server
 * enforces the same gates. Sold figures always carry their source. */
async function ebayPage() {
  view.innerHTML = `<div class="wrap"><h1>eBay Research &amp; Listings</h1>
    <p class="muted">Research what sells on eBay, build SEO-ready drafts, and publish them to the <b>client's connected eBay store</b>. The store owner connects their account with an official eBay authorization link — nobody shares a password.</p>
    <div id="ebConn"><p class="muted">Loading…</p></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">eBay research</h3>
      <form id="ebSearch" class="filters"><div class="f grow"><label>Keyword</label><input name="q" required placeholder="e.g. LED headlight bulbs 9005"></div>
      <div class="f"><label>&nbsp;</label><button class="btn" type="submit">Search eBay</button></div></form>
      <div id="ebRes"></div></div>
    <h2 style="margin-top:30px">My Lumza listings</h2>
    <p><button class="btn small" id="ebNew">+ New manual draft</button></p>
    <div id="ebList"><p class="muted">Loading…</p></div>
    <div id="ebBuilder"></div>
  </div>`;

  let status = null;
  let current = null;      // the draft open in the builder
  let policies = null;     // connected account's policies (loaded on demand)

  /* ------------------------------ connection ------------------------------ */
  async function loadConn() {
    const box = $('#ebConn');
    try {
      status = await api('/api/ebay/status');
      if (!status.keysConfigured) { box.innerHTML = ebayKeysBox(); return; }
      const c = status.connection || {};
      if (!c.connected) {
        box.innerHTML = `<div class="card"><h3 style="margin-top:0">Client store: not connected</h3>
          <p class="small muted">Send the store owner the authorization link below. They open it, sign in on <b>eBay's own page</b> and grant access — their password is never shared with Lumza or with you. The link expires in 30 minutes and works once; generate a fresh one whenever you need it.</p>
          <p><button class="btn small" id="ebLinkBtn">Get client authorization link</button></p>
          <div id="ebLinkOut"></div></div>`;
        $('#ebLinkBtn').addEventListener('click', async () => {
          const out = $('#ebLinkOut');
          out.innerHTML = '<p class="muted small">Preparing…</p>';
          try {
            const r = await api('/api/ebay/connect-url');
            out.innerHTML = `<div class="filters"><div class="f grow"><label>Send this link to the client</label><input id="ebLink" readonly value="${esc(r.url)}"></div>
              <div class="f"><label>&nbsp;</label><button class="btn small" id="ebCopy" type="button">Copy link</button></div></div>
              <p class="small muted">After the client grants access, reload this page — the store will show as connected.</p>`;
            $('#ebCopy').addEventListener('click', () => { const i = $('#ebLink'); i.select(); document.execCommand('copy'); $('#ebCopy').textContent = 'Copied ✓'; });
          } catch (e) { out.innerHTML = ebayErrBox(e); }
        });
      } else {
        box.innerHTML = `<div class="card"><h3 style="margin-top:0">Client store: <span class="badge up">connected</span></h3>
          <p class="small">eBay account: <b>${esc(c.username || '—')}</b> · connected ${esc(String(c.connectedAt || '').slice(0, 16).replace('T', ' '))} · ${esc(c.env || 'production')}</p>
          <p class="small muted">Publishing sends listings to this account. Disconnecting is done by the admin (Admin → eBay).</p></div>`;
      }
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  }

  /* ------------------------------- research ------------------------------- */
  $('#ebSearch').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = e.target.q.value.trim();
    const box = $('#ebRes');
    if (!q) return;
    box.innerHTML = '<p class="muted">Searching eBay…</p>';
    try {
      const r = await api(`/api/ebay/research/search?q=${encodeURIComponent(q)}`);
      const s = r.sold || {};
      const soldLine = s.medianCents != null
        ? `<p class="small">eBay sold (90 days): median <b>${money(s.medianCents)}</b> · avg ${money(s.avgCents)} · ${num(s.count || 0)} sold <span class="badge est">source: ${s.source === 'marketplace_insights' ? 'Marketplace Insights' : 'sold-listing pages'}</span></p>`
        : `<p class="small muted">eBay sold data is unavailable for this search right now${s.status ? ` (status: ${esc(s.status)})` : ''} — no figures are shown rather than invented ones.</p>`;
      const catChips = (r.categories || []).length
        ? `<p class="small muted">Category suggestions: ${r.categories.slice(0, 4).map((c) => `<span class="badge">${esc(c.categoryName)}</span>`).join(' ')}</p>` : '';
      box.innerHTML = soldLine + catChips
        + (r.browseError ? `<div class="err">${esc(r.browseError)}</div>` : '')
        + (r.items && r.items.length
          ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Listing</th><th class="num">Price</th><th>Condition</th><th class="num">Shipping</th><th></th></tr></thead><tbody>
            ${r.items.map((it, i) => `<tr><td>${it.imageUrl ? `<img class="thumb" src="${esc(it.imageUrl)}" alt=""> ` : ''}<b>${esc(it.title)}</b><br><span class="small muted">${it.itemUrl ? `<a href="${esc(it.itemUrl)}" target="_blank" rel="noopener">view on eBay</a>` : ''}</span></td>
              <td class="num"><b>${money(it.priceCents)}</b></td><td>${esc(it.condition || '—')}</td>
              <td class="num">${it.shippingCents == null ? '—' : it.shippingCents === 0 ? 'Free' : money(it.shippingCents)}</td>
              <td><button class="btn small" data-ebdraft="${i}">Create draft</button></td></tr>`).join('')}
            </tbody></table></div>`
          : '<p>No active listings found for that keyword.</p>');
      box.querySelectorAll('[data-ebdraft]').forEach((btn) => btn.addEventListener('click', async () => {
        const it = r.items[Number(btn.getAttribute('data-ebdraft'))];
        btn.disabled = true;
        try {
          const cat = (r.categories || [])[0] || {};
          const created = await api('/api/ebay/listings', { method: 'POST', body: JSON.stringify({
            sourceType: 'research', sourceRef: it.itemId, title: it.title,
            priceCents: it.priceCents, images: it.imageUrl ? [{ type: 'url', url: it.imageUrl }] : [],
            categoryId: cat.categoryId || null, categoryName: cat.categoryName || null,
          }) });
          await loadListings();
          openBuilder(created.item.id);
        } catch (err) { alert(err.message); btn.disabled = false; }
      }));
    } catch (err) { box.innerHTML = ebayErrBox(err); }
  });

  /* ------------------------------- listings ------------------------------- */
  function statusBadge(it) {
    if (it.status === 'live') return '<span class="badge up">LIVE</span>';
    if (it.status === 'error') return '<span class="badge down">ERROR</span>';
    if (it.status === 'ended') return '<span class="badge est">ENDED</span>';
    return '<span class="badge est">DRAFT</span>';
  }
  async function loadListings() {
    const box = $('#ebList');
    if (!box) return;
    try {
      const r = await api('/api/ebay/listings');
      box.innerHTML = r.items.length ? `<div class="grid">${r.items.map((it) => `<div class="card">
        ${it.images && it.images[0] ? `<img class="pimg" src="${esc(it.images[0].url || '')}" alt="">` : ''}
        <h3>${esc(it.title || '(untitled draft)')}</h3>
        <p class="small">${statusBadge(it)} · SKU ${esc(it.sku)}${it.categoryName ? ` · ${esc(it.categoryName)}` : ''}</p>
        <p class="price">${money(it.priceCents)}</p>
        ${it.status === 'live' && it.listingUrl ? `<p class="small"><a href="${esc(it.listingUrl)}" target="_blank" rel="noopener">View on eBay ↗</a></p>` : ''}
        ${it.status === 'error' && it.lastError ? `<p class="small" style="color:var(--down)">${esc(it.lastError)}</p>` : ''}
        <p style="margin-top:10px"><button class="btn small" data-ebedit="${it.id}">${it.status === 'live' ? 'View' : 'Edit draft'}</button>
        ${it.offerId ? `<button class="btn small ghost" data-ebsync="${it.id}">Sync status</button>` : ''}
        ${it.status === 'draft' || it.status === 'error' ? `<button class="btn small ghost" data-ebdel="${it.id}">Delete</button>` : ''}</p></div>`).join('')}</div>`
        : '<p>No drafts yet — research a product above or create a manual draft.</p>';
      box.querySelectorAll('[data-ebedit]').forEach((btn) => btn.addEventListener('click', () => openBuilder(Number(btn.getAttribute('data-ebedit')))));
      box.querySelectorAll('[data-ebsync]').forEach((btn) => btn.addEventListener('click', async () => {
        btn.disabled = true;
        try { await api(`/api/ebay/listings/${btn.getAttribute('data-ebsync')}/sync`, { method: 'POST', body: '{}' }); loadListings(); }
        catch (e) { alert(e.message); btn.disabled = false; }
      }));
      box.querySelectorAll('[data-ebdel]').forEach((btn) => btn.addEventListener('click', async () => {
        if (!confirm('Delete this draft?')) return;
        try { await api(`/api/ebay/listings/${btn.getAttribute('data-ebdel')}`, { method: 'DELETE' }); if (current && current.id === Number(btn.getAttribute('data-ebdel'))) { current = null; $('#ebBuilder').innerHTML = ''; } loadListings(); }
        catch (e) { alert(e.message); }
      }));
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  }
  $('#ebNew').addEventListener('click', async () => {
    try {
      const created = await api('/api/ebay/listings', { method: 'POST', body: JSON.stringify({ title: '' }) });
      await loadListings();
      openBuilder(created.item.id);
    } catch (e) { alert(e.message); }
  });

  /* ------------------------------- builder -------------------------------- */
  function collectAspects() {
    const aspects = {};
    document.querySelectorAll('#ebAspects [data-aspect]').forEach((inp) => {
      const v = inp.value.trim();
      if (v) aspects[inp.getAttribute('data-aspect')] = [v];
    });
    return aspects;
  }
  function aspectInputs(aspects, taxonomy) {
    const names = [];
    const seen = new Set();
    for (const a of taxonomy || []) if (!seen.has(a.name)) { seen.add(a.name); names.push(a); }
    for (const k of Object.keys(aspects || {})) if (!seen.has(k)) { seen.add(k); names.push({ name: k, required: false, values: [] }); }
    if (!names.length) return '<p class="small muted">Load a category\'s specifics, or just save — specifics can be added after choosing a category.</p>';
    return names.map((a) => {
      const cur = (aspects && aspects[a.name] && aspects[a.name][0]) || '';
      const listId = `asp-${a.name.replace(/[^a-z0-9]+/gi, '-')}`;
      return `<div class="f"><label>${esc(a.name)}${a.required ? ' *' : ''}</label><input data-aspect="${esc(a.name)}" value="${esc(cur)}" ${a.values && a.values.length ? `list="${listId}"` : ''} placeholder="${a.required ? 'required' : 'optional'}">
        ${a.values && a.values.length ? `<datalist id="${listId}">${a.values.map((v) => `<option value="${esc(v)}">`).join('')}</datalist>` : ''}</div>`;
    }).join('');
  }
  async function openBuilder(id) {
    const wrap = $('#ebBuilder');
    wrap.innerHTML = '<p class="muted">Loading draft…</p>';
    try {
      const r = await api(`/api/ebay/listings/${id}`);
      current = r.item;
      const it = current;
      const conds = (status && status.defaults && status.defaults.conditions) || [];
      wrap.innerHTML = `<div class="card" style="margin-top:22px"><h3 style="margin-top:0">Listing draft — ${esc(it.sku)} ${statusBadge(it)}</h3>
      <div class="filters">
        <div class="f grow"><label>Title (max 140) — <span id="ebTitleCount">${it.title.length}</span>/140</label><input id="ebTitle" value="${esc(it.title)}"></div>
        <div class="f"><label>&nbsp;</label><button class="btn small ghost" id="ebSeo" type="button">Generate SEO title</button></div>
      </div>
      <div class="filters">
        <div class="f"><label>Keyword for SEO title</label><input id="ebKeyword" placeholder="e.g. LED headlight bulbs 9005"></div>
        <div class="f"><label>Brand</label><input id="ebBrand" value="${esc((it.aspects.Brand && it.aspects.Brand[0]) || '')}"></div>
      </div>
      <div class="filters">
        <div class="f"><label>Category ID</label><input id="ebCatId" value="${esc(it.categoryId || '')}"></div>
        <div class="f grow"><label>Category name</label><input id="ebCatName" value="${esc(it.categoryName || '')}"></div>
        <div class="f"><label>&nbsp;</label><button class="btn small ghost" id="ebCatSuggest" type="button">Suggest from title</button></div>
      </div>
      <div id="ebCatOut"></div>
      <div class="filters">
        <div class="f"><label>Price ($)</label><input id="ebPrice" type="number" min="0" step="0.01" value="${it.priceCents != null ? (it.priceCents / 100).toFixed(2) : ''}"></div>
        <div class="f"><label>Quantity</label><input id="ebQty" type="number" min="1" step="1" value="${it.quantity || 1}"></div>
        <div class="f"><label>Condition</label><select id="ebCond">${conds.map((c) => `<option value="${c.value}" ${c.value === it.condition ? 'selected' : ''}>${esc(c.label)}</option>`).join('')}</select></div>
      </div>
      <label>Item specifics</label>
      <div class="filters" id="ebAspects">${aspectInputs(it.aspects, null)}</div>
      <p><button class="btn small ghost" id="ebLoadAspects" type="button">Load specifics for this category</button></p>
      <label>Description</label>
      <textarea id="ebDesc" rows="7" style="width:100%">${esc(it.description || '')}</textarea>
      <p><button class="btn small ghost" id="ebDescTpl" type="button">Insert description template</button></p>
      <label>Images (first image is the gallery photo)</label>
      <div id="ebImgs"></div>
      <div class="filters"><div class="f grow"><label>Add image by URL</label><input id="ebImgUrl" placeholder="https://…"></div>
      <div class="f"><label>&nbsp;</label><button class="btn small" id="ebImgAdd" type="button">Add</button></div>
      <div class="f"><label>…or upload a file (≤700 KB)</label><input id="ebImgFile" type="file" accept="image/*"></div></div>
      <label>Policies (from the connected account)</label>
      <div class="filters">
        <div class="f"><label>Fulfillment</label><select id="ebPolF"><option value="">— choose —</option></select></div>
        <div class="f"><label>Payment</label><select id="ebPolP"><option value="">— choose —</option></select></div>
        <div class="f"><label>Returns</label><select id="ebPolR"><option value="">— choose —</option></select></div>
        <div class="f"><label>&nbsp;</label><button class="btn small ghost" id="ebLoadPol" type="button">Load policies</button></div>
      </div>
      <div id="ebBuildOut"></div>
      <p style="margin-top:14px"><button class="btn" id="ebSave" type="button">Save draft</button>
      <button class="btn ghost" id="ebPreviewBtn" type="button">Preview listing</button></p>
      <div id="ebPreview"></div>
      </div>`;
      renderImages();
      wireBuilder();
      if (policies) fillPolicies();
      wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) { wrap.innerHTML = ebayErrBox(e); }
  }
  function renderImages() {
    const box = $('#ebImgs');
    if (!box || !current) return;
    box.innerHTML = (current.images || []).length ? `<div class="rowflex" style="flex-wrap:wrap;gap:10px">${current.images.map((im, i) => `<span style="display:inline-block;text-align:center">${im.url ? `<img class="thumb" style="width:74px;height:74px;object-fit:cover" src="${esc(im.url)}" alt="">` : '🖼️'}<br><button class="btn small ghost" data-ebimgdel="${i}" type="button">Remove</button></span>`).join('')}</div>`
      : '<p class="small muted">No images yet — add at least one before publishing.</p>';
    box.querySelectorAll('[data-ebimgdel]').forEach((btn) => btn.addEventListener('click', async () => {
      try {
        const r = await api(`/api/ebay/listings/${current.id}/images/${btn.getAttribute('data-ebimgdel')}`, { method: 'DELETE' });
        current = r.item; renderImages();
      } catch (e) { alert(e.message); }
    }));
  }
  function fillPolicies() {
    if (!policies || !current) return;
    const fill = (sel, list, cur) => {
      const el = $(sel);
      if (!el) return;
      el.innerHTML = '<option value="">— choose —</option>' + list.map((p) => `<option value="${esc(p.id)}" ${p.id === cur ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
    };
    fill('#ebPolF', policies.fulfillment || [], current.fulfillmentPolicyId);
    fill('#ebPolP', policies.payment || [], current.paymentPolicyId);
    fill('#ebPolR', policies.return || [], current.returnPolicyId);
  }
  function wireBuilder() {
    const out = () => $('#ebBuildOut');
    $('#ebTitle').addEventListener('input', (e) => { $('#ebTitleCount').textContent = e.target.value.length; });
    $('#ebSeo').addEventListener('click', async () => {
      try {
        await saveDraft(true);
        const r = await api(`/api/ebay/listings/${current.id}/title`, { method: 'POST', body: JSON.stringify({ keyword: $('#ebKeyword').value.trim(), brand: $('#ebBrand').value.trim() }) });
        $('#ebTitle').value = r.title;
        $('#ebTitleCount').textContent = r.length;
        out().innerHTML = '<div class="ok">SEO title generated — review it, then Save draft.</div>';
      } catch (e) { out().innerHTML = ebayErrBox(e); }
    });
    $('#ebCatSuggest').addEventListener('click', async () => {
      const q = $('#ebTitle').value.trim() || $('#ebKeyword').value.trim();
      if (!q) { out().innerHTML = ebayErrBox(new Error('Enter a title or keyword first.')); return; }
      try {
        const r = await api(`/api/ebay/research/categories?q=${encodeURIComponent(q)}`);
        $('#ebCatOut').innerHTML = (r.categories || []).length
          ? `<p class="small">${r.categories.map((c, i) => `<button class="btn small ghost" data-ebcat="${i}" type="button">${esc(c.path || c.categoryName)}</button>`).join(' ')}</p>`
          : '<p class="small muted">No category suggestions returned.</p>';
        $('#ebCatOut').querySelectorAll('[data-ebcat]').forEach((btn) => btn.addEventListener('click', () => {
          const c = r.categories[Number(btn.getAttribute('data-ebcat'))];
          $('#ebCatId').value = c.categoryId;
          $('#ebCatName').value = c.categoryName;
        }));
      } catch (e) { out().innerHTML = ebayErrBox(e); }
    });
    $('#ebLoadAspects').addEventListener('click', async () => {
      const catId = $('#ebCatId').value.trim();
      if (!catId) { out().innerHTML = ebayErrBox(new Error('Choose a category first.')); return; }
      try {
        const r = await api(`/api/ebay/research/aspects?categoryId=${encodeURIComponent(catId)}`);
        $('#ebAspects').innerHTML = aspectInputs(collectAspects(), r.aspects);
      } catch (e) { out().innerHTML = ebayErrBox(e); }
    });
    $('#ebDescTpl').addEventListener('click', async () => {
      try {
        await saveDraft(true);
        const r = await api(`/api/ebay/listings/${current.id}/description-template`, { method: 'POST', body: '{}' });
        $('#ebDesc').value = r.description;
      } catch (e) { out().innerHTML = ebayErrBox(e); }
    });
    $('#ebImgAdd').addEventListener('click', async () => {
      const url = $('#ebImgUrl').value.trim();
      if (!url) return;
      try {
        const r = await api(`/api/ebay/listings/${current.id}/images`, { method: 'POST', body: JSON.stringify({ url }) });
        current = r.item; $('#ebImgUrl').value = ''; renderImages();
      } catch (e) { out().innerHTML = ebayErrBox(e); }
    });
    $('#ebImgFile').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const dataBase64 = String(reader.result).split(',')[1] || '';
          const r = await api(`/api/ebay/listings/${current.id}/images/upload`, { method: 'POST', body: JSON.stringify({ filename: file.name, contentType: file.type, dataBase64 }) });
          current = r.item; renderImages();
        } catch (err) { out().innerHTML = ebayErrBox(err); }
      };
      reader.readAsDataURL(file);
    });
    $('#ebLoadPol').addEventListener('click', async () => {
      try {
        const r = await api('/api/ebay/policies');
        policies = r.policies;
        fillPolicies();
        out().innerHTML = '<div class="ok">Policies loaded from the connected account.</div>';
      } catch (e) { out().innerHTML = ebayErrBox(e); }
    });
    $('#ebSave').addEventListener('click', async () => {
      try { await saveDraft(false); out().innerHTML = '<div class="ok">Draft saved.</div>'; loadListings(); }
      catch (e) { out().innerHTML = ebayErrBox(e); }
    });
    $('#ebPreviewBtn').addEventListener('click', async () => {
      try { await saveDraft(false); renderPreview(); }
      catch (e) { out().innerHTML = ebayErrBox(e); }
    });
  }
  async function saveDraft(silent) {
    const price = $('#ebPrice').value === '' ? null : Math.round(Number($('#ebPrice').value) * 100);
    const aspects = collectAspects();
    const brand = $('#ebBrand').value.trim();
    if (brand) aspects.Brand = [brand];
    const r = await api(`/api/ebay/listings/${current.id}`, { method: 'PUT', body: JSON.stringify({
      title: $('#ebTitle').value.trim(),
      categoryId: $('#ebCatId').value.trim() || null,
      categoryName: $('#ebCatName').value.trim() || null,
      condition: $('#ebCond').value,
      priceCents: price,
      quantity: Number($('#ebQty').value) || 1,
      description: $('#ebDesc').value,
      aspects,
      fulfillmentPolicyId: $('#ebPolF').value || null,
      paymentPolicyId: $('#ebPolP').value || null,
      returnPolicyId: $('#ebPolR').value || null,
    }) });
    current = r.item;
    if (!silent) loadListings();
    return current;
  }
  function renderPreview() {
    const it = current;
    const box = $('#ebPreview');
    const specRows = Object.entries(it.aspects || {}).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${esc((Array.isArray(v) ? v : [v]).join(', '))}</td></tr>`).join('');
    box.innerHTML = `<div class="card" style="margin-top:16px;border:2px solid var(--line)"><h3 style="margin-top:0">Preview — exactly what will be sent to eBay</h3>
      ${it.images && it.images.length ? `<p>${it.images.map((im) => im.url ? `<img class="thumb" style="width:96px;height:96px;object-fit:cover;margin-right:8px" src="${esc(im.url)}" alt="">` : '').join('')}</p>` : '<p class="small muted">No images.</p>'}
      <h3>${esc(it.title)}</h3>
      <p class="price">${money(it.priceCents)} · Qty ${num(it.quantity || 1)} · ${esc(it.conditionLabel || it.condition)}</p>
      <p class="small muted">Category: ${esc(it.categoryName || '—')} (${esc(it.categoryId || '—')}) · Policies: fulfillment ${it.fulfillmentPolicyId ? '✓' : '✗'} · payment ${it.paymentPolicyId ? '✓' : '✗'} · returns ${it.returnPolicyId ? '✓' : '✗'}</p>
      ${specRows ? `<div class="tbl-wrap"><table class="tbl"><tbody>${specRows}</tbody></table></div>` : ''}
      <pre style="white-space:pre-wrap;font:inherit" class="small">${esc(it.description || '')}</pre>
      <div id="ebPubOut"></div>
      <p style="margin-top:12px">${it.previewFresh
        ? '<span class="badge up">Preview confirmed</span>'
        : '<button class="btn" id="ebConfirm" type="button">I have reviewed this preview — confirm</button>'}
      <button class="btn" id="ebPublish" type="button" ${it.previewFresh ? '' : 'disabled'}>Publish to client's eBay</button></p>
      <p class="small muted">Publishing is final: the listing goes live on the client's store. Any edit after confirming requires a fresh preview confirmation.</p></div>`;
    const confirmBtn = $('#ebConfirm');
    if (confirmBtn) confirmBtn.addEventListener('click', async () => {
      try {
        const r = await api(`/api/ebay/listings/${it.id}/preview-confirm`, { method: 'POST', body: '{}' });
        current = r.item;
        renderPreview();
      } catch (e) { $('#ebPubOut').innerHTML = ebayErrBox(e); }
    });
    $('#ebPublish').addEventListener('click', async () => {
      if (!confirm(`Publish “${it.title}” to the client's eBay store now?`)) return;
      const pubOut = $('#ebPubOut');
      pubOut.innerHTML = '<p class="muted">Publishing…</p>';
      try {
        const r = await api(`/api/ebay/listings/${it.id}/publish`, { method: 'POST', body: '{}' });
        current = r.item;
        pubOut.innerHTML = `<div class="ok">Live on eBay! <a href="${esc(r.item.listingUrl)}" target="_blank" rel="noopener">${esc(r.item.listingUrl)}</a></div>`
          + (r.warnings && r.warnings.length ? `<div class="notice">${r.warnings.map(esc).join('<br>')}</div>` : '');
        loadListings();
        loadConn();
      } catch (e) { pubOut.innerHTML = ebayErrBox(e); }
    });
  }

  loadConn();
  loadListings();
  /* Arriving from the Arbitrage Finder's "Create eBay draft": open the
   * freshly prefilled draft straight in the builder. */
  try {
    const openId = sessionStorage.getItem('lumza_open_draft');
    if (openId) {
      sessionStorage.removeItem('lumza_open_draft');
      openBuilder(Number(openId));
    }
  } catch (e) { /* ignore */ }
}

/* --------------------------- eBay Research Pro --------------------------- */
/* ZIK-style research + AutoDS-style selling tools for the connected
 * client store. Every number shown comes from the API (real eBay data
 * or a stored snapshot of it); sold figures carry their source label.
 * The repricer runs ONLY when the button below is pressed — there is
 * no background repricing job. */
async function ebayProPage() {
  view.innerHTML = `<div class="wrap"><h1>eBay Research Pro</h1>
    <p class="muted">Research like ZIK Analytics and run the connected client store like AutoDS — inside Lumza. <a href="#/app/ebay">← eBay Listings &amp; drafts</a></p>
    <div id="proDash"><p class="muted">Loading store dashboard…</p></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">Keyword research</h3>
      <form id="proKw" class="filters"><div class="f grow"><label>Keyword</label><input name="q" required placeholder="e.g. LED headlight bulbs 9005"></div>
      <div class="f"><label>&nbsp;</label><button class="btn" type="submit">Research</button></div></form>
      <div id="proKwOut"></div><div id="proTrend"></div></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">Competitor research</h3>
      <form id="proComp" class="filters"><div class="f grow"><label>eBay seller username</label><input name="username" placeholder="e.g. a competing store's username"></div>
      <div class="f grow"><label>…or keyword (top sellers)</label><input name="keyword" placeholder="e.g. brake pads"></div>
      <div class="f"><label>&nbsp;</label><button class="btn" type="submit">Research competitor</button></div></form>
      <p class="small muted">Seller listings are public eBay Browse data — researching a competitor does not need their permission or the client store's connection.</p>
      <div id="proCompOut"></div></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">Category explorer</h3>
      <p><button class="btn small" id="proCatLoad" type="button">Load eBay categories</button></p>
      <div id="proCatOut"></div><div id="proCatRes"></div></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">Title / SEO analyzer</h3>
      <form id="proTitle" class="filters"><div class="f grow"><label>Listing title</label><input name="title" required placeholder="Paste a title to score"></div>
      <div class="f grow"><label>Target keyword (optional)</label><input name="keyword" placeholder="e.g. LED headlight bulbs"></div>
      <div class="f"><label>&nbsp;</label><button class="btn" type="submit">Analyze title</button></div></form>
      <div id="proTitleOut"></div><div id="proTitleHist"></div></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">Bulk tools</h3>
      <p class="small muted">CSV import: columns <span class="mono">title, price, quantity, image_url, category_id, category_name, condition, description, specifics</span> (specifics = a JSON object). Any extra column becomes an item specific. Bad rows are reported, never silently dropped.</p>
      <p><input type="file" id="proCsv" accept=".csv,text/csv"> <button class="btn small" id="proCsvBtn" type="button">Import CSV as drafts</button></p>
      <div id="proCsvOut"></div>
      <div id="proBulkList" style="margin-top:14px"><p class="muted">Loading drafts…</p></div>
      <div id="proBulkOut"></div></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">Store listings (synced)</h3>
      <div id="proStore"><p class="muted">Loading…</p></div></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">Orders (last 30 days)</h3>
      <div id="proOrders"><p class="muted">Loading…</p></div></div>
    <div class="card" style="margin-top:16px"><h3 style="margin-top:0">Repricing</h3>
      <p class="small muted">Rules are checked only when you press <b>Run repricer now</b> — Lumza does <b>not</b> reprice in the background (the server sleeps when idle, so a background repricer would be a promise we cannot keep). A run compares each live listing against competing active listings, respects the floor price, and logs every decision.</p>
      <form id="proRule" class="filters">
        <div class="f"><label>Scope</label><select name="scope"><option value="store">Whole store</option><option value="listing">One listing</option></select></div>
        <div class="f"><label>Listing (for one-listing rules)</label><input name="listingId" type="number" min="1" placeholder="draft ID"></div>
        <div class="f"><label>Floor price ($)</label><input name="floor" type="number" min="0" step="0.01" value="0"></div>
        <div class="f"><label>Undercut by</label><input name="undercutValue" type="number" min="0" step="0.1" value="1"></div>
        <div class="f"><label>Type</label><select name="undercutType"><option value="pct">% below cheapest</option><option value="fixed">$ below cheapest</option></select></div>
        <div class="f"><label>&nbsp;</label><button class="btn small" type="submit">Add rule</button></div></form>
      <div id="proRules"><p class="muted">Loading rules…</p></div>
      <p><button class="btn" id="proRun" type="button">Run repricer now</button></p>
      <div id="proRunOut"></div>
      <h4>Reprice log</h4><div id="proLog"><p class="muted">Loading…</p></div></div>
  </div>`;

  const sellerLink = (u) => u ? `<a href="https://www.ebay.com/sch/i.html?_ssn=${encodeURIComponent(u)}" target="_blank" rel="noopener">${esc(u)}</a>` : '—';
  const soldBadge = (s) => s && s.source
    ? `<span class="badge est">sold source: ${s.source === 'marketplace_insights' ? 'Marketplace Insights' : 'sold-listing pages'}</span>` : '';
  const aggHtml = (a, s, st) => a ? `<div class="stats">
      <span>Active listings: <b>${num(a.activeCount || 0)}</b></span>
      <span>Median active price: <b>${money(a.medianActiveCents)}</b></span>
      <span>Range: <b>${money(a.priceMinCents)} – ${money(a.priceMaxCents)}</b></span>
      ${s && s.medianCents != null ? `<span>Sold median: <b>${money(s.medianCents)}</b> (${num(s.count || 0)} sold)</span>` : ''}
      ${st != null ? `<span>Sell-through (estimate): <b>${st}%</b></span>` : ''}
    </div>${soldBadge(s)}` : '';
  const topSellersHtml = (a) => a && a.topSellers && a.topSellers.length
    ? `<h4>Top sellers</h4><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Seller</th><th class="num">Units sold (on sampled listings)</th><th class="num">Listings sampled</th></tr></thead><tbody>
      ${a.topSellers.map((t) => `<tr><td>${sellerLink(t.username)}</td><td class="num">${t.soldKnown ? num(t.soldTotal) : '—'}</td><td class="num">${num(t.listings)}</td></tr>`).join('')}</tbody></table></div>
      <p class="small muted">Sold counts come from the sold quantities eBay reports on active listings; "—" means eBay did not report a sold quantity for that seller's sampled listings.</p>` : '';

  /* ------------------------------ dashboard ------------------------------ */
  async function loadDash() {
    const box = $('#proDash');
    try {
      const d = await api('/api/ebay/store/dashboard');
      box.innerHTML = `<div class="kpis">
        <div class="kpi"><span>Live store listings</span><b>${num(d.liveListings)}</b></div>
        <div class="kpi"><span>Total listed value</span><b>${money(d.listedValueCents)}</b></div>
        <div class="kpi"><span>Orders (7d / 30d)</span><b>${num(d.orders7d)} / ${num(d.orders30d)}</b></div>
        <div class="kpi"><span>Revenue (30d)</span><b>${money(d.revenue30dCents)}</b></div>
        <div class="kpi"><span>Arbitrage opportunities</span><b>${num(d.arbitrageOpportunities)}</b></div>
        <div class="kpi"><span>Ended (relist queue)</span><b>${num(d.endedListings)}</b></div></div>
        <p class="small muted">${d.lastSync ? `Store last synced ${esc(String(d.lastSync.at || '').slice(0, 16).replace('T', ' '))} (${num(d.lastSync.offers || 0)} offers).` : 'The store has not been synced yet — sync pulls the client store\'s live offers into Lumza.'}
        <button class="btn small" id="proSync" type="button">Sync store now</button></p><div id="proSyncOut"></div>`;
      $('#proSync').addEventListener('click', async () => {
        const out = $('#proSyncOut');
        out.innerHTML = '<p class="muted small">Syncing from eBay…</p>';
        try {
          const r = await api('/api/ebay/store/sync', { method: 'POST', body: '{}' });
          out.innerHTML = `<div class="ok">Synced ${num(r.summary.total)} offers (${num(r.summary.live)} live, ${num(r.summary.ended)} ended).</div>`;
          loadDash(); loadStore();
        } catch (e) { out.innerHTML = ebayErrBox(e); }
      });
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  }

  /* --------------------------- keyword research -------------------------- */
  async function loadTrend(keyword) {
    const box = $('#proTrend');
    try {
      const r = await api(`/api/ebay/research/trend?keyword=${encodeURIComponent(keyword)}`);
      if (!r.snapshots || r.snapshots.length < 2) { box.innerHTML = '<p class="small muted">Trend: each research run saves a snapshot — run this keyword again later and the trend chart appears here.</p>'; return; }
      box.innerHTML = `<h4>Trend — median active price</h4>${lineChartSvg(r.snapshots, (p) => p.medianActiveCents, '#23b7f2', (v) => money(v))}
        <h4>Trend — sell-through estimate (%)</h4>${lineChartSvg(r.snapshots, (p) => p.sellThroughPct, '#f5a623', (v) => v + '%')}`;
    } catch (e) { box.innerHTML = ''; }
  }
  $('#proKw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const q = e.target.q.value.trim();
    const box = $('#proKwOut');
    if (!q) return;
    box.innerHTML = '<p class="muted">Researching eBay…</p>';
    try {
      const r = await api(`/api/ebay/research/search?q=${encodeURIComponent(q)}&limit=50`);
      box.innerHTML = (r.browseError ? `<div class="err">${esc(r.browseError)}</div>` : '')
        + aggHtml(r.aggregates, r.sold, r.sellThroughPct) + topSellersHtml(r.aggregates)
        + `<p class="small muted">This run was saved as a research snapshot for the trend view.</p>`;
      loadTrend(q);
    } catch (err) { box.innerHTML = ebayErrBox(err); }
  });

  /* ------------------------- competitor research ------------------------- */
  $('#proComp').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const username = f.username.value.trim();
    const keyword = f.keyword.value.trim();
    const box = $('#proCompOut');
    if (!username && !keyword) { box.innerHTML = '<div class="err">Enter a seller username or a keyword.</div>'; return; }
    box.innerHTML = '<p class="muted">Researching…</p>';
    try {
      const qs = username ? `username=${encodeURIComponent(username)}` : `keyword=${encodeURIComponent(keyword)}`;
      const r = await api(`/api/ebay/research/seller?${qs}`);
      box.innerHTML = (username ? `<h4>Seller: ${sellerLink(username)}</h4>` : '') + aggHtml(r.aggregates, null, null) + topSellersHtml(r.aggregates)
        + (r.items && r.items.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Listing</th><th>Seller</th><th class="num">Price</th><th class="num">Sold</th></tr></thead><tbody>
          ${r.items.slice(0, 30).map((it) => `<tr><td><b>${esc(it.title)}</b></td><td>${sellerLink(it.seller)}</td><td class="num">${money(it.priceCents)}</td><td class="num">${it.soldQuantity != null ? num(it.soldQuantity) : '—'}</td></tr>`).join('')}</tbody></table></div>` : '<p>No listings found.</p>');
    } catch (err) { box.innerHTML = ebayErrBox(err); }
  });

  /* --------------------------- category explorer ------------------------- */
  $('#proCatLoad').addEventListener('click', async () => {
    const box = $('#proCatOut');
    box.innerHTML = '<p class="muted">Loading the eBay category tree…</p>';
    try {
      const r = await api('/api/ebay/research/category-tree');
      const renderNodes = (nodes, depth) => nodes.map((n) => `<div style="margin:4px 0 4px ${depth * 18}px">
        <button class="btn small ghost" data-cat="${esc(n.categoryId || '')}" data-name="${esc(n.name)}" type="button">${esc(n.name)}</button>
        ${n.children && n.children.length ? renderNodes(n.children, depth + 1) : ''}</div>`).join('');
      box.innerHTML = `<p class="small muted">Click a category to research it (aggregates are cached for 10 minutes).</p>` + renderNodes(r.tree || [], 0);
      box.querySelectorAll('[data-cat]').forEach((btn) => btn.addEventListener('click', async () => {
        const res = $('#proCatRes');
        res.innerHTML = '<p class="muted">Researching category…</p>';
        try {
          const cr = await api(`/api/ebay/research/category?categoryId=${encodeURIComponent(btn.getAttribute('data-cat'))}&name=${encodeURIComponent(btn.getAttribute('data-name'))}`);
          res.innerHTML = `<h4>${esc(cr.name)}${cr.cached ? ' <span class="badge">cached</span>' : ''}</h4>` + aggHtml(cr.aggregates, cr.sold, cr.sellThroughPct) + topSellersHtml(cr.aggregates);
        } catch (err) { res.innerHTML = ebayErrBox(err); }
      }));
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  });

  /* ----------------------------- title analyzer -------------------------- */
  async function loadTitleHist() {
    const box = $('#proTitleHist');
    try {
      const r = await api('/api/ebay/research/analyses?limit=10');
      if (!r.items || !r.items.length) { box.innerHTML = ''; return; }
      box.innerHTML = `<h4>Recent analyses</h4><div class="tbl-wrap"><table class="tbl"><thead><tr><th>Title</th><th class="num">Score</th><th>When</th></tr></thead><tbody>
        ${r.items.map((a) => `<tr><td>${esc(a.title)}</td><td class="num"><b>${a.score}/100</b></td><td>${esc(String(a.createdAt || '').slice(0, 16).replace('T', ' '))}</td></tr>`).join('')}</tbody></table></div>`;
    } catch (e) { box.innerHTML = ''; }
  }
  $('#proTitle').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const box = $('#proTitleOut');
    box.innerHTML = '<p class="muted">Scoring…</p>';
    try {
      const r = await api('/api/ebay/research/analyze-title', { method: 'POST', body: JSON.stringify({ title: f.title.value.trim(), keyword: f.keyword.value.trim() }) });
      const a = r.analysis;
      box.innerHTML = `<p>Score: <b>${a.score}/100</b> · ${a.length}/140 characters</p>
        <div class="tbl-wrap"><table class="tbl"><thead><tr><th>Check</th><th class="num">Score</th><th>Note</th></tr></thead><tbody>
        ${a.breakdown.map((b) => `<tr><td>${esc(b.label)}</td><td class="num">${b.score}/${b.max}</td><td class="small">${esc(b.note || '')}</td></tr>`).join('')}</tbody></table></div>
        ${a.issues && a.issues.length ? `<ul>${a.issues.map((i) => `<li class="small">${esc(i)}</li>`).join('')}</ul>` : '<p class="small">No issues found.</p>'}
        ${a.suggestion ? `<p class="small">Suggested title: <b>${esc(a.suggestion)}</b></p>` : ''}`;
      loadTitleHist();
    } catch (err) { box.innerHTML = ebayErrBox(err); }
  });
  loadTitleHist();

  /* -------------------------------- bulk tools --------------------------- */
  $('#proCsvBtn').addEventListener('click', async () => {
    const file = $('#proCsv').files[0];
    const box = $('#proCsvOut');
    if (!file) { box.innerHTML = '<div class="err">Choose a CSV file first.</div>'; return; }
    box.innerHTML = '<p class="muted">Importing…</p>';
    try {
      const text = await file.text();
      const r = await api('/api/ebay/listings/import-csv', { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: text });
      box.innerHTML = `<div class="ok">Imported ${num(r.created)} drafts.</div>`
        + (r.errors && r.errors.length ? `<div class="err">Rows with problems:<br>${r.errors.map((x) => `Row ${x.row}: ${esc(x.message)}`).join('<br>')}</div>` : '');
      loadBulkList();
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  });
  async function loadBulkList() {
    const box = $('#proBulkList');
    try {
      const r = await api('/api/ebay/listings');
      const items = r.items || [];
      if (!items.length) { box.innerHTML = '<p class="muted">No drafts yet — import a CSV or create drafts from research.</p>'; return; }
      box.innerHTML = `<div class="tbl-wrap"><table class="tbl"><thead><tr><th></th><th>Draft</th><th class="num">Price</th><th class="num">Qty</th><th>Status</th></tr></thead><tbody>
        ${items.map((it) => `<tr><td><input type="checkbox" class="proBulkSel" value="${it.id}"></td><td><b>${esc(it.title || '(untitled)')}</b> <span class="small muted">#${it.id}</span></td><td class="num">${money(it.priceCents)}</td><td class="num">${num(it.quantity)}</td><td>${esc(it.status)}</td></tr>`).join('')}</tbody></table></div>
        <form id="proBulkAct" class="filters">
          <div class="f"><label>Bulk action</label><select name="action"><option value="price-adjust">Adjust price</option><option value="set-quantity">Set quantity</option><option value="delete">Delete drafts</option></select></div>
          <div class="f"><label>Mode (price)</label><select name="mode"><option value="pct">% change</option><option value="fixed">cents change</option></select></div>
          <div class="f"><label>Amount (% or cents)</label><input name="amount" type="number" step="any" value="0"></div>
          <div class="f"><label>Quantity</label><input name="quantity" type="number" min="0" value="1"></div>
          <div class="f"><label>&nbsp;</label><button class="btn small" type="submit">Apply to selected</button></div>
          <div class="f"><label>&nbsp;</label><button class="btn small" id="proBulkPub" type="button">Bulk publish…</button></div></form>
        <div id="proBulkPubOut"></div>`;
      const selectedIds = () => [...box.querySelectorAll('.proBulkSel:checked')].map((c) => Number(c.value));
      $('#proBulkAct').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const f = ev.target;
        const ids = selectedIds();
        const out = $('#proBulkOut');
        if (!ids.length) { out.innerHTML = '<div class="err">Select at least one draft.</div>'; return; }
        if (f.action.value === 'delete' && !confirm(`Delete ${ids.length} selected draft(s)? Live listings are never deleted here.`)) return;
        try {
          const rr = await api('/api/ebay/listings/bulk', { method: 'POST', body: JSON.stringify({ ids, action: f.action.value, mode: f.mode.value, amount: Number(f.amount.value), quantity: Number(f.quantity.value) }) });
          const bad = rr.results.filter((x) => !x.ok);
          out.innerHTML = `<div class="ok">Applied to ${rr.results.length - bad.length} of ${rr.results.length} listings.</div>`
            + (bad.length ? `<div class="err">${bad.map((x) => `#${x.id}: ${esc(x.error)}`).join('<br>')}</div>` : '');
          loadBulkList();
        } catch (err) { out.innerHTML = ebayErrBox(err); }
      });
      $('#proBulkPub').addEventListener('click', async () => {
        const out = $('#proBulkPubOut');
        const ids = selectedIds();
        if (!ids.length) { out.innerHTML = '<div class="err">Select at least one draft.</div>'; return; }
        out.innerHTML = '<p class="muted">Checking every listing against the publish gates…</p>';
        try {
          const pv = await api('/api/ebay/listings/bulk-publish/preview', { method: 'POST', body: JSON.stringify({ ids }) });
          out.innerHTML = `<div class="card"><h4 style="margin-top:0">Batch publish preview — ${num(pv.readyCount)} of ${pv.preview.length} ready</h4>
            ${pv.preview.map((p) => `<p class="small">${p.ready ? '✅' : '⛔'} <b>${esc(p.title || ('#' + p.id))}</b> ${p.ready ? `— will go LIVE at ${money(p.priceCents)}` : `— ${p.reasons.map(esc).join(' ')}`}</p>`).join('')}
            ${pv.readyCount ? `<p><button class="btn danger" id="proBulkPubGo" type="button">Publish ${num(pv.readyCount)} listing(s) LIVE on the client's store</button></p>` : '<p class="small muted">Nothing is ready to publish — fix the reasons above first.</p>'}</div>`;
          const go = $('#proBulkPubGo');
          if (go) go.addEventListener('click', async () => {
            go.disabled = true;
            try {
              const readyIds = pv.preview.filter((p) => p.ready).map((p) => p.id);
              const rr = await api('/api/ebay/listings/bulk-publish', { method: 'POST', body: JSON.stringify({ ids: readyIds, confirm: true }) });
              const okN = rr.results.filter((x) => x.ok).length;
              out.innerHTML = `<div class="ok">Published ${okN} of ${rr.results.length} listings.</div>`
                + rr.results.filter((x) => !x.ok).map((x) => `<div class="err">#${x.id}: ${esc(x.error || 'failed')}</div>`).join('');
              loadBulkList();
            } catch (err) { out.innerHTML = ebayErrBox(err); }
          });
        } catch (err) { out.innerHTML = ebayErrBox(err); }
      });
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  }
  loadBulkList();

  /* ------------------------------ store listings ------------------------- */
  async function loadStore() {
    const box = $('#proStore');
    try {
      const r = await api('/api/ebay/store/listings');
      if (!r.items || !r.items.length) { box.innerHTML = '<p class="muted">No synced offers yet — use "Sync store now" on the dashboard above (the client store must be connected).</p>'; return; }
      box.innerHTML = `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Listing</th><th class="num">Price</th><th class="num">Qty</th><th>Status</th><th></th></tr></thead><tbody>
        ${r.items.map((o) => `<tr><td>${o.imageUrl ? `<img class="thumb" src="${esc(o.imageUrl)}" alt=""> ` : ''}<b>${esc(o.title || o.sku || '')}</b><br><span class="small muted">${o.listingUrl ? `<a href="${esc(o.listingUrl)}" target="_blank" rel="noopener">view on eBay</a>` : ''}</span>
          ${o.arbitrageFlag ? `<br><span class="badge est">⚠ priced below the arbitrage bar — Lumza's last eBay sold median for "${esc(o.arbitrageMatch ? o.arbitrageMatch.keyword : '')}" was ${money(o.arbitrageMatch ? o.arbitrageMatch.ebayMedianCents : null)} (best-effort match)</span>` : ''}</td>
          <td class="num">${money(o.priceCents)}</td><td class="num">${o.quantity == null ? '—' : num(o.quantity)}</td><td>${esc(o.status || '')}</td>
          <td>${o.status === 'ENDED' ? `<button class="btn small" data-relist="${esc(o.offerId)}" type="button">Relist as draft</button>` : ''}</td></tr>`).join('')}</tbody></table></div>`;
      box.querySelectorAll('[data-relist]').forEach((btn) => btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          const rr = await api('/api/ebay/store/relist', { method: 'POST', body: JSON.stringify({ offerId: btn.getAttribute('data-relist') }) });
          btn.textContent = `Draft #${rr.item.id} created ✓`;
          loadBulkList();
        } catch (e) { btn.textContent = 'Failed — retry'; btn.disabled = false; }
      }));
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  }
  loadStore();

  /* --------------------------------- orders ------------------------------ */
  async function loadOrders() {
    const box = $('#proOrders');
    try {
      const r = await api('/api/ebay/orders?days=30');
      box.innerHTML = (r.note ? `<p class="small muted">${esc(r.note)}</p>` : '')
        + (r.items && r.items.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Order</th><th>Items</th><th>Buyer</th><th class="num">Total</th><th>Fulfilment</th><th>Tracking</th></tr></thead><tbody>
          ${r.items.map((o) => `<tr><td><b>${esc(o.orderId)}</b><br><span class="small muted">${esc(String(o.createdAt || '').slice(0, 10))}</span></td>
            <td class="small">${o.items.map((i) => `${esc(i.title)} ×${i.quantity}`).join('<br>')}</td>
            <td>${esc(o.buyerMasked || '—')}</td><td class="num">${money(o.totalCents)}</td><td>${esc(o.fulfillmentStatus || '—')}</td>
            <td><form class="proTrack" data-order="${esc(o.orderId)}"><input name="carrier" placeholder="Carrier (e.g. USPS)" required size="10"> <input name="trackingNumber" placeholder="Tracking #" required size="12"> <button class="btn small" type="submit">Upload</button></form></td></tr>`).join('')}</tbody></table></div>`
          : '<p class="muted">No orders in the last 30 days.</p>');
      box.querySelectorAll('.proTrack').forEach((f) => f.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const orderId = f.getAttribute('data-order');
        if (!confirm(`Upload this tracking number to eBay order ${orderId}? The buyer will see it.`)) return;
        try {
          await api(`/api/ebay/orders/${encodeURIComponent(orderId)}/tracking`, { method: 'POST', body: JSON.stringify({ carrier: f.carrier.value.trim(), trackingNumber: f.trackingNumber.value.trim(), confirm: true }) });
          f.innerHTML = '<span class="badge up">tracking uploaded ✓</span>';
        } catch (e) { alert(e.message || 'Tracking upload failed.'); }
      }));
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  }
  loadOrders();

  /* -------------------------------- repricing ---------------------------- */
  async function loadRules() {
    const box = $('#proRules');
    try {
      const r = await api('/api/ebay/reprice-rules');
      box.innerHTML = r.items && r.items.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Scope</th><th class="num">Floor</th><th>Undercut</th><th>On</th><th></th></tr></thead><tbody>
        ${r.items.map((x) => `<tr><td>${x.scope === 'listing' ? `Listing #${x.listingId}` : 'Whole store'}</td><td class="num">${money(x.floorCents)}</td>
          <td>${x.undercutType === 'pct' ? `${x.undercutValue}%` : money(x.undercutValue)} below cheapest</td><td>${x.enabled ? '✓' : '—'}</td>
          <td><button class="btn small ghost" data-ruledel="${x.id}" type="button">Delete</button></td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">No repricing rules yet.</p>';
      box.querySelectorAll('[data-ruledel]').forEach((btn) => btn.addEventListener('click', async () => {
        try { await api(`/api/ebay/reprice-rules/${btn.getAttribute('data-ruledel')}`, { method: 'DELETE' }); loadRules(); }
        catch (e) { alert(e.message || 'Delete failed.'); }
      }));
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  }
  async function loadLog() {
    const box = $('#proLog');
    try {
      const r = await api('/api/ebay/reprice-log?limit=30');
      box.innerHTML = r.items && r.items.length ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>When</th><th>Listing</th><th>Action</th><th class="num">Old → New</th><th>Note</th></tr></thead><tbody>
        ${r.items.map((x) => `<tr><td class="small">${esc(String(x.createdAt || '').slice(0, 16).replace('T', ' '))}</td><td>#${x.listingId || '—'} ${esc(x.sku || '')}</td><td>${esc(x.action)}</td>
          <td class="num">${x.oldPriceCents != null ? money(x.oldPriceCents) : '—'}${x.newPriceCents != null ? ` → ${money(x.newPriceCents)}` : ''}</td><td class="small">${esc(x.message || '')}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">No repricer runs yet.</p>';
    } catch (e) { box.innerHTML = ebayErrBox(e); }
  }
  $('#proRule').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try {
      await api('/api/ebay/reprice-rules', { method: 'POST', body: JSON.stringify({
        scope: f.scope.value,
        listingId: f.listingId.value ? Number(f.listingId.value) : null,
        floorCents: Math.round(Number(f.floor.value) * 100),
        undercutType: f.undercutType.value,
        undercutValue: f.undercutType.value === 'fixed' ? Math.round(Number(f.undercutValue.value) * 100) : Number(f.undercutValue.value),
        enabled: true,
      }) });
      loadRules();
    } catch (err) { alert(err.message || 'Rule could not be saved.'); }
  });
  $('#proRun').addEventListener('click', async () => {
    const out = $('#proRunOut');
    out.innerHTML = '<p class="muted">Running the repricer against live eBay data…</p>';
    try {
      const r = await api('/api/ebay/reprice-rules/run', { method: 'POST', body: '{}' });
      const upd = r.results.filter((x) => x.action === 'updated').length;
      out.innerHTML = `<div class="ok">Run complete: ${num(upd)} price update(s), ${num(r.results.length - upd)} skipped/failed — every decision is in the log below.</div>`;
      loadLog(); loadDash();
    } catch (e) { out.innerHTML = ebayErrBox(e); }
  });
  loadDash();
  loadRules();
  loadLog();
}

/* ------------------------------- watchlist -------------------------------- */
function changeBadge(changeCents) {
  if (changeCents == null) return '';
  if (changeCents === 0) return '<span class="badge est">no change</span>';
  return changeCents < 0
    ? `<span class="badge up">▼ ${money(-changeCents)} since saved</span>`
    : `<span class="badge down">▲ ${money(changeCents)} since saved</span>`;
}
async function watchlistPage() {
  view.innerHTML = `<div class="wrap"><h1>Watchlist</h1><div id="wl"><p class="muted">Loading…</p></div></div>`;
  try {
    const r = await api('/api/watchlist');
    $('#wl').innerHTML = `<p class="small muted">${r.count} / ${r.limit} ASINs</p>` + (r.items.length ? `<div class="grid">${r.items.map((w) => `<div class="card">
      ${w.imageUrl ? `<img class="pimg" src="${esc(w.imageUrl)}" alt="">` : ''}
      <h3><a href="#/app/asin/${encodeURIComponent(w.asin)}" style="color:var(--text)">${esc(w.title || w.asin)}</a></h3>
      <p class="small">${esc(w.brand || '')} · ASIN ${esc(w.asin)}</p>
      <p class="price">${money(w.priceLastCents)} ${changeBadge(w.priceChangeCents)}</p>
      <div class="stats"><span>Best rank: <b>${w.rankLast != null ? '#' + num(w.rankLast) : '—'}</b></span>
      <span>Saved at: <b>${money(w.priceSnapshotCents)}</b></span></div>
      <p class="small muted">Last checked: ${esc(w.lastCheckedAt || '—')}</p>
      <p style="margin-top:10px"><button class="btn small" data-refresh="${w.id}">Refresh price</button>
      <button class="btn small ghost" data-del="${w.id}">Remove</button></p></div>`).join('')}</div>`
      : '<p>No ASINs yet — run a research search and tap “Watch”.</p>');
    $('#wl').querySelectorAll('[data-refresh]').forEach((btn) => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await api(`/api/watchlist/${btn.getAttribute('data-refresh')}/refresh`, { method: 'POST', body: '{}' }); watchlistPage(); }
      catch (e) { alert(e.message); btn.disabled = false; }
    }));
    $('#wl').querySelectorAll('[data-del]').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm('Remove this ASIN from your watchlist?')) return;
      try { await api(`/api/watchlist/${btn.getAttribute('data-del')}`, { method: 'DELETE' }); watchlistPage(); }
      catch (e) { alert(e.message); }
    }));
  } catch (e) { $('#wl').innerHTML = errBox(e); }
}

/* ------------------------- tracked ASINs (history) ------------------------ */
async function trackedPage() {
  view.innerHTML = `<div class="wrap"><h1>Tracked ASINs</h1>
    <p class="small muted">Price and rank history is recorded whenever a tracked ASIN is viewed or re-tracked. History starts at the first capture — it is never backfilled.</p>
    <div id="tk"><p class="muted">Loading…</p></div></div>`;
  try {
    const r = await api('/api/tracked');
    $('#tk').innerHTML = r.items.length ? `<div class="grid">${r.items.map((w) => { const l = w.latest || {}; return `<div class="card">
      ${w.imageUrl ? `<img class="pimg" src="${esc(w.imageUrl)}" alt="">` : ''}
      <h3><a href="#/app/asin/${encodeURIComponent(w.asin)}" style="color:var(--text)">${esc(w.title || w.asin)}</a></h3>
      <p class="small">ASIN ${esc(w.asin)}</p>
      <p class="price">${money(l.priceCents)}</p>
      <div class="stats"><span>Buy Box: <b>${money(l.buyboxCents)}</b></span>
      <span>Offers: <b>${l.totalOffers != null ? num(l.totalOffers) : '—'}</b></span>
      <span>Best rank: <b>${l.bestRank != null ? '#' + num(l.bestRank) : '—'}</b></span></div>
      <p class="small muted">History: ${num(w.historyPoints)} snapshot(s)${w.historyFirstCapturedAt ? ` since ${esc(String(w.historyFirstCapturedAt).slice(0, 10))}` : ''} · Last: ${esc(l.capturedAt || '—')}</p>
      <p style="margin-top:10px"><a class="btn small" href="#/app/asin/${encodeURIComponent(w.asin)}">Details &amp; history</a>
      <button class="btn small ghost" data-untrack="${esc(w.asin)}">Stop tracking</button></p></div>`; }).join('')}</div>`
      : '<p>No ASINs tracked yet — open any ASIN and tap “Track price &amp; rank”.</p>';
    $('#tk').querySelectorAll('[data-untrack]').forEach((btn) => btn.addEventListener('click', async () => {
      if (!confirm('Stop tracking this ASIN? Its recorded history is kept.')) return;
      try { await api(`/api/tracked/${encodeURIComponent(btn.getAttribute('data-untrack'))}`, { method: 'DELETE' }); trackedPage(); }
      catch (e) { alert(e.message); }
    }));
  } catch (e) { $('#tk').innerHTML = errBox(e); }
}

/* --------------------------- reports & export ----------------------------- */
/* CSV downloads of data Lumza actually holds (lib/reports.js on the
 * server): live search results, tracked-ASIN snapshot history and the
 * accumulated Finder database. Every file carries a Source column;
 * blank money cells mean "never returned", never zero. */
async function reportsPage() {
  view.innerHTML = `<div class="wrap"><h1>Reports &amp; Export</h1>
    <p class="small muted">Download CSV files of the data Lumza has really collected. Exports contain stored or freshly fetched values only — nothing is estimated or backfilled, and every file carries a <b>Source</b> column (live / snapshot / the provider the stored row came from).</p>
    <div class="card"><h3>🔎 Product search results — live</h3>
      <p class="small muted">Runs one live Amazon keyword search and downloads the results as CSV. Counts as one live call, like a normal research search.</p>
      <form id="expSearch" class="formrow">
        <label>Keyword<input name="keyword" required placeholder="kitchen utensils" maxlength="120"></label>
        <label>&nbsp;<button class="btn small" type="submit">Download CSV</button></label>
      </form>
      <div id="expSearchOut"></div></div>
    <div class="card" style="margin-top:16px"><h3>📈 Tracked ASINs &amp; price history</h3>
      <p class="small muted">One row per recorded snapshot for every ASIN you track — price, Buy Box, lowest offer, offer count and sales rank at capture time. History starts at the first capture and is never backfilled.</p>
      <p style="margin-top:10px"><button class="btn small" id="expTracked">Download tracked history CSV</button></p>
      <div id="expTrackedOut"></div></div>
    <div class="card" style="margin-top:16px"><h3>🧭 Product Finder database</h3>
      <p class="small muted">Export the accumulated product database — the same rows the Finder browses. Leave the filters blank to export everything (up to 5,000 rows per file).</p>
      <form id="expFinder" class="formrow">
        <label>Search<input name="q" placeholder="Title, brand, category or ASIN"></label>
        <label>Brand<input name="brand" placeholder="Exact brand"></label>
        <label>Category<input name="category" placeholder="Exact category"></label>
        <label>&nbsp;<button class="btn small" type="submit">Download CSV</button></label>
      </form>
      <div id="expFinderOut"></div></div>
  </div>`;
  $('#expSearch').addEventListener('submit', async (e) => {
    e.preventDefault();
    const kw = e.target.keyword.value.trim();
    const out = $('#expSearchOut');
    if (!kw) return;
    out.innerHTML = '<p class="muted small">Searching Amazon live…</p>';
    try {
      await downloadCsv('/api/export/search.csv', { method: 'POST', body: JSON.stringify({ keyword: kw }) }, 'lumza-search.csv');
      out.innerHTML = '<div class="ok">CSV downloaded — the results were also added to the product database.</div>';
    } catch (err) { out.innerHTML = errBox(err); }
  });
  $('#expTracked').addEventListener('click', async (e) => {
    const out = $('#expTrackedOut');
    e.target.disabled = true;
    try {
      await downloadCsv('/api/export/tracked.csv', null, 'lumza-tracked-history.csv');
      out.innerHTML = '<div class="ok">CSV downloaded.</div>';
    } catch (err) { out.innerHTML = errBox(err); }
    e.target.disabled = false;
  });
  $('#expFinder').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const out = $('#expFinderOut');
    const params = new URLSearchParams();
    if (f.q.value.trim()) params.set('q', f.q.value.trim());
    if (f.brand.value.trim()) params.set('brand', f.brand.value.trim());
    if (f.category.value.trim()) params.set('category', f.category.value.trim());
    try {
      await downloadCsv(`/api/export/finder.csv${params.toString() ? `?${params.toString()}` : ''}`, null, 'lumza-finder.csv');
      out.innerHTML = '<div class="ok">CSV downloaded.</div>';
    } catch (err) { out.innerHTML = errBox(err); }
  });
}

/* --------------------------- billing & settings ---------------------------- */
async function billingPage() {
  view.innerHTML = `<div class="wrap"><h1>Billing</h1><div id="bl"><p class="muted">Loading…</p></div></div>`;
  try {
    const o = await api('/api/overview');
    $('#bl').innerHTML = `<div class="card"><h3>Current plan: ${esc(o.plan.name)}</h3>
      <p>Live Amazon calls this month: <b>${o.calls.used}/${o.calls.cap}</b> · Watchlist: <b>${o.watchlist.count}/${o.watchlist.limit}</b></p>
      ${o.planInfo && o.planInfo.compActive ? `<p class="small" style="margin-top:8px"><b>${esc(o.plan.name)} — complimentary (free)${o.planInfo.compUntil ? ` until ${esc(String(o.planInfo.compUntil).slice(0, 10))}` : ''}</b>, granted by our team. Your underlying plan is ${esc(planNameOf(o.planInfo.basePlan))}.</p>` : ''}
      ${o.planInfo && o.planInfo.discountPct > 0 ? `<p class="small" style="margin-top:8px">Your price: <b>${money(o.planInfo.basePriceCents)} → ${money(o.planInfo.priceCents)}/mo</b> with your ${num(o.planInfo.discountPct)}% discount.</p>` : ''}
      ${o.user.planRequested ? `<p class="small" style="margin-top:8px">You have a pending request for the <b>${esc(o.user.planRequested)}</b> plan — it will be activated once payment is arranged.</p>` : ''}
      ${o.user.planRequested && o.user.planDiscountCents > 0 ? `<p class="small" style="margin-top:8px">Discount code applied to this request: <b>−${money(o.user.planDiscountCents)}</b> — the amount to arrange is <b>${money(o.user.planRequestPriceCents)}</b>.</p>` : ''}
      </div>
      <div class="card" style="margin-top:16px"><h3>Have a discount code?</h3>
      <form id="redeemForm" class="rowflex"><input name="code" placeholder="Enter code" style="flex:1;text-transform:uppercase" autocomplete="off" maxlength="32"><button class="btn small" type="submit">Apply code</button></form>
      <div id="redeemOut"></div></div>
      <h2 style="margin-top:24px">Upgrade</h2>
      <div class="grid">${Object.entries(PLANS).filter(([k]) => k !== 'free').map(([k, p]) => `<div class="card"><h3>${esc(p.name)}</h3>
        <p class="price">${money(p.priceCents)}<span class="small muted">/mo</span></p>
        <p>${num(p.liveCallsPerMonth)} live calls / month · Watchlist ${num(p.watchlistLimit)}</p>
        <p style="margin-top:10px"><button class="btn small" data-req="${k}">Request ${esc(p.name)}</button></p></div>`).join('')}</div>
      <p class="small muted" style="margin-top:12px">Plan requests are activated manually — no card is charged on this site.</p>`;
    $('#bl').querySelectorAll('[data-req]').forEach((btn) => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try { await api('/api/billing/request-plan', { method: 'POST', body: JSON.stringify({ plan: btn.getAttribute('data-req') }) }); alert('Request sent — your plan will be activated once payment is arranged.'); billingPage(); }
      catch (e) { alert(e.message); btn.disabled = false; }
    }));
    const rf = $('#redeemForm');
    if (rf) rf.addEventListener('submit', async (e) => {
      e.preventDefault();
      const out = $('#redeemOut');
      try {
        const r = await api('/api/billing/redeem', { method: 'POST', body: JSON.stringify({ code: rf.code.value }) });
        out.innerHTML = `<div class="ok">Code applied — ${esc(grantedText(r.granted))}. Refreshing…</div>`;
        setTimeout(() => billingPage(), 900);
      } catch (err) { out.innerHTML = errBox(err); }
    });
  } catch (e) { $('#bl').innerHTML = errBox(e); }
}
function settingsPage() {
  view.innerHTML = `<div class="wrap"><h1>Settings</h1>
    <form class="form" id="pw" style="margin:0"><h3 style="margin-top:0">Change password</h3><div id="perr"></div>
      <label>Current password</label><input name="cur" type="password" required>
      <label>New password (8+ characters)</label><input name="next" type="password" required>
      <p style="margin-top:14px"><button class="btn" type="submit">Update password</button></p></form></div>`;
  $('#pw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try { await api('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ currentPassword: f.cur.value, newPassword: f.next.value }) }); $('#perr').innerHTML = '<div class="ok">Password updated.</div>'; f.reset(); }
    catch (err) { $('#perr').innerHTML = errBox(err); }
  });
}

/* ---------------------------------- admin ---------------------------------- */
async function adminGate() {
  let status;
  try { status = await api('/api/admin/status'); } catch (e) { view.innerHTML = `<div class="wrap">${errBox(e)}</div>`; return; }
  if (!status.setupRequired) {
    try { const m = await api('/api/admin/me'); adminMe = m.email; location.hash = '#/admin/stats'; route(); return; } catch (e) { /* not logged in */ }
  }
  const isSetup = status.setupRequired;
  const f = authForm(isSetup ? 'Create the admin account' : 'Admin login',
    `${isSetup ? '' : ''}<label>Email</label><input name="email" type="email" required>
     <label>Password${isSetup ? ' (10+ characters)' : ''}</label><input name="password" type="password" required>`,
    isSetup ? 'Create admin' : 'Log in',
    isSetup ? '' : `<p class="small muted" style="margin-top:14px"><a href="#/admin-forgot">Forgot password?</a></p>`);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      if (isSetup) { await api('/api/admin/setup', { method: 'POST', body: JSON.stringify({ email: f.email.value, password: f.password.value }) }); adminMe = f.email.value; }
      else { const r = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ email: f.email.value, password: f.password.value }) }); adminMe = r.email; }
      location.hash = '#/admin/stats'; route();
    } catch (err) { $('#aerr').innerHTML = errBox(err); }
  });
}
function adminTabs(active) {
  const t = (h, label) => `<a href="#/admin/${h}" class="${active === h ? 'on' : ''}">${label}</a>`;
  return `<div class="tabs">${t('stats', 'Stats')}${t('customers', 'Customers')}${t('plans', 'Plans')}${t('discounts', 'Discounts')}${t('site', 'Site')}${t('providers', 'Providers')}${t('arbitrage', 'Arbitrage')}${t('ebay', 'eBay')}${t('database', 'Database')}${t('settings', 'Settings')}</div>
  <p class="small muted">Admin: ${esc(adminMe || '')} · <a href="#" id="adminOut">Log out</a></p>`;
}
function wireAdminOut() {
  const el = $('#adminOut');
  if (el) el.addEventListener('click', async (e) => { e.preventDefault(); await api('/api/admin/logout', { method: 'POST' }); adminMe = null; location.hash = '#/'; route(); });
}
async function adminStatsPage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('stats')}<div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  try {
    const s = await api('/api/admin/stats');
    $('#ac').innerHTML = `<div class="kpis">
      <div class="kpi"><span>Customers</span><b>${num(s.users)}</b></div>
      <div class="kpi"><span>Paid</span><b>${num(s.paidUsers)}</b></div>
      <div class="kpi"><span>Live calls (month)</span><b>${num(s.liveCallsThisMonth)}</b></div>
      <div class="kpi"><span>Watchlist items</span><b>${num(s.watchlistItems)}</b></div>
      <div class="kpi"><span>Arbitrage watch</span><b>${num(s.arbitrageWatchItems || 0)}</b></div>
      <div class="kpi"><span>eBay drafts</span><b>${num(s.ebayDrafts || 0)}</b></div>
      <div class="kpi"><span>eBay live listings</span><b>${num(s.ebayLiveListings || 0)}</b></div>
      <div class="kpi"><span>eBay store</span><b>${s.ebayConnected ? 'connected' : '—'}</b></div>
      <div class="kpi"><span>Pending plan requests</span><b>${num(s.pendingPlanRequests)}</b></div></div>
      <div class="card"><h3>Data providers</h3>${s.providers.map((p) => `<p>${esc(p.name)}: <b>${p.configured ? 'connected' : 'not connected'}</b></p>`).join('')}
      <p style="margin-top:10px"><a class="btn small" href="#/admin/providers">Manage providers</a></p></div>`;
  } catch (e) { $('#ac').innerHTML = errBox(e); }
}
function planNameOf(k) { return (PLANS[k] && PLANS[k].name) || k || '—'; }
function planBadges(c) {
  let h = '';
  if (c.compActive) h += ` <span class="badge up">${c.compUntil ? `FREE until ${esc(String(c.compUntil).slice(0, 10))}` : 'FREE — complimentary'}</span>`;
  if (c.discountPct > 0) h += ` <span class="badge">${num(c.discountPct)}% off</span>`;
  return h;
}
async function adminCustomersPage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('customers')}
    <form id="cq" class="rowflex" style="margin-bottom:12px"><input name="q" placeholder="Search email or name…" style="flex:1"><button class="btn small" type="submit">Search</button></form>
    <div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  const load = async (q) => {
    try {
      const r = await api(`/api/admin/customers?limit=200${q ? `&q=${encodeURIComponent(q)}` : ''}`);
      $('#ac').innerHTML = r.customers.length ? `<table class="tbl"><tr><th>Customer</th><th>Plan</th><th>Status</th><th class="num">Calls/mo</th><th>Requested</th><th></th></tr>
        ${r.customers.map((c) => `<tr><td>${esc(c.email)}<br><span class="small muted">${esc(c.name || '')}</span></td>
          <td>${esc(planNameOf(c.plan))}${c.effectivePlan && c.effectivePlan !== c.plan ? ` → <b>${esc(planNameOf(c.effectivePlan))}</b>` : ''} (${esc(c.planStatus)})${planBadges(c)}</td><td>${esc(c.status)}</td><td class="num">${num(c.callsThisMonth)}</td>
          <td>${c.planRequested ? esc(c.planRequested) : '—'}</td>
          <td><button class="btn small ghost" data-manage="${c.id}">Manage</button></td></tr>`).join('')}</table><div id="manageBox"></div>`
        : '<p>No customers found.</p>';
      $('#ac').querySelectorAll('[data-manage]').forEach((btn) => btn.addEventListener('click', () => manageCustomer(Number(btn.getAttribute('data-manage')))));
    } catch (e) { $('#ac').innerHTML = errBox(e); }
  };
  $('#cq').addEventListener('submit', (e) => { e.preventDefault(); load(e.target.q.value.trim()); });
  load('');
}
async function manageCustomer(id) {
  const box = $('#manageBox');
  try {
    const r = await api(`/api/admin/customers/${id}`);
    const c = r.customer;
    box.innerHTML = `<div class="card" style="margin-top:14px"><h3>${esc(c.email)}</h3>
      <div class="formrow">
        <label>Plan<select id="mPlan">${Object.entries(PLANS).map(([k, p]) => `<option value="${k}" ${k === c.plan ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        <label>Duration days (blank = none)<input id="mDays" type="number" min="0"></label>
        <label>&nbsp;<button class="btn small" id="mApply">Apply plan</button></label>
        <label>&nbsp;<button class="btn small ghost" id="mStatus">${c.status === 'suspended' ? 'Reactivate' : 'Suspend'}</button></label>
      </div>
      <div class="formrow">
        <label>Complimentary plan<select id="mCompPlan">${Object.entries(PLANS).map(([k, p]) => `<option value="${k}" ${k === (c.compPlan || 'pro') ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        <label>Days<input id="mCompDays" type="number" min="1" max="3650" value="30"></label>
        <label>&nbsp;<button class="btn small" id="mCompGrant">Grant free</button></label>
        ${c.compPlan ? '<label>&nbsp;<button class="btn small ghost" id="mCompRevoke">Revoke comp</button></label>' : ''}
      </div>
      <p class="small muted">${c.compActive
        ? `Complimentary ${esc(planNameOf(c.compPlan))} is ACTIVE${c.compUntil ? ` until ${esc(String(c.compUntil).slice(0, 10))}` : ' (no end date)'} — the customer effectively has this plan.`
        : (c.compPlan ? `A complimentary ${esc(planNameOf(c.compPlan))} grant is on record but has expired — the customer is on their base plan.` : 'No complimentary plan granted.')}</p>
      <div class="formrow">
        <label>Discount % (0–90, 0 clears)<input id="mDisc" type="number" min="0" max="90" value="${num(c.discountPct || 0)}"></label>
        <label>&nbsp;<button class="btn small" id="mDiscSet">Set discount</button></label>
      </div>
      <label>Admin note</label><input id="mNote" value="${esc(c.adminNote || '')}">
      <p style="margin-top:10px"><button class="btn small ghost" id="mNoteBtn">Save note</button>
      <button class="btn small danger" id="mDel">Delete customer</button></p><div id="mOut"></div></div>`;
    $('#mApply').addEventListener('click', async () => {
      try { await api(`/api/admin/customers/${id}/plan`, { method: 'POST', body: JSON.stringify({ plan: $('#mPlan').value, durationDays: $('#mDays').value ? Number($('#mDays').value) : null }) }); $('#mOut').innerHTML = '<div class="ok">Plan updated.</div>'; }
      catch (e) { $('#mOut').innerHTML = errBox(e); }
    });
    const refreshWith = async (msg) => { await manageCustomer(id); const out = $('#mOut'); if (out) out.innerHTML = `<div class="ok">${msg}</div>`; };
    $('#mCompGrant').addEventListener('click', async () => {
      try {
        await api(`/api/admin/customers/${id}/comp`, { method: 'POST', body: JSON.stringify({ plan: $('#mCompPlan').value, days: Number($('#mCompDays').value) }) });
        await refreshWith('Complimentary plan granted.');
      } catch (e) { $('#mOut').innerHTML = errBox(e); }
    });
    const revokeBtn = $('#mCompRevoke');
    if (revokeBtn) revokeBtn.addEventListener('click', async () => {
      try {
        await api(`/api/admin/customers/${id}/comp/revoke`, { method: 'POST', body: '{}' });
        await refreshWith('Complimentary plan revoked.');
      } catch (e) { $('#mOut').innerHTML = errBox(e); }
    });
    $('#mDiscSet').addEventListener('click', async () => {
      try {
        await api(`/api/admin/customers/${id}/discount`, { method: 'POST', body: JSON.stringify({ pct: Number($('#mDisc').value) }) });
        await refreshWith('Discount updated.');
      } catch (e) { $('#mOut').innerHTML = errBox(e); }
    });
    $('#mStatus').addEventListener('click', async () => {
      try { await api(`/api/admin/customers/${id}/status`, { method: 'POST', body: JSON.stringify({ status: c.status === 'suspended' ? 'active' : 'suspended' }) }); manageCustomer(id); }
      catch (e) { $('#mOut').innerHTML = errBox(e); }
    });
    $('#mNoteBtn').addEventListener('click', async () => {
      try { await api(`/api/admin/customers/${id}/note`, { method: 'POST', body: JSON.stringify({ note: $('#mNote').value }) }); $('#mOut').innerHTML = '<div class="ok">Note saved.</div>'; }
      catch (e) { $('#mOut').innerHTML = errBox(e); }
    });
    $('#mDel').addEventListener('click', async () => {
      if (!confirm(`Delete customer ${c.email}? This cannot be undone.`)) return;
      try { await api(`/api/admin/customers/${id}`, { method: 'DELETE' }); box.innerHTML = '<div class="ok">Customer deleted.</div>'; }
      catch (e) { $('#mOut').innerHTML = errBox(e); }
    });
  } catch (e) { box.innerHTML = errBox(e); }
}
async function adminPlansPage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('plans')}<div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  try {
    const r = await api('/api/admin/plans');
    $('#ac').innerHTML = `<form id="pf">${Object.entries(r.plans).map(([k, p]) => `<div class="card" style="margin-bottom:12px"><h3>${esc(k)}</h3>
      <div class="formrow">
        <label>Name<input name="${k}_name" value="${esc(p.name)}"></label>
        <label>Price (cents)<input name="${k}_priceCents" type="number" value="${p.priceCents}"></label>
        <label>Live calls / month<input name="${k}_liveCallsPerMonth" type="number" value="${p.liveCallsPerMonth}"></label>
        <label>Watchlist limit<input name="${k}_watchlistLimit" type="number" value="${p.watchlistLimit}"></label>
      </div></div>`).join('')}
      <button class="btn" type="submit">Save plans</button><div id="pOut"></div></form>`;
    $('#pf').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const plans = {};
      for (const k of Object.keys(r.plans)) {
        plans[k] = { name: f[`${k}_name`].value, priceCents: Number(f[`${k}_priceCents`].value), liveCallsPerMonth: Number(f[`${k}_liveCallsPerMonth`].value), watchlistLimit: Number(f[`${k}_watchlistLimit`].value) };
      }
      try { const out = await api('/api/admin/plans', { method: 'PUT', body: JSON.stringify({ plans }) }); PLANS = out.plans; $('#pOut').innerHTML = '<div class="ok">Plans saved.</div>'; }
      catch (err) { $('#pOut').innerHTML = errBox(err); }
    });
  } catch (e) { $('#ac').innerHTML = errBox(e); }
}
function codeValueText(c) {
  if (c.type === 'percent') return `${num(c.value)}% off`;
  if (c.type === 'fixed') return `${money(c.value)} off a plan request`;
  return `${num(c.value)} free days of ${esc(planNameOf(c.planKey))}`;
}
function grantedText(g) {
  if (!g || !g.type) return '';
  if (g.type === 'percent') return `${num(g.pct)}% discount (now ${num(g.discountPctAfter)}% off)`;
  if (g.type === 'fixed') return `${money(g.appliedCents)} off the ${esc(g.pendingPlan || '')} request`;
  if (g.type === 'free_days') return `${num(g.days)} free days of ${esc(planNameOf(g.plan))} (until ${esc(String(g.compUntil || '').slice(0, 10))})`;
  return '';
}
async function adminDiscountsPage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('discounts')}<div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  const load = async () => {
    try {
      const r = await api('/api/admin/discount-codes');
      $('#ac').innerHTML = `<div class="card" style="margin-bottom:14px"><h3 style="margin-top:0">Create a discount code</h3>
        <form id="dcf"><div class="formrow">
          <label>Code (blank = auto-generate)<input name="code" maxlength="32" placeholder="e.g. WELCOME25" style="text-transform:uppercase"></label>
          <label>Type<select name="type" id="dcType">
            <option value="percent">Percent off</option>
            <option value="fixed">Fixed amount off</option>
            <option value="free_days">Free plan days</option>
          </select></label>
          <label>Value (% · cents · days)<input name="value" type="number" min="1" required></label>
          <label id="dcPlanWrap" style="display:none">Plan (free days)<select name="planKey">${Object.entries(PLANS).filter(([k]) => k !== 'free').map(([k, p]) => `<option value="${k}">${esc(p.name)}</option>`).join('')}</select></label>
        </div>
        <div class="formrow">
          <label>Max redemptions (blank = unlimited)<input name="maxRedemptions" type="number" min="1"></label>
          <label>Expires (blank = never)<input name="expiresAt" type="date"></label>
          <label class="checkline"><input type="checkbox" name="perUserOnce" checked style="width:auto"> Once per customer</label>
          <label>&nbsp;<button class="btn small" type="submit">Create code</button></label>
        </div><div id="dcOut"></div></form></div>
        ${r.codes.length ? `<table class="tbl"><tr><th>Code</th><th>Discount</th><th class="num">Redeemed</th><th>Expires</th><th>Status</th><th></th></tr>
          ${r.codes.map((c) => `<tr><td class="mono">${esc(c.code)}</td><td>${codeValueText(c)}${c.perUserOnce ? '' : ' <span class="small muted">(repeatable)</span>'}</td>
            <td class="num">${num(c.redemptionCount)}${c.maxRedemptions != null ? ` / ${num(c.maxRedemptions)}` : ''}</td>
            <td>${c.expiresAt ? esc(String(c.expiresAt).slice(0, 10)) : 'never'}</td>
            <td>${c.active ? '<span class="badge up">active</span>' : '<span class="badge down">inactive</span>'}</td>
            <td><button class="btn small ghost" data-hist="${c.id}">History</button>
            <button class="btn small ghost" data-toggle="${c.id}" data-on="${c.active ? 1 : 0}">${c.active ? 'Deactivate' : 'Activate'}</button>
            <button class="btn small danger" data-delcode="${c.id}" data-text="${esc(c.code)}">Delete</button></td></tr>`).join('')}</table><div id="histBox"></div>`
          : '<p>No discount codes yet. Create the first one above.</p>'}`;
      const typeSel = $('#dcType');
      const planWrap = $('#dcPlanWrap');
      typeSel.addEventListener('change', () => { planWrap.style.display = typeSel.value === 'free_days' ? '' : 'none'; });
      $('#dcf').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        const body = {
          code: f.code.value.trim() || undefined,
          type: f.type.value,
          value: Number(f.value.value),
          planKey: f.type.value === 'free_days' ? f.planKey.value : undefined,
          maxRedemptions: f.maxRedemptions.value ? Number(f.maxRedemptions.value) : undefined,
          expiresAt: f.expiresAt.value ? new Date(`${f.expiresAt.value}T23:59:59`).toISOString() : undefined,
          perUserOnce: f.perUserOnce.checked,
        };
        try {
          const out = await api('/api/admin/discount-codes', { method: 'POST', body: JSON.stringify(body) });
          await load();
          const out2 = $('#dcOut');
          if (out2) out2.innerHTML = `<div class="ok">Code <b class="mono">${esc(out.code.code)}</b> created.</div>`;
        } catch (err) { $('#dcOut').innerHTML = errBox(err); }
      });
      $('#ac').querySelectorAll('[data-toggle]').forEach((btn) => btn.addEventListener('click', async () => {
        try { await api(`/api/admin/discount-codes/${btn.getAttribute('data-toggle')}`, { method: 'PATCH', body: JSON.stringify({ active: btn.getAttribute('data-on') !== '1' }) }); load(); }
        catch (e) { alert(e.message); }
      }));
      $('#ac').querySelectorAll('[data-delcode]').forEach((btn) => btn.addEventListener('click', async () => {
        if (!confirm(`Delete code ${btn.getAttribute('data-text')}? Its redemption history is deleted too.`)) return;
        try { await api(`/api/admin/discount-codes/${btn.getAttribute('data-delcode')}`, { method: 'DELETE' }); load(); }
        catch (e) { alert(e.message); }
      }));
      $('#ac').querySelectorAll('[data-hist]').forEach((btn) => btn.addEventListener('click', async () => {
        const box = $('#histBox');
        box.innerHTML = '<p class="muted small">Loading…</p>';
        try {
          const h = await api(`/api/admin/discount-codes/${btn.getAttribute('data-hist')}/redemptions`);
          box.innerHTML = `<div class="card" style="margin-top:14px"><h3>Redemptions — <span class="mono">${esc(h.code.code)}</span></h3>
            ${h.redemptions.length ? `<table class="tbl"><tr><th>Customer</th><th>Granted</th><th>When</th></tr>
              ${h.redemptions.map((x) => `<tr><td>${esc(x.userEmail)}</td><td>${grantedText(x.granted)}</td><td>${esc(String(x.createdAt || '').slice(0, 16).replace('T', ' '))}</td></tr>`).join('')}</table>`
              : '<p class="small muted">No redemptions yet.</p>'}</div>`;
        } catch (e) { box.innerHTML = errBox(e); }
      }));
    } catch (e) { $('#ac').innerHTML = errBox(e); }
  };
  load();
}
async function adminSitePage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('site')}<div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  try {
    const r = await api('/api/admin/site');
    const s = r.site;
    $('#ac').innerHTML = `<form class="form" id="sf2" style="margin:0;max-width:560px"><h3 style="margin-top:0">Site settings</h3><div id="sOut"></div>
      <label>Brand name</label><input name="brandName" value="${esc(s.brandName)}">
      <label>Support email</label><input name="supportEmail" value="${esc(s.supportEmail)}">
      <label>Announcement (blank = none)</label><input name="announcement" value="${esc(s.announcement)}">
      <label class="checkline"><input type="checkbox" name="registrationOpen" ${s.registrationOpen ? 'checked' : ''} style="width:auto"> Registration open</label>
      <label class="checkline"><input type="checkbox" name="maintenanceMode" ${s.maintenanceMode ? 'checked' : ''} style="width:auto"> Maintenance mode</label>
      <p style="margin-top:14px"><button class="btn" type="submit">Save</button></p></form>`;
    $('#sf2').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        const out = await api('/api/admin/site', { method: 'PUT', body: JSON.stringify({ site: { brandName: f.brandName.value, supportEmail: f.supportEmail.value, announcement: f.announcement.value, registrationOpen: f.registrationOpen.checked, maintenanceMode: f.maintenanceMode.checked } }) });
        SITE = { ...SITE, ...out.site };
        renderChrome();
        $('#sOut').innerHTML = '<div class="ok">Site settings saved.</div>';
      } catch (err) { $('#sOut').innerHTML = errBox(err); }
    });
  } catch (e) { $('#ac').innerHTML = errBox(e); }
}
async function adminProvidersPage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('providers')}<div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  try {
    const r = await api('/api/admin/providers');
    $('#ac').innerHTML = r.providers.map((p) => `<div class="card" style="margin-bottom:14px"><h3>${esc(p.name)} — ${p.configured ? '<span class="badge up">connected</span>' : '<span class="badge down">not connected</span>'}</h3>
      ${p.lastTest ? `<p class="small ${p.lastTest.ok ? '' : 'muted'}" style="margin-bottom:8px">Last test: ${p.lastTest.ok ? '✅ passed' : '❌ failed'} · ${esc(String(p.lastTest.at || '').slice(0, 16).replace('T', ' '))}${p.lastTest.message ? ` — ${esc(p.lastTest.message)}` : ''}</p>` : '<p class="small muted" style="margin-bottom:8px">Last test: not tested yet.</p>'}
      ${Array.isArray(p.guide) && p.guide.length ? `<div class="notice" style="margin:0 0 12px"><b>কীভাবে connect করবেন (step-by-step):</b><ol style="margin:8px 0 0;padding-left:20px">${p.guide.map((g) => `<li style="margin:4px 0">${esc(g)}</li>`).join('')}</ol></div>` : ''}
      <form data-prov="${esc(p.id)}">
      ${p.fields.map((f) => f.type === 'select'
        ? `<label>${esc(f.label)}</label><select name="${esc(f.key)}">${f.options.map((o) => `<option value="${esc(o)}" ${o === f.value ? 'selected' : ''}>${esc(o)}</option>`).join('')}</select>`
        : `<label>${esc(f.label)}${f.set ? ` <span class="small muted">(saved${f.last4 ? `, …${esc(f.last4)}` : ''} — leave blank to keep)</span>` : ''}</label><input name="${esc(f.key)}" type="${f.type === 'password' ? 'password' : 'text'}" value="${f.type === 'password' ? '' : esc(f.value || '')}" autocomplete="off">`).join('')}
      <p style="margin-top:12px"><button class="btn small" type="submit">Save</button>
      <button class="btn small ghost" type="button" data-test="${esc(p.id)}">Test connection</button></p>
      <div class="provOut"></div></form>${p.id === 'aliexpressds' ? '<div data-ds-connect="aliexpressds"></div>' : ''}</div>`).join('');
    $('#ac').querySelectorAll('form[data-prov]').forEach((form) => {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const id = form.getAttribute('data-prov');
        const payload = {};
        new FormData(form).forEach((v, k) => { payload[k] = v; });
        try {
          await api('/api/admin/providers', { method: 'PUT', body: JSON.stringify({ providers: { [id]: payload } }) });
          form.querySelector('.provOut').innerHTML = '<div class="ok">Saved.</div>';
          const site = await api('/api/site'); SITE = site; renderChrome();
        } catch (err) { form.querySelector('.provOut').innerHTML = errBox(err); }
      });
    });
    $('#ac').querySelectorAll('[data-test]').forEach((btn) => btn.addEventListener('click', async () => {
      const form = btn.closest('form');
      const out = form.querySelector('.provOut');
      out.innerHTML = '<p class="muted small">Testing…</p>';
      try {
        const r2 = await api(`/api/admin/providers/${btn.getAttribute('data-test')}/test`, { method: 'POST', body: '{}' });
        out.innerHTML = `<div class="${r2.ok ? 'ok' : 'err'}">${esc(r2.message || r2.detail || (r2.ok ? 'Connected.' : 'Test failed.'))}</div>`;
      } catch (err) { out.innerHTML = errBox(err); }
    }));
    const dsBox = $('#ac').querySelector('[data-ds-connect="aliexpressds"]');
    if (dsBox) renderDsConnect(dsBox, r.providers.find((p) => p.id === 'aliexpressds'));
  } catch (e) { $('#ac').innerHTML = errBox(e); }
}
/* AliExpress DS one-time authorization (Admin → Providers). The app
 * has ONE registered callback, so the flow is: get the authorize link,
 * open it, sign in to AliExpress, copy the `code` from the callback
 * page's address bar, paste it here — the server exchanges it and
 * stores the token. Token values are never shown on this page. */
function renderDsConnect(box, p) {
  if (!box || !p) return;
  const f = {};
  (p.fields || []).forEach((x) => { f[x.key] = x; });
  const tokSet = Boolean(f.accessToken && f.accessToken.set);
  const expMs = f.tokenExpiresAt && f.tokenExpiresAt.value ? Number(f.tokenExpiresAt.value) : null;
  const callback = (f.redirectUri && f.redirectUri.value) || 'https://dropscout-inx3.onrender.com/callback';
  box.innerHTML = `<div class="notice" style="margin-top:12px"><b>Connect the app (one-time authorization)</b>
    <p class="small" style="margin:6px 0">Access token: <b>${tokSet ? `saved${expMs ? ` — expires ${esc(new Date(expMs).toISOString().slice(0, 10))}` : ''}` : 'not authorized yet'}</b>. After you authorize, AliExpress sends the browser to the callback registered for this app (${esc(callback)}) with a <b>code</b> in the address bar — copy that code and paste it below. Codes expire in minutes and work once.</p>
    <p style="margin:8px 0"><button type="button" class="btn small" id="dsAuthBtn">1 · Get authorize link</button> <span id="dsAuthOut" class="small"></span></p>
    <p style="margin:8px 0"><input id="dsCode" placeholder="2 · Paste the authorization code here" style="max-width:420px"> <button type="button" class="btn small" id="dsExBtn">Exchange code for token</button></p>
    <div id="dsOut"></div></div>`;
  box.querySelector('#dsAuthBtn').addEventListener('click', async () => {
    const out = box.querySelector('#dsAuthOut');
    try {
      const r = await api('/api/admin/providers/aliexpressds/authorize-url');
      out.innerHTML = `<a href="${esc(r.url)}" target="_blank" rel="noopener">Open the AliExpress authorize page →</a> (sign in as the app owner account)`;
    } catch (err) { out.textContent = err.message; }
  });
  box.querySelector('#dsExBtn').addEventListener('click', async () => {
    const out = box.querySelector('#dsOut');
    const code = box.querySelector('#dsCode').value.trim();
    if (!code) { out.innerHTML = errBox(new Error('Paste the authorization code first.')); return; }
    out.innerHTML = '<p class="muted small">Exchanging…</p>';
    try {
      const r = await api('/api/admin/providers/aliexpressds/exchange', { method: 'POST', body: JSON.stringify({ code }) });
      out.innerHTML = `<div class="ok">Token saved${r.expiresAt ? ` — valid until ${esc(new Date(r.expiresAt).toISOString().slice(0, 10))}` : ''}. Now press “Test connection” above to verify the DS API end to end.</div>`;
    } catch (err) { out.innerHTML = errBox(err); }
  });
}
async function adminArbitragePage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('arbitrage')}<div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  try {
    const r = await api('/api/admin/arbitrage-settings');
    const s = r.settings || {};
    const statusRows = (r.sourceStatus || []).map((x) => `<tr><td>${esc(x.source)}</td><td>${x.status === 'ok' ? '<span class="badge up">ok</span>' : x.status === 'blocked' ? '<span class="badge down">blocked</span>' : `<span class="badge est">${esc(x.status)}</span>`}</td><td>${esc(x.route || '—')}</td><td>${esc(x.message || '')}</td><td>${esc(x.checkedAt || '—')}</td></tr>`).join('');
    $('#ac').innerHTML = `<div class="kpis">
      <div class="kpi"><span>Arbitrage watch items</span><b>${num(r.usage.watchItems)}</b></div>
      <div class="kpi"><span>Manual price entries</span><b>${num(r.usage.manualPrices)}</b></div></div>
      <form id="arbSet" class="card"><h3>Thresholds &amp; math</h3>
      <div class="formrow">
        <label>eBay fee %<input name="feePct" type="number" min="0" max="50" step="0.1" value="${s.feePct}"></label>
        <label>eBay per-order fee ($)<input name="feeFixed" type="number" min="0" step="0.01" value="${(s.feeFixedCents / 100).toFixed(2)}"></label>
        <label>Shipping estimate ($)<input name="shipping" type="number" min="0" step="0.01" value="${(s.shippingCents / 100).toFixed(2)}"></label>
        <label>AliExpress shipping estimate ($)<input name="aliShipping" type="number" min="0" step="0.01" value="${((s.aliShippingCents || 0) / 100).toFixed(2)}"></label>
        <label>Min profit ($)<input name="minProfit" type="number" min="0" step="0.01" value="${(s.minProfitCents / 100).toFixed(2)}"></label>
        <label>Min margin %<input name="minMarginPct" type="number" min="0" max="100" step="0.1" value="${s.minMarginPct}"></label>
        <label>Fetch cache (minutes)<input name="cacheMinutes" type="number" min="1" max="1440" step="1" value="${s.cacheMinutes}"></label>
      </div>
      <p class="small muted">A product is highlighted as an opportunity when its estimated profit is at least the min profit AND its margin is at least the min margin. Profit = eBay median sold − eBay fees − best source price (Amazon, AliExpress or Walmart) − shipping estimate. AliExpress compares on delivered cost: its product price plus the shipping the listing shows, or the AliExpress shipping estimate above when the listing shows none.</p>
      <button class="btn" type="submit">Save settings</button><div id="arbOut"></div></form>
      <div class="card" style="margin-top:14px"><h3>eBay / AliExpress / Walmart fetch status</h3>
      ${statusRows ? `<div class="tbl-wrap"><table class="tbl"><thead><tr><th>Source</th><th>Status</th><th>Route</th><th>Detail</th><th>Last checked</th></tr></thead><tbody>${statusRows}</tbody></table></div>` : '<p class="muted">No fetches yet — the status appears after the first customer runs an Arbitrage Finder search.</p>'}
      <p class="small muted" style="margin-top:10px">If a source shows “blocked”, that site refused the server's direct fetch and the reader-proxy route. Adding a Reader Proxy API key in <a href="#/admin/providers">Admin → Providers</a> makes those fetches much more reliable. Blocked sources never show invented numbers — customers see an honest unavailable state and can enter their own prices, which are labelled “manual”.</p></div>`;
    $('#arbSet').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      const settings = {
        feePct: Number(f.feePct.value),
        feeFixedCents: Math.round(Number(f.feeFixed.value) * 100),
        shippingCents: Math.round(Number(f.shipping.value) * 100),
        aliShippingCents: Math.round(Number(f.aliShipping.value) * 100),
        minProfitCents: Math.round(Number(f.minProfit.value) * 100),
        minMarginPct: Number(f.minMarginPct.value),
        cacheMinutes: Number(f.cacheMinutes.value),
      };
      try { await api('/api/admin/arbitrage-settings', { method: 'PUT', body: JSON.stringify({ settings }) }); $('#arbOut').innerHTML = '<div class="ok">Arbitrage settings saved.</div>'; }
      catch (err) { $('#arbOut').innerHTML = errBox(err); }
    });
  } catch (e) { $('#ac').innerHTML = errBox(e); }
}
async function adminEbayPage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('ebay')}<div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  try {
    const r = await api('/api/admin/ebay');
    const s = r.settings || {};
    const c = r.connection || {};
    $('#ac').innerHTML = `<div class="kpis">
      <div class="kpi"><span>Listing drafts</span><b>${num(r.usage.drafts || 0)}</b></div>
      <div class="kpi"><span>Live listings</span><b>${num(r.usage.live || 0)}</b></div>
      <div class="kpi"><span>Developer keys</span><b>${r.keysConfigured ? 'set' : 'missing'}</b></div>
      <div class="kpi"><span>Client store</span><b>${c.connected ? 'connected' : '—'}</b></div></div>
      <div class="card"><h3>Client store connection</h3>
      ${c.connected
        ? `<p>Connected eBay account: <b>${esc(c.username || '—')}</b> · since ${esc(String(c.connectedAt || '').slice(0, 16).replace('T', ' '))} · ${esc(c.env || 'production')}</p>
           <p class="small muted">Tokens are stored server-side only and are never shown. Disconnecting revokes Lumza's access; the client's listings on eBay are not touched.</p>
           <p><button class="btn small danger" id="ebDisconnect" type="button">Disconnect store</button></p>`
        : `<p class="muted">No client store is connected yet.</p>
           <p class="small muted">${r.keysConfigured
             ? 'Generate the authorization link and send it to the store owner — they sign in on eBay\'s own page and grant access. No password is ever shared.'
             : 'First add the eBay developer keys in <a href="#/admin/providers">Admin → Providers → eBay</a> (the step-by-step guide is there).'}</p>
           ${r.keysConfigured ? '<p><button class="btn small" id="ebLinkBtn" type="button">Get client authorization link</button></p><div id="ebLinkOut"></div>' : ''}`}
      <div id="ebAdminOut"></div></div>
      <form id="ebSet" class="card" style="margin-top:14px"><h3>Default listing preferences</h3>
      <div class="formrow">
        <label>Default condition<select name="defaultCondition">${(r.conditions || []).map((x) => `<option value="${x.value}" ${x.value === s.defaultCondition ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
        <label>Default quantity<input name="defaultQuantity" type="number" min="1" max="10000" step="1" value="${s.defaultQuantity}"></label>
        <label>SEO title template<select name="titleTemplate">
          <option value="keyword-first" ${s.titleTemplate === 'keyword-first' ? 'selected' : ''}>Keyword first, then brand</option>
          <option value="brand-first" ${s.titleTemplate === 'brand-first' ? 'selected' : ''}>Brand first, then keyword</option></select></label>
        <label>Marketplace<input name="marketplaceId" value="${esc(s.marketplaceId || 'EBAY_US')}"></label>
      </div>
      <p class="small muted">Handling time, shipping, payment and returns come from the connected account's own eBay policies, chosen per listing at publish time — they are never invented here. The RuName redirect URL to paste in the eBay developer portal is: <span class="mono">${esc(r.callbackUrl)}</span></p>
      <button class="btn" type="submit">Save settings</button><div id="ebSetOut"></div></form>
      <div class="card" style="margin-top:14px"><h3>eBay Pro (Research + Selling suite)</h3>
      ${(() => { const p = r.pro || {}; return `<div class="kpis">
        <div class="kpi"><span>Research snapshots</span><b>${num(p.researchSnapshots || 0)}</b></div>
        <div class="kpi"><span>Title analyses</span><b>${num(p.titleAnalyses || 0)}</b></div>
        <div class="kpi"><span>Synced store offers</span><b>${num(p.storeOffers || 0)}</b></div>
        <div class="kpi"><span>…live / ended</span><b>${num(p.storeOffersLive || 0)} / ${num(p.storeOffersEnded || 0)}</b></div>
        <div class="kpi"><span>Synced orders</span><b>${num(p.orders || 0)}</b></div>
        <div class="kpi"><span>Reprice rules / log</span><b>${num(p.repriceRules || 0)} / ${num(p.repriceLogEntries || 0)}</b></div></div>
        <p class="small muted">Last store sync: ${p.lastStoreSyncAt ? esc(String(p.lastStoreSyncAt).slice(0, 16).replace('T', ' ')) : 'never'}. The repricer runs only when a customer presses "Run repricer now" — there is no background job.</p>`; })()}
      ${(r.repriceLog || []).length ? `<h4>Recent repricer activity (all customers)</h4><div class="tbl-wrap"><table class="tbl"><thead><tr><th>When</th><th>Listing</th><th>Action</th><th class="num">Old → New</th><th>Note</th></tr></thead><tbody>
        ${r.repriceLog.map((x) => `<tr><td class="small">${esc(String(x.createdAt || '').slice(0, 16).replace('T', ' '))}</td><td>#${x.listingId || '—'} ${esc(x.sku || '')}</td><td>${esc(x.action)}</td><td class="num">${x.oldPriceCents != null ? money(x.oldPriceCents) : '—'}${x.newPriceCents != null ? ` → ${money(x.newPriceCents)}` : ''}</td><td class="small">${esc(x.message || '')}</td></tr>`).join('')}</tbody></table></div>` : '<p class="small muted">No repricer runs yet.</p>'}
      </div>`;
    const linkBtn = $('#ebLinkBtn');
    if (linkBtn) linkBtn.addEventListener('click', async () => {
      const out = $('#ebLinkOut');
      out.innerHTML = '<p class="muted small">Preparing…</p>';
      try {
        const lr = await api('/api/ebay/connect-url');
        out.innerHTML = `<div class="filters"><div class="f grow"><label>Send this link to the client</label><input id="ebLink" readonly value="${esc(lr.url)}"></div>
          <div class="f"><label>&nbsp;</label><button class="btn small" id="ebCopy" type="button">Copy link</button></div></div>
          <p class="small muted">The link expires in 30 minutes and works once.</p>`;
        $('#ebCopy').addEventListener('click', () => { const i = $('#ebLink'); i.select(); document.execCommand('copy'); $('#ebCopy').textContent = 'Copied ✓'; });
      } catch (e) { out.innerHTML = errBox(e); }
    });
    const disc = $('#ebDisconnect');
    if (disc) disc.addEventListener('click', async () => {
      if (!confirm('Disconnect the client eBay store from Lumza?')) return;
      try { await api('/api/admin/ebay/disconnect', { method: 'POST', body: '{}' }); adminEbayPage(); }
      catch (e) { $('#ebAdminOut').innerHTML = errBox(e); }
    });
    $('#ebSet').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        await api('/api/admin/ebay-settings', { method: 'PUT', body: JSON.stringify({ settings: {
          defaultCondition: f.defaultCondition.value,
          defaultQuantity: Number(f.defaultQuantity.value),
          titleTemplate: f.titleTemplate.value,
          marketplaceId: f.marketplaceId.value,
        } }) });
        $('#ebSetOut').innerHTML = '<div class="ok">eBay settings saved.</div>';
      } catch (err) { $('#ebSetOut').innerHTML = errBox(err); }
    });
  } catch (e) { $('#ac').innerHTML = errBox(e); }
}
async function adminDatabasePage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('database')}<div id="ac"><p class="muted">Loading…</p></div></div>`;
  wireAdminOut();
  try {
    const r = await api('/api/admin/database');
    const mb = r.dbFileBytes != null ? `${(r.dbFileBytes / 1048576).toFixed(2)} MB` : '—';
    const tableRows = Object.entries(r.tables || {}).map(([t, n]) => `<tr><td>${esc(t)}</td><td class="num">${n == null ? '—' : num(n)}</td></tr>`).join('');
    $('#ac').innerHTML = `<div class="kpis">
      <div class="kpi"><span>Products in index</span><b>${num(r.products.totalProducts)}</b></div>
      <div class="kpi"><span>Price/rank snapshots</span><b>${num(r.snapshots.priceRank)}</b></div>
      <div class="kpi"><span>Offer snapshots</span><b>${num(r.snapshots.offers)}</b></div>
      <div class="kpi"><span>Tracked ASINs</span><b>${num(r.tracked)}</b></div>
      <div class="kpi"><span>Customers</span><b>${num(r.users)}</b></div>
      <div class="kpi"><span>Live calls (all time)</span><b>${num(r.liveCalls)}</b></div>
      <div class="kpi"><span>DB file size${r.storage === 'turso-replica' ? ' (local replica)' : ''}</span><b>${mb}</b></div>
      </div>
      <div class="card"><h3>Products by marketplace</h3>
      ${r.products.marketplaces.length ? `<table class="tbl"><tr><th>Marketplace</th><th class="num">Products</th></tr>${r.products.marketplaces.map((m) => `<tr><td>${esc(m.marketplaceId)}</td><td class="num">${num(m.count)}</td></tr>`).join('')}</table>` : '<p class="small muted">No products collected yet.</p>'}
      <p class="small muted" style="margin-top:8px">Sources: ${(r.products.sources || []).map((s) => `${esc(s.source)} ${num(s.count)}`).join(' · ') || '—'} · Last product update: ${esc(r.products.lastIngestAt || '—')}</p></div>
      <div class="card" style="margin-top:16px"><h3>📥 Ingest products</h3>
      <p class="small muted">Pull real Amazon catalog pages for a keyword into the product index — about 20 products per page. A run walks up to the page budget you set; whatever was fetched before an error stays ingested and is reported.</p>
      <form id="ingForm"><div class="filters">
        <div class="f grow"><label>Keyword</label><input id="ingKw" required placeholder="e.g. brake pads"></div>
        <div class="f"><label>Pages (1–50)</label><input id="ingPages" type="number" min="1" max="50" value="10"></div>
        <div class="f"><label>&nbsp;</label><button class="btn" id="ingRun" type="submit">Run ingest</button></div>
        <div class="f"><label>&nbsp;</label><button class="btn ghost" id="ingBatch" type="button">Run big batch (12 keywords × 10 pages)</button></div>
      </div></form>
      <div id="ingOut"></div>
      <ul id="ingBatchList" class="small" style="margin:8px 0 0;padding-left:18px"></ul>
      <p class="small muted" style="margin-top:10px">Machine access (cron): when the <span class="mono">LUMZA_INGEST_KEY</span> environment variable is set on the server, this endpoint — and only this endpoint — also accepts an <span class="mono">x-ingest-key</span> header with that value instead of an admin session, so the daily ingest job never needs the admin password. Leave the variable unset to disable machine access.</p></div>
      <div class="card" style="margin-top:16px"><h3>Rows per table</h3>
      <div class="tbl-wrap"><table class="tbl"><tr><th>Table</th><th class="num">Rows</th></tr>${tableRows}</table></div>
      <p class="small muted" style="margin-top:8px">Real counts from the live database, generated ${esc(String(r.generatedAt || '').slice(0, 19).replace('T', ' '))} UTC. Full schema: <span class="mono">docs/SCHEMA.md</span> in the repository.</p></div>`;
    const ingRun = $('#ingRun'), ingBatch = $('#ingBatch'), ingOut = $('#ingOut'), ingList = $('#ingBatchList');
    const setIngBusy = (busy) => { ingRun.disabled = busy; ingBatch.disabled = busy; };
    const runOneIngest = (keyword, pages) => api('/api/admin/ingest', { method: 'POST', body: JSON.stringify({ keyword, pages }) });
    $('#ingForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const keyword = $('#ingKw').value.trim();
      if (!keyword) return;
      const pages = Math.min(50, Math.max(1, Number($('#ingPages').value) || 10));
      setIngBusy(true);
      ingOut.innerHTML = `<p class="small muted">Ingesting “${esc(keyword)}”… a many-page run can take a while.</p>`;
      try {
        const r = await runOneIngest(keyword, pages);
        ingOut.innerHTML = `<div class="ok">Ingested ${num(r.ingested)} products for “${esc(r.keyword)}” (${num(r.pagesFetched)} pages, ${esc(r.stoppedReason)}). Database total: ${num(r.totalInDb)} products.</div>`;
      } catch (err) { ingOut.innerHTML = errBox(err); }
      setIngBusy(false);
    });
    ingBatch.addEventListener('click', async () => {
      const keywords = ['auto parts', 'brake pads', 'car accessories', 'LED headlight', 'wheel hub bearing', 'car mirror', 'oil filter', 'spark plugs', 'wiper blades', 'car battery accessories', 'suspension parts', 'floor mats'];
      setIngBusy(true);
      ingOut.innerHTML = '';
      ingList.innerHTML = keywords.map((k) => `<li><span class="muted">Queued</span> — ${esc(k)}</li>`).join('');
      let totalAdded = 0;
      for (let i = 0; i < keywords.length; i++) {
        const li = ingList.children[i];
        li.innerHTML = `⏳ Running — ${esc(keywords[i])}…`;
        try {
          const r = await runOneIngest(keywords[i], 10);
          totalAdded += r.ingested || 0;
          li.innerHTML = `✓ Done — ${esc(keywords[i])}: +${num(r.ingested)} ingested, database total ${num(r.totalInDb)} (${num(r.pagesFetched)} pages, ${esc(r.stoppedReason)})`;
        } catch (err) {
          li.innerHTML = `✗ Failed — ${esc(keywords[i])}: ${esc((err && err.message) || 'request failed')} — continuing with the next keyword.`;
        }
      }
      ingOut.innerHTML = `<div class="ok">Big batch finished — ${num(totalAdded)} products ingested across ${keywords.length} keywords.</div>`;
      setIngBusy(false);
    });
  } catch (e) { $('#ac').innerHTML = errBox(e); }
}
function adminSettingsPage() {
  view.innerHTML = `<div class="wrap"><h1>Admin</h1>${adminTabs('settings')}
    <form class="form" id="apw" style="margin:0"><h3 style="margin-top:0">Change admin password</h3><div id="aerr2"></div>
      <label>Current password</label><input name="cur" type="password" required>
      <label>New password (10+ characters)</label><input name="next" type="password" required>
      <p style="margin-top:14px"><button class="btn" type="submit">Update password</button></p></form></div>`;
  wireAdminOut();
  $('#apw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try { await api('/api/admin/change-password', { method: 'POST', body: JSON.stringify({ currentPassword: f.cur.value, newPassword: f.next.value }) }); $('#aerr2').innerHTML = '<div class="ok">Password updated.</div>'; f.reset(); }
    catch (err) { $('#aerr2').innerHTML = errBox(err); }
  });
}

/* --------------------------------- router ---------------------------------- */
function route() {
  const hash = location.hash || '#/';
  const parts = hash.replace(/^#\//, '').split('/');
  renderChrome();
  window.scrollTo(0, 0);
  if (parts[0] === '' ) return homePage();
  if (parts[0] === 'pricing') return pricingPage();
  if (parts[0] === 'privacy') return legalPage('privacy');
  if (parts[0] === 'terms') return legalPage('terms');
  if (parts[0] === 'refund') return legalPage('refund');
  if (parts[0] === 'login') return loginPage();
  if (parts[0] === 'signup') return signupPage();
  if (parts[0] === 'forgot') return forgotPage(false);
  if (parts[0] === 'reset') return resetPage(parts[1] || '', false);
  if (parts[0] === 'admin-forgot') return forgotPage(true);
  if (parts[0] === 'admin-reset') return resetPage(parts[1] || '', true);
  if (parts[0] === 'admin') {
    if (!parts[1]) return adminGate();
    const pages = { stats: adminStatsPage, customers: adminCustomersPage, plans: adminPlansPage, discounts: adminDiscountsPage, site: adminSitePage, providers: adminProvidersPage, arbitrage: adminArbitragePage, ebay: adminEbayPage, database: adminDatabasePage, settings: adminSettingsPage };
    return (pages[parts[1]] || adminStatsPage)();
  }
  if (parts[0] === 'app') {
    if (!me) { location.hash = '#/login'; return; }
    if (parts[1] === 'research') return researchPage();
    if (parts[1] === 'finder') return finderPage({ deals: parts[2] === 'deals' });
    if (parts[1] === 'deals') return dealsPage();
    if (parts[1] === 'calculator') return calculatorPage();
    if (parts[1] === 'arbitrage') return arbitragePage();
    if (parts[1] === 'ebay') return ebayPage();
    if (parts[1] === 'ebay-pro') return ebayProPage();
    if (parts[1] === 'asin') return asinPage(decodeURIComponent(parts[2] || ''));
    if (parts[1] === 'ppc') return ppcPage();
    if (parts[1] === 'reports') return reportsPage();
    if (parts[1] === 'watchlist') return watchlistPage();
    if (parts[1] === 'tracked') return trackedPage();
    if (parts[1] === 'billing') return billingPage();
    if (parts[1] === 'settings') return settingsPage();
    return overviewPage();
  }
  return homePage();
}
window.addEventListener('hashchange', route);
(async function boot() {
  try { SITE = await api('/api/site'); } catch (e) { /* keep defaults */ }
  try { PLANS = (await api('/api/plans')).plans || {}; } catch (e) { /* ignore */ }
  try { me = (await api('/api/auth/me')).user; } catch (e) { me = null; }
  route();
})();
