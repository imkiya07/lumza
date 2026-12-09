'use strict';
/*
 * Lumza unified product model (Keepa / SellerAmp-style structure).
 *
 * buildProductModel(item, pricing, offers) merges the three normalized
 * SP-API pieces of an ASIN detail view — Catalog item, Competitive
 * Pricing, Item Offers — into ONE documented product object:
 *
 * {
 *   asin, title, brand, manufacturer, modelNumber,
 *   imageUrl, images[], productUrl, source,
 *   categoryRanks: [{ title, rank }],       // per-category sales ranks
 *   bestRank, bestRankTitle,
 *   currentPrice,      // cents — competitive landed price (or null)
 *   buyBoxPrice,       // cents — real Buy Box landed price (or null)
 *   lowestPrice,       // cents — lowest offer landed price (or null)
 *   offerCount,        // total offer listings (or null)
 *   currency,
 *   dimensions,        // structured package dims (falls back to item):
 *                      // { lengthIn, widthIn, heightIn, weightLb, weightGrams }
 *   dimensionsText,    // legacy human-readable { item, package } strings
 *   weightGrams,
 *   fees: {            // published-schedule ESTIMATES (labelled)
 *     referralPct, referralCategory, referralFeeCents,
 *     fbaFeeCents, fbaTier, label: 'estimate', basis
 *   },
 *   analysis: {        // SellerAmp-style block; profit filled by the
 *                      // server when the request supplies cost inputs
 *     referralPct, referralFeeCents, fbaFeeCents, fbaFeeReason, fbaTier,
 *     estimatedMonthlySales: { estimate, label: 'estimate', basis },
 *     profit: null | calculateProfit(...)
 *   },
 *   history: null | { points, firstCapturedAt, lastCapturedAt },
 *   // legacy passthrough fields the existing UI already consumes:
 *   ranks, pricing, offers, priceCents, listingPriceCents,
 *   shippingCents, totalOffers, packageDims, itemDims
 * }
 *
 * DATA HONESTY: every price/rank here is a real SP-API value or null.
 * fees/analysis figures derived from Amazon's published fee schedules
 * and the BSR model are always labelled estimates.
 */
const fees = require('./fees');
const history = require('./history');

const FEE_BASIS = "Amazon published fee schedule (US, 2025) — estimate";

function buildProductModel(item, pricing, offers) {
  const snap = history.extractSnapshotValues(item, pricing, offers);
  const currentPrice = snap.priceCents;
  const dims = item.packageDims || item.itemDims || null;
  const categoryName = item.bestRankTitle || (item.categoryRanks && item.categoryRanks[0] && item.categoryRanks[0].title) || null;
  const referral = fees.referralForCategory(categoryName, currentPrice);
  const referralFee = currentPrice != null ? fees.referralFeeCents(currentPrice, referral.pct, referral.minFeeCents) : null;
  const fba = fees.fbaFeeForDimensions(dims);
  const estSales = fees.estimateMonthlySales({ rank: item.bestRank, category: categoryName });
  const feeBlock = {
    referralPct: referral.pct,
    referralCategory: referral.category,
    referralCategoryMatched: referral.matched,
    referralFeeCents: referralFee,
    fbaFeeCents: fba.feeCents,
    fbaTier: fba.tier,
    label: 'estimate',
    basis: FEE_BASIS,
  };
  return {
    source: item.source || 'spapi',
    asin: item.asin,
    title: item.title,
    brand: item.brand,
    manufacturer: item.manufacturer,
    modelNumber: item.modelNumber,
    imageUrl: item.imageUrl,
    images: item.images,
    productUrl: item.productUrl,
    categoryRanks: item.categoryRanks || item.ranks || [],
    bestRank: item.bestRank,
    bestRankTitle: item.bestRankTitle,
    displayGroupTitle: item.displayGroupTitle || null,
    websiteDisplayGroup: item.websiteDisplayGroup || null,
    currentPrice,
    buyBoxPrice: snap.buyboxCents,
    lowestPrice: snap.lowestCents,
    offerCount: snap.totalOffers,
    currency: (pricing && pricing.currency) || 'USD',
    dimensions: dims,
    dimensionsText: item.dimensions || null,
    weightGrams: item.weightGrams,
    fees: feeBlock,
    analysis: {
      referralPct: referral.pct,
      referralCategory: referral.category,
      referralMinCents: referral.minFeeCents,
      referralFeeCents: referralFee,
      fbaFeeCents: fba.feeCents,
      fbaFeeReason: fba.reason,
      fbaTier: fba.tier,
      fbaBillableWeightLb: fba.billableWeightLb,
      estimatedMonthlySales: estSales,
      profit: null,
      label: 'estimate',
      basis: FEE_BASIS,
    },
    history: null,
    /* legacy passthrough */
    ranks: item.ranks,
    pricing: pricing || null,
    offers: offers || null,
    priceCents: currentPrice,
    listingPriceCents: pricing ? pricing.listingPriceCents : null,
    shippingCents: pricing ? pricing.shippingCents : null,
    totalOffers: snap.totalOffers,
    packageDims: item.packageDims || null,
    itemDims: item.itemDims || null,
  };
}

module.exports = { buildProductModel, FEE_BASIS };
