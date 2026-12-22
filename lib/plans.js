'use strict';
/*
 * Lumza plan entitlements — the ONE place that decides what plan a
 * customer effectively has.
 *
 * A customer row carries:
 *   plan         — the base plan (what they subscribed to / were granted
 *                  long-term via activatePlan).
 *   comp_plan    — a complimentary plan granted by an admin (nullable).
 *   comp_until   — ISO timestamp the comp ends at (nullable = no end).
 *   discount_pct — per-customer discount, 0–90, applied to the BASE
 *                  plan's price for display/billing views.
 *
 * Effective plan rule: an ACTIVE comp (comp_plan set, and comp_until
 * null or in the future) wins; an expired comp falls back to the base
 * plan. Every gate that used to read `user.plan` directly (live-call
 * caps, watchlist limits, the account/plan views) goes through here so
 * a comp behaves identically everywhere.
 *
 * The pure helpers take (user, plansMap, now) and never touch the DB,
 * so they are unit-testable; the schema/migration exports follow the
 * lib/products.js pattern (schema string + an ensure step called once
 * from lib/db.js).
 */

const CUSTOMER_PLAN_SCHEMA = `
CREATE TABLE IF NOT EXISTS admin_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_email TEXT NOT NULL DEFAULT '',
  target_user_id INTEGER NOT NULL,
  action TEXT NOT NULL,               -- plan_change | comp_grant | comp_revoke | discount_set | code_create | code_update | code_delete | admin_create (target_user_id 0 = not a customer action)
  detail TEXT NOT NULL DEFAULT '',    -- JSON describing the change
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_actions_target ON admin_actions(target_user_id, created_at);
`;

/* Guarded ALTERs: SQLite has no ADD COLUMN IF NOT EXISTS, so probe
 * PRAGMA table_info first (same guarded style as the CREATE IF NOT
 * EXISTS schema blocks). Idempotent — safe on every boot. */
function ensureUserPlanColumns(db) {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((r) => r.name);
  if (!cols.includes('comp_plan')) db.exec('ALTER TABLE users ADD COLUMN comp_plan TEXT');
  if (!cols.includes('comp_until')) db.exec('ALTER TABLE users ADD COLUMN comp_until TEXT');
  if (!cols.includes('discount_pct')) db.exec('ALTER TABLE users ADD COLUMN discount_pct INTEGER NOT NULL DEFAULT 0');
}

function clampDiscount(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(90, Math.max(0, Math.round(n)));
}

/* Is the customer's complimentary plan in force at `now`? */
function compState(user, now) {
  const at = now ? new Date(now).getTime() : Date.now();
  const plan = user && typeof user.comp_plan === 'string' && user.comp_plan ? user.comp_plan : null;
  const until = plan && user.comp_until ? String(user.comp_until) : null;
  if (!plan) return { active: false, plan: null, until: null };
  if (until) {
    const t = Date.parse(until);
    if (Number.isFinite(t) && t <= at) return { active: false, plan, until };
  }
  return { active: true, plan, until };
}

function effectivePlanKey(user, now) {
  const comp = compState(user, now);
  if (comp.active) return comp.plan;
  return (user && user.plan) || 'free';
}

/* Full entitlement picture for one customer, for API responses and
 * price displays. priceCents is the BASE plan's price with the
 * customer's discount applied (a comp changes the effective plan, not
 * the base plan's price). */
function planInfo(user, plans, now) {
  const basePlan = (user && user.plan) || 'free';
  const comp = compState(user, now);
  const effectivePlan = comp.active ? comp.plan : basePlan;
  const discountPct = clampDiscount(user ? user.discount_pct : 0);
  const baseDef = (plans && plans[basePlan]) || { priceCents: 0 };
  const basePriceCents = Number.isInteger(baseDef.priceCents) ? baseDef.priceCents : 0;
  const priceCents = Math.round(basePriceCents * (100 - discountPct) / 100);
  return {
    basePlan,
    effectivePlan,
    compActive: comp.active,
    compPlan: comp.plan,
    compUntil: comp.until,
    discountPct,
    basePriceCents,
    priceCents,
  };
}

module.exports = {
  CUSTOMER_PLAN_SCHEMA,
  ensureUserPlanColumns,
  clampDiscount,
  compState,
  effectivePlanKey,
  planInfo,
};
