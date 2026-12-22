'use strict';
/*
 * Lumza discount / promo codes — admin-issued codes a customer redeems
 * for a discount or free plan time.
 *
 * A code is one of three types:
 *   percent   — value is a whole percent (1–90). Redeeming raises the
 *               customer's discount_pct to at least that percent
 *               (clamped at 90 by lib/plans.js; a code never lowers an
 *               existing higher discount — such a redeem is refused so
 *               the customer does not burn the code for nothing).
 *   fixed     — value is cents off. Redeeming applies it against the
 *               customer's PENDING plan request: the recorded charge
 *               (users.plan_request_price_cents) drops by the amount,
 *               floored at 0. The applied total is tracked on
 *               users.plan_discount_cents so the customer and admin
 *               views can show "price − code discount".
 *   free_days — value is a whole number of days of the plan named by
 *               plan_key, granted through the SAME comp machinery as an
 *               admin comp grant (lib/plans.js): comp_plan/comp_until
 *               are set, extending from the later of now or the current
 *               comp end when the existing comp is for the same plan.
 *
 * Caps: max_redemptions (NULL = unlimited) counts rows in
 * code_redemptions; per_user_once (default 1) forbids a second redeem
 * by the same customer, enforced by the UNIQUE index below plus an
 * explicit pre-check that produces the readable error.
 *
 * Atomicity: every DB call in this app is synchronous (libsql), so the
 * redeem handler's re-check + db.batch() write cannot interleave with
 * another request — the batch (redemption row + grant update) either
 * lands whole or not at all.
 *
 * The pure helpers (validation, redeem decision, grant math) never
 * touch the DB and are unit-tested in test/check.js; the schema block
 * follows the lib/plans.js pattern (idempotent CREATE IF NOT EXISTS,
 * executed once from lib/db.js) plus one guarded ALTER on users.
 */

const CODES_SCHEMA = `
CREATE TABLE IF NOT EXISTS discount_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,            -- normalized: uppercase, no spaces/hyphens
  type TEXT NOT NULL,                   -- percent | fixed | free_days
  value INTEGER NOT NULL,               -- percent 1-90 | cents | days 1-3650
  plan_key TEXT,                        -- free_days only: the plan granted
  max_redemptions INTEGER,              -- NULL = unlimited
  per_user_once INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,                      -- ISO instant; NULL = never expires
  active INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT '',  -- admin email
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS code_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id INTEGER NOT NULL REFERENCES discount_codes(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  granted TEXT NOT NULL DEFAULT '',     -- JSON describing exactly what was granted
  once_key TEXT,                        -- '<code_id>:<user_id>' when the code is once-only, else NULL
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_redemptions_code ON code_redemptions(code_id, created_at);
CREATE INDEX IF NOT EXISTS idx_redemptions_user ON code_redemptions(user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_redemptions_once_key ON code_redemptions(once_key);
`;

/* The once-only rule cannot be a partial index over discount_codes
 * (per_user_once lives there, not on the redemption row), so each
 * redemption of a once-only code stores once_key = '<code_id>:<user_id>'
 * and the UNIQUE index on it rejects a second insert; repeat-allowed
 * codes store NULL, and NULLs never collide in a SQLite unique index.
 * The readable "already used" error still comes from the explicit
 * redeemDecision check — the index is the last line of defence. */

/* Guarded ALTER (same style as lib/plans.js ensureUserPlanColumns):
 * the running total of fixed-code cents applied to the pending plan
 * request. Reset whenever a new plan request is recorded. */
function ensureCodeColumns(db) {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((r) => r.name);
  if (!cols.includes('plan_discount_cents')) {
    db.exec('ALTER TABLE users ADD COLUMN plan_discount_cents INTEGER NOT NULL DEFAULT 0');
  }
}

/* ------------------------------ pure helpers ------------------------------ */

/* Unambiguous alphabet: no 0/O, 1/I/L — codes stay readable when a
 * customer reads one off an email or a screenshot. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 10;

function generateCode(rand) {
  const r = typeof rand === 'function' ? rand : Math.random;
  let out = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[Math.min(CODE_ALPHABET.length - 1, Math.floor(r() * CODE_ALPHABET.length))];
  }
  return out;
}

/* Customers type codes with stray spaces, hyphens and lowercase; the
 * stored form is uppercase alphanumerics only. */
function normalizeCode(v) {
  return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

const CODE_TYPES = ['percent', 'fixed', 'free_days'];

/* Validate an admin create-code payload. `plans` is the PLANS map (for
 * the free_days plan_key). Returns { error } or { value } with the
 * cleaned fields ready to insert. */
function validateCodeInput(input, plans) {
  const b = input && typeof input === 'object' ? input : {};
  const type = String(b.type || '');
  if (!CODE_TYPES.includes(type)) return { error: 'Type must be percent, fixed or free_days.' };

  const value = Number(b.value);
  if (!Number.isInteger(value)) return { error: 'Value must be a whole number.' };
  let planKey = null;
  if (type === 'percent') {
    if (value < 1 || value > 90) return { error: 'Percent value must be between 1 and 90.' };
  } else if (type === 'fixed') {
    if (value < 1 || value > 100000000) return { error: 'Fixed value must be between 1 and 100000000 cents.' };
  } else { // free_days
    if (value < 1 || value > 3650) return { error: 'Free days must be a whole number between 1 and 3650.' };
    planKey = String(b.planKey || b.plan_key || '');
    if (!plans || !plans[planKey]) return { error: 'Choose a valid plan for the free-days code.' };
    if (planKey === 'free') return { error: 'Choose a paid plan for the free-days code.' };
  }

  let maxRedemptions = null;
  if (b.maxRedemptions != null && b.maxRedemptions !== '') {
    const n = Number(b.maxRedemptions);
    if (!Number.isInteger(n) || n < 1 || n > 1000000) return { error: 'Max redemptions must be a whole number of 1 or more (blank = unlimited).' };
    maxRedemptions = n;
  }

  let expiresAt = null;
  if (b.expiresAt != null && b.expiresAt !== '') {
    const t = Date.parse(String(b.expiresAt));
    if (!Number.isFinite(t)) return { error: 'Expiry must be a valid date.' };
    if (t <= Date.now()) return { error: 'Expiry must be in the future.' };
    expiresAt = new Date(t).toISOString();
  }

  let code = null;
  if (b.code != null && String(b.code).trim() !== '') {
    code = normalizeCode(b.code);
    if (code.length < 4 || code.length > 32) return { error: 'Code must be 4–32 letters or digits.' };
  }

  return {
    value: {
      code, type, value, planKey, maxRedemptions,
      perUserOnce: b.perUserOnce === false || b.per_user_once === 0 ? 0 : 1,
      expiresAt,
    },
  };
}

/* Validate an admin PATCH payload (only active / maxRedemptions /
 * expiresAt are editable; type/value/code are the code's identity). */
function validateCodePatch(input) {
  const b = input && typeof input === 'object' ? input : {};
  const out = {};
  if ('active' in b) out.active = b.active ? 1 : 0;
  if ('maxRedemptions' in b) {
    if (b.maxRedemptions == null || b.maxRedemptions === '') out.maxRedemptions = null;
    else {
      const n = Number(b.maxRedemptions);
      if (!Number.isInteger(n) || n < 1 || n > 1000000) return { error: 'Max redemptions must be a whole number of 1 or more (blank = unlimited).' };
      out.maxRedemptions = n;
    }
  }
  if ('expiresAt' in b) {
    if (b.expiresAt == null || b.expiresAt === '') out.expiresAt = null;
    else {
      const t = Date.parse(String(b.expiresAt));
      if (!Number.isFinite(t)) return { error: 'Expiry must be a valid date.' };
      if (t <= Date.now()) return { error: 'Expiry must be in the future.' };
      out.expiresAt = new Date(t).toISOString();
    }
  }
  if (!Object.keys(out).length) return { error: 'Nothing to update.' };
  return { value: out };
}

/* The redeem decision, pure: given the code row, how many redemptions
 * it already has, whether THIS user already redeemed it, and the user
 * row (for the type-specific preconditions), decide. Returns
 * { ok: true } or { ok: false, error } with the customer-facing text. */
function redeemDecision(code, user, redemptionCount, alreadyRedeemed, now) {
  const at = now ? new Date(now).getTime() : Date.now();
  if (!code) return { ok: false, error: 'Code not found.' };
  if (!code.active) return { ok: false, error: 'This code is no longer active.' };
  if (code.expires_at) {
    const t = Date.parse(code.expires_at);
    if (Number.isFinite(t) && t <= at) return { ok: false, error: 'This code has expired.' };
  }
  if (code.max_redemptions != null && Number(redemptionCount) >= Number(code.max_redemptions)) {
    return { ok: false, error: 'This code has been fully redeemed.' };
  }
  if (Number(code.per_user_once) !== 0 && alreadyRedeemed) {
    return { ok: false, error: 'You have already used this code.' };
  }
  if (code.type === 'percent') {
    const current = Math.min(90, Math.max(0, Math.round(Number(user && user.discount_pct) || 0)));
    if (current >= Math.min(90, Number(code.value))) {
      return { ok: false, error: 'You already have an equal or better discount.' };
    }
  }
  if (code.type === 'fixed') {
    if (!user || !user.plan_requested) {
      return { ok: false, error: 'Fixed-amount codes apply to a pending plan request — please request a plan first, then redeem.' };
    }
    if (!(Number(user.plan_request_price_cents) > 0)) {
      return { ok: false, error: 'Your pending plan request is already fully covered.' };
    }
  }
  return { ok: true };
}

/* Grant math, pure. Each returns the exact grant record stored on the
 * redemption row plus the users-table update to apply. */

/* free_days: extend the comp. Same plan as the live comp → extend from
 * the comp's current end (or now, whichever is later); a different or
 * expired comp → start fresh from now. Mirrors the semantics an admin
 * comp grant has (lib/plans.js compState decides what is live). */
function freeDaysGrant(user, code, now) {
  const at = now ? new Date(now).getTime() : Date.now();
  const days = Number(code.value);
  const plan = code.plan_key;
  let base = at;
  const compLive = user && user.comp_plan === plan && user.comp_until && Date.parse(user.comp_until) > at;
  if (compLive) base = Date.parse(user.comp_until);
  const until = new Date(base + days * 24 * 3600 * 1000).toISOString();
  return {
    granted: { type: 'free_days', plan, days, compUntil: until },
    userUpdate: { sql: 'UPDATE users SET comp_plan=?, comp_until=? WHERE id=?', args: [plan, until, user.id] },
  };
}

function percentGrant(user, code) {
  const before = Math.min(90, Math.max(0, Math.round(Number(user && user.discount_pct) || 0)));
  const after = Math.max(before, Math.min(90, Number(code.value)));
  return {
    granted: { type: 'percent', pct: Number(code.value), discountPctBefore: before, discountPctAfter: after },
    userUpdate: { sql: 'UPDATE users SET discount_pct=? WHERE id=?', args: [after, user.id] },
  };
}

function fixedGrant(user, code) {
  const price = Math.max(0, Math.round(Number(user.plan_request_price_cents) || 0));
  const before = Math.max(0, Math.round(Number(user.plan_discount_cents) || 0));
  const applied = Math.min(Number(code.value), price);
  return {
    granted: {
      type: 'fixed', cents: Number(code.value), appliedCents: applied,
      pendingPlan: user.plan_requested || null,
      planDiscountCentsBefore: before, planDiscountCentsAfter: before + applied,
      pendingPriceCents: price,
      newPendingPriceCents: price - applied,
    },
    userUpdate: {
      sql: 'UPDATE users SET plan_request_price_cents=?, plan_discount_cents=? WHERE id=?',
      args: [price - applied, before + applied, user.id],
    },
  };
}

function grantFor(user, code, now) {
  if (code.type === 'free_days') return freeDaysGrant(user, code, now);
  if (code.type === 'percent') return percentGrant(user, code);
  return fixedGrant(user, code);
}

/* ------------------------- rate limiter (in-memory) ------------------------ */
/* Small fixed-window limiter in the app's plain style. hit(key, now)
 * records an attempt and returns true when the key is OVER the limit
 * (the caller then answers 429 without doing the work). */
function createRateLimiter(options) {
  const max = (options && options.max) || 10;
  const windowMs = (options && options.windowMs) || 15 * 60 * 1000;
  const hits = new Map();
  return {
    hit(key, now) {
      const at = now ? new Date(now).getTime() : Date.now();
      const floor = at - windowMs;
      const list = (hits.get(key) || []).filter((t) => t > floor);
      list.push(at);
      hits.set(key, list);
      return list.length > max;
    },
    reset(key) { hits.delete(key); },
  };
}

/* ------------------------------- DB accessors ------------------------------ */

function countRedemptions(db, codeId) {
  return db.prepare('SELECT COUNT(*) AS n FROM code_redemptions WHERE code_id=?').get(codeId).n;
}

function userRedemption(db, codeId, userId) {
  return db.prepare('SELECT * FROM code_redemptions WHERE code_id=? AND user_id=? ORDER BY id LIMIT 1').get(codeId, userId) || null;
}

function publicCode(db, row) {
  if (!row) return null;
  return {
    id: row.id,
    code: row.code,
    type: row.type,
    value: row.value,
    planKey: row.plan_key,
    maxRedemptions: row.max_redemptions,
    perUserOnce: Number(row.per_user_once) !== 0,
    expiresAt: row.expires_at,
    active: Number(row.active) !== 0,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    redemptionCount: countRedemptions(db, row.id),
  };
}

function findCodeByText(db, codeText) {
  return db.prepare('SELECT * FROM discount_codes WHERE code=?').get(normalizeCode(codeText)) || null;
}

function listCodes(db) {
  return db.prepare('SELECT * FROM discount_codes ORDER BY id DESC').all().map((r) => publicCode(db, r));
}

function getCode(db, id) {
  const row = db.prepare('SELECT * FROM discount_codes WHERE id=?').get(Number(id));
  return row ? publicCode(db, row) : null;
}

function listRedemptions(db, codeId) {
  const rows = db.prepare(`SELECT r.*, u.email AS user_email FROM code_redemptions r
    JOIN users u ON u.id = r.user_id WHERE r.code_id=? ORDER BY r.id DESC LIMIT 500`).all(Number(codeId));
  return rows.map((r) => {
    let granted = {};
    try { granted = JSON.parse(r.granted || '{}'); } catch (e) { granted = {}; }
    return { id: r.id, codeId: r.code_id, userId: r.user_id, userEmail: r.user_email, granted, createdAt: r.created_at };
  });
}

/* Redeem, end to end. Re-reads the code and the user, re-runs the
 * decision, then writes the redemption row + the grant update in ONE
 * db.batch() so caps hold atomically. Returns { granted, code } or
 * throws an Error with .status set for the route to surface. */
function redeem(db, codeText, userId, now) {
  const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };
  const code = findCodeByText(db, codeText);
  if (!code) fail(404, 'Code not found.');
  const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
  if (!user) fail(404, 'Customer not found.');
  const already = userRedemption(db, code.id, userId);
  const decision = redeemDecision(code, user, countRedemptions(db, code.id), Boolean(already), now);
  if (!decision.ok) fail(400, decision.error);
  const { granted, userUpdate } = grantFor(user, code, now);
  const onceKey = Number(code.per_user_once) !== 0 ? `${code.id}:${userId}` : null;
  try {
    db.batch([
      { sql: 'INSERT INTO code_redemptions (code_id, user_id, granted, once_key) VALUES (?,?,?,?)', args: [code.id, userId, JSON.stringify(granted), onceKey] },
      userUpdate,
    ]);
  } catch (e) {
    // The unique once_key index is the last line of defence for the
    // once-only rule.
    if (/UNIQUE constraint/i.test(String(e && e.message))) fail(400, 'You have already used this code.');
    throw e;
  }
  return { granted, code: publicCode(db, db.prepare('SELECT * FROM discount_codes WHERE id=?').get(code.id)) };
}

module.exports = {
  CODES_SCHEMA,
  ensureCodeColumns,
  CODE_ALPHABET,
  CODE_LENGTH,
  generateCode,
  normalizeCode,
  validateCodeInput,
  validateCodePatch,
  redeemDecision,
  freeDaysGrant,
  percentGrant,
  fixedGrant,
  grantFor,
  createRateLimiter,
  countRedemptions,
  userRedemption,
  publicCode,
  findCodeByText,
  listCodes,
  getCode,
  listRedemptions,
  redeem,
};
