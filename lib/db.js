'use strict';
/*
 * Lumza database layer — libSQL (the `libsql` package), same pattern as
 * the sibling apps (DropScout / eBayScout / Merbolem).
 *
 * Two modes:
 *  - TURSO_DATABASE_URL set: DATA_DIR/lumza.db is an EMBEDDED REPLICA of
 *    that Turso database. Reads/writes stay local; the replica syncs at
 *    startup, every 60s (syncPeriod) and once more on SIGTERM/SIGINT. The
 *    Turso database is the source of truth, so data survives hosts whose
 *    local disk is ephemeral (Render Free wipes /tmp on every deploy).
 *  - Not set: a plain local file — for local dev.
 *
 * If replica mode is configured but the DB cannot be opened or the initial
 * sync fails, boot aborts loudly: the app must never run believing its
 * writes are durable when they are not.
 */
const path = require('path');
const fs = require('fs');
const Database = require('libsql');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = path.join(DATA_DIR, 'lumza.db');

const TURSO_DATABASE_URL = process.env.TURSO_DATABASE_URL || '';
let rawDb;
try {
  rawDb = TURSO_DATABASE_URL
    ? new Database(DB_PATH, {
        syncUrl: TURSO_DATABASE_URL,
        authToken: process.env.TURSO_AUTH_TOKEN || '',
        syncPeriod: 60,
      })
    : new Database(DB_PATH);
  if (TURSO_DATABASE_URL) {
    rawDb.sync();
    console.log('Lumza DB: Turso embedded replica ready (initial sync complete).');
    const finalSync = () => {
      try { rawDb.sync(); } catch (e) { /* shutting down anyway */ }
      process.exit(0);
    };
    process.once('SIGTERM', finalSync);
    process.once('SIGINT', finalSync);
  } else {
    console.log('Lumza DB: local file (no TURSO_DATABASE_URL set).');
  }
} catch (e) {
  console.error('FATAL: could not open the database' + (TURSO_DATABASE_URL ? ' or complete the initial Turso sync' : '') + ': ' + (e && e.message ? e.message : e));
  console.error('Refusing to start: with a Turso URL configured, running anyway would silently lose data on the next restart.');
  process.exit(1);
}

/* libsql's native layer attaches an enumerable `_metadata` object to rows
 * returned by statement.get(). Strip it so every row handed to res.json
 * keeps exactly the shape the SQL selected. */
function cleanRow(row) {
  if (row && typeof row === 'object' && '_metadata' in row) delete row._metadata;
  return row;
}
const db = {
  exec: (sql) => rawDb.exec(sql),
  prepare: (sql) => {
    const stmt = rawDb.prepare(sql);
    return {
      run: (...args) => stmt.run(...args),
      get: (...args) => cleanRow(stmt.get(...args)),
      all: (...args) => stmt.all(...args).map(cleanRow),
    };
  },
  /* batch([{sql, args}, …]) — the remote-safe atomic write path.
   * A hand-rolled exec('BEGIN')/exec('COMMIT') pair does NOT survive
   * the Turso/Hrana protocol (the transaction is not kept open across
   * separate exec calls, so COMMIT fails with "no transaction is
   * active"); the native transaction() function keeps the transaction
   * inside the driver instead. Callers that must never fail on a
   * transaction error (lib/products.js) catch a throw here and fall
   * back to sequential writes. */
  batch: (stmts) => {
    const list = Array.isArray(stmts) ? stmts : [];
    if (typeof rawDb.transaction === 'function') {
      const runAll = rawDb.transaction((items) => {
        for (const s of items) rawDb.prepare(s.sql).run(...(s.args || []));
      });
      runAll(list);
    } else {
      for (const s of list) rawDb.prepare(s.sql).run(...(s.args || []));
    }
    return list.length;
  },
};

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'free',
  plan_status TEXT NOT NULL DEFAULT 'active',       -- paid plans become 'active' only via admin activation
  status TEXT NOT NULL DEFAULT 'active',            -- account access: active | suspended
  plan_requested TEXT,                              -- pending plan request (manual activation)
  plan_request_price_cents INTEGER,                 -- exact final price the admin should charge
  plan_requested_at TEXT,
  plan_expires_at TEXT,                             -- set by admin grants with a duration; NULL = no expiry
  admin_note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                               -- 'customer' | 'admin'
  account_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,                               -- 'customer' | 'admin'
  account_id INTEGER NOT NULL,
  token_hash TEXT NOT NULL,                         -- SHA-256 of the raw token; the raw token only ever leaves in the reset link
  expires_at INTEGER NOT NULL,                      -- ms epoch, 1 hour
  used_at TEXT,                                     -- set when the reset is consumed (single-use)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_resets_hash ON password_resets(token_hash);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
/* One row per LIVE Amazon API action a customer runs (a keyword research
 * search, an ASIN lookup, a Bright Data enrichment, a PPC report). The
 * per-plan monthly live-call cap is counted from this table and enforced
 * server-side BEFORE Amazon is called; only successful actions are
 * recorded, so a failed/blocked call never burns the allowance. */
CREATE TABLE IF NOT EXISTS search_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  provider TEXT NOT NULL,                           -- spapi | ads | brightdata
  keyword TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_search_calls_owner_month ON search_calls(owner_id, created_at);
/* Watchlist: an ASIN the customer saved from live research results. The
 * *_snapshot columns freeze the values seen at save time; the *_last
 * columns are updated by an explicit refresh (a fresh Pricing API call)
 * so the UI can show the change vs the snapshot honestly. Snapshots are
 * copies of REAL API responses — nothing here is seeded or invented. */
CREATE TABLE IF NOT EXISTS watchlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  external_id TEXT NOT NULL,                        -- ASIN
  title TEXT NOT NULL DEFAULT '',
  image_url TEXT,
  product_url TEXT,
  brand TEXT,
  price_snapshot_cents INTEGER,
  rank_snapshot INTEGER,
  price_last_cents INTEGER,
  rank_last INTEGER,
  last_checked_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(owner_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_watchlist_owner ON watchlist(owner_id, created_at);
`);

/* Keepa-style tracking + price/rank history (lib/history.js owns the
 * schema and all accessors). Snapshots are copies of REAL SP-API
 * responses captured at view/track time — never seeded or backfilled. */
const { TRACKING_SCHEMA } = require('./history');
db.exec(TRACKING_SCHEMA);

/* Product index (lib/products.js owns the schema and all accessors):
 * every product the app has seen via live research, ASIN views or bulk
 * ingestion, kept so the Product Finder can browse/filter/paginate our
 * own accumulated database instead of only the 20 results one live
 * SP-API call returns. ensureFts probes for FTS5 support and records
 * the outcome — search falls back to LIKE when it is unavailable. */
const productsLib = require('./products');
db.exec(productsLib.PRODUCTS_SCHEMA);
productsLib.ensureFts(db);

/* Plan entitlements (lib/plans.js owns the effective-plan rule): the
 * admin_actions audit table plus the comp/discount columns on users,
 * added via guarded ALTERs so existing databases migrate in place. */
const plansLib = require('./plans');
db.exec(plansLib.CUSTOMER_PLAN_SCHEMA);
plansLib.ensureUserPlanColumns(db);

module.exports = { db, DATA_DIR };
