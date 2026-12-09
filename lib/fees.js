'use strict';
/*
 * Lumza fee & profit engine — SellerAmp-style, pure functions, no I/O.
 *
 * Everything here is computed from two STATIC tables transcribed from
 * Amazon's PUBLISHED fee schedules (US marketplace, 2025 non-peak):
 *   - the referral-fee schedule (percentage per category, minimum fees,
 *     and the low-price tiers for Beauty / Health / Baby / Grocery), and
 *   - the FBA fulfillment-fee schedule (size-tier classification +
 *     per-tier weight bands).
 * They are ESTIMATES by nature: Amazon changes the schedules, peak
 * pricing differs, and the exact category of a listing is Amazon's call.
 * Every consumer of this module must label the results "estimate" —
 * the same honesty rule as the Opportunity Score. Storage, inbound and
 * prep figures are the seller's own inputs, never invented here.
 *
 * All money is integer cents; percentages are plain numbers (15 = 15%).
 */

const numOrNull = (v) => {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const centsOr0 = (v) => {
  const n = numOrNull(v);
  return n == null ? 0 : Math.round(n);
};
const round2 = (n) => Math.round(n * 100) / 100;

/* ------------------------- referral fee schedule -------------------------- */
/*
 * Ordered rules — first match wins, matched case-insensitively against a
 * category / rank-title string (e.g. "Home & Kitchen", "Cooking
 * Utensils"). `lowPrice` encodes Amazon's published two-tier categories:
 * at or below the threshold price the lower percentage applies.
 * minFeeCents is Amazon's published per-item minimum referral fee.
 */
const REFERRAL_RULES = [
  { match: ['amazon device', 'device accessories', 'device accessory'], category: 'Amazon Device Accessories', pct: 45, minFeeCents: 30 },
  { match: ['jewelry', 'jewellery'], category: 'Jewelry', pct: 20, minFeeCents: 200 },
  { match: ['watch'], category: 'Watches', pct: 16, minFeeCents: 200 },
  { match: ['clothing', 'apparel'], category: 'Clothing & Accessories', pct: 17, minFeeCents: 30 },
  { match: ['electronics', 'computer', 'cell phone', 'wireless', 'headphone', 'camera', 'video game console'], category: 'Electronics', pct: 8, minFeeCents: 30 },
  { match: ['automotive', 'motorcycle', 'powersports'], category: 'Automotive & Powersports', pct: 12, minFeeCents: 30 },
  { match: ['furniture'], category: 'Furniture', pct: 15, minFeeCents: 100 },
  { match: ['beauty'], category: 'Beauty', pct: 15, minFeeCents: 30, lowPrice: { thresholdCents: 1000, pct: 8 } },
  { match: ['health', 'personal care'], category: 'Health & Personal Care', pct: 15, minFeeCents: 30, lowPrice: { thresholdCents: 1000, pct: 8 } },
  { match: ['baby'], category: 'Baby Products', pct: 15, minFeeCents: 30, lowPrice: { thresholdCents: 1000, pct: 8 } },
  { match: ['grocery', 'gourmet'], category: 'Grocery & Gourmet Food', pct: 15, minFeeCents: 30, lowPrice: { thresholdCents: 1500, pct: 8 } },
  { match: ['shoe', 'footwear'], category: 'Shoes, Handbags & Sunglasses', pct: 15, minFeeCents: 30 },
  { match: ['home', 'kitchen', 'dining', 'cooking', 'utensil', 'bedding', 'bath'], category: 'Home & Kitchen', pct: 15, minFeeCents: 30 },
  { match: ['toy', 'game'], category: 'Toys & Games', pct: 15, minFeeCents: 30 },
  { match: ['sport', 'outdoor'], category: 'Sports & Outdoors', pct: 15, minFeeCents: 30 },
  { match: ['pet'], category: 'Pet Supplies', pct: 15, minFeeCents: 30 },
  { match: ['book'], category: 'Books', pct: 15, minFeeCents: 30 },
  { match: ['office'], category: 'Office Products', pct: 15, minFeeCents: 30 },
  { match: ['industrial', 'scientific'], category: 'Industrial & Scientific', pct: 15, minFeeCents: 30 },
  { match: ['musical', 'instrument'], category: 'Musical Instruments', pct: 15, minFeeCents: 30 },
  { match: ['appliance'], category: 'Appliances', pct: 15, minFeeCents: 30 },
  { match: ['luggage', 'travel'], category: 'Luggage & Travel Gear', pct: 15, minFeeCents: 30 },
  { match: ['tool'], category: 'Tools & Home Improvement', pct: 15, minFeeCents: 30 },
];
const REFERRAL_DEFAULT = { category: 'Most categories (default)', pct: 15, minFeeCents: 30 };

/**
 * Resolve the referral fee for a category name at a given price.
 * Returns { pct, category, minFeeCents, matched } — `matched:false`
 * means no published category matched and the 15% default was used.
 * When priceCents is null the headline (higher) tier percentage is
 * returned for two-tier categories.
 */
function referralForCategory(categoryName, priceCents) {
  const hay = String(categoryName || '').toLowerCase();
  for (const rule of REFERRAL_RULES) {
    if (rule.match.some((m) => hay.includes(m))) {
      let pct = rule.pct;
      if (rule.lowPrice && priceCents != null && Number.isFinite(Number(priceCents)) && Number(priceCents) <= rule.lowPrice.thresholdCents) {
        pct = rule.lowPrice.pct;
      }
      return { pct, category: rule.category, minFeeCents: rule.minFeeCents, matched: true };
    }
  }
  return { ...REFERRAL_DEFAULT, matched: false };
}
function referralPctForCategory(categoryName, priceCents) {
  return referralForCategory(categoryName, priceCents).pct;
}
/** Referral fee in cents for a price, honoring the minimum fee. */
function referralFeeCents(priceCents, pct, minFeeCents) {
  const price = numOrNull(priceCents);
  if (price == null || price <= 0) return null;
  const p = numOrNull(pct);
  if (p == null) return null;
  const raw = Math.round((price * p) / 100);
  const min = minFeeCents == null ? 30 : Math.max(0, Math.round(Number(minFeeCents) || 0));
  return Math.max(min, raw);
}

/* --------------------------- FBA size tiers ------------------------------- */
/*
 * Size-tier limits (inches / pounds, US 2025 published):
 *   small standard: longest ≤15, median ≤12, shortest ≤0.75, weight ≤1 lb
 *   large standard: longest ≤18, median ≤14, shortest ≤8,  weight ≤20 lb
 *   large bulky:    longest ≤59, weight ≤50 lb
 *   extra-large:    everything else, priced in weight bands.
 * Dimensional weight (L×W×H / 139) applies to every tier except small
 * standard; the billable weight is max(actual, dimensional).
 */
function classifySizeTier(dims) {
  if (!dims || typeof dims !== 'object') return null;
  const L = numOrNull(dims.lengthIn);
  const W = numOrNull(dims.widthIn);
  const H = numOrNull(dims.heightIn);
  const weight = numOrNull(dims.weightLb);
  if (L == null || W == null || H == null || weight == null || L <= 0 || W <= 0 || H <= 0 || weight <= 0) return null;
  const sorted = [L, W, H].sort((a, b) => b - a);
  const [longest, median, shortest] = sorted;
  const dimWeightLb = Math.round(((L * W * H) / 139) * 1000) / 1000;
  let tier;
  if (longest <= 15 && median <= 12 && shortest <= 0.75 && weight <= 1) tier = 'small-standard';
  else if (longest <= 18 && median <= 14 && shortest <= 8 && weight <= 20) tier = 'large-standard';
  else if (longest <= 59 && weight <= 50) tier = 'large-bulky';
  else if (weight <= 50) tier = 'extra-large-0-50';
  else if (weight <= 70) tier = 'extra-large-50-70';
  else if (weight <= 150) tier = 'extra-large-70-150';
  else tier = 'extra-large-150-plus';
  const billableWeightLb = tier === 'small-standard' ? weight : Math.max(weight, dimWeightLb);
  return { tier, billableWeightLb: Math.round(billableWeightLb * 1000) / 1000, dimWeightLb, actualWeightLb: weight };
}

/* FBA fulfillment fees (cents), 2025 published non-peak schedule.
 * Small / large standard are weight-band tables (upper bound in lb);
 * above the last large-standard band the published per-half-pound
 * increment applies. Bulky / extra-large are base + per-lb formulas. */
const SIZE_TIER_LIMITS = {
  smallStandard: { longestIn: 15, medianIn: 12, shortestIn: 0.75, maxWeightLb: 1 },
  largeStandard: { longestIn: 18, medianIn: 14, shortestIn: 8, maxWeightLb: 20 },
  largeBulky: { longestIn: 59, maxWeightLb: 50 },
};
/* Base + per-lb formula params for the tiers without a band table.
 * freeLb is the weight up to which only the base applies. These mirror
 * the formulas in fbaFeeCents exactly; the /api/calc/reference endpoint
 * publishes them so the client-side calculator can reuse the same
 * published schedule honestly. */
const FBA_FORMULAS = {
  largeStandardAbove3Lb: { baseCents: 614, perHalfLbCents: 32 },
  largeBulky: { baseCents: 961, perLbCents: 38, freeLb: 1 },
  extraLarge: {
    '0-50': { baseCents: 2633, perLbCents: 38, freeLb: 1 },
    '50-70': { baseCents: 4159, perLbCents: 38, freeLb: 51 },
    '70-150': { baseCents: 5433, perLbCents: 38, freeLb: 71 },
    '150-plus': { baseCents: 19410, perLbCents: 19, freeLb: 151 },
  },
};
const SMALL_STANDARD_BANDS = [
  [0.125, 306], [0.25, 315], [0.375, 324], [0.5, 333],
  [0.625, 343], [0.75, 353], [0.875, 363], [1, 372],
];
const LARGE_STANDARD_BANDS = [
  [0.25, 368], [0.5, 390], [0.75, 415], [1, 455],
  [1.5, 503], [2, 542], [2.5, 587], [3, 614],
];
function fbaFeeCents(tier, billableWeightLb) {
  const lb = numOrNull(billableWeightLb);
  if (lb == null || lb <= 0) return null;
  if (tier === 'small-standard') {
    for (const [max, fee] of SMALL_STANDARD_BANDS) if (lb <= max) return fee;
    return null; // over 1 lb cannot be small standard
  }
  if (tier === 'large-standard') {
    for (const [max, fee] of LARGE_STANDARD_BANDS) if (lb <= max) return fee;
    if (lb > 20) return null;
    return 614 + 32 * Math.ceil((lb - 3) / 0.5); // +$0.32 per 0.5 lb above 3 lb
  }
  if (tier === 'large-bulky') return 961 + (lb > 1 ? 38 * Math.ceil(lb - 1) : 0);
  if (tier === 'extra-large-0-50') return 2633 + (lb > 1 ? 38 * Math.ceil(lb - 1) : 0);
  if (tier === 'extra-large-50-70') return 4159 + (lb > 51 ? 38 * Math.ceil(lb - 51) : 0);
  if (tier === 'extra-large-70-150') return 5433 + (lb > 71 ? 38 * Math.ceil(lb - 71) : 0);
  if (tier === 'extra-large-150-plus') return 19410 + (lb > 151 ? 19 * Math.ceil(lb - 151) : 0);
  return null;
}
/**
 * Full FBA lookup from package dimensions.
 * dims: { lengthIn, widthIn, heightIn, weightLb } (any may be null).
 * Returns { feeCents, tier, billableWeightLb, dimWeightLb } or
 * { feeCents: null, tier: null, reason } when Amazon did not provide
 * enough dimension data — never a guessed fee.
 */
function fbaFeeForDimensions(dims) {
  const c = classifySizeTier(dims);
  if (!c) {
    return { feeCents: null, tier: null, billableWeightLb: null, dimWeightLb: null, reason: 'Package dimensions or weight were not provided for this ASIN, so no FBA fee can be estimated.' };
  }
  const fee = fbaFeeCents(c.tier, c.billableWeightLb);
  if (fee == null) {
    return { feeCents: null, tier: c.tier, billableWeightLb: c.billableWeightLb, dimWeightLb: c.dimWeightLb, reason: 'This item falls outside the published FBA fee bands.' };
  }
  return { feeCents: fee, tier: c.tier, billableWeightLb: c.billableWeightLb, dimWeightLb: c.dimWeightLb, reason: null };
}

/* ------------------------------ profit math ------------------------------- */
/**
 * SellerAmp-style profit calculation. All money in cents.
 * input: { priceCents, costCents, shippingCents (inbound), prepCents,
 *          referralPct, referralMinCents (default 30), fbaFeeCents,
 *          storageCents, targetMarginPct (default 20) }
 * Returns nulls (never NaN) when the price is missing/invalid:
 * { revenue, referralFee, fbaFee, totalFees, totalCosts, netProfit,
 *   marginPct, roiPct, breakEvenPriceCents, maxCostForTargetMargin,
 *   targetMarginPct }
 * totalFees = referral + FBA + storage (Amazon-side);
 * totalCosts = product cost + inbound shipping + prep (seller-side);
 * netProfit = revenue − totalFees − totalCosts.
 * ROI is measured on the seller-side money in (totalCosts).
 * Break-even / max-cost treat the referral fee as purely percentage
 * (the $0.30 minimum is ignored there) — approximations, labelled as
 * estimates by callers.
 */
function calculateProfit(input) {
  const inp = input || {};
  const targetMarginPct = numOrNull(inp.targetMarginPct) != null ? Number(inp.targetMarginPct) : 20;
  const empty = {
    revenue: null, referralFee: null, fbaFee: null, totalFees: null, totalCosts: null,
    netProfit: null, marginPct: null, roiPct: null, breakEvenPriceCents: null,
    maxCostForTargetMargin: null, targetMarginPct,
  };
  const price = numOrNull(inp.priceCents);
  if (price == null || price < 0) return empty;
  const pct = numOrNull(inp.referralPct) != null ? Math.min(100, Math.max(0, Number(inp.referralPct))) : 15;
  const referralFee = price > 0 ? referralFeeCents(price, pct, inp.referralMinCents) : 0;
  const fbaFee = centsOr0(inp.fbaFeeCents);
  const storage = centsOr0(inp.storageCents);
  const cost = centsOr0(inp.costCents);
  const shipping = centsOr0(inp.shippingCents);
  const prep = centsOr0(inp.prepCents);
  const totalFees = referralFee + fbaFee + storage;
  const totalCosts = cost + shipping + prep;
  const netProfit = price - totalFees - totalCosts;
  const marginPct = price > 0 ? round2((netProfit / price) * 100) : null;
  const roiPct = totalCosts > 0 ? round2((netProfit / totalCosts) * 100) : null;
  const fixed = cost + shipping + prep + fbaFee + storage;
  const breakEvenPriceCents = pct < 100 ? Math.round(fixed / (1 - pct / 100)) : null;
  const maxCostForTargetMargin = Math.round(price * (1 - pct / 100 - targetMarginPct / 100) - (fbaFee + storage + shipping + prep));
  return {
    revenue: price, referralFee, fbaFee, totalFees, totalCosts, netProfit,
    marginPct, roiPct, breakEvenPriceCents, maxCostForTargetMargin, targetMarginPct,
  };
}

/* ------------------------- BSR → monthly sales ---------------------------- */
/*
 * Conservative published-style estimation curve: anchor points of
 * (category rank → estimated units/month), interpolated log-log
 * between anchors, scaled by a per-category multiplier. This is a
 * MODEL, not measured sales — the return always carries
 * label:'estimate' and callers must display it as one.
 */
const SALES_ANCHORS = [
  [10, 6000], [100, 2500], [500, 1200], [1000, 800], [5000, 320],
  [10000, 200], [25000, 110], [50000, 65], [100000, 38], [250000, 15],
  [500000, 8], [1000000, 4], [3000000, 1],
];
const SALES_MULTIPLIERS = [
  { match: ['electronics', 'computer', 'cell phone', 'wireless'], mult: 1.15 },
  { match: ['clothing', 'apparel', 'shoe', 'footwear'], mult: 1.1 },
  { match: ['beauty', 'health', 'personal care'], mult: 0.95 },
  { match: ['toy', 'game'], mult: 0.9 },
  { match: ['sport', 'outdoor'], mult: 0.85 },
];
function estimateMonthlySales(input) {
  const rank = numOrNull(input && input.rank);
  if (rank == null || rank <= 0) return { estimate: null, label: 'estimate', basis: null };
  const hay = String((input && input.category) || '').toLowerCase();
  let mult = 1;
  for (const m of SALES_MULTIPLIERS) if (m.match.some((s) => hay.includes(s))) { mult = m.mult; break; }
  const r = Math.max(1, rank);
  let base;
  if (r <= SALES_ANCHORS[0][0]) {
    base = SALES_ANCHORS[0][1];
  } else if (r >= SALES_ANCHORS[SALES_ANCHORS.length - 1][0]) {
    base = SALES_ANCHORS[SALES_ANCHORS.length - 1][1];
  } else {
    base = SALES_ANCHORS[SALES_ANCHORS.length - 1][1];
    for (let i = 0; i < SALES_ANCHORS.length - 1; i++) {
      const [r0, s0] = SALES_ANCHORS[i];
      const [r1, s1] = SALES_ANCHORS[i + 1];
      if (r >= r0 && r <= r1) {
        const t = (Math.log(r) - Math.log(r0)) / (Math.log(r1) - Math.log(r0));
        base = Math.exp(Math.log(s0) + t * (Math.log(s1) - Math.log(s0)));
        break;
      }
    }
  }
  return {
    estimate: Math.max(0, Math.round(base * mult)),
    label: 'estimate',
    basis: 'Conservative BSR curve (published-style model)',
  };
}

module.exports = {
  REFERRAL_RULES, REFERRAL_DEFAULT,
  referralForCategory, referralPctForCategory, referralFeeCents,
  classifySizeTier, fbaFeeCents, fbaFeeForDimensions,
  SMALL_STANDARD_BANDS, LARGE_STANDARD_BANDS,
  SIZE_TIER_LIMITS, FBA_FORMULAS,
  calculateProfit,
  estimateMonthlySales, SALES_ANCHORS,
};
