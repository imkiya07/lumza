'use strict';
/*
 * Lumza product index — our OWN browsable product database.
 *
 * The live SP-API returns at most 20 results per call; a research tool
 * that can only ever show those 20 cannot grow. This module keeps every
 * product the app has ever seen (from live keyword research, ASIN views
 * and admin bulk ingestion) in a `products` table, so the Product
 * Finder can browse, filter and paginate the accumulated index
 * server-side — thousands today, millions by design (indexed queries,
 * FTS search, bounded page sizes; nothing is ever loaded wholesale).
 *
 * Search: a `products_fts` FTS5 table (title/brand/category) when the
 * libsql build ships FTS5; otherwise a LIKE fallback over the indexed
 * columns. Detection happens once per db handle and never crashes the
 * app — search just gets slower, never wrong.
 *
 * DATA HONESTY: rows are copies of real provider responses. A field a
 * provider did not return stays NULL; re-ingesting a product refreshes
 * its metrics but never erases a known value with a NULL.
 *
 * All functions take the app's db handle (lib/db.js) as the first
 * argument, like lib/history.js, so the module is unit-testable.
 */

const PRODUCTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS products (
  marketplace_id TEXT NOT NULL,
  asin TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  brand TEXT,
  category TEXT,
  image_url TEXT,
  price_cents INTEGER,
  buybox_cents INTEGER,
  lowest_cents INTEGER,
  total_offers INTEGER,
  best_rank INTEGER,
  rating REAL,
  review_count INTEGER,
  source TEXT NOT NULL DEFAULT 'spapi',
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (marketplace_id, asin)
);
CREATE INDEX IF NOT EXISTS idx_products_rank ON products(best_rank);
CREATE INDEX IF NOT EXISTS idx_products_price ON products(price_cents);
CREATE INDEX IF NOT EXISTS idx_products_brand ON products(brand);
CREATE INDEX IF NOT EXISTS idx_products_updated ON products(updated_at);
CREATE INDEX IF NOT EXISTS idx_products_mid_price ON products(marketplace_id, price_cents);
CREATE INDEX IF NOT EXISTS idx_products_mid_category ON products(marketplace_id, category);
CREATE INDEX IF NOT EXISTS idx_products_mid_brand ON products(marketplace_id, brand);
`;

const DEFAULT_MARKETPLACE_ID = 'ATVPDKIKX0DER';

/* ------------------------------ FTS setup --------------------------------- */
/* WeakMap<db, boolean> — whether products_fts exists for that handle. */
const ftsState = new WeakMap();

function ensureFts(db) {
  if (ftsState.has(db)) return ftsState.get(db);
  let ok = false;
  try {
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS products_fts USING fts5(
      asin UNINDEXED, marketplace_id UNINDEXED, title, brand, category
    )`);
    // Prove it answers a query (some builds accept the DDL but lack the
    // module at query time).
    db.prepare("SELECT asin FROM products_fts WHERE products_fts MATCH 'lumzaftprobe' LIMIT 1").all();
    ok = true;
  } catch (e) {
    ok = false;
  }
  ftsState.set(db, ok);
  return ok;
}
function ftsAvailable(db) {
  return ensureFts(db);
}

const FTS_DELETE_SQL = 'DELETE FROM products_fts WHERE asin=? AND marketplace_id=?';
const FTS_INSERT_SQL = 'INSERT INTO products_fts (asin, marketplace_id, title, brand, category) VALUES (?,?,?,?,?)';

/* ------------------------------ row mapping ------------------------------- */
const strOrNull = (v, max) => {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max || 300) : null;
};
const intOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
};
const numOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/*
 * Category source priority — every candidate is a name Amazon itself
 * returned; nothing is ever inferred or invented:
 *   1. displayGroupTitle — the sales-rank display group's title,
 *      Amazon's own department name (e.g. "Kitchen & Dining");
 *   2. bestRankTitle — the best rank's title, usually a classification
 *      (browse-node) name (e.g. "Cooking Utensils");
 *   3. websiteDisplayGroup — the summary's display-group code.
 * Null when Amazon provided none of the three.
 */
function categoryFor(item) {
  if (!item) return null;
  return strOrNull(item.displayGroupTitle, 160)
    || strOrNull(item.bestRankTitle, 160)
    || strOrNull(item.websiteDisplayGroup, 160);
}

/**
 * Map a normalized catalog item (lib/amazon-spapi.js) plus its optional
 * Competitive Pricing entry into a products-table row. Used by bulk
 * ingestion and by keyword research (whose items already carry the
 * pricing fields — pass them through as the pricing arg).
 */
function rowFromItem(item, pricing) {
  if (!item || !item.asin) return null;
  const p = pricing || {};
  return {
    asin: String(item.asin).slice(0, 20),
    title: item.title || '',
    brand: strOrNull(item.brand, 160),
    category: categoryFor(item),
    imageUrl: strOrNull(item.imageUrl, 1000),
    priceCents: intOrNull(p.priceCents),
    buyboxCents: intOrNull(p.buyboxCents),
    lowestCents: intOrNull(p.lowestCents),
    totalOffers: intOrNull(p.totalOffers),
    bestRank: intOrNull(item.bestRank != null ? item.bestRank : p.bestRank),
    rating: numOrNull(p.rating),
    reviewCount: intOrNull(p.reviewCount),
  };
}

/** Map the unified product model (lib/product.js) into a row. */
function rowFromProductModel(product) {
  if (!product || !product.asin) return null;
  return {
    asin: String(product.asin).slice(0, 20),
    title: product.title || '',
    brand: strOrNull(product.brand, 160),
    category: categoryFor(product),
    imageUrl: strOrNull(product.imageUrl, 1000),
    priceCents: intOrNull(product.currentPrice),
    buyboxCents: intOrNull(product.buyBoxPrice),
    lowestCents: intOrNull(product.lowestPrice),
    totalOffers: intOrNull(product.offerCount),
    bestRank: intOrNull(product.bestRank),
    rating: null,
    reviewCount: null,
  };
}

function productRowOut(r) {
  if (!r) return null;
  return {
    asin: r.asin,
    marketplaceId: r.marketplace_id,
    title: r.title,
    brand: r.brand,
    category: r.category,
    /* researchCard renders bestRankTitle; the index calls it category. */
    bestRankTitle: r.category,
    imageUrl: r.image_url,
    productUrl: `https://www.amazon.com/dp/${r.asin}`,
    priceCents: r.price_cents,
    buyboxCents: r.buybox_cents,
    lowestCents: r.lowest_cents,
    totalOffers: r.total_offers,
    bestRank: r.best_rank,
    rating: r.rating,
    reviewCount: r.review_count,
    source: r.source,
    firstSeenAt: r.first_seen_at,
    updatedAt: r.updated_at,
  };
}

/* -------------------------------- upsert ---------------------------------- */
const UPSERT_SQL = `
INSERT INTO products (marketplace_id, asin, title, brand, category, image_url,
  price_cents, buybox_cents, lowest_cents, total_offers, best_rank,
  rating, review_count, source, first_seen_at, updated_at)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))
ON CONFLICT(marketplace_id, asin) DO UPDATE SET
  title = COALESCE(NULLIF(excluded.title, ''), products.title),
  brand = COALESCE(excluded.brand, products.brand),
  category = COALESCE(excluded.category, products.category),
  image_url = COALESCE(excluded.image_url, products.image_url),
  price_cents = COALESCE(excluded.price_cents, products.price_cents),
  buybox_cents = COALESCE(excluded.buybox_cents, products.buybox_cents),
  lowest_cents = COALESCE(excluded.lowest_cents, products.lowest_cents),
  total_offers = COALESCE(excluded.total_offers, products.total_offers),
  best_rank = COALESCE(excluded.best_rank, products.best_rank),
  rating = COALESCE(excluded.rating, products.rating),
  review_count = COALESCE(excluded.review_count, products.review_count),
  source = excluded.source,
  updated_at = datetime('now')
`;

/**
 * Bulk-upsert normalized rows (from rowFromItem / rowFromProductModel).
 * `marketplaceId` is stamped on every row. Returns how many rows were
 * written (the input row count, once the write path completes).
 *
 * WRITE PATH — no hand-rolled BEGIN/COMMIT. Against the live Turso
 * (Hrana) database an explicit `exec('BEGIN') … exec('COMMIT')` pair
 * fails with "cannot commit - no transaction is active": the remote
 * protocol does not keep a transaction open across separate exec
 * calls, so every statement autocommitted and the COMMIT threw. The
 * whole statement list (product upserts + FTS delete/insert sync) is
 * therefore submitted as ONE `db.batch([...])` — the libsql client's
 * remote-safe atomic path — and if batch is unavailable on the handle
 * or throws, the same statements run sequentially (plain awaits of
 * prepare().run(), the path every other live write in this app uses).
 * Correctness first: this function never surfaces the Hrana commit
 * error.
 *
 * FTS sync needs the STORED row (the upsert's COALESCE rules mean the
 * merged title/brand/category can differ from the incoming row), so
 * the merge is computed in JS from reads taken BEFORE the batch —
 * replicating UPSERT_SQL's semantics exactly: a non-empty title wins,
 * any other field wins when non-NULL, otherwise the stored value is
 * kept.
 */
function upsertProducts(db, rows, source, marketplaceId) {
  const mid = marketplaceId || DEFAULT_MARKETPLACE_ID;
  const src = source === 'brightdata' ? 'brightdata' : 'spapi';
  const clean = (Array.isArray(rows) ? rows : []).filter((r) => r && r.asin);
  if (!clean.length) return 0;
  const norm = clean.map((r) => ({
    asin: String(r.asin).slice(0, 20),
    title: String(r.title || '').slice(0, 500),
    brand: strOrNull(r.brand, 160),
    category: strOrNull(r.category, 160),
    imageUrl: strOrNull(r.imageUrl, 1000),
    priceCents: intOrNull(r.priceCents),
    buyboxCents: intOrNull(r.buyboxCents),
    lowestCents: intOrNull(r.lowestCents),
    totalOffers: intOrNull(r.totalOffers),
    bestRank: intOrNull(r.bestRank),
    rating: numOrNull(r.rating),
    reviewCount: intOrNull(r.reviewCount),
  }));

  const useFts = ftsAvailable(db);
  /* Merged (post-upsert) title/brand/category per ASIN, for FTS sync.
   * Duplicate ASINs within one call chain through the same map, in
   * input order, exactly as sequential upserts would land. */
  const merged = new Map();
  if (useFts) {
    const getStmt = db.prepare('SELECT title, brand, category FROM products WHERE marketplace_id=? AND asin=?');
    for (const r of norm) {
      if (!merged.has(r.asin)) {
        const cur = getStmt.get(mid, r.asin);
        merged.set(r.asin, {
          title: cur ? cur.title || '' : '',
          brand: cur ? cur.brand || null : null,
          category: cur ? cur.category || null : null,
        });
      }
      const m = merged.get(r.asin);
      if (r.title) m.title = r.title;
      if (r.brand != null) m.brand = r.brand;
      if (r.category != null) m.category = r.category;
    }
  }

  const stmts = [];
  for (const r of norm) {
    stmts.push({
      sql: UPSERT_SQL,
      args: [mid, r.asin, r.title, r.brand, r.category, r.imageUrl,
        r.priceCents, r.buyboxCents, r.lowestCents, r.totalOffers,
        r.bestRank, r.rating, r.reviewCount, src],
    });
  }
  if (useFts) {
    for (const r of norm) {
      const m = merged.get(r.asin);
      stmts.push({ sql: FTS_DELETE_SQL, args: [r.asin, mid] });
      stmts.push({ sql: FTS_INSERT_SQL, args: [r.asin, mid, m.title || '', m.brand || '', m.category || ''] });
    }
  }

  if (typeof db.batch === 'function') {
    try {
      db.batch(stmts);
      return norm.length;
    } catch (e) { /* batch unavailable/broken on this handle — fall through to sequential writes */ }
  }
  const prepared = new Map();
  for (const s of stmts) {
    if (!prepared.has(s.sql)) prepared.set(s.sql, db.prepare(s.sql));
    prepared.get(s.sql).run(...s.args);
  }
  return norm.length;
}

/* -------------------------------- search ---------------------------------- */
const SORTS = {
  rank: 'ORDER BY (p.best_rank IS NULL), p.best_rank ASC, p.asin ASC',
  'price-asc': 'ORDER BY (p.price_cents IS NULL), p.price_cents ASC, p.asin ASC',
  'price-desc': 'ORDER BY (p.price_cents IS NULL), p.price_cents DESC, p.asin ASC',
  newest: 'ORDER BY p.updated_at DESC, p.asin ASC',
};

function ftsQueryFor(q) {
  const tokens = String(q).split(/\s+/).map((t) => t.replace(/"/g, '')).filter(Boolean).slice(0, 8);
  if (!tokens.length) return null;
  return tokens.map((t) => `"${t}"*`).join(' ');
}
function likePattern(q) {
  return `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * The one filter builder shared by search and facets. `exclude` drops
 * a single facet dimension ('brand' | 'category') so a facet list can
 * be computed against every OTHER active filter — the standard
 * faceted-search behaviour, and what keeps the counts honest when a
 * search is already narrowed.
 */
function buildFilter(db, o, exclude) {
  const where = [];
  const params = [];
  let from = 'FROM products p';
  if (o.marketplaceId) { where.push('p.marketplace_id = ?'); params.push(String(o.marketplaceId)); }
  const q = o.q != null ? String(o.q).trim() : '';
  if (q) {
    const ftsQuery = ftsAvailable(db) ? ftsQueryFor(q) : null;
    if (ftsQuery) {
      from = `FROM products p JOIN products_fts
        ON products_fts.asin = p.asin AND products_fts.marketplace_id = p.marketplace_id`;
      // FTS5 requires the MATCH left operand to be the FTS table name.
      where.push('products_fts MATCH ?');
      params.push(ftsQuery);
    } else {
      const pat = likePattern(q);
      where.push("(p.title LIKE ? ESCAPE '\\' OR p.brand LIKE ? ESCAPE '\\' OR p.category LIKE ? ESCAPE '\\' OR p.asin LIKE ? ESCAPE '\\')");
      params.push(pat, pat, pat, pat);
    }
  }
  if (exclude !== 'brand' && o.brand) { where.push('LOWER(p.brand) = LOWER(?)'); params.push(String(o.brand)); }
  if (exclude !== 'category' && o.category) { where.push('LOWER(p.category) = LOWER(?)'); params.push(String(o.category)); }
  const minPrice = intOrNull(o.minPriceCents);
  const maxPrice = intOrNull(o.maxPriceCents);
  if (minPrice != null) { where.push('p.price_cents >= ?'); params.push(minPrice); }
  if (maxPrice != null) { where.push('p.price_cents <= ?'); params.push(maxPrice); }
  const maxRank = intOrNull(o.maxRank);
  if (maxRank != null) { where.push('p.best_rank IS NOT NULL AND p.best_rank <= ?'); params.push(maxRank); }
  return { from, whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

/* ------------------------- cursor (keyset) paging ------------------------- */
/*
 * Page/OFFSET paging degrades linearly as the table grows — at a
 * million rows, page 10,000 reads and discards 480k rows. Cursor mode
 * instead remembers the sort-key tuple of the last row served and
 * asks for rows strictly after it, which the composite indexes answer
 * in O(pageSize) at any depth. The ordering is made total (unique) by
 * the (asin, marketplace_id) tiebreak — the table's primary key — so a
 * cursor walk can never skip or repeat a row. NULL sort values sort
 * LAST in every direction (matching the page-mode ORDER BYs) via
 * sentinel keys: +2^31-1 for ascending, -1 for price-descending.
 *
 * A cursor is an opaque base64url JSON token: { s: sort, k: key value,
 * a: asin, m: marketplace_id }. It carries no query state — changing
 * filters or sort starts a fresh walk (the client simply omits it).
 */
const CURSOR_SORTS = {
  rank: { expr: 'COALESCE(p.best_rank, 2147483647)', dir: 'ASC', raw: (r) => (r.best_rank == null ? 2147483647 : r.best_rank) },
  'price-asc': { expr: 'COALESCE(p.price_cents, 2147483647)', dir: 'ASC', raw: (r) => (r.price_cents == null ? 2147483647 : r.price_cents) },
  'price-desc': { expr: 'COALESCE(p.price_cents, -1)', dir: 'DESC', raw: (r) => (r.price_cents == null ? -1 : r.price_cents) },
  newest: { expr: 'p.updated_at', dir: 'DESC', raw: (r) => r.updated_at },
};
function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}
function decodeCursor(s) {
  if (typeof s !== 'string' || !s) return null;
  try {
    const o = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
    return o && typeof o === 'object' && typeof o.a === 'string' ? o : null;
  } catch (e) { return null; }
}

/**
 * Server-side search over the product index. All filters parameterized;
 * pageSize defaults to 48 and is capped at 100 so a page is always a
 * bounded read no matter how large the table grows.
 *
 * Two paging modes:
 *  - page mode (default): { page } + LIMIT/OFFSET, response
 *    { total, page, pageSize, items } — kept for CSV export and the
 *    small bounded reads that use it.
 *  - cursor mode (opts.cursor is a string; '' starts a walk): keyset
 *    pagination, response { total, page: null, pageSize, items,
 *    nextCursor, hasMore }. `total` is the exact COUNT(*) over the
 *    same filters in both modes.
 */
function searchProducts(db, opts) {
  const o = opts || {};
  const pageSize = Math.min(100, Math.max(1, intOrNull(o.pageSize) || 48));
  const sort = SORTS[o.sort] ? o.sort : 'rank';
  const f = buildFilter(db, o, null);
  const totalRow = db.prepare(`SELECT COUNT(*) AS n ${f.from} ${f.whereSql}`).get(...f.params);
  const total = totalRow ? Number(totalRow.n) || 0 : 0;

  if (typeof o.cursor === 'string') {
    const cs = CURSOR_SORTS[sort];
    const cur = decodeCursor(o.cursor);
    let whereSql = f.whereSql;
    const params = [...f.params];
    if (cur && cur.s === sort && cur.k != null) {
      const cmp = cs.dir === 'ASC' ? '>' : '<';
      const pred = `((${cs.expr} ${cmp} ?) OR (${cs.expr} = ? AND p.asin > ?) OR (${cs.expr} = ? AND p.asin = ? AND p.marketplace_id > ?))`;
      whereSql = whereSql ? `${whereSql} AND ${pred}` : `WHERE ${pred}`;
      params.push(cur.k, cur.k, cur.a, cur.k, cur.a, String(cur.m || ''));
    }
    const rows = db.prepare(
      `SELECT p.* ${f.from} ${whereSql} ORDER BY ${cs.expr} ${cs.dir}, p.asin ASC, p.marketplace_id ASC LIMIT ?`
    ).all(...params, pageSize + 1);
    const hasMore = rows.length > pageSize;
    const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
    const last = pageRows[pageRows.length - 1];
    return {
      total, page: null, pageSize,
      items: pageRows.map(productRowOut),
      nextCursor: hasMore && last ? encodeCursor({ s: sort, k: cs.raw(last), a: last.asin, m: last.marketplace_id }) : null,
      hasMore,
    };
  }

  const page = Math.max(1, intOrNull(o.page) || 1);
  const rows = db.prepare(
    `SELECT p.* ${f.from} ${f.whereSql} ${SORTS[sort]} LIMIT ? OFFSET ?`
  ).all(...f.params, pageSize, (page - 1) * pageSize);
  return { total, page, pageSize, items: rows.map(productRowOut) };
}

/* -------------------------------- facets ---------------------------------- */
/**
 * Facet counts for the Finder. With no filter options this is the
 * historical behaviour (whole-index brand/category counts). With
 * filters, each facet list is counted against every OTHER active
 * filter (brand facets ignore the brand filter, category facets
 * ignore the category filter) so the numbers always describe the
 * current search honestly. `total` is the exact count of products
 * matching ALL filters together.
 */
function productFacets(db, opts) {
  const o = opts || {};
  const facetRows = (column, exclude) => {
    const f = buildFilter(db, o, exclude);
    const notNull = `p.${column} IS NOT NULL AND p.${column} <> ''`;
    const whereSql = f.whereSql ? `${f.whereSql} AND ${notNull}` : `WHERE ${notNull}`;
    return db.prepare(
      `SELECT p.${column} AS name, COUNT(*) AS n ${f.from} ${whereSql}
       GROUP BY LOWER(p.${column}) ORDER BY n DESC, name ASC LIMIT 50`
    ).all(...f.params);
  };
  const all = buildFilter(db, o, null);
  const totalRow = db.prepare(`SELECT COUNT(*) AS n ${all.from} ${all.whereSql}`).get(...all.params);
  return {
    brands: facetRows('brand', 'brand').map((r) => ({ brand: r.name, count: Number(r.n) || 0 })),
    categories: facetRows('category', 'category').map((r) => ({ category: r.name, count: Number(r.n) || 0 })),
    total: totalRow ? Number(totalRow.n) || 0 : 0,
  };
}

/* --------------------------------- stats ---------------------------------- */
function productStats(db) {
  const totalRow = db.prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS last_at FROM products').get();
  const marketplaces = db.prepare(
    'SELECT marketplace_id AS mid, COUNT(*) AS n FROM products GROUP BY marketplace_id ORDER BY n DESC'
  ).all();
  const sources = db.prepare(
    'SELECT source AS src, COUNT(*) AS n FROM products GROUP BY source ORDER BY n DESC'
  ).all();
  return {
    totalProducts: totalRow ? Number(totalRow.n) || 0 : 0,
    marketplaces: marketplaces.map((r) => ({ marketplaceId: r.mid, count: Number(r.n) || 0 })),
    lastIngestAt: totalRow ? totalRow.last_at : null,
    sources: sources.map((r) => ({ source: r.src, count: Number(r.n) || 0 })),
  };
}

module.exports = {
  PRODUCTS_SCHEMA,
  DEFAULT_MARKETPLACE_ID,
  ensureFts,
  ftsAvailable,
  categoryFor,
  rowFromItem,
  rowFromProductModel,
  productRowOut,
  upsertProducts,
  searchProducts,
  productFacets,
  productStats,
  encodeCursor,
  decodeCursor,
};
