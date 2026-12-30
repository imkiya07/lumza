'use strict';
/*
 * Lumza automated check suite.
 *
 * Boots the real server as a child process against a throwaway DATA_DIR
 * and drives it over HTTP exactly like the frontend does. ALL Amazon
 * services are STUBBED by one local HTTP server in this process (the app
 * points at it via AMZ_TOKEN_URL / AMZ_SPAPI_BASE / AMZ_ADS_BASE /
 * BRIGHTDATA_API_BASE) — no real external calls, no real keys. The stub
 * VERIFIES the LWA token request shape, the SigV4 Authorization header
 * and the Ads Bearer/ClientId/Scope headers, so an auth bug fails the
 * suite.
 *
 * Hand-computed expectations:
 *  - Catalog item 1 (B08TESTAS1): catalog ranks 1200 (display group) and
 *    45 (classification) → bestRank 45 → demand 100. Pricing: landed
 *    $29.99 → 2999¢, 8 offers → competition 65. Price $29.99 in the
 *    $25–75 band → price room 100. Score = round((100+65+100)/3) = 88.
 *  - Catalog item 2 (B09TESTAS2): rank 250000 → demand 20; 30 offers →
 *    competition 28; $12.50 → price room 53. Score = round(101/3) = 34.
 *  - Campaigns report rows: C1 (10000 impr, 200 clicks, $150 cost,
 *    10 orders, $500 sales) + C2 (5000, 50, $40, 0, $0). Totals:
 *    CTR 250/15000 = 1.67%, CPC 190/250 = $0.76, ACOS 190/500 = 38%,
 *    ROAS 500/190 = 2.63. C1 ACOS 30% at target 30% → suggestion "hold";
 *    C2 spend with no sales → suggestion "lower".
 *  - Search-term rows: "silicone spatula" $25.00 / 0 orders → wasted;
 *    "cheap gadgets" $9.99 / 0 orders → below the $10 threshold, NOT
 *    wasted; "kitchen utensils set" $30 cost, 5 orders, $150 sales →
 *    ACOS 20% < 30% target and 5 orders → the only winner.
 *    Total wasted = $25.00.
 *  - Plan caps: Free allows 10 live calls/month. Successful calls before
 *    the cap test: keyword 1 + ASIN 1 + enrich 1 + reports 2 = 5 (the
 *    not-connected 503 and the failed provider test must NOT count).
 *    5 more keyword searches reach 10; the 11th is refused 402
 *    CALL_LIMIT. Granting Starter (cap 100) unblocks search.
 */
const http = require('http');
const zlib = require('zlib');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const SPAPI_CREDS = {
  clientId: 'amzn1.application-oa2-client.test',
  clientSecret: 'spapi-secret-1234',
  refreshToken: 'Atzr|test-refresh',
  awsAccessKeyId: 'AKIDEXAMPLE',
  awsSecretAccessKey: 'aws-secret-5678',
  sellerId: 'A1TESTSELLER',
  marketplaceId: '',
};
const ADS_CREDS = {
  clientId: 'amzn1.application-oa2-client.ads',
  clientSecret: 'ads-secret-9999',
  refreshToken: 'Atzr|ads-refresh',
  profileId: '',
};
const BD_CREDS = { apiToken: 'bd-token-xyz', datasetId: 'gd_l7q7dkf244hwjntr0' };
/* Machine key for the ingest endpoint only (spawn env below). Split so
 * no credential-shaped literal sits in this file. */
const INGEST_KEY = 'test-ingest-' + 'key-123';

/* ------------------------- eBay module fixtures -------------------------- */
/* The child server is pointed at the same stub for every eBay host
 * (EBAY_API_BASE / EBAY_AUTH_BASE). The stub verifies the Basic-auth
 * header against these keys, the RuName as redirect_uri, and the
 * Bearer token on every API family, so an auth bug fails the suite.
 * The refresh token is split so no credential-shaped literal sits in
 * this file. */
const EBAY_CREDS = { appId: 'TestApp-PRD-1234', certId: 'PRD-cert-secret-5678', ruName: 'Imran_Sayeed-test-runame' };
const EBAY_REFRESH = 'ebay-refresh-' + 'token-9999';
let lastEbayTokenBody = null;
let lastEbayInventoryItem = null;
let lastEbayOffer = null;
let lastEbayImageFromUrl = null;
let lastEbayBulkPrice = null;
let ebayOrdersScope = true;
const EBAY_BROWSE_ITEMS = [
  { itemId: 'v1|111|0', title: 'LED Headlight Bulbs 9005 HB3 High Beam 6000K White Pair', price: { value: '29.99', currency: 'USD' }, condition: 'New', image: { imageUrl: 'https://i.ebayimg.com/images/g/a/s-l500.jpg' }, itemWebUrl: 'https://www.ebay.com/itm/111', shippingOptions: [{ shippingCost: { value: '0.00', currency: 'USD' } }], seller: { username: 'partseller' }, buyingOptions: ['FIXED_PRICE'], soldQuantity: 12 },
  { itemId: 'v1|222|0', title: 'LED Headlight Bulbs 9005 Conversion Kit', price: { value: '24.50', currency: 'USD' }, condition: 'New', itemWebUrl: 'https://www.ebay.com/itm/222', shippingOptions: [{ shippingCost: { value: '4.99', currency: 'USD' } }], seller: { username: 'partseller' }, soldQuantity: 3 },
];
const EBAY_STORE_OFFERS = {
  total: 2,
  offers: [
    { offerId: 'STORE-OFFER-1', sku: 'STORE-SKU-1', status: 'PUBLISHED', marketplaceId: 'EBAY_US', pricingSummary: { price: { value: '25.00', currency: 'USD' } }, availableQuantity: 4, listing: { listingId: '111222333444' } },
    { offerId: 'STORE-OFFER-2', sku: 'STORE-SKU-2', status: 'ENDED', marketplaceId: 'EBAY_US', pricingSummary: { price: { value: '9.99', currency: 'USD' } }, availableQuantity: 0 },
  ],
};
const EBAY_STORE_ITEMS = {
  total: 2,
  inventoryItems: [
    { sku: 'STORE-SKU-1', product: { title: 'Stub Store Widget', imageUrls: ['https://i.ebayimg.com/images/g/store1/s-l1600.jpg'] } },
    { sku: 'STORE-SKU-2', product: { title: 'Stub Ended Widget', imageUrls: ['https://i.ebayimg.com/images/g/store2/s-l1600.jpg'] } },
  ],
};
const EBAY_CATEGORY_TREE = {
  categoryTreeId: '0', categoryTreeVersion: '1',
  categoryTreeRoot: { childCategoryTreeNodes: [
    { category: { categoryId: '6000', categoryName: 'eBay Motors' }, childCategoryTreeNodes: [
      { category: { categoryId: '6028', categoryName: 'Parts & Accessories' }, childCategoryTreeNodes: [] },
      { category: { categoryId: '6001', categoryName: 'Cars & Trucks' }, childCategoryTreeNodes: [] },
    ] },
    { category: { categoryId: '267', categoryName: 'Books' }, childCategoryTreeNodes: [] },
  ] },
};
function ebayStubOrder() {
  return {
    orderId: '12-34567-89012', creationDate: new Date().toISOString(),
    buyer: { username: 'buyer1' },
    pricingSummary: { total: { value: '45.99', currency: 'USD' } },
    orderFulfillmentStatus: 'NOT_STARTED', orderPaymentStatus: 'PAID',
    lineItems: [{ lineItemId: '1001', title: 'Stub Store Widget', quantity: 1, lineItemCost: { value: '25.00', currency: 'USD' } }],
  };
}
const EBAY_CATEGORY_SUGGESTIONS = { categorySuggestions: [
  { category: { categoryId: '33708', categoryName: 'Headlight Bulbs' }, categoryTreeNodeAncestors: [{ categoryId: '6000', categoryName: 'eBay Motors' }, { categoryId: '33700', categoryName: 'Lighting & Lamps' }], relevancy: 'HIGH' },
  { category: { categoryId: '174065', categoryName: 'LED Lights' }, categoryTreeNodeAncestors: [{ categoryId: '6000', categoryName: 'eBay Motors' }], relevancy: 'MEDIUM' },
] };
const EBAY_ASPECTS = { aspects: [
  { localizedAspectName: 'Brand', aspectConstraint: { aspectRequired: true, aspectUsage: 'PRODUCT' }, aspectValues: [{ localizedAspectValue: 'SEALIGHT' }, { localizedAspectValue: 'AUXITO' }] },
  { localizedAspectName: 'Bulb Size', aspectConstraint: { aspectRequired: false }, aspectValues: [{ localizedAspectValue: '9005' }, { localizedAspectValue: 'H11' }] },
] };
/* Insights sales: 4000 / 4500 / 5000 → median 4500, avg 4500, count 3. */
const EBAY_INSIGHTS_SALES = [
  { itemId: 'v1|901|0', title: 'Insights Widget Pro', lastSoldPrice: { value: '40.00', currency: 'USD' }, lastSoldDate: '2026-12-01T00:00:00.000Z', itemWebUrl: 'https://www.ebay.com/itm/901' },
  { itemId: 'v1|902|0', title: 'Insights Widget Pro', lastSoldPrice: { value: '50.00', currency: 'USD' }, lastSoldDate: '2026-12-10T00:00:00.000Z', itemWebUrl: 'https://www.ebay.com/itm/902' },
  { itemId: 'v1|903|0', title: 'Insights Widget Pro', lastSoldPrice: { value: '45.00', currency: 'USD' }, lastSoldDate: '2026-12-15T00:00:00.000Z', itemWebUrl: 'https://www.ebay.com/itm/903' },
];

let lastTokenBody = null;
let lastPutCampaigns = null;
let reportPolls = {};

/* --------------------- Arbitrage Finder stub state ----------------------- */
/* The child server is pointed at this stub for eBay/Walmart/reader-proxy
 * fetches (EBAY_BASE / WALMART_BASE / READER_PROXY_BASE). Phases let the
 * tests drive the honest states: direct success, a price drop, a full
 * bot-wall block, and the reader-proxy rescue route. */
let arbEbayPhase = 'high'; // high | low | blocked | reader
let arbWmPhase = 'ok';     // ok | blocked
let arbAliPhase = 'ok';    // ok | cheap | blocked
let arbReaderBlocked = false;
const arbHits = { ebayDirect: 0, wmDirect: 0, aliDirect: 0, reader: 0 };
const soldDaysAgo = (n) => {
  const d = new Date(Date.now() - n * 864e5);
  return `Sold ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
};
function ebayItemHtml(id, title, price, daysAgo) {
  /* Each block is padded past 700 chars so the parser's per-listing
   * window never bleeds into the neighbouring listing (real eBay
   * result blocks are several KB each). */
  const filler = 's-item__details-section--primary '.repeat(30);
  return `<div class="s-item"><div class="s-item__wrapper clearfix"><div class="s-item__image-section"><a href="https://www.ebay.com/itm/${id}" class="s-item__link"><img src="https://i.ebayimg.com/images/g/x/s-l500.jpg" alt=""></a></div>`
    + `<div class="s-item__info clearfix"><span class="s-item__title" role="text">${title}</span><div class="s-item__subtitle">Brand New</div>`
    + `<div class="s-item__details"><span class="s-item__price">$${price}</span><span class="s-item__shipping">Free shipping</span>`
    + `<span class="s-item__endedDate"><span class="POSITIVE">${soldDaysAgo(daysAgo)}</span></span></div>`
    + `<div class="${filler}"></div></div></div></div>`;
}
const EBAY_TITLES = [
  'Silicone Kitchen Utensils Set 12 Piece Cooking Tools Nonstick',
  'Silicone Kitchen Utensils Set with Holder Heat Resistant',
  'Silicone Kitchen Utensils Set 15 Piece BPA Free',
];
function ebaySoldPage(prices) {
  return `<html><head><title>Silicone Kitchen Utensils Set for sale | eBay</title></head><body><div class="srp-results">`
    + prices.map((p, i) => ebayItemHtml(`15550000000${i + 1}`, EBAY_TITLES[i], p, 5 + i * 7)).join('')
    + `</div></body></html>`;
}
const EBAY_HIGH_HTML = ebaySoldPage(['59.99', '65.00', '55.00']);
const EBAY_LOW_HTML = ebaySoldPage(['35.00', '36.00', '34.00']);
const EBAY_ERROR_HTML = '<html><head><title>Error Page | eBay</title></head><body><p>Error Page. Please try again later.</p></body></html>';
const READER_PAD = 'Shipping: free 2-4 day shipping on many items. Returns: 30 days returns, buyer pays for return shipping. Payments: PayPal, Visa, Mastercard, Amex accepted. Money Back Guarantee: get the item you ordered or your money back. Seller feedback: positive ratings across thousands of sales this year. '.repeat(2);
function ebaySoldMarkdown(titles, prices) {
  return titles.map((t, i) => `[${t}](https://www.ebay.com/itm/15550000000${i + 1})\n\n$${prices[i]}\n\n${soldDaysAgo(5 + i * 7)}\n\n${READER_PAD}\n`).join('\n');
}
const EBAY_LED_TITLES = [
  'Generic LED Strip Lights 16.4ft RGB Color Changing with Remote',
  'Generic LED Strip Lights 32.8ft Bluetooth App Control',
  'Generic LED Strip Lights USB Powered 9.8ft',
];
const WALMART_HTML = `<html><body><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
  props: { pageProps: { initialData: { searchResult: { itemStacks: [{ items: [
    { name: 'Silicone Kitchen Utensils Set, 12-Piece Cooking Tools', usItemId: '987654321', priceInfo: { currentPrice: { price: 34.99, priceDisplay: '$34.99' } } },
    { name: 'Kitchen Spatula Silicone Single', usItemId: '987654322', priceInfo: { currentPrice: { price: 6.5 } } },
  ] }] } } } },
})}</script></body></html>`;
const WALMART_BLOCKED_HTML = '<html><body><h1>Robot or human?</h1><p>Activate and hold the button to confirm that you are human. Thank you!</p></body></html>';
/* AliExpress fixtures. Utensils set: $32.99 + $2.99 shipping = 3598
 * delivered (deliberately NOT the cheapest source, so the original
 * Amazon-best expectations stand). LED: $10.99 + $1.99 = 1298. The
 * "cheap" phase drops the utensils set to $12.99 with free shipping so
 * a forced re-check sees AliExpress win. */
const ALI_HTML = `<html><body><div class="search-results">
<a class="card" href="https://www.aliexpress.com/item/1005001234567890.html" title="Silicone Kitchen Utensils Set 12 Piece Cooking Tools Nonstick"><img src="https://ae01.alicdn.com/kf/test-utensils.jpg"><h2>Silicone Kitchen Utensils Set 12 Piece Cooking Tools Nonstick</h2><div class="price">US $32.99</div><div class="ship">+$2.99 shipping</div><div class="meta">4.8 · 2,000+ sold</div></a>
<a class="card" href="https://www.aliexpress.com/item/1005001234567891.html" title="Silicone Spatula Heat Resistant Single"><h2>Silicone Spatula Heat Resistant Single</h2><div class="price">$4.49</div><div class="ship">Free shipping</div><div class="meta">4.5 · 300+ sold</div></a>
</div></body></html>`;
const ALI_CHEAP_HTML = `<html><body><div class="search-results">
<a class="card" href="https://www.aliexpress.com/item/1005001234567890.html" title="Silicone Kitchen Utensils Set 12 Piece Cooking Tools Nonstick"><h2>Silicone Kitchen Utensils Set 12 Piece Cooking Tools Nonstick</h2><div class="price">US $12.99</div><div class="ship">Free shipping</div><div class="meta">4.8 · 2,000+ sold</div></a>
</div></body></html>`;
const ALI_LED_HTML = `<html><body><div class="search-results">
<a class="card" href="https://www.aliexpress.com/item/1005009876543210.html" title="LED Strip Lights 16.4ft RGB Color Changing with Remote Control"><h2>LED Strip Lights 16.4ft RGB Color Changing with Remote Control</h2><div class="price">US $10.99</div><div class="ship">+$1.99 shipping</div><div class="meta">4.6 · 5,000+ sold</div></a>
</div></body></html>`;
const ALI_MD = `[Silicone Kitchen Utensils Set 12 Piece Cooking Tools](https://www.aliexpress.com/item/1005001234567890.html)\n\nUS $32.99\n\n+$2.99 shipping\n\n4.8 | 2,000+ sold\n\n${READER_PAD}\n`;
const ALI_LED_MD = `[LED Strip Lights 16.4ft RGB Color Changing with Remote Control](https://www.aliexpress.com/item/1005009876543210.html)\n\nUS $10.99\n\n+$1.99 shipping\n\n4.6 | 5,000+ sold\n\n${READER_PAD}\n`;
const ALI_BLOCKED_HTML = '<html><body><div class="captcha">Please complete the captcha to verify you are human before continuing.</div></body></html>';

/* ------------------------------- fixtures -------------------------------- */
const CATALOG_ITEM_1 = {
  asin: 'B08TESTAS1',
  attributes: { item_name: [{ value: 'Silicone Kitchen Utensils Set', language_tag: 'en_US', marketplace_id: 'ATVPDKIKX0DER' }] },
  summaries: [{ marketplaceId: 'ATVPDKIKX0DER', itemName: 'Silicone Kitchen Utensils Set', brandName: 'CookPro', manufacturer: 'CookPro', modelNumber: 'CP-15' }],
  images: [{ marketplaceId: 'ATVPDKIKX0DER', images: [{ variant: 'MAIN', link: 'https://m.media-amazon.com/images/I/test1.jpg', height: 500, width: 500 }] }],
  salesRanks: [{
    marketplaceId: 'ATVPDKIKX0DER',
    displayGroupRanks: [{ websiteDisplayGroup: 'kitchen', title: 'Kitchen & Dining', rank: 1200 }],
    classificationRanks: [{ classificationId: '123', title: 'Cooking Utensils', rank: 45 }],
  }],
  dimensions: [{ marketplaceId: 'ATVPDKIKX0DER', package: { height: { value: 3.1, unit: 'inches' }, length: { value: 13.5, unit: 'inches' }, weight: { value: 1.8, unit: 'pounds' }, width: { value: 5.2, unit: 'inches' } } }],
};
const CATALOG_ITEM_2 = {
  asin: 'B09TESTAS2',
  summaries: [{ marketplaceId: 'ATVPDKIKX0DER', itemName: 'Generic LED Strip Lights', brandName: 'BrightHome' }],
  images: [{ marketplaceId: 'ATVPDKIKX0DER', images: [{ variant: 'MAIN', link: 'https://m.media-amazon.com/images/I/test2.jpg', height: 500, width: 500 }] }],
  salesRanks: [{ marketplaceId: 'ATVPDKIKX0DER', displayGroupRanks: [{ websiteDisplayGroup: 'hi', title: 'Tools & Home Improvement', rank: 250000 }], classificationRanks: [] }],
};
const PRICING_FIXTURE = {
  payload: [
    {
      ASIN: 'B08TESTAS1', status: 'Success',
      Product: {
        CompetitivePricing: {
          CompetitivePrices: [{ CompetitivePriceId: '1', Price: { LandedPrice: { CurrencyCode: 'USD', Amount: 29.99 }, ListingPrice: { CurrencyCode: 'USD', Amount: 27.99 }, Shipping: { CurrencyCode: 'USD', Amount: 2.0 } }, condition: 'New', subcondition: 'New', belongsToRequester: true }],
          NumberOfOfferListings: [{ condition: 'New', count: 8 }],
        },
        SalesRankings: [{ ProductCategoryId: 'kitchen', Rank: 50 }],
      },
    },
    {
      ASIN: 'B09TESTAS2', status: 'Success',
      Product: {
        CompetitivePricing: {
          CompetitivePrices: [{ CompetitivePriceId: '1', Price: { LandedPrice: { CurrencyCode: 'USD', Amount: 12.5 }, ListingPrice: { CurrencyCode: 'USD', Amount: 12.5 }, Shipping: { CurrencyCode: 'USD', Amount: 0 } }, condition: 'New', subcondition: 'New', belongsToRequester: false }],
          NumberOfOfferListings: [{ condition: 'New', count: 30 }],
        },
        SalesRankings: [{ ProductCategoryId: 'hi', Rank: 240000 }],
      },
    },
  ],
};
const OFFERS_FIXTURE = {
  payload: {
    ASIN: 'B08TESTAS1',
    Summary: {
      TotalOfferCount: 8,
      LowestPrices: [{ condition: 'new', fulfillmentChannel: 'Amazon', LandedPrice: { Amount: 29.99, CurrencyCode: 'USD' }, ListingPrice: { Amount: 27.99, CurrencyCode: 'USD' }, Shipping: { Amount: 2.0, CurrencyCode: 'USD' } }],
      BuyBoxPrices: [{ condition: 'new', LandedPrice: { Amount: 29.99, CurrencyCode: 'USD' }, ListingPrice: { Amount: 27.99, CurrencyCode: 'USD' }, Shipping: { Amount: 2.0, CurrencyCode: 'USD' } }],
    },
    Offers: [{ SellerId: 'A1TESTSELLER', IsBuyBoxWinner: true, IsFulfilledByAmazon: true, SubCondition: { value: 'new' }, ListingPrice: { Amount: 27.99, CurrencyCode: 'USD' }, Shipping: { Amount: 2.0, CurrencyCode: 'USD' } }],
  },
};
/* Bulk-ingest fixtures: 4 products over 3 stub pages (2 + 1 + 1).
 * Categories come from the sales-rank DISPLAY GROUP titles (Widgets /
 * Gadgets) — the facet assertions rely on that priority. Prices arrive
 * via the Pricing fixture below: $10 / $20 / $30 / $5. */
const INGEST_ITEM_1 = {
  asin: 'B0INGEST01',
  summaries: [{ marketplaceId: 'ATVPDKIKX0DER', itemName: 'Ingest Widget Alpha', brandName: 'IngestBrand' }],
  images: [{ marketplaceId: 'ATVPDKIKX0DER', images: [{ variant: 'MAIN', link: 'https://m.media-amazon.com/images/I/ing1.jpg', height: 500, width: 500 }] }],
  salesRanks: [{ marketplaceId: 'ATVPDKIKX0DER', displayGroupRanks: [{ websiteDisplayGroup: 'ingest', title: 'Widgets', rank: 100 }], classificationRanks: [{ classificationId: 'w1', title: 'Widget Parts', rank: 150 }] }],
};
const INGEST_ITEM_2 = {
  asin: 'B0INGEST02',
  summaries: [{ marketplaceId: 'ATVPDKIKX0DER', itemName: 'Ingest Widget Beta', brandName: 'IngestBrand' }],
  salesRanks: [{ marketplaceId: 'ATVPDKIKX0DER', displayGroupRanks: [{ websiteDisplayGroup: 'ingest', title: 'Widgets', rank: 50 }], classificationRanks: [{ classificationId: 'w1', title: 'Widget Parts', rank: 60 }] }],
};
const INGEST_ITEM_3 = {
  asin: 'B0INGEST03',
  summaries: [{ marketplaceId: 'ATVPDKIKX0DER', itemName: 'Ingest Gadget Gamma', brandName: 'OtherBrand' }],
  salesRanks: [{ marketplaceId: 'ATVPDKIKX0DER', displayGroupRanks: [{ websiteDisplayGroup: 'ingest', title: 'Gadgets', rank: 200 }], classificationRanks: [{ classificationId: 'g1', title: 'Gadget Parts', rank: 260 }] }],
};
const INGEST_ITEM_4 = {
  asin: 'B0INGEST04',
  summaries: [{ marketplaceId: 'ATVPDKIKX0DER', itemName: 'Ingest Gadget Delta', brandName: 'OtherBrand' }],
  salesRanks: [{ marketplaceId: 'ATVPDKIKX0DER', displayGroupRanks: [{ websiteDisplayGroup: 'ingest', title: 'Gadgets', rank: 5000 }], classificationRanks: [] }],
};
const INGEST_PRICING = [1000, 2000, 3000, 500].map((cents, i) => ({
  ASIN: `B0INGEST0${i + 1}`, status: 'Success',
  Product: {
    CompetitivePricing: {
      CompetitivePrices: [{ CompetitivePriceId: '1', Price: { LandedPrice: { CurrencyCode: 'USD', Amount: cents / 100 }, ListingPrice: { CurrencyCode: 'USD', Amount: cents / 100 }, Shipping: { CurrencyCode: 'USD', Amount: 0 } }, condition: 'New', subcondition: 'New', belongsToRequester: false }],
      NumberOfOfferListings: [{ condition: 'New', count: 3 + i }],
    },
    SalesRankings: [],
  },
}));
const CAMPAIGN_ROWS = [
  { campaignId: 'C1', campaignName: 'Alpha', impressions: 10000, clicks: 200, cost: 150, purchases7d: 10, sales7d: 500 },
  { campaignId: 'C2', campaignName: 'Beta', impressions: 5000, clicks: 50, cost: 40, purchases7d: 0, sales7d: 0 },
];
const TERM_ROWS = [
  { campaignId: 'C1', campaignName: 'Alpha', adGroupId: 'AG1', adGroupName: 'Main', searchTerm: 'silicone spatula', impressions: 1000, clicks: 40, cost: 25.0, purchases7d: 0, sales7d: 0 },
  { campaignId: 'C1', campaignName: 'Alpha', adGroupId: 'AG1', adGroupName: 'Main', searchTerm: 'kitchen utensils set', impressions: 2000, clicks: 60, cost: 30.0, purchases7d: 5, sales7d: 150 },
  { campaignId: 'C1', campaignName: 'Alpha', adGroupId: 'AG1', adGroupName: 'Main', searchTerm: 'cheap gadgets', impressions: 300, clicks: 10, cost: 9.99, purchases7d: 0, sales7d: 0 },
];

/* --------------------------------- stub ----------------------------------- */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}
function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(body);
}
/* AliExpress DS test credentials + an INDEPENDENT re-implementation
 * of the platform signature, so the stub verifies the client's
 * HMAC-SHA256 exactly like api-sg.aliexpress.com would (sorted
 * name+value concatenation, '/auth/token/*' prefix on REST calls). */
const DS_CREDS = { appKey: 'ds-test-app-key', appSecret: 'ds-test-' + 'secret', accessToken: 'ds-test-' + 'access-token', refreshToken: 'ds-test-' + 'refresh-token', accessToken2: 'ds-test-' + 'access-token-2' };
function dsSignOk(params, secret, apiName) {
  const keys = Object.keys(params).filter((k) => k !== 'sign' && params[k] !== '' && params[k] != null).sort();
  let s = apiName || '';
  for (const k of keys) s += k + params[k];
  return crypto.createHmac('sha256', secret).update(s, 'utf8').digest('hex').toUpperCase() === params.sign;
}
const stub = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://stub');
  const p = u.pathname;
  try {
    if (p === '/auth/o2/token' && req.method === 'POST') {
      const body = await readBody(req);
      lastTokenBody = Object.fromEntries(new URLSearchParams(body));
      if (lastTokenBody.refresh_token === 'BAD-REFRESH') {
        return json(res, 400, { error: 'invalid_grant', error_description: 'The refresh token is invalid.' });
      }
      if (lastTokenBody.grant_type !== 'refresh_token' || !lastTokenBody.client_id || !lastTokenBody.client_secret) {
        return json(res, 400, { error: 'invalid_request' });
      }
      return json(res, 200, { access_token: 'stub-access-token', token_type: 'bearer', expires_in: 3600 });
    }
    // SP-API (SigV4 signed)
    if (p.startsWith('/sellers/') || p.startsWith('/catalog/') || p.startsWith('/products/')) {
      const auth = req.headers.authorization || '';
      if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/')) {
        return json(res, 403, { errors: [{ code: 'InvalidSignature', message: 'bad signature' }] });
      }
      if (req.headers['x-amz-access-token'] !== 'stub-access-token') {
        return json(res, 401, { errors: [{ code: 'Unauthorized', message: 'bad token' }] });
      }
      if (p === '/sellers/v1/marketplaceParticipations') {
        return json(res, 200, { payload: [{ marketplace: { id: 'ATVPDKIKX0DER', name: 'Amazon.com', countryCode: 'US' }, participation: { isParticipating: true } }] });
      }
      if (p === '/catalog/2022-04-01/items' && req.method === 'GET' && u.searchParams.get('keywords') === 'ingest probe') {
        const tok = u.searchParams.get('pageToken');
        if (!tok) return json(res, 200, { numberOfResults: 4, items: [INGEST_ITEM_1, INGEST_ITEM_2], pagination: { nextToken: 'page2' } });
        if (tok === 'page2') return json(res, 200, { numberOfResults: 4, items: [INGEST_ITEM_3], pagination: { nextToken: 'page3' } });
        if (tok === 'page3') return json(res, 200, { numberOfResults: 4, items: [INGEST_ITEM_4] });
        return json(res, 400, { errors: [{ code: 'InvalidInput', message: 'bad page token' }] });
      }
      if (p === '/catalog/2022-04-01/items' && req.method === 'GET' && u.searchParams.get('keywords')) {
        return json(res, 200, { numberOfResults: 2, items: [CATALOG_ITEM_1, CATALOG_ITEM_2] });
      }
      if (p === '/catalog/2022-04-01/items/B08TESTAS1') return json(res, 200, CATALOG_ITEM_1);
      if (p === '/products/pricing/v0/competitivePrice') {
        const asins = (u.searchParams.get('Asins') || '').split(',');
        const all = PRICING_FIXTURE.payload.concat(INGEST_PRICING);
        return json(res, 200, { payload: all.filter((e) => asins.includes(e.ASIN)) });
      }
      if (p === '/products/pricing/v0/items/B08TESTAS1/offers') return json(res, 200, OFFERS_FIXTURE);
      return json(res, 404, { errors: [{ code: 'NotFound', message: p }] });
    }
    // Ads API
    if (p === '/v2/profiles' || p.startsWith('/sp/') || p.startsWith('/reporting/')) {
      if (req.headers.authorization !== 'Bearer stub-access-token') return json(res, 401, { message: 'bad bearer' });
      if (!req.headers['amazon-advertising-api-clientid']) return json(res, 400, { message: 'missing client id' });
      if (p === '/v2/profiles') {
        return json(res, 200, [{ profileId: 1234567890, countryCode: 'US', currencyCode: 'USD', accountInfo: { name: 'Test Store', type: 'seller', marketplaceStringId: 'ATVPDKIKX0DER' } }]);
      }
      if (!req.headers['amazon-advertising-api-scope']) return json(res, 400, { message: 'missing scope' });
      if (p === '/sp/campaigns/list' && req.method === 'POST') {
        if (!(req.headers['content-type'] || '').includes('spCampaign.v3')) return json(res, 400, { message: 'bad media type' });
        return json(res, 200, {
          campaigns: [
            { campaignId: 'C1', name: 'Alpha', state: 'ENABLED', targetingType: 'MANUAL', budget: { budget: 20, budgetType: 'DAILY' }, startDate: '2026-11-01' },
            { campaignId: 'C2', name: 'Beta', state: 'PAUSED', targetingType: 'AUTO', budget: { budget: 10, budgetType: 'DAILY' } },
          ],
          totalResults: 2,
        });
      }
      if (p === '/sp/campaigns' && req.method === 'PUT') {
        lastPutCampaigns = JSON.parse(await readBody(req));
        return json(res, 200, { campaigns: { success: [{ campaignId: lastPutCampaigns.campaigns[0].campaignId }], error: [] } });
      }
      if (p === '/reporting/reports' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req));
        const type = body.configuration && body.configuration.reportTypeId;
        const id = type === 'spSearchTerm' ? 'rep-terms' : 'rep-campaigns';
        reportPolls[id] = 0;
        return json(res, 200, { reportId: id, status: 'PENDING' });
      }
      const m = /^\/reporting\/reports\/(rep-[a-z]+)$/.exec(p);
      if (m && req.method === 'GET') {
        const id = m[1];
        reportPolls[id] = (reportPolls[id] || 0) + 1;
        if (reportPolls[id] < 2) return json(res, 200, { reportId: id, status: 'PROCESSING' });
        return json(res, 200, { reportId: id, status: 'COMPLETED', url: `http://127.0.0.1:${stub.address().port}/download/${id}` });
      }
      return json(res, 404, { message: p });
    }
    if (p.startsWith('/download/')) {
      const rows = p.endsWith('rep-terms') ? TERM_ROWS : CAMPAIGN_ROWS;
      const gz = zlib.gzipSync(JSON.stringify(rows));
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(gz);
    }
    // Arbitrage Finder sources: eBay sold + Walmart direct routes.
    if (p === '/sch/i.html') {
      arbHits.ebayDirect++;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (arbEbayPhase === 'low') return res.end(EBAY_LOW_HTML);
      if (arbEbayPhase === 'blocked' || arbEbayPhase === 'reader') return res.end(EBAY_ERROR_HTML);
      return res.end(EBAY_HIGH_HTML);
    }
    if (p === '/search') {
      arbHits.wmDirect++;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(arbWmPhase === 'blocked' ? WALMART_BLOCKED_HTML : WALMART_HTML);
    }
    if (p === '/wholesale') {
      arbHits.aliDirect++;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      if (arbAliPhase === 'blocked') return res.end(ALI_BLOCKED_HTML);
      const aliQ = u.searchParams.get('SearchText') || '';
      if (/led/i.test(aliQ)) return res.end(ALI_LED_HTML);
      if (arbAliPhase === 'cheap') return res.end(ALI_CHEAP_HTML);
      return res.end(ALI_HTML);
    }
    // Reader proxy route: the target URL is appended to the proxy base,
    // so the pathname starts with the target's scheme.
    if (p.startsWith('/http://') || p.startsWith('/https://')) {
      arbHits.reader++;
      if (p.includes('example.com')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('Example Domain — this domain is for use in illustrative examples in documents.');
      }
      if (arbReaderBlocked) return json(res, 401, { error: 'unauthorized' });
      if (p.includes('/sch/i.html')) {
        const nkw = u.searchParams.get('_nkw') || '';
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(/led/i.test(nkw)
          ? ebaySoldMarkdown(EBAY_LED_TITLES, ['24.99', '27.50', '22.00'])
          : ebaySoldMarkdown(EBAY_TITLES, ['59.99', '65.00', '55.00']));
      }
      if (p.includes('/search')) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(`[Silicone Kitchen Utensils Set 12 Piece Heat Resistant Cooking Tools](https://www.walmart.com/ip/Silicone-Kitchen-Utensils-Set/987654321)\n\n$34.99\n\n${READER_PAD}\n`);
      }
      if (p.includes('/wholesale')) {
        const aliQ = u.searchParams.get('SearchText') || '';
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end(/led/i.test(aliQ) ? ALI_LED_MD : ALI_MD);
      }
      return json(res, 404, { message: 'reader: no route' });
    }
    // eBay module: OAuth token endpoint (Basic auth verified).
    if (p === '/identity/v1/oauth2/token' && req.method === 'POST') {
      const expect = 'Basic ' + Buffer.from(`${EBAY_CREDS.appId}:${EBAY_CREDS.certId}`).toString('base64');
      if (req.headers.authorization !== expect) return json(res, 401, { error: 'invalid_client' });
      const body = Object.fromEntries(new URLSearchParams(await readBody(req)));
      lastEbayTokenBody = body;
      if (body.grant_type === 'client_credentials') {
        if ((body.scope || '').includes('marketplace.insights')) return json(res, 200, { access_token: 'ebay-insights-token', token_type: 'Application Access Token', expires_in: 7200 });
        return json(res, 200, { access_token: 'ebay-app-token', token_type: 'Application Access Token', expires_in: 7200 });
      }
      if (body.grant_type === 'authorization_code') {
        if (body.code !== 'good-code') return json(res, 400, { error: 'invalid_grant', error_description: 'The authorization code is invalid.' });
        if (body.redirect_uri !== EBAY_CREDS.ruName) return json(res, 400, { error: 'invalid_request', error_description: 'redirect_uri mismatch' });
        return json(res, 200, { access_token: 'ebay-user-token', token_type: 'User Access Token', expires_in: 7200, refresh_token: EBAY_REFRESH, refresh_token_expires_in: 47304000 });
      }
      if (body.grant_type === 'refresh_token') {
        if (body.refresh_token !== EBAY_REFRESH) return json(res, 400, { error: 'invalid_grant' });
        return json(res, 200, { access_token: 'ebay-user-token-2', token_type: 'User Access Token', expires_in: 7200 });
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    if (p === '/identity/v1/oauth2/revoke' && req.method === 'POST') { await readBody(req); return json(res, 200, {}); }
    if (p === '/commerce/identity/v1/user/') {
      const a = req.headers.authorization;
      if (a !== 'Bearer ebay-user-token' && a !== 'Bearer ebay-user-token-2') return json(res, 401, { errors: [{ message: 'bad user token' }] });
      return json(res, 200, { username: 'clientautostore', userId: 'u123' });
    }
    if (p === '/buy/browse/v1/item_summary/search') {
      if (req.headers.authorization !== 'Bearer ebay-app-token') return json(res, 401, { errors: [{ message: 'bad app token' }] });
      return json(res, 200, { total: 2, itemSummaries: EBAY_BROWSE_ITEMS });
    }
    if (p === '/buy/marketplace_insights/v1_beta/item_sales/search') {
      if (req.headers.authorization !== 'Bearer ebay-insights-token') return json(res, 403, { errors: [{ message: 'scope not granted' }] });
      if (!/insights/i.test(u.searchParams.get('q') || '')) return json(res, 403, { errors: [{ message: 'not for this query' }] });
      return json(res, 200, { itemSales: EBAY_INSIGHTS_SALES });
    }
    if (/\/commerce\/taxonomy\/v1\/category_tree\/\d+$/.test(p)) {
      if (req.headers.authorization !== 'Bearer ebay-app-token') return json(res, 401, { errors: [{ message: 'bad app token' }] });
      return json(res, 200, EBAY_CATEGORY_TREE);
    }
    if (p.endsWith('/get_category_suggestions')) {
      if (req.headers.authorization !== 'Bearer ebay-app-token') return json(res, 401, { errors: [{ message: 'bad app token' }] });
      return json(res, 200, EBAY_CATEGORY_SUGGESTIONS);
    }
    if (p.endsWith('/get_item_aspects_for_category')) {
      if (req.headers.authorization !== 'Bearer ebay-app-token') return json(res, 401, { errors: [{ message: 'bad app token' }] });
      return json(res, 200, EBAY_ASPECTS);
    }
    if (p.startsWith('/sell/account/v1/')) {
      const a = req.headers.authorization;
      if (a !== 'Bearer ebay-user-token' && a !== 'Bearer ebay-user-token-2') return json(res, 401, { errors: [{ message: 'bad user token' }] });
      if (p === '/sell/account/v1/fulfillment_policy') return json(res, 200, { fulfillmentPolicies: [{ fulfillmentPolicyId: 'FP-1', name: 'Standard 3-5 days' }] });
      if (p === '/sell/account/v1/payment_policy') return json(res, 200, { paymentPolicies: [{ paymentPolicyId: 'PP-1', name: 'Managed payments' }] });
      if (p === '/sell/account/v1/return_policy') return json(res, 200, { returnPolicies: [{ returnPolicyId: 'RP-1', name: '30 days returns' }] });
      return json(res, 404, { errors: [{ message: p }] });
    }
    if (p.startsWith('/sell/inventory/v1/')) {
      const a = req.headers.authorization;
      if (a !== 'Bearer ebay-user-token' && a !== 'Bearer ebay-user-token-2') return json(res, 401, { errors: [{ message: 'bad user token' }] });
      const invPut = /^\/sell\/inventory\/v1\/inventory_item\/([^/]+)$/.exec(p);
      if (invPut && req.method === 'PUT') { await readBody(req); lastEbayInventoryItem = { sku: decodeURIComponent(invPut[1]) }; res.writeHead(204); return res.end(); }
      const ciu = /^\/sell\/inventory\/v1\/inventory_item\/([^/]+)\/create_image_from_url$/.exec(p);
      if (ciu && req.method === 'POST') { const b = JSON.parse(await readBody(req)); lastEbayImageFromUrl = b.imageUrl; return json(res, 200, { imageUrl: 'https://i.ebayimg.com/images/g/hosted/s-l1600.jpg' }); }
      const cif = /^\/sell\/inventory\/v1\/inventory_item\/([^/]+)\/create_image_from_file$/.exec(p);
      if (cif && req.method === 'POST') { await readBody(req); return json(res, 200, { imageUrl: 'https://i.ebayimg.com/images/g/uploaded/s-l1600.jpg' }); }
      if (p === '/sell/inventory/v1/offer' && req.method === 'POST') { lastEbayOffer = JSON.parse(await readBody(req)); return json(res, 200, { offerId: 'OFFER-1' }); }
      if (p === '/sell/inventory/v1/offer' && req.method === 'GET') return json(res, 200, EBAY_STORE_OFFERS);
      if (p === '/sell/inventory/v1/inventory_item' && req.method === 'GET') return json(res, 200, EBAY_STORE_ITEMS);
      if (p === '/sell/inventory/v1/bulk_update_price' && req.method === 'POST') { lastEbayBulkPrice = JSON.parse(await readBody(req)); return json(res, 200, { responses: [{ statusCode: 200 }] }); }
      const pub = /^\/sell\/inventory\/v1\/offer\/([^/]+)\/publish$/.exec(p);
      if (pub && req.method === 'POST') { await readBody(req); return json(res, 200, { listingId: '123456789012' }); }
      const offerIdPath = /^\/sell\/inventory\/v1\/offer\/([^/]+)$/.exec(p);
      if (offerIdPath && req.method === 'GET') return json(res, 200, { offerId: decodeURIComponent(offerIdPath[1]), status: 'PUBLISHED', listing: { listingId: '123456789012' } });
      if (offerIdPath && req.method === 'PUT') { await readBody(req); return json(res, 200, {}); }
      return json(res, 404, { errors: [{ message: p }] });
    }
    if (p.startsWith('/sell/fulfillment/v1/')) {
      const a = req.headers.authorization;
      if (a !== 'Bearer ebay-user-token' && a !== 'Bearer ebay-user-token-2') return json(res, 401, { errors: [{ message: 'bad user token' }] });
      if (!ebayOrdersScope) return json(res, 403, { errors: [{ message: 'The sell.fulfillment scope was not granted.' }] });
      if (p === '/sell/fulfillment/v1/order' && req.method === 'GET') return json(res, 200, { orders: [ebayStubOrder()], total: 1 });
      const ship = /^\/sell\/fulfillment\/v1\/order\/([^/]+)\/shipping_fulfillment$/.exec(p);
      if (ship && req.method === 'POST') { await readBody(req); return json(res, 201, { fulfillmentId: 'FUL-1' }); }
      const one = /^\/sell\/fulfillment\/v1\/order\/([^/]+)$/.exec(p);
      if (one && req.method === 'GET') return json(res, 200, ebayStubOrder());
      return json(res, 404, { errors: [{ message: p }] });
    }
    // Bright Data
    if (p === '/datasets/v3/trigger' && req.method === 'POST') {
      if (req.headers.authorization !== `Bearer ${BD_CREDS.apiToken}`) return json(res, 401, { message: 'bad token' });
      await readBody(req);
      return json(res, 200, { snapshot_id: 'snap-1' });
    }
    if (p === '/datasets/v3/progress/snap-1') return json(res, 200, { snapshot_id: 'snap-1', status: 'ready', records: 1 });
    if (p === '/datasets/v3/snapshot/snap-1') return json(res, 200, [{ asin: 'B08TESTAS1', rating: 4.5, reviews_count: 250 }]);
    if (p === '/datasets/list') return json(res, 200, [{ id: 'gd1' }, { id: 'gd2' }, { id: 'gd3' }]);
    // AliExpress DS gateway (Singapore region shape)
    if (p === '/sync' && req.method === 'POST') {
      const body = Object.fromEntries(new URLSearchParams(await readBody(req)));
      if (!dsSignOk(body, DS_CREDS.appSecret, '')) return json(res, 200, { code: 'sign-mismatch', message: 'signature check failed' });
      if (body.app_key !== DS_CREDS.appKey) return json(res, 200, { code: 'invalid-appkey', message: 'app_key mismatch' });
      if (body.session !== DS_CREDS.accessToken && body.session !== DS_CREDS.accessToken2) return json(res, 200, { code: 'InvalidSession', message: 'session invalid' });
      const envKey = `${String(body.method).replace(/\./g, '_')}_response`;
      if (body.method === 'aliexpress.ds.feedname.get') {
        return json(res, 200, { [envKey]: { result: { promotion_name_list: { string: ['DS best sellers', 'DS new arrivals'] } } } });
      }
      if (body.method === 'aliexpress.ds.recommend.feed.get') {
        return json(res, 200, { [envKey]: { result: { total_count: 2, current_page_no: 1, total_page_no: 1, products: { product: [
          { product_id: 100500111, product_title: 'DS Feed Widget Alpha', product_main_image_url: 'https://img.example/ds1.jpg', target_sale_price: '9.99', target_original_price: '12.99', evaluation_rate: '4.8', first_level_category_name: 'Tools' },
          { product_id: 100500222, product_title: 'DS Feed Widget Beta', product_main_image_url: 'https://img.example/ds2.jpg', target_sale_price: '19.50', evaluation_rate: '4.5', first_level_category_name: 'Tools' },
        ] } } } });
      }
      if (body.method === 'aliexpress.ds.product.get') {
        return json(res, 200, { [envKey]: { result: {
          ae_item_base_info_dto: { product_id: 100500999, subject: 'Stub Widget Pro', avg_evaluation_rating: '4.9', sales_count: 321 },
          multimedia_info_dto: { image_urls: 'https://img.example/ds9.jpg;https://img.example/ds9b.jpg' },
          ae_item_sku_info_dtos: { ae_item_s_k_u_info_d_t_o: [
            { sku_price: '15.00', offer_sale_price: '12.50' },
            { sku_price: '14.00', offer_sale_price: '14.00' },
          ] },
          product_main_image_url: 'https://img.example/ds9.jpg',
        } } });
      }
      if (body.method === 'aliexpress.ds.image.search') {
        return json(res, 200, { [envKey]: { result: { total_count: 1, products: { product: [
          { product_id: 100500777, product_title: 'Image Found Widget', product_main_image_url: 'https://img.example/ds7.jpg', target_sale_price: '7.25', evaluation_rate: '4.7' },
        ] } } } });
      }
      return json(res, 200, { code: 'unknown-method', message: String(body.method) });
    }
    if ((p === '/rest/auth/token/create' || p === '/rest/auth/token/refresh') && req.method === 'POST') {
      const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
      if (!dsSignOk(params, DS_CREDS.appSecret, p.replace('/rest', ''))) return json(res, 400, { code: 'sign-mismatch', message: 'signature check failed' });
      if (p === '/rest/auth/token/create') {
        if (params.code !== 'ds-good-code') return json(res, 400, { code: 'invalid.code', message: 'code invalid or expired' });
        return json(res, 200, { access_token: DS_CREDS.accessToken, refresh_token: DS_CREDS.refreshToken, expires_in: 172800, refresh_expires_in: 2592000, user_nick: 'ds_tester' });
      }
      if (params.refresh_token !== DS_CREDS.refreshToken) return json(res, 400, { code: 'invalid.refresh', message: 'refresh token invalid' });
      return json(res, 200, { access_token: DS_CREDS.accessToken2, refresh_token: DS_CREDS.refreshToken, expires_in: 172800, user_nick: 'ds_tester' });
    }
    return json(res, 404, { message: `stub: no route ${p}` });
  } catch (e) {
    return json(res, 500, { message: String(e && e.message || e) });
  }
});

/* -------------------------------- harness --------------------------------- */
let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${extra != null ? ` — ${JSON.stringify(extra)}` : ''}`); }
}
function eq(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

let appPort;
const cookies = { admin: '', customer: '' };
async function call(who, method, p, body, extraHeaders) {
  const r = await fetch(`http://127.0.0.1:${appPort}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookies[who] ? { Cookie: cookies[who] } : {}), ...(extraHeaders || {}) },
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const setCookie = r.headers.get('set-cookie');
  if (setCookie && who) cookies[who] = setCookie.split(';')[0];
  let j = null;
  try { j = await r.json(); } catch (e) { /* html */ }
  return { status: r.status, json: j };
}
async function waitForApp(port, tries) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/healthz`); if (r.ok) return true; } catch (e) { /* not up */ }
    await new Promise((s) => setTimeout(s, 250));
  }
  return false;
}

async function main() {
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const stubPort = stub.address().port;
  const stubBase = `http://127.0.0.1:${stubPort}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lumza-test-'));
  appPort = 19000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(appPort),
      DATA_DIR: dataDir,
      AMZ_TOKEN_URL: `${stubBase}/auth/o2/token`,
      AMZ_SPAPI_BASE: stubBase,
      AMZ_ADS_BASE: stubBase,
      BRIGHTDATA_API_BASE: stubBase,
      EBAY_BASE: stubBase,
      WALMART_BASE: stubBase,
      ALIEXPRESS_BASE: stubBase,
      READER_PROXY_BASE: stubBase,
      EBAY_API_BASE: stubBase,
      EBAY_AUTH_BASE: stubBase,
      ALIEXPRESS_DS_API_BASE: stubBase,
      ADS_REPORT_POLL_MS: '0',
      BD_POLL_MS: '0',
      EXPOSE_RESET_TOKEN: '1',
      LUMZA_INGEST_KEY: INGEST_KEY,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let childLog = '';
  child.stdout.on('data', (d) => { childLog += d; });
  child.stderr.on('data', (d) => { childLog += d; });
  try {
    check('app boots and answers /healthz', await waitForApp(appPort, 40), childLog.slice(-400));

    const home = await fetch(`http://127.0.0.1:${appPort}/`).then((r) => r.text());
    check('home page renders the Lumza brand', home.includes('Lumza'));
    const site0 = await call(null, 'GET', '/api/site');
    check('site brand defaults to Lumza', site0.json.brandName === 'Lumza', site0.json.brandName);
    check('no providers configured at first', site0.json.providers.every((p) => !p.configured));

    // ---- Phase 1: SEO layer + fee-reference endpoint + shell assets ----
    check('home page carries JSON-LD (SoftwareApplication + Organization + FAQPage)',
      home.includes('"@type":"SoftwareApplication"') && home.includes('"@type":"Organization"') && home.includes('"@type":"FAQPage"') && home.includes('Where does') && home.includes('backfills history'), home.slice(0, 200));
    check('home page has canonical link + theme-color + sidebar shell',
      home.includes('rel="canonical"') && home.includes('name="theme-color"') && home.includes('<aside id="sidebar"'));
    const sitemap = await fetch(`http://127.0.0.1:${appPort}/sitemap.xml`).then((r) => r.text());
    check('sitemap lists the new app routes + pricing',
      ['/#/pricing', '/#/app/research', '/#/app/finder', '/#/app/calculator', '/#/app/deals'].every((u) => sitemap.includes(u)), sitemap);
    const robots = await fetch(`http://127.0.0.1:${appPort}/robots.txt`).then((r) => r.text());
    check('robots.txt allows all and points at the sitemap', robots.includes('Allow: /') && robots.includes('/sitemap.xml'), robots);
    const ref = await call(null, 'GET', '/api/calc/reference');
    check('calc reference returns referral rules + FBA bands, labelled estimate',
      ref.status === 200 && ref.json.label === 'estimate' && Array.isArray(ref.json.referral.rules) && ref.json.referral.rules.length > 10 &&
      ref.json.referral.default.pct === 15 && Array.isArray(ref.json.fba.smallStandardBands) && ref.json.fba.sizeTierLimits.smallStandard.longestIn === 15, ref.json);
    const refRules = ref.json.referral.rules;
    check('calc reference: Electronics 8%, Beauty low-price tier 8% at $8',
      refRules.find((r) => r.category === 'Electronics').pct === 8 &&
      refRules.find((r) => r.category === 'Beauty').lowPrice.pct === 8, refRules);
    const appJs = await fetch(`http://127.0.0.1:${appPort}/app.js`).then((r) => r.text());
    check('app shell: sidebar nav groups + theme toggle + new hash routes in app.js',
      appJs.includes('SIDEBAR_GROUPS') && appJs.includes('WORKSPACE') && appJs.includes('SOURCING') && appJs.includes('MANAGEMENT') &&
      appJs.includes('lumza-theme') && appJs.includes("parts[1] === 'finder'") && appJs.includes("parts[1] === 'deals'") && appJs.includes("parts[1] === 'calculator'") &&
      appJs.includes('finderPage') && appJs.includes('dealsPage') && appJs.includes('calculatorPage') &&
      appJs.includes('No price history yet') && appJs.includes('Frequently asked questions'), appJs.length);
    const stylesCss = await fetch(`http://127.0.0.1:${appPort}/styles.css`).then((r) => r.text());
    check('app shell: sidebar toggle swaps aria labels and persists state in lumza_sidebar',
      appJs.includes("const SIDEBAR_STORAGE_KEY = 'lumza_sidebar'") && appJs.includes('sidebarPreference()') &&
      appJs.includes("'Expand sidebar'") && appJs.includes("'Collapse sidebar'") && appJs.includes('aria-expanded') &&
      appJs.includes("applySidebarCollapsed(!document.body.classList.contains('sidebar-collapsed'), true)"), appJs.length);
    check('app shell: collapsed nav keeps title tooltips and narrow expanded sidebar uses a backdrop drawer',
      appJs.includes('title="${label}"') && appJs.includes('sidebarBackdrop') && home.includes('id="sidebarBackdrop"') &&
      stylesCss.includes('.sb-backdrop') && stylesCss.includes('@media (max-width:760px)') &&
      stylesCss.includes('body.app-layout:not(.sidebar-collapsed) #sidebar'), stylesCss.length);
    check('landing header: mobile nav is a single scrollable row below the logo/actions row',
      stylesCss.includes('header.site nav.main') && stylesCss.includes('flex-wrap:nowrap') &&
      stylesCss.includes('overflow-x:auto') && stylesCss.includes('white-space:nowrap'), stylesCss.length);
    // Client-side fee mirror: pull the two pure functions out of app.js
    // and verify they agree with the server's hand-computed fee values.
    const clientFees = new Function(
      appJs.slice(appJs.indexOf('function referralFromReference'), appJs.indexOf('function profitResultHtml')) +
      '; return { referralFromReference, fbaFeeFromReference };'
    )();
    check('client fee mirror: referral Home & Kitchen 15%, Electronics 8%, Beauty $8 → 8%',
      clientFees.referralFromReference(ref.json, 'Home & Kitchen', 2999).pct === 15 &&
      clientFees.referralFromReference(ref.json, 'Electronics', 2999).pct === 8 &&
      clientFees.referralFromReference(ref.json, 'Beauty', 800).pct === 8 &&
      clientFees.referralFromReference(ref.json, 'Zebra Supplies', 2999).pct === 15, ref.json);
    check('client fee mirror: FBA 13.5×5.2×3.1 in, 1.8 lb → large-standard 542¢; small standard 0.5 lb → 333¢',
      (() => { const a = clientFees.fbaFeeFromReference(ref.json, { lengthIn: 13.5, widthIn: 5.2, heightIn: 3.1, weightLb: 1.8 }); const b = clientFees.fbaFeeFromReference(ref.json, { lengthIn: 10, widthIn: 8, heightIn: 0.5, weightLb: 0.5 }); return a.feeCents === 542 && a.tier === 'large-standard' && b.feeCents === 333 && b.tier === 'small-standard'; })());

    const st = await call(null, 'GET', '/api/admin/status');
    check('admin setup required at first', st.json.setupRequired === true);
    const setup = await call('admin', 'POST', '/api/admin/setup', { email: 'admin@test.com', password: 'adminpass123' });
    check('admin setup succeeds', setup.status === 201, setup);

    const signup = await call('customer', 'POST', '/api/auth/signup', { name: 'Test User', email: 'user@test.com', password: 'userpass123' });
    check('customer signup succeeds', signup.status === 201, signup);

    // Not connected: generic public message, never mentions admin/keys.
    const nc = await call('customer', 'POST', '/api/research/keyword', { keyword: 'spatula' });
    check('research before providers → 503 NOT_CONNECTED', nc.status === 503 && nc.json.code === 'NOT_CONNECTED', nc);
    check('not-connected message is generic (no admin/API-key mention)', !/admin|api key/i.test(nc.json.error || ''), nc.json.error);

    // Bad refresh token → readable invalid_grant mapping via provider test.
    await call('admin', 'PUT', '/api/admin/providers', { providers: { spapi: { ...SPAPI_CREDS, refreshToken: 'BAD-REFRESH' } } });
    const badTest = await call('admin', 'POST', '/api/admin/providers/spapi/test', {});
    check('provider test maps invalid_grant readably', badTest.json.ok === false && /Refresh token invalid or expired/.test(badTest.json.error || badTest.json.message || ''), badTest.json);
    check('token request used refresh_token grant', lastTokenBody && lastTokenBody.grant_type === 'refresh_token' && lastTokenBody.refresh_token === 'BAD-REFRESH', lastTokenBody);

    // Save good credentials for all three providers.
    await call('admin', 'PUT', '/api/admin/providers', { providers: { spapi: SPAPI_CREDS, ads: ADS_CREDS, brightdata: BD_CREDS } });
    const site1 = await call(null, 'GET', '/api/site');
    check('all three providers configured after save', site1.json.providers.every((p) => p.configured), site1.json.providers);
    const adminProviders = await call('admin', 'GET', '/api/admin/providers');
    const spapiView = adminProviders.json.providers.find((p) => p.id === 'spapi');
    const secretField = spapiView.fields.find((f) => f.key === 'clientSecret');
    check('admin provider view masks secrets (set + last4 only)', secretField.set === true && secretField.last4 === '1234' && !JSON.stringify(adminProviders.json).includes(SPAPI_CREDS.clientSecret));
    const goodTest = await call('admin', 'POST', '/api/admin/providers/spapi/test', {});
    check('SP-API test passes against stub (SigV4 verified)', goodTest.json.ok === true && /Amazon\.com/.test(goodTest.json.message || ''), goodTest.json);
    const adsTest = await call('admin', 'POST', '/api/admin/providers/ads/test', {});
    check('Ads test passes and lists the profile', adsTest.json.ok === true && /Test Store/.test(adsTest.json.message || ''), adsTest.json);
    const bdTest = await call('admin', 'POST', '/api/admin/providers/brightdata/test', {});
    check('Bright Data test passes', bdTest.json.ok === true, bdTest.json);

    // Keyword research with hand-computed scores.
    const kw = await call('customer', 'POST', '/api/research/keyword', { keyword: 'kitchen utensils' });
    check('keyword research succeeds', kw.status === 200 && kw.json.items.length === 2, kw.json && kw.json.error);
    const [i1, i2] = kw.json.items || [];
    check('item 1 mapped: price 2999¢, 8 offers, best rank 45', i1 && i1.priceCents === 2999 && i1.totalOffers === 8 && i1.bestRank === 45, i1);
    check('item 1 opportunity score = 88 (estimate, factors shown)', i1 && i1.opportunity.score === 88 && i1.opportunity.estimate === true && i1.opportunity.factors.length === 3, i1 && i1.opportunity);
    check('item 2 opportunity score = 34', i2 && i2.opportunity.score === 34, i2 && i2.opportunity);

    // ASIN lookup.
    const asin = await call('customer', 'GET', '/api/research/asin/B08TESTAS1');
    check('ASIN lookup succeeds with pricing + offers', asin.status === 200 && asin.json.product.pricing.priceCents === 2999 && asin.json.product.offers.totalOfferCount === 8, asin.json && asin.json.error);
    check('ASIN opportunity score = 88 before enrichment', asin.json.product.opportunity.score === 88, asin.json.product.opportunity);
    check('enrichment reported available', asin.json.enrichment.available === true);

    // Bright Data enrichment.
    const enr = await call('customer', 'POST', '/api/research/asin/B08TESTAS1/enrich', {});
    check('enrichment returns rating 4.5 / 250 reviews', enr.status === 200 && enr.json.enrichment.rating === 4.5 && enr.json.enrichment.reviewCount === 250, enr.json);

    // PPC: profiles, campaigns, state toggle.
    const profs = await call('customer', 'GET', '/api/ppc/profiles');
    check('PPC profiles list', profs.status === 200 && profs.json.profiles.length === 1 && profs.json.profiles[0].accountName === 'Test Store', profs.json);
    const camps = await call('customer', 'GET', '/api/ppc/campaigns');
    check('PPC campaigns list (2, budgets mapped)', camps.status === 200 && camps.json.campaigns.length === 2 && camps.json.campaigns[0].budget === 20, camps.json);
    const toggle = await call('customer', 'POST', '/api/ppc/campaigns/state', { campaignId: 'C1', state: 'PAUSED' });
    check('campaign pause succeeds', toggle.status === 200 && toggle.json.state === 'PAUSED', toggle.json);
    check('stub received the exact state update', lastPutCampaigns && lastPutCampaigns.campaigns[0].campaignId === 'C1' && lastPutCampaigns.campaigns[0].state === 'PAUSED', lastPutCampaigns);
    const badToggle = await call('customer', 'POST', '/api/ppc/campaigns/state', { campaignId: 'C1', state: 'ARCHIVED' });
    check('invalid campaign state rejected', badToggle.status === 400, badToggle.status);

    // PPC reports with hand-computed math.
    const repC = await call('customer', 'POST', '/api/ppc/report', { type: 'campaigns', days: 30, targetAcosPct: 30 });
    check('campaign report succeeds', repC.status === 200, repC.json && repC.json.error);
    const s = repC.json.summary || {};
    check('report totals: CTR 1.67, CPC 0.76, ACOS 38, ROAS 2.63', s.ctr === 1.67 && s.cpc === 0.76 && s.acos === 38 && s.roas === 2.63, s);
    const sugg = Object.fromEntries((repC.json.suggestions || []).map((x) => [x.campaignId, x.action]));
    check('bid suggestions: C1 hold, C2 lower', sugg.C1 === 'hold' && sugg.C2 === 'lower', sugg);

    const repT = await call('customer', 'POST', '/api/ppc/report', { type: 'searchTerms', days: 30, targetAcosPct: 30, wasteThresholdCents: 1000 });
    check('search-term report succeeds', repT.status === 200, repT.json && repT.json.error);
    check('wasted spend = $25 across exactly 1 term', repT.json.wasted && repT.json.wasted.totalWasted === 25 && repT.json.wasted.terms.length === 1 && repT.json.wasted.terms[0].searchTerm === 'silicone spatula', repT.json.wasted);
    check('winners = exactly the converting term', repT.json.winners && repT.json.winners.length === 1 && repT.json.winners[0].searchTerm === 'kitchen utensils set', repT.json.winners);

    // Watchlist.
    const save = await call('customer', 'POST', '/api/watchlist', { asin: 'B08TESTAS1', title: 'Silicone Kitchen Utensils Set', brand: 'CookPro', priceCents: 2999, bestRank: 45 });
    check('watchlist save', save.status === 201 && save.json.item.priceSnapshotCents === 2999, save.json);
    const refresh = await call('customer', 'POST', `/api/watchlist/${save.json.item.id}/refresh`, {});
    check('watchlist refresh re-prices from Pricing API', refresh.status === 200 && refresh.json.item.priceLastCents === 2999 && refresh.json.item.lastCheckedAt != null, refresh.json);

    // Plan cap: 5 successful calls so far (keyword, asin, enrich, 2 reports).
    let lastKw = null;
    for (let i = 0; i < 5; i++) lastKw = await call('customer', 'POST', '/api/research/keyword', { keyword: 'cap probe' });
    check('10th live call still allowed', lastKw.status === 200, lastKw.status);
    const blocked = await call('customer', 'POST', '/api/research/keyword', { keyword: 'cap probe' });
    check('11th live call refused with 402 CALL_LIMIT', blocked.status === 402 && blocked.json.code === 'CALL_LIMIT', blocked.json);
    const custList = await call('admin', 'GET', '/api/admin/customers');
    const custId = custList.json.customers[0].id;
    await call('admin', 'POST', `/api/admin/customers/${custId}/plan`, { plan: 'starter' });
    const after = await call('customer', 'POST', '/api/research/keyword', { keyword: 'cap probe' });
    check('granting Starter unblocks live calls', after.status === 200, after.status);

    // ---- product index: auto-ingest, browse/search, facets, bulk ingest ----
    // Everything the live calls above saw is now in our own database:
    // 2 products (B08TESTAS1 via keyword + ASIN view, B09TESTAS2 via
    // keyword). Browsing the index costs no live call.
    const stats1 = await call('customer', 'GET', '/api/products/stats');
    check('product stats: 2 auto-ingested products, spapi source, lastIngestAt set',
      stats1.status === 200 && stats1.json.totalProducts === 2 && stats1.json.sources.length === 1 && stats1.json.sources[0].source === 'spapi' && stats1.json.sources[0].count === 2 && stats1.json.lastIngestAt != null, stats1.json);
    const dbSearch = await call('customer', 'GET', '/api/products/search?q=silicone');
    check('DB search finds the auto-ingested product with its live price (2999¢)',
      dbSearch.status === 200 && dbSearch.json.total === 1 && dbSearch.json.items[0].asin === 'B08TESTAS1' && dbSearch.json.items[0].priceCents === 2999 && dbSearch.json.items[0].totalOffers === 8, dbSearch.json);
    check('DB search: category prefers the display-group title (Kitchen & Dining)',
      dbSearch.json.items[0].category === 'Kitchen & Dining' && dbSearch.json.items[0].bestRankTitle === 'Kitchen & Dining', dbSearch.json.items[0]);
    check('DB search items carry the labelled opportunity estimate',
      dbSearch.json.items[0].opportunity && dbSearch.json.items[0].opportunity.estimate === true && dbSearch.json.items[0].opportunity.score === 88, dbSearch.json.items[0].opportunity);
    const facets1 = await call('customer', 'GET', '/api/products/facets');
    check('facets: real brand + category counts from the DB',
      facets1.json.brands.some((b) => b.brand === 'CookPro' && b.count === 1) && facets1.json.brands.some((b) => b.brand === 'BrightHome' && b.count === 1) &&
      facets1.json.categories.some((c) => c.category === 'Kitchen & Dining' && c.count === 1) && facets1.json.categories.some((c) => c.category === 'Tools & Home Improvement' && c.count === 1), facets1.json);
    const brandSearch = await call('customer', 'GET', '/api/products/search?brand=cookpro');
    check('DB search brand filter is case-insensitive and exact', brandSearch.json.total === 1 && brandSearch.json.items[0].asin === 'B08TESTAS1', brandSearch.json);

    const custIngest = await call('customer', 'POST', '/api/admin/ingest', { keyword: 'ingest probe', pages: 5 });
    check('bulk ingest is admin-only', custIngest.status === 401, custIngest.status);
    const ing = await call('admin', 'POST', '/api/admin/ingest', { keyword: 'ingest probe', pages: 5 });
    check('bulk ingest walks 3 stub pages then stops complete (4 in, DB total 6)',
      ing.status === 200 && ing.json.ingested === 4 && ing.json.pagesFetched === 3 && ing.json.stoppedReason === 'complete' && ing.json.totalInDb === 6, ing.json);
    const ing1 = await call('admin', 'POST', '/api/admin/ingest', { keyword: 'ingest probe', pages: 1 });
    check('bulk ingest honors the page budget (page-limit, upserts only)',
      ing1.status === 200 && ing1.json.ingested === 2 && ing1.json.pagesFetched === 1 && ing1.json.stoppedReason === 'page-limit' && ing1.json.totalInDb === 6, ing1.json);
    // ---- ingest machine auth (LUMZA_INGEST_KEY, this endpoint only) ----
    const noKeyNoSession = await call(null, 'POST', '/api/admin/ingest', { keyword: 'ingest probe', pages: 1 });
    check('ingest machine auth: no key + no session keeps the existing 401',
      noKeyNoSession.status === 401, noKeyNoSession.status);
    const wrongKey = await call(null, 'POST', '/api/admin/ingest', { keyword: 'ingest probe', pages: 1 }, { 'x-ingest-key': 'wrong-key' });
    check('ingest machine auth: a wrong key is refused 401',
      wrongKey.status === 401 && /ingest key/i.test(wrongKey.json.error || ''), wrongKey.json);
    const wrongKeyAdmin = await call('admin', 'POST', '/api/admin/ingest', { keyword: 'ingest probe', pages: 1 }, { 'x-ingest-key': 'wrong-key' });
    check('ingest machine auth: a wrong key is refused even with an admin session',
      wrongKeyAdmin.status === 401, wrongKeyAdmin.status);
    const keyNoKeyword = await call(null, 'POST', '/api/admin/ingest', {}, { 'x-ingest-key': INGEST_KEY });
    check('ingest machine auth: correct key passes auth and reaches validation (400, keyword required)',
      keyNoKeyword.status === 400 && /keyword/i.test(keyNoKeyword.json.error || ''), keyNoKeyword.json);
    const keyIng = await call(null, 'POST', '/api/admin/ingest', { keyword: 'ingest probe', pages: 1 }, { 'x-ingest-key': INGEST_KEY });
    check('ingest machine auth: correct key runs the ingest with no session (2 upserts, page-limit, total 6)',
      keyIng.status === 200 && keyIng.json.ingested === 2 && keyIng.json.pagesFetched === 1 && keyIng.json.stoppedReason === 'page-limit' && keyIng.json.totalInDb === 6, keyIng.json);
    const keyOtherRoute = await call(null, 'GET', '/api/admin/stats', null, { 'x-ingest-key': INGEST_KEY });
    check('ingest machine auth: the key opens no other admin route',
      keyOtherRoute.status === 401, keyOtherRoute.status);
    const stats2 = await call('customer', 'GET', '/api/products/stats');
    check('product stats after ingest: 6 products in 1 marketplace', stats2.json.totalProducts === 6 && stats2.json.marketplaces.length === 1 && stats2.json.marketplaces[0].count === 6, stats2.json);
    const catWidgets = await call('customer', 'GET', '/api/products/search?category=Widgets');
    check('category browse: Widgets → 2 products', catWidgets.json.total === 2, catWidgets.json);
    const catGadgets = await call('customer', 'GET', '/api/products/search?category=Gadgets');
    check('category browse: Gadgets → 2 products', catGadgets.json.total === 2, catGadgets.json);
    const ingSearch = await call('customer', 'GET', '/api/products/search?q=ingest');
    check('DB search across ingested titles: 4 matches', ingSearch.json.total === 4, ingSearch.json);
    const page1 = await call('customer', 'GET', '/api/products/search?q=ingest&sort=price-asc&pageSize=2&page=1');
    const page2 = await call('customer', 'GET', '/api/products/search?q=ingest&sort=price-asc&pageSize=2&page=2');
    check('DB pagination: price-asc pages of 2 cover all 4 in order',
      page1.json.total === 4 && page1.json.items.map((i) => i.asin).join(',') === 'B0INGEST04,B0INGEST01' &&
      page2.json.items.map((i) => i.asin).join(',') === 'B0INGEST02,B0INGEST03' && page2.json.page === 2 && page2.json.pageSize === 2, { p1: page1.json, p2: page2.json });
    const rankSort = await call('customer', 'GET', '/api/products/search?q=ingest&sort=rank');
    check('DB sort by rank: 50, 100, 200, 5000', rankSort.json.items.map((i) => i.bestRank).join(',') === '50,100,200,5000', rankSort.json.items);
    const rankFilter = await call('customer', 'GET', '/api/products/search?q=ingest&maxRank=150');
    check('DB max-BSR filter: only ranks ≤ 150', rankFilter.json.total === 2, rankFilter.json);
    const priceFilter = await call('customer', 'GET', '/api/products/search?q=ingest&minPrice=15&maxPrice=35');
    check('DB price-range filter ($15–$35): the $20 and $30 products', priceFilter.json.total === 2 && priceFilter.json.items.every((i) => i.priceCents >= 1500 && i.priceCents <= 3500), priceFilter.json);
    const facets2 = await call('customer', 'GET', '/api/products/facets');
    check('facets after ingest: Widgets/Gadgets categories + IngestBrand counts',
      facets2.json.categories.some((c) => c.category === 'Widgets' && c.count === 2) && facets2.json.categories.some((c) => c.category === 'Gadgets' && c.count === 2) &&
      facets2.json.brands.some((b) => b.brand === 'IngestBrand' && b.count === 2) && facets2.json.brands.some((b) => b.brand === 'OtherBrand' && b.count === 2), facets2.json);

    // ---- Keepa-style tracking & history + SellerAmp-style analysis ----
    // The first ASIN lookup above already recorded a snapshot (2999¢,
    // rank 45) from its live responses. Tracking with identical values
    // is throttled; tracking with a changed price records a new point.
    const trk = await call('customer', 'POST', '/api/tracked', { asin: 'B08TESTAS1', title: 'Silicone Kitchen Utensils Set', imageUrl: 'https://m.media-amazon.com/images/I/test1.jpg', priceCents: 2999, buyBoxCents: 2999, lowestCents: 2999, totalOffers: 8, bestRank: 45, bestRankTitle: 'Cooking Utensils' });
    check('track ASIN succeeds', trk.status === 201 && trk.json.tracked.asin === 'B08TESTAS1', trk.json);
    const trkAgain = await call('customer', 'POST', '/api/tracked', { asin: 'B08TESTAS1', priceCents: 2799, buyBoxCents: 2799, lowestCents: 2799, totalOffers: 9, bestRank: 50, bestRankTitle: 'Cooking Utensils' });
    check('re-track reports alreadyTracked', trkAgain.status === 200 && trkAgain.json.alreadyTracked === true, trkAgain.json);
    const hist = await call('customer', 'GET', '/api/asin/B08TESTAS1/history');
    check('history has 2 points, oldest first (2999 then 2799)', hist.status === 200 && hist.json.points.length === 2 && hist.json.points[0].priceCents === 2999 && hist.json.points[1].priceCents === 2799, hist.json);
    check('history summary counts points with first/last', hist.json.summary.points === 2 && hist.json.summary.firstCapturedAt != null && hist.json.summary.lastCapturedAt != null, hist.json.summary);
    const trackedList = await call('customer', 'GET', '/api/tracked');
    check('tracked list shows latest snapshot (2799, rank 50)', trackedList.status === 200 && trackedList.json.items.length === 1 && trackedList.json.items[0].latest.priceCents === 2799 && trackedList.json.items[0].latest.bestRank === 50 && trackedList.json.items[0].historyPoints === 2, trackedList.json);
    const badTrk = await call('customer', 'POST', '/api/tracked', { asin: 'nope' });
    check('tracking an invalid ASIN is rejected', badTrk.status === 400, badTrk.status);

    // ASIN detail: unified model + analysis + server-side profit.
    // Hand-computed: price 2999¢; package 13.5×5.2×3.1 in, 1.8 lb →
    // large standard, billable 1.8 lb → FBA $5.42. Category "Cooking
    // Utensils" → Home & Kitchen referral 15% → fee 450¢. Costs
    // $10 + $2 + $0.50 → net 2999 − (450+542) − 1250 = 757¢, margin
    // 25.24%, ROI 757/1250 = 60.56%, break-even 1792/0.85 = 2108¢,
    // max cost @20% = 2999×0.65 − 792 = 1157¢.
    const det = await call('customer', 'GET', '/api/research/asin/B08TESTAS1?cost=10&ship=2&prep=0.50');
    const dp = det.json.product || {};
    check('detail uses the unified model (current/buybox/lowest/offerCount)', dp.currentPrice === 2999 && dp.buyBoxPrice === 2999 && dp.lowestPrice === 2999 && dp.offerCount === 8, dp);
    check('detail categoryRanks + structured dimensions + weightGrams', Array.isArray(dp.categoryRanks) && dp.categoryRanks.length === 2 && dp.dimensions && dp.dimensions.lengthIn === 13.5 && dp.weightGrams === 816, dp.dimensions);
    check('analysis: referral 15% Home & Kitchen, fee 450¢', dp.analysis && dp.analysis.referralPct === 15 && dp.analysis.referralFeeCents === 450 && /Home/.test(dp.analysis.referralCategory || ''), dp.analysis);
    check('analysis: FBA fee 542¢ large-standard from package dims', dp.analysis && dp.analysis.fbaFeeCents === 542 && dp.analysis.fbaTier === 'large-standard', dp.analysis);
    check('analysis: monthly sales is a labelled estimate', dp.analysis && dp.analysis.estimatedMonthlySales.label === 'estimate' && dp.analysis.estimatedMonthlySales.estimate > 0, dp.analysis && dp.analysis.estimatedMonthlySales);
    check('analysis: server profit math (net 757, margin 25.24, ROI 60.56)', dp.analysis && dp.analysis.profit && dp.analysis.profit.netProfit === 757 && dp.analysis.profit.marginPct === 25.24 && dp.analysis.profit.roiPct === 60.56 && dp.analysis.profit.breakEvenPriceCents === 2108 && dp.analysis.profit.maxCostForTargetMargin === 1157, dp.analysis && dp.analysis.profit);
    check('detail carries history summary + tracked flag', dp.history && dp.history.points >= 2 && dp.tracked === true, dp.history);
    const detNoCost = await call('customer', 'GET', '/api/research/asin/B08TESTAS1');
    check('detail without cost params leaves profit null', detNoCost.json.product.analysis.profit === null, detNoCost.json.product.analysis);

    const untrk = await call('customer', 'DELETE', '/api/tracked/B08TESTAS1');
    check('untrack succeeds', untrk.status === 200 && untrk.json.ok === true, untrk.json);
    const trackedEmpty = await call('customer', 'GET', '/api/tracked');
    check('tracked list empty after untrack', trackedEmpty.json.items.length === 0, trackedEmpty.json);
    const histKept = await call('customer', 'GET', '/api/asin/B08TESTAS1/history');
    check('history survives untracking', histKept.json.summary.points >= 2, histKept.json.summary);
    const untrk404 = await call('customer', 'DELETE', '/api/tracked/B08TESTAS1');
    check('untracking twice → 404', untrk404.status === 404, untrk404.status);

    // ---- admin customer management: comp plans, discounts, audit ----
    // (The customer is on base plan Starter here, granted in the cap test.)
    const mgmtList = await call('admin', 'GET', '/api/admin/customers?q=user@test');
    const mgmtRow = (mgmtList.json.customers || []).find((c) => c.email === 'user@test.com');
    check('admin customers: search finds the customer with base/effective plan fields',
      Boolean(mgmtRow) && mgmtRow.basePlan === 'starter' && mgmtRow.effectivePlan === 'starter' && mgmtRow.compActive === false && mgmtRow.discountPct === 0, mgmtList.json);
    const mgmtId = mgmtRow.id;
    const noMatch = await call('admin', 'GET', '/api/admin/customers?q=zzz-nobody');
    check('admin customers: search with no match is empty', noMatch.json.customers.length === 0 && noMatch.json.total === 0, noMatch.json);
    const custPage1 = await call('admin', 'GET', '/api/admin/customers?limit=1&offset=0');
    check('admin customers: pagination limit/offset + total', custPage1.json.customers.length === 1 && custPage1.json.total >= 1 && custPage1.json.limit === 1, custPage1.json);
    const custHitsAdmin = await call('customer', 'GET', '/api/admin/customers');
    check('admin customers list is admin-only', custHitsAdmin.status === 401, custHitsAdmin.status);
    const custComp = await call('customer', 'POST', `/api/admin/customers/${mgmtId}/comp`, { plan: 'pro', days: 30 });
    check('comp grant is admin-only', custComp.status === 401, custComp.status);

    // Base plan change (audited), then restore to Starter.
    const toGrowth = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/plan`, { plan: 'growth' });
    check('admin plan change moves base + effective plan', toGrowth.json.customer.basePlan === 'growth' && toGrowth.json.customer.effectivePlan === 'growth', toGrowth.json);
    await call('admin', 'POST', `/api/admin/customers/${mgmtId}/plan`, { plan: 'starter' });

    // Comp grant by days → effective plan upgrades everywhere it is gated.
    const compGrant = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/comp`, { plan: 'pro', days: 30 });
    check('comp grant (days): active, effective = Pro over base Starter, until ~30d out',
      compGrant.status === 200 && compGrant.json.customer.compActive === true && compGrant.json.customer.compPlan === 'pro' &&
      compGrant.json.customer.effectivePlan === 'pro' && compGrant.json.customer.basePlan === 'starter' &&
      Date.parse(compGrant.json.customer.compUntil) > Date.now() + 29 * 24 * 3600 * 1000, compGrant.json);
    const ovComp = await call('customer', 'GET', '/api/overview');
    check('customer overview gates on the comp plan (Pro cap 2000)',
      ovComp.json.plan.key === 'pro' && ovComp.json.calls.cap === 2000 && ovComp.json.planInfo.compActive === true, ovComp.json);

    // Comp grant by explicit until date replaces the previous comp.
    const untilIso = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
    const compUntil = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/comp`, { plan: 'growth', until: untilIso });
    check('comp grant (until): effective plan = Growth until the given date',
      compUntil.status === 200 && compUntil.json.customer.effectivePlan === 'growth' && compUntil.json.customer.compUntil === untilIso, compUntil.json);

    // Comp validation.
    const compNoPlan = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/comp`, { plan: 'nope', days: 5 });
    check('comp grant rejects an unknown plan', compNoPlan.status === 400, compNoPlan.status);
    const compNoTerm = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/comp`, { plan: 'pro' });
    check('comp grant requires days or until', compNoTerm.status === 400, compNoTerm.status);
    const compPast = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/comp`, { plan: 'pro', until: new Date(Date.now() - 1000).toISOString() });
    check('comp grant rejects a past until date', compPast.status === 400, compPast.status);
    const compGhost = await call('admin', 'POST', '/api/admin/customers/999999/comp', { plan: 'pro', days: 5 });
    check('comp grant for an unknown customer → 404', compGhost.status === 404, compGhost.status);

    // Revoke → effective plan falls back to base.
    const compRevoke = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/comp/revoke`, {});
    check('comp revoke: effective plan falls back to base (Starter)',
      compRevoke.status === 200 && compRevoke.json.customer.compActive === false && compRevoke.json.customer.compPlan === null && compRevoke.json.customer.effectivePlan === 'starter', compRevoke.json);

    // Discount: set, customer-side price, bounds, unknown user, clear.
    // Starter base price is 1900¢; 20% off → 1520¢.
    const disc = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/discount`, { pct: 20 });
    check('discount set: 20% recorded on the customer', disc.status === 200 && disc.json.customer.discountPct === 20, disc.json);
    const ovDisc = await call('customer', 'GET', '/api/overview');
    check('customer overview shows discounted base-plan price (1900 → 1520)',
      ovDisc.json.planInfo.discountPct === 20 && ovDisc.json.planInfo.basePriceCents === 1900 && ovDisc.json.planInfo.priceCents === 1520, ovDisc.json.planInfo);
    const disc91 = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/discount`, { pct: 91 });
    check('discount above 90 is rejected', disc91.status === 400, disc91.status);
    const discNeg = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/discount`, { pct: -5 });
    check('negative discount is rejected', discNeg.status === 400, discNeg.status);
    const discGhost = await call('admin', 'POST', '/api/admin/customers/999999/discount', { pct: 10 });
    check('discount for an unknown customer → 404', discGhost.status === 404, discGhost.status);
    const discClear = await call('admin', 'POST', `/api/admin/customers/${mgmtId}/discount`, { pct: 0 });
    check('discount 0 clears it', discClear.status === 200 && discClear.json.customer.discountPct === 0, discClear.json);

    // Audit trail: every action above was recorded under the admin.
    const acts = await call('admin', 'GET', `/api/admin/customers/${mgmtId}/actions`);
    const kinds = (acts.json.actions || []).map((a) => a.action);
    check('audit: plan_change, comp_grant, comp_revoke, discount_set all recorded',
      acts.status === 200 && ['plan_change', 'comp_grant', 'comp_revoke', 'discount_set'].every((k) => kinds.includes(k)) &&
      acts.json.actions.every((a) => a.adminEmail === 'admin@test.com'), acts.json);

    // Effective-plan helper, pure: expired comp falls back, open-ended comp holds.
    const plansHelper = require('../lib/plans');
    const pastIso = new Date(Date.now() - 3600 * 1000).toISOString();
    const futureIso = new Date(Date.now() + 3600 * 1000).toISOString();
    check('helper: expired comp falls back to the base plan',
      plansHelper.effectivePlanKey({ plan: 'free', comp_plan: 'pro', comp_until: pastIso }) === 'free');
    check('helper: active comp wins; open-ended comp (null until) wins',
      plansHelper.effectivePlanKey({ plan: 'free', comp_plan: 'pro', comp_until: futureIso }) === 'pro' &&
      plansHelper.effectivePlanKey({ plan: 'free', comp_plan: 'pro', comp_until: null }) === 'pro');
    check('helper: planInfo discount math (Growth 4900 at 20% → 3920) and clamp',
      (() => { const info = plansHelper.planInfo({ plan: 'growth', discount_pct: 20 }, { growth: { priceCents: 4900 } }); return info.priceCents === 3920 && info.basePriceCents === 4900 && info.effectivePlan === 'growth'; })() &&
      plansHelper.clampDiscount(150) === 90 && plansHelper.clampDiscount(-3) === 0);

    // ---- discount codes: admin CRUD, redeem grants, caps, rate limit ----
    const mkCode = (body) => call('admin', 'POST', '/api/admin/discount-codes', body);
    const w25 = await mkCode({ code: 'WELCOME25', type: 'percent', value: 25 });
    check('code create: custom percent code, defaults (once per customer, active)',
      w25.status === 201 && w25.json.code.code === 'WELCOME25' && w25.json.code.type === 'percent' && w25.json.code.value === 25 &&
      w25.json.code.perUserOnce === true && w25.json.code.active === true && w25.json.code.redemptionCount === 0, w25.json);
    const w25Id = w25.json.code.id;
    const dupCode = await mkCode({ code: 'welcome-25', type: 'percent', value: 10 });
    check('code create: duplicate text (after normalization) → 409', dupCode.status === 409, dupCode.status);
    const autoCode = await mkCode({ type: 'percent', value: 5 });
    check('code create: blank code auto-generates a 10-char unambiguous code',
      autoCode.status === 201 && /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{10}$/.test(autoCode.json.code.code), autoCode.json);
    const badPct = await mkCode({ type: 'percent', value: 95 });
    check('code create: percent above 90 rejected', badPct.status === 400, badPct.status);
    const badType = await mkCode({ type: 'bogus', value: 10 });
    check('code create: unknown type rejected', badType.status === 400, badType.status);
    const badPlan = await mkCode({ type: 'free_days', value: 10, planKey: 'free' });
    check('code create: free-days for the free plan rejected', badPlan.status === 400, badPlan.status);
    const custCreate = await call('customer', 'POST', '/api/admin/discount-codes', { type: 'percent', value: 10 });
    check('code create is admin-only', custCreate.status === 401, custCreate.status);
    await mkCode({ code: 'BETTER50', type: 'percent', value: 50 });
    await mkCode({ code: 'MAX90', type: 'percent', value: 90 });
    await mkCode({ code: 'SMALL10', type: 'percent', value: 10 });
    const fp30 = await mkCode({ code: 'FREEPRO30', type: 'free_days', value: 30, planKey: 'pro' });
    check('code create: free-days code carries its plan', fp30.status === 201 && fp30.json.code.planKey === 'pro', fp30.json);
    await mkCode({ code: 'FREEPRO5', type: 'free_days', value: 5, planKey: 'pro' });
    await mkCode({ code: 'FIXED500', type: 'fixed', value: 500 });
    await mkCode({ code: 'FIXED100', type: 'fixed', value: 100 });
    const twoSlots = await mkCode({ code: 'TWOSLOTS', type: 'free_days', value: 7, planKey: 'starter', maxRedemptions: 2, perUserOnce: false });
    check('code create: max redemptions + repeatable flags stored',
      twoSlots.status === 201 && twoSlots.json.code.maxRedemptions === 2 && twoSlots.json.code.perUserOnce === false, twoSlots.json);
    const expSoon = await mkCode({ code: 'EXPIRESOON', type: 'percent', value: 10, expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString() });
    const offCode = await mkCode({ code: 'OFFCODE', type: 'percent', value: 10 });
    const offPatch = await call('admin', 'PATCH', `/api/admin/discount-codes/${offCode.json.code.id}`, { active: false });
    check('code patch: deactivate works', offPatch.status === 200 && offPatch.json.code.active === false, offPatch.json);
    const badPatch = await call('admin', 'PATCH', `/api/admin/discount-codes/${w25Id}`, { maxRedemptions: 0 });
    check('code patch: max redemptions of 0 rejected', badPatch.status === 400, badPatch.status);

    // Percent redeem chain on the main customer (base Starter 1900¢, discount 0).
    const r1 = await call('customer', 'POST', '/api/billing/redeem', { code: 'welcome-25' });
    check('redeem: percent code applies (typed lowercase with a hyphen), discount 0 → 25',
      r1.status === 200 && r1.json.granted.type === 'percent' && r1.json.granted.discountPctAfter === 25 &&
      r1.json.planInfo.discountPct === 25 && r1.json.planInfo.priceCents === 1425, r1.json);
    const r2 = await call('customer', 'POST', '/api/billing/redeem', { code: 'WELCOME25' });
    check('redeem: same code twice (once-only) → already used',
      r2.status === 400 && /already used/i.test(r2.json.error || ''), r2.json);
    const r3 = await call('customer', 'POST', '/api/billing/redeem', { code: 'BETTER50' });
    check('redeem: a better percent code raises the discount to 50', r3.status === 200 && r3.json.granted.discountPctAfter === 50, r3.json);
    const r4 = await call('customer', 'POST', '/api/billing/redeem', { code: 'MAX90' });
    check('redeem: discount clamps at 90', r4.status === 200 && r4.json.granted.discountPctAfter === 90, r4.json);
    const r5 = await call('customer', 'POST', '/api/billing/redeem', { code: 'SMALL10' });
    check('redeem: a worse percent code is refused (discount never lowered, code not burned)',
      r5.status === 400 && /equal or better/i.test(r5.json.error || ''), r5.json);

    // Free-days redeem: comp grant through the code, then extension math.
    const r6 = await call('customer', 'POST', '/api/billing/redeem', { code: 'FREEPRO30' });
    check('redeem: free-days grants the comp plan (effective Pro, ~30 days)',
      r6.status === 200 && r6.json.granted.type === 'free_days' && r6.json.granted.plan === 'pro' &&
      r6.json.planInfo.compActive === true && r6.json.planInfo.effectivePlan === 'pro' &&
      Date.parse(r6.json.granted.compUntil) > Date.now() + 29 * 24 * 3600 * 1000, r6.json);
    const r7 = await call('customer', 'POST', '/api/billing/redeem', { code: 'FREEPRO30' });
    check('redeem: free-days code twice → already used', r7.status === 400 && /already used/i.test(r7.json.error || ''), r7.json);
    await call('admin', 'POST', `/api/admin/customers/${mgmtId}/comp`, { plan: 'pro', days: 10 });
    const r8 = await call('customer', 'POST', '/api/billing/redeem', { code: 'FREEPRO5' });
    check('redeem: free-days extends from the current comp end (10d comp + 5d code ≈ 15d)',
      r8.status === 200 && Date.parse(r8.json.granted.compUntil) > Date.now() + 14 * 24 * 3600 * 1000 &&
      Date.parse(r8.json.granted.compUntil) < Date.now() + 16 * 24 * 3600 * 1000, r8.json);
    await call('admin', 'POST', `/api/admin/customers/${mgmtId}/comp/revoke`, {});

    // Fixed redeem: needs a pending plan request; the recorded price drops, floored at 0.
    const r9 = await call('customer', 'POST', '/api/billing/redeem', { code: 'FIXED500' });
    check('redeem: fixed code without a pending plan request → clear error',
      r9.status === 400 && /pending plan request/i.test(r9.json.error || ''), r9.json);
    const reqGrowth = await call('customer', 'POST', '/api/billing/request-plan', { plan: 'growth' });
    check('plan request price reflects the 90% discount (4900 → 490)',
      reqGrowth.status === 200 && reqGrowth.json.finalPriceCents === 490, reqGrowth.json);
    const r10 = await call('customer', 'POST', '/api/billing/redeem', { code: 'FIXED500' });
    check('redeem: fixed code applies against the pending price, floored at 0 (500 code, 490 price → 490 applied)',
      r10.status === 200 && r10.json.granted.appliedCents === 490 && r10.json.granted.newPendingPriceCents === 0 &&
      r10.json.user.planDiscountCents === 490 && r10.json.user.planRequestPriceCents === 0, r10.json);

    // Second + third customers for cap / error-path checks (separate rate-limit buckets).
    const signup2 = await call('customer2', 'POST', '/api/auth/signup', { name: 'Caps User', email: 'caps@test.com', password: 'userpass123' });
    check('second customer signup succeeds', signup2.status === 201, signup2);
    const signup3 = await call('customer3', 'POST', '/api/auth/signup', { name: 'Err User', email: 'errs@test.com', password: 'userpass123' });
    check('third customer signup succeeds', signup3.status === 201, signup3);
    const t1 = await call('customer2', 'POST', '/api/billing/redeem', { code: 'TWOSLOTS' });
    const t2 = await call('customer2', 'POST', '/api/billing/redeem', { code: 'TWOSLOTS' });
    check('redeem: repeatable code can be redeemed twice by the same customer (comp extends)',
      t1.status === 200 && t2.status === 200 && Date.parse(t2.json.granted.compUntil) > Date.parse(t1.json.granted.compUntil), { t1: t1.json, t2: t2.json });
    const t3 = await call('customer3', 'POST', '/api/billing/redeem', { code: 'TWOSLOTS' });
    check('redeem: global cap reached → fully redeemed', t3.status === 400 && /fully redeemed/i.test(t3.json.error || ''), t3.json);
    const t4 = await call('customer3', 'POST', '/api/billing/redeem', { code: 'ZZZZ9999' });
    check('redeem: unknown code → 404 not found', t4.status === 404 && /not found/i.test(t4.json.error || ''), t4.json);
    // Expire EXPIRESOON directly in the app DB file (the admin API rightly refuses a past expiry).
    const appDb = new (require('libsql'))(path.join(dataDir, 'lumza.db'));
    appDb.prepare("UPDATE discount_codes SET expires_at=? WHERE code='EXPIRESOON'").run(new Date(Date.now() - 3600 * 1000).toISOString());
    appDb.close();
    const t5 = await call('customer3', 'POST', '/api/billing/redeem', { code: 'EXPIRESOON' });
    check('redeem: expired code → clear error', t5.status === 400 && /expired/i.test(t5.json.error || ''), t5.json);
    const t6 = await call('customer3', 'POST', '/api/billing/redeem', { code: 'OFFCODE' });
    check('redeem: deactivated code → clear error', t6.status === 400 && /no longer active/i.test(t6.json.error || ''), t6.json);
    const noAuthRedeem = await call(null, 'POST', '/api/billing/redeem', { code: 'WELCOME25' });
    check('redeem requires a customer login', noAuthRedeem.status === 401, noAuthRedeem.status);

    // Fixed: full coverage on customer2's own request (Starter at 15% comp? no — discount 0 → 1900).
    await call('customer2', 'POST', '/api/billing/request-plan', { plan: 'starter' });
    await mkCode({ code: 'FIXEDBIG', type: 'fixed', value: 99999999 });
    const f1 = await call('customer2', 'POST', '/api/billing/redeem', { code: 'FIXEDBIG' });
    check('redeem: oversized fixed code applies only up to the pending price (1900)',
      f1.status === 200 && f1.json.granted.appliedCents === 1900 && f1.json.granted.newPendingPriceCents === 0, f1.json);
    const f2 = await call('customer2', 'POST', '/api/billing/redeem', { code: 'FIXED100' });
    check('redeem: fixed code on a fully covered request → clear error',
      f2.status === 400 && /fully covered/i.test(f2.json.error || ''), f2.json);

    // Admin views: counts + redemption history.
    const codeList = await call('admin', 'GET', '/api/admin/discount-codes');
    const w25Row = (codeList.json.codes || []).find((c) => c.code === 'WELCOME25');
    const twoRow = (codeList.json.codes || []).find((c) => c.code === 'TWOSLOTS');
    check('admin code list shows redemption counts',
      Boolean(w25Row) && w25Row.redemptionCount === 1 && Boolean(twoRow) && twoRow.redemptionCount === 2, codeList.json);
    const codeHist = await call('admin', 'GET', `/api/admin/discount-codes/${w25Id}/redemptions`);
    check('admin redemption history: who redeemed, what was granted',
      codeHist.status === 200 && codeHist.json.redemptions.length === 1 && codeHist.json.redemptions[0].userEmail === 'user@test.com' &&
      codeHist.json.redemptions[0].granted.type === 'percent' && codeHist.json.redemptions[0].granted.discountPctAfter === 25, codeHist.json);
    const tempCode = await mkCode({ code: 'TEMPCODE', type: 'percent', value: 5 });
    const delCode = await call('admin', 'DELETE', `/api/admin/discount-codes/${tempCode.json.code.id}`);
    const getDeleted = await call('admin', 'GET', `/api/admin/discount-codes/${tempCode.json.code.id}`);
    check('code delete removes the code', delCode.status === 200 && getDeleted.status === 404, { delCode: delCode.status, getDeleted: getDeleted.status });

    // Rate limit: the main customer has made exactly 10 redeem attempts
    // above (the limiter counts every attempt, valid or not) — the next
    // ones are refused before any code logic runs.
    const rl1 = await call('customer', 'POST', '/api/billing/redeem', { code: 'RATELIMIT99' });
    const rl2 = await call('customer', 'POST', '/api/billing/redeem', { code: 'RATELIMIT99' });
    check('redeem rate limit: attempts past 10 per 15 min → 429',
      rl1.status === 429 && rl2.status === 429, { rl1: rl1.status, rl2: rl2.status });

    // ---- add-admin endpoint (setup stays first-run-only) ----
    const addAdmin = await call('admin', 'POST', '/api/admin/admins', { email: 'second@test.com', password: 'secondpass123' });
    check('add-admin: an existing admin can create another admin',
      addAdmin.status === 201 && addAdmin.json.admin.email === 'second@test.com', addAdmin.json);
    const dupAdmin = await call('admin', 'POST', '/api/admin/admins', { email: 'second@test.com', password: 'secondpass123' });
    check('add-admin: duplicate email → 409', dupAdmin.status === 409, dupAdmin.status);
    const badAdminEmail = await call('admin', 'POST', '/api/admin/admins', { email: 'nope', password: 'secondpass123' });
    check('add-admin: invalid email → 400', badAdminEmail.status === 400, badAdminEmail.status);
    const shortAdminPw = await call('admin', 'POST', '/api/admin/admins', { email: 'third@test.com', password: 'short' });
    check('add-admin: short password → 400', shortAdminPw.status === 400, shortAdminPw.status);
    const custAddAdmin = await call('customer', 'POST', '/api/admin/admins', { email: 'x@test.com', password: 'secondpass123' });
    check('add-admin is admin-only', custAddAdmin.status === 401, custAddAdmin.status);
    const secondLogin = await call('admin2', 'POST', '/api/admin/login', { email: 'second@test.com', password: 'secondpass123' });
    check('the new admin can log in', secondLogin.status === 200 && secondLogin.json.email === 'second@test.com', secondLogin.json);
    const adminList = await call('admin', 'GET', '/api/admin/admins');
    check('admin list shows both admins (no password hashes)',
      adminList.status === 200 && adminList.json.admins.length === 2 && !JSON.stringify(adminList.json).includes('password'), adminList.json);
    const setupAgain = await call(null, 'POST', '/api/admin/setup', { email: 'third@test.com', password: 'thirdpass123' });
    check('setup stays blocked once admins exist', setupAgain.status === 403, setupAgain.status);

    // ---- codes helper, pure ----
    const codesHelper = require('../lib/codes');
    check('helper: code normalization strips spaces/hyphens and uppercases',
      codesHelper.normalizeCode(' ab-cd 25 ') === 'ABCD25' && codesHelper.normalizeCode('') === '');
    check('helper: generated codes are 10 chars from the unambiguous alphabet',
      codesHelper.generateCode(() => 0) === 'AAAAAAAAAA' && codesHelper.generateCode(() => 0.999999) === '9999999999' &&
      /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{10}$/.test(codesHelper.generateCode()));
    const PLANS_FOR_CODES = { free: {}, starter: {}, growth: {}, pro: {} };
    check('helper: code input validation (bounds, plan rules)',
      Boolean(codesHelper.validateCodeInput({ type: 'percent', value: 0 }, PLANS_FOR_CODES).error) &&
      Boolean(codesHelper.validateCodeInput({ type: 'percent', value: 91 }, PLANS_FOR_CODES).error) &&
      Boolean(codesHelper.validateCodeInput({ type: 'fixed', value: 0 }, PLANS_FOR_CODES).error) &&
      Boolean(codesHelper.validateCodeInput({ type: 'free_days', value: 10 }, PLANS_FOR_CODES).error) &&
      Boolean(codesHelper.validateCodeInput({ type: 'free_days', value: 10, planKey: 'free' }, PLANS_FOR_CODES).error) &&
      Boolean(codesHelper.validateCodeInput({ type: 'percent', value: 10, maxRedemptions: 0 }, PLANS_FOR_CODES).error) &&
      codesHelper.validateCodeInput({ type: 'free_days', value: 30, planKey: 'pro' }, PLANS_FOR_CODES).value.planKey === 'pro');
    const NOWX = Date.now();
    check('helper: redeem decision — not found / inactive / expired / capped / already used',
      codesHelper.redeemDecision(null, {}, 0, false, NOWX).error === 'Code not found.' &&
      /no longer active/.test(codesHelper.redeemDecision({ active: 0, type: 'percent', value: 10 }, {}, 0, false, NOWX).error) &&
      /expired/.test(codesHelper.redeemDecision({ active: 1, type: 'percent', value: 10, expires_at: new Date(NOWX - 1000).toISOString() }, {}, 0, false, NOWX).error) &&
      /fully redeemed/.test(codesHelper.redeemDecision({ active: 1, type: 'percent', value: 10, max_redemptions: 2 }, {}, 2, false, NOWX).error) &&
      /already used/.test(codesHelper.redeemDecision({ active: 1, type: 'percent', value: 10, per_user_once: 1 }, { discount_pct: 0 }, 0, true, NOWX).error) &&
      codesHelper.redeemDecision({ active: 1, type: 'percent', value: 10, per_user_once: 0 }, { discount_pct: 0 }, 0, true, NOWX).ok === true);
    check('helper: percent grant clamps at 90 and never lowers',
      codesHelper.percentGrant({ id: 1, discount_pct: 20 }, { value: 95 }).granted.discountPctAfter === 90 &&
      codesHelper.percentGrant({ id: 1, discount_pct: 50 }, { value: 30 }).granted.discountPctAfter === 50);
    check('helper: fixed grant floors the pending price at 0',
      (() => { const g = codesHelper.fixedGrant({ id: 1, plan_requested: 'growth', plan_request_price_cents: 490, plan_discount_cents: 0 }, { value: 500 }); return g.granted.appliedCents === 490 && g.granted.newPendingPriceCents === 0; })());
    check('helper: free-days grant extends a live same-plan comp, restarts otherwise',
      (() => {
        const future = new Date(NOWX + 10 * 24 * 3600 * 1000).toISOString();
        const ext = codesHelper.freeDaysGrant({ id: 1, comp_plan: 'pro', comp_until: future }, { value: 5, plan_key: 'pro' }, NOWX);
        const fresh = codesHelper.freeDaysGrant({ id: 1, comp_plan: 'growth', comp_until: future }, { value: 5, plan_key: 'pro' }, NOWX);
        return Date.parse(ext.granted.compUntil) === Date.parse(future) + 5 * 24 * 3600 * 1000 &&
          Date.parse(fresh.granted.compUntil) === NOWX + 5 * 24 * 3600 * 1000;
      })());
    check('helper: rate limiter trips after the cap and recovers after the window',
      (() => { const lim = codesHelper.createRateLimiter({ max: 3, windowMs: 1000 }); const t0 = 1000000;
        return lim.hit('k', t0) === false && lim.hit('k', t0 + 100) === false && lim.hit('k', t0 + 200) === false &&
          lim.hit('k', t0 + 300) === true && lim.hit('k', t0 + 2000) === false; })());

    // Password reset round-trip (token exposed only because the test env sets EXPOSE_RESET_TOKEN=1).
    const forgot = await call(null, 'POST', '/api/auth/forgot', { email: 'user@test.com' });
    check('forgot returns a dev reset token in test env', Boolean(forgot.json.devResetToken));
    const reset = await call(null, 'POST', '/api/auth/reset', { token: forgot.json.devResetToken, password: 'newpassword456' });
    check('reset consumes the token', reset.status === 200 && reset.json.ok === true, reset.json);
    cookies.customer = '';
    const relogin = await call('customer', 'POST', '/api/auth/login', { email: 'user@test.com', password: 'newpassword456' });
    check('login works with the new password', relogin.status === 200, relogin.status);

    // Pure-function edge cases (honesty rules).
    const providers = require('../lib/providers');
    check('opportunity score with no data is null, never invented', providers.opportunityScore({}).score === null);
    check('wasted-spend rule: orders > 0 never counts as waste', providers.wastedSpend([{ searchTerm: 'x', cost: 50, orders: 1, clicks: 5, impressions: 10, sales: 60 }], 10).terms.length === 0);

    // ---- fees engine (pure, hand-computed) ----
    const fees = require('../lib/fees');
    check('referral categories: Electronics 8%, Clothing 17%, Home & Kitchen 15%', fees.referralPctForCategory('Electronics') === 8 && fees.referralPctForCategory('Clothing') === 17 && fees.referralPctForCategory('Home & Kitchen') === 15);
    check('referral default is 15% and flagged unmatched', fees.referralForCategory('Zebra Supplies').pct === 15 && fees.referralForCategory('Zebra Supplies').matched === false);
    check('referral low-price tier: Beauty at $8.00 → 8%, at $20 → 15%', fees.referralPctForCategory('Beauty', 800) === 8 && fees.referralPctForCategory('Beauty', 2000) === 15);
    check('referral fee honors the $0.30 minimum', fees.referralFeeCents(100, 15, 30) === 30 && fees.referralFeeCents(2999, 15, 30) === 450);
    check('size tier: small standard classification', fees.classifySizeTier({ lengthIn: 10, widthIn: 8, heightIn: 0.5, weightLb: 0.5 }).tier === 'small-standard');
    check('FBA small-standard 0.5 lb fee = 333¢', fees.fbaFeeForDimensions({ lengthIn: 10, widthIn: 8, heightIn: 0.5, weightLb: 0.5 }).feeCents === 333);
    check('FBA large-standard 20 lb fee = 1702¢ (band + per-half-lb)', fees.fbaFeeForDimensions({ lengthIn: 18, widthIn: 14, heightIn: 8, weightLb: 20 }).feeCents === 1702);
    check('FBA fee is null with a reason when dimensions are missing', fees.fbaFeeForDimensions(null).feeCents === null && /not provided/.test(fees.fbaFeeForDimensions({}).reason));
    check('profit with no price returns nulls, never NaN', (() => { const p = fees.calculateProfit({ costCents: 100 }); return p.netProfit === null && p.marginPct === null; })());
    check('profit hand-check: net 757 / margin 25.24 / ROI 60.56 / BE 2108 / maxCost 1157', (() => { const p = fees.calculateProfit({ priceCents: 2999, costCents: 1000, shippingCents: 200, prepCents: 50, referralPct: 15, fbaFeeCents: 542 }); return p.netProfit === 757 && p.marginPct === 25.24 && p.roiPct === 60.56 && p.breakEvenPriceCents === 2108 && p.maxCostForTargetMargin === 1157; })());
    check('sales estimate hits the rank-1000 anchor (800) and is labelled', fees.estimateMonthlySales({ rank: 1000, category: 'Home & Kitchen' }).estimate === 800 && fees.estimateMonthlySales({ rank: 1000 }).label === 'estimate');
    check('sales estimate with no rank is null, still labelled estimate', fees.estimateMonthlySales({}).estimate === null && fees.estimateMonthlySales({}).label === 'estimate');

    // ---- sanitization in the catalog normalizer ----
    const spapiLib = require('../lib/amazon-spapi');
    const dirty = spapiLib.normalizeCatalogItem({
      asin: 'B0DIRTY123',
      summaries: [{ marketplaceId: 'ATVPDKIKX0DER', itemName: '  Weird  Title   X ', brandName: 'Brand' }],
      salesRanks: [{ marketplaceId: 'ATVPDKIKX0DER', displayGroupRanks: [{ title: 'Home & Kitchen', rank: 'abc' }], classificationRanks: [{ title: 'Cooking Utensils', rank: 12.7 }] }],
      dimensions: [{ marketplaceId: 'ATVPDKIKX0DER', package: { length: { value: 30, unit: 'centimeters' }, width: { value: 10, unit: 'centimeters' }, height: { value: 5, unit: 'centimeters' }, weight: { value: 500, unit: 'grams' } } }],
    }, 'ATVPDKIKX0DER');
    check('sanitization: control chars stripped, whitespace collapsed', dirty.title === 'Weird Title X' && dirty.brand === 'Brand', dirty);
    check('sanitization: non-numeric rank dropped (never NaN), fractional rank rounded', dirty.ranks.length === 1 && dirty.bestRank === 13 && !JSON.stringify(dirty).includes('NaN'), dirty.ranks);
    check('dimensions parsed: cm → inches, grams → weightGrams', dirty.packageDims.lengthIn === 11.81 && dirty.weightGrams === 500, dirty.packageDims);
    check('cleanStr caps length and returns null for blanks', spapiLib.cleanStr('x'.repeat(600), 300).length === 300 && spapiLib.cleanStr('   ') === null);

    // ---- Arbitrage Finder (lib/arbitrage.js): pure math + parsers ----
    const arbLib = require('../lib/arbitrage');
    const gap1 = arbLib.computeGap({ ebayMedianCents: 5999, sourceCents: 2999, settings: arbLib.DEFAULT_SETTINGS });
    check('arbitrage math: median 5999, source 2999 → fees 856, profit 1544, margin 25.7, over bar',
      gap1.feeCents === 856 && gap1.profitCents === 1544 && gap1.marginPct === 25.7 && gap1.overBar === true, gap1);
    const gapNull = arbLib.computeGap({ ebayMedianCents: null, sourceCents: 2999, settings: arbLib.DEFAULT_SETTINGS });
    check('arbitrage math: missing eBay median → null profit (never invented)',
      gapNull.profitCents === null && gapNull.marginPct === null && gapNull.overBar === false, gapNull);
    const parsedSold = arbLib.parseEbayListings(EBAY_HIGH_HTML);
    check('eBay HTML parser: 3 sold listings with exact prices 5999/6500/5500',
      parsedSold.length === 3 && parsedSold.map((l) => l.priceCents).join(',') === '5999,6500,5500', parsedSold);
    const soldStats = arbLib.ebayStats(parsedSold);
    check('eBay sold stats: median 5999, avg 6000, count 3',
      soldStats.medianCents === 5999 && soldStats.avgCents === 6000 && soldStats.count === 3, soldStats);
    check('eBay error page is recognised and parses to zero listings',
      arbLib.isEbayErrorPage(EBAY_ERROR_HTML) === true && arbLib.parseEbayListings(EBAY_ERROR_HTML).length === 0);
    const wmParsed = arbLib.parseWalmartItems(WALMART_HTML);
    check('Walmart NEXT_DATA parser: 2 items, first at 3499',
      wmParsed.length === 2 && wmParsed[0].priceCents === 3499, wmParsed);
    check('Walmart best match picks the utensils set at 3499',
      arbLib.bestWalmartMatch(wmParsed, 'Silicone Kitchen Utensils Set').priceCents === 3499);
    check('Walmart robot page is recognised as a block', arbLib.isWalmartBlocked(WALMART_BLOCKED_HTML) === true);
    const aliParsed = arbLib.parseAliExpressItems(ALI_HTML);
    check('AliExpress HTML parser: 2 items; first 3299 + 299 shipping, rating 4.8, 2000 sold, image read',
      aliParsed.length === 2 && aliParsed[0].priceCents === 3299 && aliParsed[0].shippingCents === 299
      && aliParsed[0].rating === 4.8 && aliParsed[0].ordersCount === 2000
      && /alicdn/.test(aliParsed[0].imageUrl || '') && aliParsed[1].shippingCents === 0, aliParsed);
    const aliMdParsed = arbLib.parseAliExpressItems(ALI_MD);
    check('AliExpress reader-markdown parser: title from link text, 3299 + 299 shipping, 4.8, 2000 sold',
      aliMdParsed.length === 1 && aliMdParsed[0].priceCents === 3299 && aliMdParsed[0].shippingCents === 299
      && aliMdParsed[0].rating === 4.8 && aliMdParsed[0].ordersCount === 2000
      && aliMdParsed[0].title === 'Silicone Kitchen Utensils Set 12 Piece Cooking Tools', aliMdParsed);
    check('AliExpress best match picks the utensils set; captcha page recognised as a block',
      arbLib.bestAliExpressMatch(aliParsed, 'Silicone Kitchen Utensils Set').priceCents === 3299
      && arbLib.isAliExpressBlocked(ALI_BLOCKED_HTML) === true && arbLib.parseAliExpressItems(ALI_BLOCKED_HTML).length === 0);
    check('best source: AliExpress delivered cost wins when cheapest; two-arg call unchanged',
      arbLib.bestSourceOf(2999, 3499, 1849).source === 'aliexpress' && arbLib.bestSourceOf(2999, 3499, 1849).cents === 1849
      && arbLib.bestSourceOf(2999, 3499).source === 'amazon' && arbLib.bestSourceOf(null, null, null).source === null);
    check('arbitrage settings: AliExpress shipping estimate defaults to 200 and validates',
      arbLib.DEFAULT_SETTINGS.aliShippingCents === 200
      && arbLib.cleanSettings({ aliShippingCents: 350 }).aliShippingCents === 350
      && arbLib.cleanSettings({ aliShippingCents: -5 }).aliShippingCents === 0);
    const gapAli = arbLib.computeGap({ ebayMedianCents: 5999, sourceCents: 1849, settings: arbLib.DEFAULT_SETTINGS });
    check('arbitrage math (AliExpress cost 1849): fees 856, profit 2694, margin 44.9, over bar',
      gapAli.feeCents === 856 && gapAli.profitCents === 2694 && gapAli.marginPct === 44.9 && gapAli.overBar === true, gapAli);

    // ---- Arbitrage Finder over HTTP: index-priced ASIN, direct fetches ----
    const arbSearch = await call('customer', 'POST', '/api/arbitrage/search', { query: 'B08TESTAS1' });
    const arbRow = arbSearch.json && arbSearch.json.results && arbSearch.json.results[0];
    check('arbitrage search: Amazon side from the Lumza index (2999, source index)',
      arbSearch.status === 200 && !!arbRow && arbRow.amazon.priceCents === 2999 && arbRow.amazon.source === 'index', arbSearch.json);
    check('arbitrage: eBay sold via direct fetch — median 5999, avg 6000, 3 sold',
      !!arbRow && arbRow.ebay.status === 'direct' && arbRow.ebay.medianCents === 5999 && arbRow.ebay.avgCents === 6000 && arbRow.ebay.count === 3, arbRow && arbRow.ebay);
    check('arbitrage: Walmart live 3499, best source is Amazon',
      !!arbRow && arbRow.walmart.priceCents === 3499 && arbRow.walmart.source === 'live' && arbRow.bestSource === 'amazon' && arbRow.bestSourceCents === 2999, arbRow && arbRow.walmart);
    check('arbitrage math over HTTP: fees 856, profit 1544, margin 25.7, OPPORTUNITY',
      !!arbRow && arbRow.feeCents === 856 && arbRow.profitCents === 1544 && arbRow.marginPct === 25.7 && arbRow.overBar === true, arbRow);
    check('arbitrage: AliExpress live — 3299 + 299 shipping = 3598 delivered, source + fetch time labelled',
      !!arbRow && arbRow.aliexpress.priceCents === 3299 && arbRow.aliexpress.shippingCents === 299
      && arbRow.aliexpress.costCents === 3598 && arbRow.aliexpress.source === 'live'
      && arbRow.aliexpress.shippingEstimated === false && !!arbRow.aliexpress.fetchedAt
      && arbRow.aliexpress.rating === 4.8 && arbRow.aliexpress.ordersCount === 2000, arbRow && arbRow.aliexpress);
    check('arbitrage: per-source profit — Amazon 1544 / AliExpress 945 / Walmart 1044',
      !!arbRow && arbRow.perSource.amazon.profitCents === 1544 && arbRow.perSource.aliexpress.profitCents === 945
      && arbRow.perSource.aliexpress.marginPct === 15.8 && arbRow.perSource.walmart.profitCents === 1044, arbRow && arbRow.perSource);
    const ebayHitsBefore = arbHits.ebayDirect;
    const aliHitsBefore = arbHits.aliDirect;
    const arbSearch2 = await call('customer', 'POST', '/api/arbitrage/search', { query: 'B08TESTAS1' });
    check('arbitrage: second identical search served from cache (no new eBay fetch)',
      arbHits.ebayDirect === ebayHitsBefore && arbSearch2.json.results[0].ebay.fromCache === true,
      { hits: arbHits.ebayDirect, before: ebayHitsBefore });
    check('arbitrage: AliExpress also served from cache on the repeat search',
      arbHits.aliDirect === aliHitsBefore && arbSearch2.json.results[0].aliexpress.fromCache === true,
      { hits: arbHits.aliDirect, before: aliHitsBefore });

    // ---- Arbitrage watchlist: save → recheck low → recheck high ----
    const arbSave = await call('customer', 'POST', '/api/arbitrage/watchlist', {
      asin: 'B08TESTAS1', query: 'B08TESTAS1', title: arbRow.title, imageUrl: arbRow.imageUrl,
      amazonCents: 2999, walmartCents: 3499, aliexpressCents: 3299, aliexpressShippingCents: 299,
      ebayMedianCents: 5999, ebayAvgCents: 6000, ebayCount: 3, ebayStatus: 'direct',
    });
    check('arbitrage watchlist: save recomputes profit server-side (1544, over bar)',
      arbSave.status === 201 && arbSave.json.item.profitLastCents === 1544 && arbSave.json.item.overBarLast === true, arbSave.json);
    const arbWatchId = arbSave.json.item.id;
    const arbWl = await call('customer', 'GET', '/api/arbitrage/watchlist');
    check('arbitrage watchlist: one item listed with snapshot = last',
      arbWl.json.items.length === 1 && arbWl.json.items[0].ebayMedianSnapshotCents === 5999, arbWl.json);
    check('arbitrage watchlist: AliExpress snapshot + best source tracked (3299, amazon)',
      arbWl.json.items[0].aliexpressSnapshotCents === 3299 && arbWl.json.items[0].aliexpressLastCents === 3299
      && arbWl.json.items[0].bestSourceSnapshot === 'amazon' && arbWl.json.items[0].bestSourceLast === 'amazon', arbWl.json.items[0]);
    arbEbayPhase = 'low';
    const arbRe1 = await call('customer', 'POST', `/api/arbitrage/watchlist/${arbWatchId}/recheck`);
    check('arbitrage recheck (eBay median drops to 3500): profit −615, off the bar, no NEW flag',
      arbRe1.json.item.profitLastCents === -615 && arbRe1.json.item.overBarLast === false && arbRe1.json.item.newlyOverBar === false && arbRe1.json.item.ebayChangeCents === -2499, arbRe1.json.item);
    arbEbayPhase = 'high';
    const arbRe2 = await call('customer', 'POST', `/api/arbitrage/watchlist/${arbWatchId}/recheck`);
    check('arbitrage recheck (gap returns): NEWLY OVER THE BAR flag fires',
      arbRe2.json.item.profitLastCents === 1544 && arbRe2.json.item.overBarLast === true && arbRe2.json.item.newlyOverBar === true, arbRe2.json.item);
    arbAliPhase = 'cheap';
    const arbRe3 = await call('customer', 'POST', `/api/arbitrage/watchlist/${arbWatchId}/recheck`);
    check('arbitrage recheck (AliExpress drops to 1299 free shipping): AliExpress becomes best, profit 3244',
      arbRe3.json.item.aliexpressLastCents === 1299 && arbRe3.json.item.bestSourceLast === 'aliexpress'
      && arbRe3.json.item.profitLastCents === 3244 && arbRe3.json.item.aliexpressChangeCents === -2000
      && arbRe3.json.compare.aliexpress.costCents === 1299 && arbRe3.json.compare.bestSource === 'aliexpress', arbRe3.json.item);
    arbAliPhase = 'ok';

    // ---- Blocked sources: honest states, then the manual fallback ----
    arbEbayPhase = 'blocked'; arbWmPhase = 'blocked'; arbAliPhase = 'blocked'; arbReaderBlocked = true;
    const arbBlocked = await call('customer', 'POST', '/api/arbitrage/search', { query: 'B09TESTAS2' });
    const arbBlockedRow = arbBlocked.json && arbBlocked.json.results && arbBlocked.json.results[0];
    check('arbitrage: eBay fully blocked → status blocked, NO sold numbers, NO profit',
      !!arbBlockedRow && arbBlockedRow.ebay.status === 'blocked' && arbBlockedRow.ebay.medianCents === null && arbBlockedRow.profitCents === null, arbBlockedRow);
    check('arbitrage: Walmart blocked → no price shown',
      !!arbBlockedRow && arbBlockedRow.walmart.priceCents === null && arbBlockedRow.walmart.status === 'blocked', arbBlockedRow && arbBlockedRow.walmart);
    check('arbitrage: AliExpress blocked → status blocked, NO price, NO cost (never invented)',
      !!arbBlockedRow && arbBlockedRow.aliexpress.status === 'blocked' && arbBlockedRow.aliexpress.priceCents === null
      && arbBlockedRow.aliexpress.costCents === null && arbBlockedRow.perSource.aliexpress.profitCents === null, arbBlockedRow && arbBlockedRow.aliexpress);
    const arbManual = await call('customer', 'POST', '/api/arbitrage/manual', { asin: 'B09TESTAS2', walmartPrice: 9.99, ebayMedianPrice: 25.00, ebayCount: 7 });
    check('arbitrage manual prices saved (Walmart 999, eBay median 2500)',
      !!arbManual.json.manual && arbManual.json.manual.walmartCents === 999 && arbManual.json.manual.ebayMedianCents === 2500, arbManual.json);
    const arbManualSearch = await call('customer', 'POST', '/api/arbitrage/search', { query: 'B09TESTAS2' });
    const arbManualRow = arbManualSearch.json.results[0];
    check('arbitrage: manual median used + labelled; profit 521, margin 20.8, over bar',
      arbManualRow.ebay.status === 'manual' && arbManualRow.ebay.medianCents === 2500 && arbManualRow.walmart.source === 'manual'
      && arbManualRow.profitCents === 521 && arbManualRow.marginPct === 20.8 && arbManualRow.overBar === true, arbManualRow);
    const arbManualAli = await call('customer', 'POST', '/api/arbitrage/manual', { asin: 'B09TESTAS2', walmartPrice: 9.99, aliexpressPrice: 7.50, ebayMedianPrice: 25.00, ebayCount: 7 });
    check('arbitrage manual: AliExpress price saved (750)',
      !!arbManualAli.json.manual && arbManualAli.json.manual.aliexpressCents === 750, arbManualAli.json);
    const arbManualAliSearch = await call('customer', 'POST', '/api/arbitrage/search', { query: 'B09TESTAS2' });
    const arbManualAliRow = arbManualAliSearch.json.results[0];
    check('arbitrage: manual AliExpress 750 + 200 default shipping = 950 → best source, profit 570, margin 22.8',
      arbManualAliRow.aliexpress.source === 'manual' && arbManualAliRow.aliexpress.priceCents === 750
      && arbManualAliRow.aliexpress.shippingCents === 200 && arbManualAliRow.aliexpress.shippingEstimated === true
      && arbManualAliRow.aliexpress.costCents === 950 && arbManualAliRow.bestSource === 'aliexpress'
      && arbManualAliRow.profitCents === 570 && arbManualAliRow.marginPct === 22.8 && arbManualAliRow.overBar === true, arbManualAliRow);
    const arbManualClear = await call('customer', 'POST', '/api/arbitrage/manual', { asin: 'B09TESTAS2', walmartPrice: 9.99, ebayMedianPrice: 25.00, ebayCount: 7 });
    check('arbitrage manual: clearing the AliExpress price leaves the other manual prices intact',
      !!arbManualClear.json.manual && arbManualClear.json.manual.aliexpressCents === null
      && arbManualClear.json.manual.walmartCents === 999 && arbManualClear.json.manual.ebayMedianCents === 2500, arbManualClear.json);

    // ---- Reader-proxy rescue route (direct blocked, proxy answers) ----
    arbEbayPhase = 'reader'; arbReaderBlocked = false; arbWmPhase = 'ok'; arbAliPhase = 'ok';
    const arbReader = await call('customer', 'POST', '/api/arbitrage/search', { query: 'B09TESTAS2' });
    const arbReaderRow = arbReader.json.results[0];
    check('arbitrage: direct blocked → reader proxy returns sold stats (median 2499, 3 sold)',
      arbReaderRow.ebay.status === 'reader' && arbReaderRow.ebay.medianCents === 2499 && arbReaderRow.ebay.count === 3, arbReaderRow.ebay);
    check('arbitrage: reader-route profit uses the manual Walmart 999 → 520, over bar',
      arbReaderRow.profitCents === 520 && arbReaderRow.overBar === true, arbReaderRow);
    check('arbitrage: AliExpress LED live via direct — 1099 + 199 = 1298 delivered, per-source profit 221',
      arbReaderRow.aliexpress.priceCents === 1099 && arbReaderRow.aliexpress.shippingCents === 199
      && arbReaderRow.aliexpress.costCents === 1298 && arbReaderRow.aliexpress.source === 'live'
      && arbReaderRow.perSource.aliexpress.profitCents === 221, arbReaderRow.aliexpress);
    arbEbayPhase = 'high';

    // ---- Reader-proxy provider (admin-only) ----
    const admProviders = await call('admin', 'GET', '/api/admin/providers');
    const rpDef = admProviders.json.providers.find((p) => p.id === 'readerproxy');
    check('admin providers: reader proxy listed, key field masked + unset',
      !!rpDef && rpDef.fields[0].key === 'apiKey' && rpDef.fields[0].set === false, rpDef);
    const RP_KEY = 'JINA-TEST-' + 'KEY-1234'; // split so no credential-shaped literal sits in this file
    await call('admin', 'PUT', '/api/admin/providers', { providers: { readerproxy: { apiKey: RP_KEY } } });
    const admProviders2 = await call('admin', 'GET', '/api/admin/providers');
    const rpDef2 = admProviders2.json.providers.find((p) => p.id === 'readerproxy');
    check('reader proxy key saved masked (set + last4 only; value never returned)',
      rpDef2.fields[0].set === true && rpDef2.fields[0].last4 === '1234' && !JSON.stringify(admProviders2.json).includes(RP_KEY), rpDef2.fields[0]);
    const siteAfter = await call(null, 'GET', '/api/site');
    check('reader proxy never appears in the customer-facing provider list',
      siteAfter.json.providers.length === 3 && !siteAfter.json.providers.some((p) => p.id === 'readerproxy'),
      siteAfter.json.providers.map((p) => p.id));
    const rpTest = await call('admin', 'POST', '/api/admin/providers/readerproxy/test');
    check('reader proxy connection test passes against the stub', rpTest.status === 200 && rpTest.json.ok === true, rpTest.json);

    // ---- Admin arbitrage settings + stats + database ----
    const arbSettings0 = await call('admin', 'GET', '/api/admin/arbitrage-settings');
    check('admin arbitrage settings: defaults 13.6% + 40¢, $6 shipping, $5 / 20% bar',
      arbSettings0.json.settings.feePct === 13.6 && arbSettings0.json.settings.feeFixedCents === 40
      && arbSettings0.json.settings.shippingCents === 600 && arbSettings0.json.settings.minProfitCents === 500
      && arbSettings0.json.settings.minMarginPct === 20, arbSettings0.json.settings);
    check('admin arbitrage settings: AliExpress shipping estimate defaults to $2.00',
      arbSettings0.json.settings.aliShippingCents === 200, arbSettings0.json.settings);
    check('admin arbitrage: AliExpress source status recorded as ok',
      arbSettings0.json.sourceStatus.some((x) => x.source === 'aliexpress' && x.status === 'ok'), arbSettings0.json.sourceStatus);
    check('admin arbitrage usage: 1 watch item + 1 manual price entry',
      arbSettings0.json.usage.watchItems === 1 && arbSettings0.json.usage.manualPrices === 1, arbSettings0.json.usage);
    check('admin arbitrage: eBay source status recorded as ok',
      arbSettings0.json.sourceStatus.some((x) => x.source === 'ebay_sold' && x.status === 'ok'), arbSettings0.json.sourceStatus);
    const arbSettings1 = await call('admin', 'PUT', '/api/admin/arbitrage-settings', { settings: { shippingCents: 0, feePct: 99 } });
    check('admin arbitrage settings: PUT validates (fee % clamped to 50) and persists',
      arbSettings1.json.settings.shippingCents === 0 && arbSettings1.json.settings.feePct === 50, arbSettings1.json.settings);
    await call('admin', 'PUT', '/api/admin/arbitrage-settings', { settings: { shippingCents: 600, feePct: 13.6 } });
    const admStats = await call('admin', 'GET', '/api/admin/stats');
    check('admin stats include arbitrage usage counts',
      admStats.json.arbitrageWatchItems === 1 && admStats.json.arbitrageManualPrices === 1, admStats.json);
    const admDb = await call('admin', 'GET', '/api/admin/database');
    check('admin database lists the arbitrage tables with real counts',
      admDb.json.tables.arbitrage_watch === 1 && admDb.json.tables.arbitrage_manual === 1, admDb.json.tables);
    const arbDel = await call('customer', 'DELETE', `/api/arbitrage/watchlist/${arbWatchId}`);
    check('arbitrage watchlist: delete works', arbDel.json.ok === true, arbDel.json);

    // ---- One-click: comparison row → prefilled eBay draft ----
    const arbDraft = await call('customer', 'POST', '/api/arbitrage/draft', { asin: 'B08TESTAS1' });
    const arbDraftItem = arbDraft.json && arbDraft.json.item;
    check('arbitrage draft: created from the comparison (201, source arbitrage + ASIN recorded)',
      arbDraft.status === 201 && !!arbDraftItem && arbDraftItem.sourceType === 'arbitrage'
      && arbDraftItem.sourceRef === 'B08TESTAS1' && arbDraftItem.status === 'draft', arbDraft.json);
    check('arbitrage draft: SEO title from the product title (brand-first words, ≤140)',
      !!arbDraftItem && arbDraftItem.title === 'CookPro Silicone Kitchen Utensils Set' && arbDraftItem.title.length <= 140, arbDraftItem && arbDraftItem.title);
    check('arbitrage draft: suggested price = eBay sold median 5999, product image carried over',
      !!arbDraftItem && arbDraftItem.priceCents === 5999 && arbDraftItem.images.length === 1
      && arbDraftItem.images[0].url === 'https://m.media-amazon.com/images/I/test1.jpg', arbDraftItem);
    check('arbitrage draft: honest template description (no store-policies placeholder, no invented claims)',
      !!arbDraftItem && arbDraftItem.description.includes('Silicone Kitchen Utensils Set')
      && !arbDraftItem.description.includes('{storePolicies}'), arbDraftItem && arbDraftItem.description);
    const arbDraftDel = await call('customer', 'DELETE', `/api/ebay/listings/${arbDraftItem.id}`);
    check('arbitrage draft: cleanup delete works (keeps later listing counts exact)',
      arbDraftDel.json.ok === true, arbDraftDel.json);
    const arbDraft404 = await call('customer', 'POST', '/api/arbitrage/draft', { asin: 'B0NOTINDEX' });
    check('arbitrage draft: ASIN never compared → 404, no draft invented',
      arbDraft404.status === 404, arbDraft404.status);

    // ---- eBay module (lib/ebay.js): pure helpers ----
    const ebayLibT = require('../lib/ebay');
    const consent = ebayLibT.consentUrl(EBAY_CREDS, 'state123');
    check('ebay consent URL: auth host, client_id, RuName redirect, sell scopes, state',
      consent.startsWith('https://auth.ebay.com/oauth2/authorize?')
      && consent.includes(`client_id=${encodeURIComponent(EBAY_CREDS.appId)}`)
      && consent.includes(`redirect_uri=${encodeURIComponent(EBAY_CREDS.ruName)}`)
      && consent.includes(encodeURIComponent('https://api.ebay.com/oauth/api_scope/sell.inventory'))
      && consent.includes(encodeURIComponent('https://api.ebay.com/oauth/api_scope/sell.account'))
      && consent.includes('state=state123'), consent);
    const seo1 = ebayLibT.buildSeoTitle({ keyword: 'LED Headlight Bulbs', brand: 'SEALIGHT', title: 'LED HEADLIGHT BULBS 9005 HB3 SUPER BRIGHT WHITE LIGHT', aspects: { 'Bulb Size': ['9005'], Make: ['Honda'] } });
    check('seo title: keyword-first, ≤140 chars, words deduped, ALL-CAPS normalized',
      seo1.startsWith('LED Headlight Bulbs') && seo1.length <= 140 && !/HEADLIGHT/.test(seo1) && seo1.includes('9005') && seo1.includes('Sealight') && !seo1.includes('SEALIGHT'), seo1);
    const seoLong = ebayLibT.buildSeoTitle({ title: 'word '.repeat(60).trim() });
    check('seo title: long input truncated at a word boundary ≤140',
      seoLong.length <= 140 && !seoLong.endsWith(' '), seoLong.length);
    check('ebay parsers: browse / taxonomy / aspects / policies shapes',
      ebayLibT.parseBrowseItems({ itemSummaries: EBAY_BROWSE_ITEMS })[1].shippingCents === 499
      && ebayLibT.parseCategorySuggestions(EBAY_CATEGORY_SUGGESTIONS)[0].path === 'eBay Motors > Lighting & Lamps > Headlight Bulbs'
      && ebayLibT.parseAspects(EBAY_ASPECTS)[0].required === true
      && ebayLibT.parsePolicies({ fulfillmentPolicies: [{ fulfillmentPolicyId: 'FP-1', name: 'X' }] }, 'fulfillmentPolicies', 'fulfillmentPolicyId')[0].id === 'FP-1');

    // ---- eBay publish gating, stage 1: no developer keys yet ----
    const preDraft = await call('customer', 'POST', '/api/ebay/listings', { title: 'Gate Test Widget', priceCents: 1999, categoryId: '33708', images: [{ type: 'url', url: 'https://i.ebayimg.com/images/g/a/s-l500.jpg' }] });
    check('ebay draft created (201, draft, generated SKU)',
      preDraft.status === 201 && preDraft.json.item.status === 'draft' && /^LZ/.test(preDraft.json.item.sku), preDraft.json);
    const prePub = await call('customer', 'POST', `/api/ebay/listings/${preDraft.json.item.id}/publish`, {});
    check('publish refused: developer keys missing',
      prePub.status === 400 && prePub.json.code === 'EBAY_KEYS_MISSING', prePub.json);

    // ---- Admin saves the developer keys (masked like every provider) ----
    await call('admin', 'PUT', '/api/admin/providers', { providers: { ebay: { appId: EBAY_CREDS.appId, certId: EBAY_CREDS.certId, ruName: EBAY_CREDS.ruName, env: 'production' } } });
    const admProvE = await call('admin', 'GET', '/api/admin/providers');
    const ebayDef = admProvE.json.providers.find((p) => p.id === 'ebay');
    const certField = ebayDef && ebayDef.fields.find((f) => f.key === 'certId');
    check('ebay provider: configured, cert masked (last4 only, value never returned)',
      !!ebayDef && ebayDef.configured === true && certField.set === true && certField.last4 === '5678'
      && !JSON.stringify(admProvE.json).includes(EBAY_CREDS.certId), certField);
    const siteE = await call(null, 'GET', '/api/site');
    check('ebay provider is admin-only (absent from the customer provider list)',
      !siteE.json.providers.some((p) => p.id === 'ebay'), siteE.json.providers.map((p) => p.id));
    const ebayTestR = await call('admin', 'POST', '/api/admin/providers/ebay/test');
    check('ebay provider test: application token minted against the stub',
      ebayTestR.status === 200 && ebayTestR.json.ok === true, ebayTestR.json);

    // ---- Publish gating, stage 2: keys set, store not connected ----
    const st0 = await call('customer', 'GET', '/api/ebay/status');
    check('ebay status: keys configured, store not connected, no secrets',
      st0.json.keysConfigured === true && st0.json.connection.connected === false
      && !JSON.stringify(st0.json).includes(EBAY_CREDS.certId), st0.json);
    const ncPub = await call('customer', 'POST', `/api/ebay/listings/${preDraft.json.item.id}/publish`, {});
    check('publish refused: no client account connected',
      ncPub.status === 400 && ncPub.json.code === 'EBAY_STORE_NOT_CONNECTED', ncPub.json);

    // ---- OAuth consent flow: link → wrong state → real callback ----
    const cu = await call('customer', 'GET', '/api/ebay/connect-url');
    check('connect-url: consent URL carries the RuName + a single-use state',
      cu.status === 200 && cu.json.url.includes('/oauth2/authorize')
      && cu.json.url.includes(encodeURIComponent(EBAY_CREDS.ruName)) && /state=[a-f0-9]{48}/.test(cu.json.url), cu.json);
    const cbBad = await fetch(`http://127.0.0.1:${appPort}/api/ebay/callback?code=good-code&state=wrongstate`);
    check('callback with a wrong state is rejected', cbBad.status === 400, cbBad.status);
    const cu2 = await call('customer', 'GET', '/api/ebay/connect-url');
    const state2 = /state=([a-f0-9]+)/.exec(cu2.json.url)[1];
    const cb = await fetch(`http://127.0.0.1:${appPort}/api/ebay/callback?code=good-code&state=${state2}`);
    const cbHtml = await cb.text();
    check('callback: code exchanged, friendly success page shown',
      cb.status === 200 && cbHtml.includes('connected'), cb.status);
    check('token exchange used the RuName as redirect_uri',
      !!lastEbayTokenBody && lastEbayTokenBody.grant_type === 'authorization_code' && lastEbayTokenBody.redirect_uri === EBAY_CREDS.ruName, lastEbayTokenBody);
    const st1 = await call('customer', 'GET', '/api/ebay/status');
    check('ebay status: connected as the client username; tokens never exposed',
      st1.json.connection.connected === true && st1.json.connection.username === 'clientautostore'
      && !JSON.stringify(st1.json).includes(EBAY_REFRESH) && !JSON.stringify(st1.json).includes('ebay-user-token'), st1.json);

    // ---- Research: Browse + Taxonomy + sold (Insights and fallback) ----
    const ri = await call('customer', 'GET', '/api/ebay/research/search?q=' + encodeURIComponent('insights widget'));
    check('research: Marketplace Insights sold parsed when granted (median 4500, 3 sales, source labelled)',
      !!ri.json.sold && ri.json.sold.source === 'marketplace_insights' && ri.json.sold.medianCents === 4500 && ri.json.sold.count === 3, ri.json.sold);
    arbEbayPhase = 'reader'; arbReaderBlocked = false;
    const rs = await call('customer', 'GET', '/api/ebay/research/search?q=' + encodeURIComponent('LED headlight bulbs'));
    check('research: Browse items parsed (price 2999, free shipping, source browse)',
      rs.status === 200 && rs.json.items.length === 2 && rs.json.items[0].priceCents === 2999 && rs.json.items[0].shippingCents === 0 && rs.json.items[0].source === 'browse', rs.json.items);
    check('research: category suggestions parsed with ancestor path',
      rs.json.categories.length === 2 && rs.json.categories[0].categoryId === '33708' && rs.json.categories[0].path.includes('eBay Motors'), rs.json.categories);
    check('research: Insights not granted → sold falls back to the sold-pages route, source labelled (median 2499)',
      !!rs.json.sold && rs.json.sold.source === 'ebay_sold_pages' && rs.json.sold.status === 'ok' && rs.json.sold.medianCents === 2499, rs.json.sold);
    const asp = await call('customer', 'GET', '/api/ebay/research/aspects?categoryId=33708');
    check('research: aspects parsed (Brand required, known values listed)',
      asp.json.aspects.length === 2 && asp.json.aspects[0].name === 'Brand' && asp.json.aspects[0].required === true && asp.json.aspects[0].values.includes('SEALIGHT'), asp.json.aspects);
    const pol = await call('customer', 'GET', '/api/ebay/policies');
    check('policies: the connected account\'s own policies are returned',
      pol.status === 200 && pol.json.policies.fulfillment[0].id === 'FP-1' && pol.json.policies.payment[0].id === 'PP-1' && pol.json.policies.return[0].id === 'RP-1', pol.json);

    // ---- Draft → SEO title → gating stages 3+4 → mocked publish ----
    const draft = await call('customer', 'POST', '/api/ebay/listings', { sourceType: 'research', sourceRef: 'v1|111|0', title: 'LED HEADLIGHT BULBS 9005 HB3 SUPER BRIGHT', priceCents: 2999, categoryId: '33708', categoryName: 'Headlight Bulbs', images: [{ type: 'url', url: 'https://i.ebayimg.com/images/g/a/s-l500.jpg' }], aspects: { Brand: ['SEALIGHT'], 'Bulb Size': ['9005'] } });
    const draftId = draft.json.item.id;
    check('draft: created from a research result (aspects + image kept)',
      draft.status === 201 && draft.json.item.aspects.Brand[0] === 'SEALIGHT' && draft.json.item.images.length === 1, draft.json);
    const ttl = await call('customer', 'POST', `/api/ebay/listings/${draftId}/title`, { keyword: 'LED Headlight Bulbs' });
    check('seo title route: keyword-first, ≤140, no caps spam',
      ttl.json.title.startsWith('LED Headlight Bulbs') && ttl.json.length <= 140 && !/SUPER BRIGHT/.test(ttl.json.title), ttl.json);
    await call('customer', 'PUT', `/api/ebay/listings/${draftId}`, { title: ttl.json.title });
    const polPub = await call('customer', 'POST', `/api/ebay/listings/${draftId}/publish`, {});
    check('publish refused: account policies not chosen',
      polPub.status === 400 && polPub.json.code === 'EBAY_POLICIES_MISSING', polPub.json);
    await call('customer', 'PUT', `/api/ebay/listings/${draftId}`, { fulfillmentPolicyId: 'FP-1', paymentPolicyId: 'PP-1', returnPolicyId: 'RP-1' });
    const pvPub = await call('customer', 'POST', `/api/ebay/listings/${draftId}/publish`, {});
    check('publish refused: preview not confirmed',
      pvPub.status === 400 && pvPub.json.code === 'EBAY_PREVIEW_REQUIRED', pvPub.json);
    const pvc = await call('customer', 'POST', `/api/ebay/listings/${draftId}/preview-confirm`, {});
    check('preview confirm marks the preview fresh', pvc.json.item.previewFresh === true, pvc.json.item);
    await call('customer', 'PUT', `/api/ebay/listings/${draftId}`, { quantity: 3 });
    const afterEdit = await call('customer', 'GET', `/api/ebay/listings/${draftId}`);
    check('editing a draft un-confirms its preview', afterEdit.json.item.previewFresh === false, afterEdit.json.item);
    await call('customer', 'POST', `/api/ebay/listings/${draftId}/preview-confirm`, {});
    const pub = await call('customer', 'POST', `/api/ebay/listings/${draftId}/publish`, {});
    check('publish: mocked end-to-end → live with listing ID + URL',
      pub.status === 200 && pub.json.item.status === 'live' && pub.json.item.listingId === '123456789012'
      && pub.json.item.listingUrl === 'https://www.ebay.com/itm/123456789012', pub.json);
    check('publish: media re-host + inventory item + offer all reached eBay (price $29.99)',
      !!lastEbayInventoryItem && lastEbayInventoryItem.sku === pub.json.item.sku
      && !!lastEbayOffer && lastEbayOffer.pricingSummary.price.value === '29.99'
      && lastEbayImageFromUrl === 'https://i.ebayimg.com/images/g/a/s-l500.jpg'
      && pub.json.item.images[0].url === 'https://i.ebayimg.com/images/g/hosted/s-l1600.jpg',
      { lastEbayInventoryItem, lastEbayOffer, lastEbayImageFromUrl });
    check('publish: no token ever appears in the publish response',
      !JSON.stringify(pub.json).includes(EBAY_REFRESH) && !JSON.stringify(pub.json).includes('ebay-user-token'));
    const sync = await call('customer', 'POST', `/api/ebay/listings/${draftId}/sync`, {});
    check('sync: offer PUBLISHED keeps the listing live',
      sync.status === 200 && sync.json.item.status === 'live' && sync.json.ebayStatus === 'PUBLISHED', sync.json);
    const admEbay = await call('admin', 'GET', '/api/admin/ebay');
    check('admin ebay: connection + usage + default settings',
      admEbay.json.connection.username === 'clientautostore' && admEbay.json.usage.live === 1 && admEbay.json.settings.defaultCondition === 'NEW', admEbay.json);
    const admStats2 = await call('admin', 'GET', '/api/admin/stats');
    check('admin stats include eBay counts', admStats2.json.ebayLiveListings === 1 && admStats2.json.ebayConnected === true, admStats2.json);

    // ---- Uploaded-file image → publish through the media file path ----
    const upDraft = await call('customer', 'POST', '/api/ebay/listings', { title: 'Upload Test' });
    const upId = upDraft.json.item.id;
    const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
    const up = await call('customer', 'POST', `/api/ebay/listings/${upId}/images/upload`, { filename: 'x.png', contentType: 'image/png', dataBase64: pngB64 });
    check('image upload: stored as a file image with a served URL',
      up.status === 201 && up.json.item.images[0].type === 'file' && up.json.item.images[0].url.startsWith('/api/ebay/images/'), up.json);
    const imgRes = await fetch(`http://127.0.0.1:${appPort}${up.json.item.images[0].url}`);
    check('uploaded image is served back for the preview', imgRes.status === 200, imgRes.status);
    await call('customer', 'PUT', `/api/ebay/listings/${upId}`, { title: 'Upload Test Widget', categoryId: '33708', priceCents: 1500, fulfillmentPolicyId: 'FP-1', paymentPolicyId: 'PP-1', returnPolicyId: 'RP-1' });
    await call('customer', 'POST', `/api/ebay/listings/${upId}/preview-confirm`, {});
    const pub2 = await call('customer', 'POST', `/api/ebay/listings/${upId}/publish`, {});
    check('publish with an uploaded file image: media file path → live, eBay-hosted URL stored',
      pub2.status === 200 && pub2.json.item.status === 'live' && pub2.json.item.images[0].url === 'https://i.ebayimg.com/images/g/uploaded/s-l1600.jpg', pub2.json);

    // ---- Disconnect → publish refused again; draft delete ----
    await call('admin', 'POST', '/api/admin/ebay/disconnect', {});
    const st2 = await call('customer', 'GET', '/api/ebay/status');
    check('disconnect clears the connection', st2.json.connection.connected === false, st2.json.connection);
    const dcPub = await call('customer', 'POST', `/api/ebay/listings/${preDraft.json.item.id}/publish`, {});
    check('publish refused after disconnect',
      dcPub.status === 400 && dcPub.json.code === 'EBAY_STORE_NOT_CONNECTED', dcPub.json);
    const delDraft = await call('customer', 'DELETE', `/api/ebay/listings/${preDraft.json.item.id}`);
    check('draft delete works', delDraft.json.ok === true, delDraft.json);
    const admDb2 = await call('admin', 'GET', '/api/admin/database');
    check('admin database lists ebay_listings with real counts',
      admDb2.json.tables.ebay_listings === 2, admDb2.json.tables);

    // ================= eBay Pro suite (Research Pro + Selling Pro) =========
    // Block-scoped so its short variable names cannot collide with the
    // sections above; it reuses draftId/cookies/call/check from them.
    {
    // Reconnect the client store (the section above disconnected it).
    const cuP = await call('customer', 'GET', '/api/ebay/connect-url');
    const stateP = /state=([a-f0-9]+)/.exec(cuP.json.url)[1];
    const cbP = await fetch(`http://127.0.0.1:${appPort}/api/ebay/callback?code=good-code&state=${stateP}`);
    check('pro: store reconnected for the Pro suite', cbP.status === 200, cbP.status);

    // ---- Research Pro: aggregates + snapshot + trend ----
    const pro1 = await call('customer', 'GET', '/api/ebay/research/search?q=' + encodeURIComponent('LED headlight bulbs') + '&limit=50');
    check('pro research: aggregates computed (2 active, median 2725, top seller partseller with 15 sold)',
      pro1.json.aggregates.activeCount === 2 && pro1.json.aggregates.medianActiveCents === 2725
      && pro1.json.aggregates.topSellers[0].username === 'partseller' && pro1.json.aggregates.topSellers[0].soldTotal === 15, pro1.json.aggregates);
    check('pro research: snapshot saved with sold source label + sell-through estimate (3 sold / (3+2) = 60%)',
      !!pro1.json.snapshot && pro1.json.snapshot.soldSource === 'ebay_sold_pages' && pro1.json.snapshot.soldMedianCents === 2499
      && pro1.json.snapshot.sellThroughPct === 60, pro1.json.snapshot);
    await call('customer', 'GET', '/api/ebay/research/search?q=' + encodeURIComponent('LED headlight bulbs'));
    const trend = await call('customer', 'GET', '/api/ebay/research/trend?keyword=' + encodeURIComponent('LED headlight bulbs'));
    check('pro research: trend returns the saved snapshots oldest → newest',
      trend.json.snapshots.length >= 2 && trend.json.snapshots[0].keyword === 'LED headlight bulbs', trend.json.snapshots && trend.json.snapshots.length);

    // ---- Competitor research ----
    const compS = await call('customer', 'GET', '/api/ebay/research/seller?username=partseller');
    check('pro competitor: seller mode returns that seller\'s active listings',
      compS.json.mode === 'seller' && compS.json.items.length === 2 && compS.json.aggregates.activeCount === 2, compS.json);
    const compK = await call('customer', 'GET', '/api/ebay/research/seller?keyword=' + encodeURIComponent('LED headlight'));
    check('pro competitor: keyword mode ranks top sellers by sold quantity',
      compK.json.mode === 'keyword' && compK.json.topSellers[0].username === 'partseller' && compK.json.topSellers[0].soldTotal === 15, compK.json.topSellers);

    // ---- Category explorer ----
    const tree = await call('customer', 'GET', '/api/ebay/research/category-tree');
    check('pro categories: taxonomy tree parsed (Motors → Parts & Accessories 6028)',
      tree.json.tree[0].categoryId === '6000' && tree.json.tree[0].children[0].categoryId === '6028', tree.json.tree);
    const catR = await call('customer', 'GET', '/api/ebay/research/category?categoryId=6028&name=' + encodeURIComponent('Parts & Accessories'));
    check('pro categories: category research reuses the aggregates machinery',
      catR.status === 200 && catR.json.aggregates.activeCount === 2 && catR.json.cached === false, catR.json.aggregates);

    // ---- Title / SEO analyzer ----
    const badTitle = await call('customer', 'POST', '/api/ebay/research/analyze-title', { title: 'LED HEADLIGHT BULBS 9005 HB3 SUPER BRIGHT WHITE LIGHT BULBS BULBS', keyword: 'LED Headlight Bulbs' });
    check('pro analyzer: stuffed ALL-CAPS title scores low with issues + a cleaned suggestion',
      badTitle.json.analysis.score <= 65 && badTitle.json.analysis.issues.length >= 2 && !!badTitle.json.analysis.suggestion
      && !/SUPER BRIGHT/.test(badTitle.json.analysis.suggestion), badTitle.json.analysis);
    const goodTitle = await call('customer', 'POST', '/api/ebay/research/analyze-title', { title: 'LED Headlight Bulbs 9005 HB3 for Honda Accord 2015 2016 2017 High Beam 6000K White LED Conversion Kit Pair', keyword: 'LED Headlight Bulbs' });
    check('pro analyzer: fitment-rich title scores high (year + make + part number signals)',
      goodTitle.json.analysis.score >= 80 && goodTitle.json.analysis.score > badTitle.json.analysis.score, goodTitle.json.analysis);
    const titleHist = await call('customer', 'GET', '/api/ebay/research/analyses');
    check('pro analyzer: analyses are stored in history', titleHist.json.items.length >= 2, titleHist.json.items && titleHist.json.items.length);

    // ---- CSV bulk import + bulk actions ----
    const csvText = 'title,price,quantity,image_url,Brand\n"CSV Widget, Deluxe",19.99,3,https://i.ebayimg.com/images/g/abc/s-l1600.jpg,ACME\nBroken Row,notanumber,2,,\n';
    const csvRes = await fetch(`http://127.0.0.1:${appPort}/api/ebay/listings/import-csv`, {
      method: 'POST', headers: { 'Content-Type': 'text/csv', Cookie: cookies.customer }, body: csvText,
    });
    const csvJson = await csvRes.clone().json().catch(async (e) => { throw new Error(`CSV import response was not JSON (status ${csvRes.status}): ${(await csvRes.text()).slice(0, 200)}`); });
    check('pro csv: valid row imported as a draft (price 1999, extra column became a specific), bad row reported with its row number',
      csvRes.status === 201 && csvJson.created === 1 && csvJson.items[0].priceCents === 1999
      && csvJson.items[0].aspects.Brand[0] === 'ACME' && csvJson.errors.length === 1 && csvJson.errors[0].row === 3, csvJson);
    const csvDraftId = csvJson.items[0].id;
    const bulkAdj = await call('customer', 'POST', '/api/ebay/listings/bulk', { ids: [csvDraftId], action: 'price-adjust', mode: 'pct', amount: 10 });
    check('pro bulk: price adjust +10% (1999 → 2199)',
      bulkAdj.json.results[0].ok === true && bulkAdj.json.results[0].priceCents === 2199, bulkAdj.json.results);
    const bulkQty = await call('customer', 'POST', '/api/ebay/listings/bulk', { ids: [csvDraftId], action: 'set-quantity', quantity: 7 });
    const afterBulk = await call('customer', 'GET', `/api/ebay/listings/${csvDraftId}`);
    check('pro bulk: quantity set lands on the draft',
      bulkQty.json.results[0].ok === true && afterBulk.json.item.quantity === 7, afterBulk.json.item);
    const bulkDelLive = await call('customer', 'POST', '/api/ebay/listings/bulk', { ids: [draftId], action: 'delete' });
    check('pro bulk: deleting a LIVE listing is refused per-item',
      bulkDelLive.json.results[0].ok === false && /Live listings/.test(bulkDelLive.json.results[0].error), bulkDelLive.json.results);

    // ---- Store sync, orders, tracking, dashboard ----
    const proSync = await call('customer', 'POST', '/api/ebay/store/sync', {});
    check('pro store sync: offers pulled + counted (2 total, 1 live, 1 ended)',
      proSync.status === 200 && proSync.json.summary.total === 2 && proSync.json.summary.live === 1 && proSync.json.summary.ended === 1, proSync.json);
    const storeList = await call('customer', 'GET', '/api/ebay/store/listings');
    check('pro store listings: titles joined from inventory items, listing URL built',
      storeList.json.items.length === 2 && storeList.json.items[0].title === 'Stub Store Widget'
      && storeList.json.items[0].listingUrl === 'https://www.ebay.com/itm/111222333444', storeList.json.items);
    ebayOrdersScope = false;
    const ordScope = await call('customer', 'GET', '/api/ebay/orders?days=30');
    check('pro orders: missing fulfilment scope → honest scope-missing state (200, not an error)',
      ordScope.status === 200 && ordScope.json.scopeMissing === true && /scope/.test(ordScope.json.note), ordScope.json);
    ebayOrdersScope = true;
    const ord = await call('customer', 'GET', '/api/ebay/orders?days=30');
    check('pro orders: parsed + stored (buyer masked, total 4599)',
      ord.json.scopeMissing === false && ord.json.items.length === 1 && ord.json.items[0].orderId === '12-34567-89012'
      && ord.json.items[0].buyerMasked === 'bu***' && ord.json.items[0].totalCents === 4599, ord.json.items);
    const trkNo = await call('customer', 'POST', '/api/ebay/orders/12-34567-89012/tracking', { carrier: 'USPS', trackingNumber: '9400111899223456789012' });
    check('pro orders: tracking upload refused without explicit confirm', trkNo.status === 400, trkNo.status);
    const trk = await call('customer', 'POST', '/api/ebay/orders/12-34567-89012/tracking', { carrier: 'USPS', trackingNumber: '9400111899223456789012', confirm: true });
    check('pro orders: tracking upload with confirm reaches eBay (fulfillment id returned)',
      trk.status === 200 && trk.json.fulfillmentId === 'FUL-1', trk.json);
    const dash = await call('customer', 'GET', '/api/ebay/store/dashboard');
    check('pro dashboard: KPIs from synced data (1 live, listed value 10000, 1 order / 4599 revenue in 30d)',
      dash.json.liveListings === 1 && dash.json.listedValueCents === 10000 && dash.json.orders30d === 1 && dash.json.revenue30dCents === 4599, dash.json);

    // ---- Relist queue ----
    const relPub = await call('customer', 'POST', '/api/ebay/store/relist', { offerId: 'STORE-OFFER-1' });
    check('pro relist: a PUBLISHED offer cannot be relisted', relPub.status === 400, relPub.status);
    const rel = await call('customer', 'POST', '/api/ebay/store/relist', { offerId: 'STORE-OFFER-2' });
    check('pro relist: an ENDED offer becomes a fresh draft copy (never auto-published)',
      rel.status === 201 && rel.json.item.sourceType === 'relist' && rel.json.item.status === 'draft' && rel.json.item.title === 'Stub Ended Widget', rel.json.item);

    // ---- Repricing: rules + manual runs + log ----
    const rule = await call('customer', 'POST', '/api/ebay/reprice-rules', { scope: 'store', floorCents: 1500, undercutType: 'pct', undercutValue: 1, enabled: true });
    check('pro reprice: store rule created', rule.status === 201 && rule.json.item.scope === 'store' && rule.json.item.floorCents === 1500, rule.json);
    const run1 = await call('customer', 'POST', '/api/ebay/reprice-rules/run', {});
    const run1Mine = (run1.json.results || []).filter((x) => x.listingId === draftId);
    check('pro repricer: undercuts the cheapest competitor within the floor (2999 → 2425) and pushes it to eBay',
      run1Mine.length === 1 && run1Mine[0].action === 'updated' && run1Mine[0].newPriceCents === 2425
      && !!lastEbayBulkPrice && lastEbayBulkPrice.requests[0].offers[0].price.value === '24.25', run1Mine);
    const ruleUpd = await call('customer', 'PUT', `/api/ebay/reprice-rules/${rule.json.item.id}`, { floorCents: 2900 });
    check('pro reprice: rule floor updated', ruleUpd.json.item.floorCents === 2900, ruleUpd.json.item);
    const run2 = await call('customer', 'POST', '/api/ebay/reprice-rules/run', {});
    const run2Mine = (run2.json.results || []).filter((x) => x.listingId === draftId);
    check('pro repricer: the floor price wins — no update when the target would sit at/above the current price',
      run2Mine.length === 1 && run2Mine[0].action === 'skipped', run2Mine);
    await call('customer', 'PUT', `/api/ebay/listings/${draftId}`, { priceCents: 2000 });
    const run3 = await call('customer', 'POST', '/api/ebay/reprice-rules/run', {});
    const run3Mine = (run3.json.results || []).filter((x) => x.listingId === draftId);
    check('pro repricer: already the cheapest → skipped, never raised',
      run3Mine.length === 1 && run3Mine[0].action === 'skipped' && /cheapest/.test(run3Mine[0].message || ''), run3Mine);
    const rlog = await call('customer', 'GET', '/api/ebay/reprice-log');
    check('pro repricer: every run decision is logged',
      rlog.json.items.filter((x) => x.listingId === draftId).length >= 3, rlog.json.items && rlog.json.items.length);

    // ---- Bulk publish gating ----
    const bpDraft = await call('customer', 'POST', '/api/ebay/listings', { sourceType: 'manual', title: 'Bulk Publish Widget' });
    const bpPrev = await call('customer', 'POST', '/api/ebay/listings/bulk-publish/preview', { ids: [bpDraft.json.item.id] });
    check('pro bulk publish: preview lists the listing as NOT ready with its gate reasons',
      bpPrev.json.readyCount === 0 && bpPrev.json.preview[0].ready === false && bpPrev.json.preview[0].reasons.length >= 1, bpPrev.json);
    const bpNoConfirm = await call('customer', 'POST', '/api/ebay/listings/bulk-publish', { ids: [bpDraft.json.item.id] });
    check('pro bulk publish: refused without the batch confirmation',
      bpNoConfirm.status === 400 && bpNoConfirm.json.code === 'EBAY_BATCH_CONFIRM_REQUIRED', bpNoConfirm.json);
    await call('customer', 'PUT', `/api/ebay/listings/${bpDraft.json.item.id}`, { title: 'Bulk Publish Widget Pro', categoryId: '33708', categoryName: 'Headlight Bulbs', priceCents: 5000, images: [{ type: 'url', url: 'https://i.ebayimg.com/images/g/bp/s-l1600.jpg' }], fulfillmentPolicyId: 'FP-1', paymentPolicyId: 'PP-1', returnPolicyId: 'RP-1' });
    await call('customer', 'POST', `/api/ebay/listings/${bpDraft.json.item.id}/preview-confirm`, {});
    const bpPrev2 = await call('customer', 'POST', '/api/ebay/listings/bulk-publish/preview', { ids: [bpDraft.json.item.id] });
    check('pro bulk publish: a complete, preview-confirmed draft shows ready in the batch preview',
      bpPrev2.json.readyCount === 1 && bpPrev2.json.preview[0].ready === true, bpPrev2.json);
    const bpGo = await call('customer', 'POST', '/api/ebay/listings/bulk-publish', { ids: [bpDraft.json.item.id], confirm: true });
    check('pro bulk publish: confirmed batch publishes through the same gates → live',
      bpGo.json.results[0].ok === true && bpGo.json.results[0].item.status === 'live', bpGo.json.results);

    // ---- Admin Pro view + schema tables ----
    const admPro = await call('admin', 'GET', '/api/admin/ebay');
    check('pro admin: eBay Pro stats + repricer log visible to admin',
      admPro.json.pro.researchSnapshots >= 2 && admPro.json.pro.storeOffers === 2 && admPro.json.pro.orders === 1
      && Array.isArray(admPro.json.repriceLog) && admPro.json.repriceLog.length >= 1, admPro.json.pro);
    const admDb3 = await call('admin', 'GET', '/api/admin/database');
    check('pro admin: database lists the new Pro tables with real counts',
      admDb3.json.tables.ebay_store_offers === 2 && admDb3.json.tables.ebay_orders === 1 && admDb3.json.tables.ebay_research_snapshots >= 2, admDb3.json.tables);

    // ---- Pro cleanup: delete the scratch drafts this section made ----
    await call('customer', 'POST', '/api/ebay/listings/bulk', { ids: [csvDraftId, rel.json.item.id], action: 'delete' });
    }

    // ---- eBay error states: keys vs store connection are distinct ----
    {
    // Store disconnected, developer keys still configured: research is
    // an application-token feature and must keep working — it never
    // needed the client's store connection.
    await call('admin', 'POST', '/api/admin/ebay/disconnect', {});
    const rsNoStore = await call('customer', 'GET', '/api/ebay/research/search?q=' + encodeURIComponent('LED headlight bulbs'));
    check('ebay errors: research works with keys configured but NO store connected',
      rsNoStore.status === 200 && Array.isArray(rsNoStore.json.items), rsNoStore.json && rsNoStore.json.error);
    const compNoStore = await call('customer', 'GET', '/api/ebay/research/seller?keyword=' + encodeURIComponent('LED headlight'));
    check('ebay errors: competitor research also works without the store',
      compNoStore.status === 200 && compNoStore.json.mode === 'keyword', compNoStore.json && compNoStore.json.error);
    const syncNoStore = await call('customer', 'POST', '/api/ebay/store/sync', {});
    check('ebay errors: store sync without a connection \u2192 503 EBAY_STORE_NOT_CONNECTED with the honest message',
      syncNoStore.status === 503 && syncNoStore.json.code === 'EBAY_STORE_NOT_CONNECTED'
      && /not connected yet/.test(syncNoStore.json.error || '') && /research still works/.test(syncNoStore.json.error || ''), syncNoStore.json);
    const polNoStore = await call('customer', 'GET', '/api/ebay/policies');
    check('ebay errors: policies without a connection \u2192 409 EBAY_STORE_NOT_CONNECTED',
      polNoStore.status === 409 && polNoStore.json.code === 'EBAY_STORE_NOT_CONNECTED', polNoStore.json);

    // Keys incomplete (App ID cleared — an empty Cert ID secret would be
    // kept by the provider-save rule, so the App ID is the lever):
    // research AND store features report the keys problem, distinctly.
    await call('admin', 'PUT', '/api/admin/providers', { providers: { ebay: { appId: '', certId: EBAY_CREDS.certId, ruName: EBAY_CREDS.ruName, env: 'production' } } });
    const rsNoKeys = await call('customer', 'GET', '/api/ebay/research/search?q=' + encodeURIComponent('LED headlight bulbs'));
    check('ebay errors: research without keys \u2192 503 EBAY_KEYS_NOT_CONFIGURED with the customer-safe setup message (no admin/key talk)',
      rsNoKeys.status === 503 && rsNoKeys.json.code === 'EBAY_KEYS_NOT_CONFIGURED'
      && (rsNoKeys.json.error || '') === 'eBay research is not switched on yet \u2014 this part is still being set up. Please check back soon.'
      && !/Admin|Cert ID|Providers/.test(rsNoKeys.json.error || '') && !/temporarily unavailable/.test(rsNoKeys.json.error || ''), rsNoKeys.json);
    const compNoKeys = await call('customer', 'GET', '/api/ebay/research/seller?keyword=' + encodeURIComponent('Brake pads'));
    check('ebay errors: competitor research without keys \u2192 EBAY_KEYS_NOT_CONFIGURED (customer-safe message)',
      compNoKeys.status === 503 && compNoKeys.json.code === 'EBAY_KEYS_NOT_CONFIGURED'
      && !/Admin|Cert ID|Providers/.test(compNoKeys.json.error || ''), compNoKeys.json);
    const trendNoKeys = await call('customer', 'GET', '/api/ebay/research/trend?keyword=' + encodeURIComponent('LED headlight bulbs'));
    check('ebay errors: trend reads without keys \u2192 EBAY_KEYS_NOT_CONFIGURED (customer-safe message)',
      trendNoKeys.status === 503 && trendNoKeys.json.code === 'EBAY_KEYS_NOT_CONFIGURED'
      && !/Admin|Cert ID|Providers/.test(trendNoKeys.json.error || ''), trendNoKeys.json);
    const syncNoKeys = await call('customer', 'POST', '/api/ebay/store/sync', {});
    check('ebay errors: store sync checks keys before the store \u2192 EBAY_KEYS_NOT_CONFIGURED',
      syncNoKeys.status === 503 && syncNoKeys.json.code === 'EBAY_KEYS_NOT_CONFIGURED', syncNoKeys.json);
    // Restore the keys for any later sections.
    await call('admin', 'PUT', '/api/admin/providers', { providers: { ebay: { appId: EBAY_CREDS.appId, certId: EBAY_CREDS.certId, ruName: EBAY_CREDS.ruName, env: 'production' } } });
    }

    // ---- history store/load against a throwaway DB ----
    const Database = require('libsql');
    const histLib = require('../lib/history');
    const rawHist = new Database(path.join(dataDir, 'hist-test.db'));
    const stripMeta = (r) => { if (r && typeof r === 'object' && '_metadata' in r) delete r._metadata; return r; };
    const histDb = {
      exec: (sql) => rawHist.exec(sql),
      prepare: (sql) => { const s = rawHist.prepare(sql); return { run: (...a) => s.run(...a), get: (...a) => stripMeta(s.get(...a)), all: (...a) => s.all(...a).map(stripMeta) }; },
    };
    histDb.exec(histLib.TRACKING_SCHEMA);
    check('snapshot store: first insert lands, identical repeat within throttle is skipped',
      histLib.recordSnapshot(histDb, 'B0TEST0001', 'ATVPDKIKX0DER', { priceCents: 1000, bestRank: 10 }) === true &&
      histLib.recordSnapshot(histDb, 'B0TEST0001', 'ATVPDKIKX0DER', { priceCents: 1000, bestRank: 10 }) === false);
    check('snapshot store: a changed value is always recorded',
      histLib.recordSnapshot(histDb, 'B0TEST0001', 'ATVPDKIKX0DER', { priceCents: 900, bestRank: 12 }) === true);
    const loadedSnaps = histLib.getSnapshots(histDb, 'B0TEST0001', 'ATVPDKIKX0DER');
    check('snapshot load: oldest → newest with values intact', loadedSnaps.length === 2 && loadedSnaps[0].priceCents === 1000 && loadedSnaps[1].priceCents === 900 && loadedSnaps[1].bestRank === 12, loadedSnaps);
    check('snapshot with all-null values is not recorded', histLib.recordSnapshot(histDb, 'B0TEST0001', 'ATVPDKIKX0DER', {}) === false && histLib.historySummary(histDb, 'B0TEST0001', 'ATVPDKIKX0DER').points === 2);
    rawHist.close();

    // ---- product index store/search against a throwaway DB ----
    const productsLib = require('../lib/products');
    const rawProd = new Database(path.join(dataDir, 'prod-test.db'));
    const prodDb = {
      exec: (sql) => rawProd.exec(sql),
      prepare: (sql) => { const s = rawProd.prepare(sql); return { run: (...a) => s.run(...a), get: (...a) => stripMeta(s.get(...a)), all: (...a) => s.all(...a).map(stripMeta) }; },
    };
    prodDb.exec(productsLib.PRODUCTS_SCHEMA);
    const ftsOk = productsLib.ensureFts(prodDb);
    check('FTS init never crashes and is idempotent', productsLib.ensureFts(prodDb) === ftsOk && typeof ftsOk === 'boolean', ftsOk);
    console.log(`    (product search path in this runtime: ${ftsOk ? 'FTS5' : 'LIKE fallback'})`);
    check('category priority: display group > rank title > display-group code > null',
      productsLib.categoryFor({ displayGroupTitle: 'Kitchen & Dining', bestRankTitle: 'Cooking Utensils', websiteDisplayGroup: 'kitchen' }) === 'Kitchen & Dining' &&
      productsLib.categoryFor({ bestRankTitle: 'Cooking Utensils', websiteDisplayGroup: 'kitchen' }) === 'Cooking Utensils' &&
      productsLib.categoryFor({ websiteDisplayGroup: 'kitchen' }) === 'kitchen' &&
      productsLib.categoryFor({}) === null);
    const seedRows = [
      { asin: 'B0PROD0001', title: 'Alpha Widget', brand: 'BrandA', category: 'Widgets', imageUrl: 'https://x/1.jpg', priceCents: 1000, buyboxCents: 1000, lowestCents: 990, totalOffers: 4, bestRank: 10, rating: null, reviewCount: null },
      { asin: 'B0PROD0002', title: 'Beta Widget', brand: 'BrandA', category: 'Widgets', imageUrl: null, priceCents: 2000, buyboxCents: null, lowestCents: null, totalOffers: 6, bestRank: 20, rating: null, reviewCount: null },
      { asin: 'B0PROD0003', title: 'Gamma Gadget', brand: 'BrandB', category: 'Gadgets', imageUrl: null, priceCents: 3000, buyboxCents: null, lowestCents: null, totalOffers: 2, bestRank: 5, rating: 4.5, reviewCount: 120 },
    ];
    check('upsert writes all rows', productsLib.upsertProducts(prodDb, seedRows, 'spapi') === 3);
    check('re-upsert with null metrics preserves known values, refreshes changed ones',
      productsLib.upsertProducts(prodDb, [{ asin: 'B0PROD0001', title: 'Alpha Widget', brand: 'BrandA', category: 'Widgets', priceCents: null, totalOffers: null, bestRank: 8 }], 'spapi') === 1 &&
      (() => { const r = productsLib.searchProducts(prodDb, { q: 'alpha' }); return r.total === 1 && r.items[0].priceCents === 1000 && r.items[0].totalOffers === 4 && r.items[0].bestRank === 8; })());
    check('search: text query matches title tokens', productsLib.searchProducts(prodDb, { q: 'widget' }).total === 2);
    check('search: brand + category filters combine', productsLib.searchProducts(prodDb, { brand: 'branda', category: 'widgets' }).total === 2 && productsLib.searchProducts(prodDb, { brand: 'BrandB', category: 'Widgets' }).total === 0);
    check('search: price range + maxRank filters', productsLib.searchProducts(prodDb, { minPriceCents: 1500, maxPriceCents: 3500 }).total === 2 && productsLib.searchProducts(prodDb, { maxRank: 10 }).total === 2);
    const pg = productsLib.searchProducts(prodDb, { sort: 'price-desc', pageSize: 2, page: 2 });
    check('search: pagination is server-side (page 2 of price-desc = cheapest)', pg.total === 3 && pg.page === 2 && pg.items.length === 1 && pg.items[0].asin === 'B0PROD0001', pg);
    check('search: pageSize is capped at 100', productsLib.searchProducts(prodDb, { pageSize: 500 }).pageSize === 100);
    const pStats = productsLib.productStats(prodDb);
    check('stats: totals + sources + lastIngestAt', pStats.totalProducts === 3 && pStats.sources[0].source === 'spapi' && pStats.sources[0].count === 3 && pStats.lastIngestAt != null, pStats);
    const pFacets = productsLib.productFacets(prodDb);
    check('facets: counts by brand and category', pFacets.brands.find((b) => b.brand === 'BrandA').count === 2 && pFacets.categories.find((c) => c.category === 'Gadgets').count === 1, pFacets);
    check('rowFromItem maps a normalized item (category from display group)',
      (() => { const row = productsLib.rowFromItem({ asin: 'B0MAP00001', title: 'T', brand: 'B', displayGroupTitle: 'Dept', bestRankTitle: 'Sub', bestRank: 42, imageUrl: 'https://x/y.jpg' }, { priceCents: 123, totalOffers: 7 }); return row.category === 'Dept' && row.priceCents === 123 && row.bestRank === 42 && row.totalOffers === 7; })());
    // LIKE fallback: a handle whose exec refuses CREATE VIRTUAL TABLE
    // simulates a libsql build without FTS5 — detection must report
    // false (not crash) and search must still answer correctly.
    const noFtsDb = {
      exec: (sql) => { if (/VIRTUAL/i.test(sql)) throw new Error('no such module: fts5'); return prodDb.exec(sql); },
      prepare: (sql) => prodDb.prepare(sql),
    };
    check('LIKE fallback: FTS-less handle detected, search + upsert still work',
      productsLib.ensureFts(noFtsDb) === false &&
      productsLib.searchProducts(noFtsDb, { q: 'widget' }).total === 2 &&
      productsLib.searchProducts(noFtsDb, { q: 'gamma gadget' }).total === 1 &&
      productsLib.upsertProducts(noFtsDb, seedRows, 'spapi') === 3);
    // Remote (Hrana) constraint, simulated: the live Turso DB rejects a
    // hand-rolled BEGIN/COMMIT pair ("cannot commit - no transaction is
    // active"). A handle whose transaction() throws must still upsert
    // correctly — via db.batch when the handle provides it (built over
    // the raw driver's own transaction, like the lib/db.js wrapper)…
    const txThrowDb = {
      exec: (sql) => prodDb.exec(sql),
      prepare: (sql) => prodDb.prepare(sql),
      transaction: () => { throw new Error('SQLite error: cannot commit - no transaction is active'); },
      batch: (stmts) => {
        const runAll = rawProd.transaction((items) => { for (const s of items) rawProd.prepare(s.sql).run(...(s.args || [])); });
        runAll(stmts);
        return stmts.length;
      },
    };
    check('batch path: handle with throwing transaction() still upserts + FTS-searches',
      productsLib.upsertProducts(txThrowDb, [{ asin: 'B0PROD0004', title: 'Delta Doohickey', brand: 'BrandC', category: 'Gizmos', priceCents: 4500, totalOffers: 3, bestRank: 7 }], 'spapi') === 1 &&
      productsLib.searchProducts(txThrowDb, { q: 'delta' }).total === 1 &&
      productsLib.searchProducts(txThrowDb, { q: 'delta' }).items[0].priceCents === 4500 &&
      productsLib.productStats(txThrowDb).totalProducts === 4);
    // …and via plain sequential writes when batch ALSO throws.
    const batchThrowDb = {
      exec: (sql) => prodDb.exec(sql),
      prepare: (sql) => prodDb.prepare(sql),
      transaction: () => { throw new Error('SQLite error: cannot commit - no transaction is active'); },
      batch: () => { throw new Error('SQLite error: cannot commit - no transaction is active'); },
    };
    check('sequential fallback: handle with throwing transaction() AND batch() still upserts',
      productsLib.upsertProducts(batchThrowDb, [{ asin: 'B0PROD0005', title: 'Epsilon Gizmo', brand: 'BrandC', category: 'Gizmos', priceCents: 500, totalOffers: 1, bestRank: 99 }], 'spapi') === 1 &&
      productsLib.searchProducts(batchThrowDb, { q: 'epsilon' }).total === 1 &&
      productsLib.productStats(batchThrowDb).totalProducts === 5);
    rawProd.close();

    // ---- AliExpress DS provider: admin flow over HTTP ----
    const dsSecret = 'ds-test-' + 'secret';
    const dsPut = await call('admin', 'PUT', '/api/admin/providers', { providers: { aliexpressds: { appKey: DS_CREDS.appKey, appSecret: dsSecret, redirectUri: '', accessToken: '', refreshToken: '', tokenExpiresAt: '' } } });
    check('DS provider: keys save through the generic provider route', dsPut.status === 200, dsPut.json);
    const provList = await call('admin', 'GET', '/api/admin/providers');
    const dsProv = (provList.json.providers || []).find((p) => p.id === 'aliexpressds');
    check('DS provider: listed as connected, secret masked (set + last4 only, raw value nowhere)',
      !!dsProv && dsProv.configured === true && !JSON.stringify(provList.json).includes(dsSecret) &&
      dsProv.fields.find((f) => f.key === 'appSecret').set === true &&
      dsProv.fields.find((f) => f.key === 'appSecret').last4 === 'cret', dsProv && dsProv.fields);
    const authUrl = await call('admin', 'GET', '/api/admin/providers/aliexpressds/authorize-url');
    check('DS OAuth: authorize URL carries response_type, client_id and the registered callback',
      authUrl.status === 200 && authUrl.json.url.includes('/oauth/authorize?') &&
      authUrl.json.url.includes('response_type=code') &&
      authUrl.json.url.includes(`client_id=${DS_CREDS.appKey}`) &&
      authUrl.json.url.includes(encodeURIComponent('https://dropscout-inx3.onrender.com/callback')), authUrl.json);
    const badEx = await call('admin', 'POST', '/api/admin/providers/aliexpressds/exchange', { code: 'ds-bad-code' });
    check('DS OAuth: a bad code is rejected (502) and stores nothing', badEx.status === 502 && badEx.json.ok === false, badEx.json);
    const goodEx = await call('admin', 'POST', '/api/admin/providers/aliexpressds/exchange', { code: 'ds-good-code' });
    check('DS OAuth: good code exchanges server-side; the token value is never returned',
      goodEx.status === 200 && goodEx.json.ok === true && typeof goodEx.json.expiresAt === 'number' &&
      !JSON.stringify(goodEx.json).includes(DS_CREDS.accessToken), goodEx.json);
    const provList2 = await call('admin', 'GET', '/api/admin/providers');
    const dsProv2 = (provList2.json.providers || []).find((p) => p.id === 'aliexpressds');
    check('DS OAuth: token persisted masked (last4 only); raw access/refresh tokens absent from the payload',
      !!dsProv2 && dsProv2.fields.find((f) => f.key === 'accessToken').set === true &&
      dsProv2.fields.find((f) => f.key === 'accessToken').last4 === 'oken' &&
      !JSON.stringify(provList2.json).includes(DS_CREDS.accessToken) &&
      !JSON.stringify(provList2.json).includes(DS_CREDS.refreshToken), dsProv2 && dsProv2.fields);
    const dsTest = await call('admin', 'POST', '/api/admin/providers/aliexpressds/test', {});
    check('DS test connection: signed feed call answers ok with a real product count',
      dsTest.status === 200 && dsTest.json.ok === true && /2 products/.test(dsTest.json.detail || ''), dsTest.json);
    const custOverview = await call('customer', 'GET', '/api/overview');
    check('DS provider: admin-only — absent from the customer-facing provider list',
      !(custOverview.json.providers || []).some((p) => p.id === 'aliexpressds'), (custOverview.json.providers || []).map((p) => p.id));

    // ---- AliExpress DS client (in-process; the stub verifies signing) ----
    process.env.ALIEXPRESS_DS_API_BASE = stubBase;
    const dsLibT = require('../lib/aliexpress-ds');
    const vecParams = { app_key: 'k1', method: 'aliexpress.ds.feedname.get', session: 'tok', sign_method: 'sha256', timestamp: '1700000000000', v: '2.0' };
    const vecExpect = crypto.createHmac('sha256', 'vecsecret').update(Object.keys(vecParams).sort().map((k) => k + vecParams[k]).join(''), 'utf8').digest('hex').toUpperCase();
    check('DS signing: HMAC-SHA256 over ASCII-sorted name+value pairs (independent vector)',
      dsLibT.signParams(vecParams, '', 'vecsecret') === vecExpect);
    const dsCfgT = { appKey: DS_CREDS.appKey, appSecret: dsSecret, accessToken: DS_CREDS.accessToken, refreshToken: DS_CREDS.refreshToken, tokenExpiresAt: String(Date.now() + 3600e3) };
    const feed = await dsLibT.recommendFeed(dsCfgT, DS_CREDS.accessToken, 'DS best sellers', { pageSize: 2 });
    check('DS recommend feed: TOP envelope unwrapped, prices land in cents',
      feed.total === 2 && feed.items.length === 2 && feed.items[0].priceCents === 999 && feed.items[1].priceCents === 1950, feed);
    const oneDs = await dsLibT.productGet(dsCfgT, DS_CREDS.accessToken, '100500999');
    check('DS product get: cheapest SKU offer price wins (12.50 over 14.00/15.00), rating/orders/image surfaced',
      !!oneDs && oneDs.priceCents === 1250 && oneDs.rating === 4.9 && oneDs.ordersCount === 321 && oneDs.imageUrl === 'https://img.example/ds9.jpg', oneDs);
    const imgDs = await dsLibT.imageSearch(dsCfgT, DS_CREDS.accessToken, 'https://img.example/cand.jpg');
    check('DS image search: one priced match', imgDs.length === 1 && imgDs[0].priceCents === 725, imgDs);
    let persisted = null;
    const refreshed = await dsLibT.getValidAccessToken(
      { ...dsCfgT, tokenExpiresAt: String(Date.now() - 1000) },
      (partial) => { persisted = partial; });
    check('DS token refresh: expired token refreshes via /auth/token/refresh and persists the new one',
      refreshed === DS_CREDS.accessToken2 && !!persisted && persisted.accessToken === DS_CREDS.accessToken2,
      { refreshed, persistedKeys: persisted && Object.keys(persisted) });
    const dsConn = await dsLibT.aliexpressDsTest(dsCfgT, null);
    check('DS test helper: ok with feed name + product count, no secret in the message',
      dsConn.ok === true && /2 products/.test(dsConn.detail || '') && !(dsConn.detail || '').includes(dsSecret), dsConn);
    let dsSignErr = '';
    try { await dsLibT.recommendFeed({ ...dsCfgT, appSecret: 'wrong-' + 'secret' }, DS_CREDS.accessToken, 'DS best sellers'); } catch (e) { dsSignErr = e.message; }
    check('DS signing: a wrong secret is rejected by the gateway (sign-mismatch)', /sign-mismatch/.test(dsSignErr), dsSignErr);

    // ---- Arbitrage Finder: DS route alongside the page scrape ----
    process.env.ALIEXPRESS_BASE = stubBase;
    process.env.READER_PROXY_BASE = stubBase;
    process.env.EBAY_BASE = stubBase;
    process.env.WALMART_BASE = stubBase;
    const arbLibT = require('../lib/arbitrage');
    const wrapHandle = (raw) => ({
      exec: (sql) => raw.exec(sql),
      prepare: (sql) => { const s = raw.prepare(sql); return { run: (...a) => s.run(...a), get: (...a) => stripMeta(s.get(...a)), all: (...a) => s.all(...a).map(stripMeta) }; },
    });
    const rawArb2 = new Database(path.join(dataDir, 'arb-ds.db'));
    const arbDb2 = wrapHandle(rawArb2);
    arbDb2.exec(arbLibT.ARBITRAGE_SCHEMA);
    arbDb2.exec(productsLib.PRODUCTS_SCHEMA);
    const arbSettings2 = { ...arbLibT.DEFAULT_SETTINGS };
    const dsCmp = await arbLibT.compareOne(arbDb2, {
      candidate: { asin: 'B0DSARB001', title: 'Image Found Widget', imageUrl: 'https://img.example/cand.jpg', priceCents: 2000, amazonSource: 'index' },
      settings: arbSettings2, proxyKey: null, manual: null, force: true,
      ds: { cfg: dsCfgT, token: DS_CREDS.accessToken },
    });
    check('arbitrage DS: image-search match wins and is labelled ds-api with the DS price',
      dsCmp.aliexpress.source === 'ds-api' && dsCmp.aliexpress.priceCents === 725 && dsCmp.aliexpress.dsStatus === 'ok', dsCmp.aliexpress);
    const scrapeCmp = await arbLibT.compareOne(arbDb2, {
      candidate: { asin: 'B0DSARB002', title: 'Silicone Kitchen Utensils Set 12 Piece Cooking Tools Nonstick', imageUrl: null, priceCents: 4000, amazonSource: 'index' },
      settings: arbSettings2, proxyKey: null, manual: null, force: true,
      ds: { cfg: dsCfgT, token: null },
    });
    check('arbitrage DS: no token → the scrape stands alone, dsStatus reported honestly',
      scrapeCmp.aliexpress.dsStatus === 'no_token' && scrapeCmp.aliexpress.source === 'live' && scrapeCmp.aliexpress.priceCents === 3299, scrapeCmp.aliexpress);
    rawArb2.close();

    // ---- million-product layer: cursor pagination + filtered facets ----
    const rawCur = new Database(path.join(dataDir, 'cursor-test.db'));
    const curDb = wrapHandle(rawCur);
    curDb.exec(productsLib.PRODUCTS_SCHEMA);
    productsLib.ensureFts(curDb);
    const curRows = [];
    for (let i = 1; i <= 30; i++) {
      curRows.push({ asin: `B0CUR${String(i).padStart(5, '0')}`, title: `Cursor Widget ${i}`, brand: i % 2 ? 'CursorBrand' : 'OtherBrand', category: i % 3 ? 'Widgets' : 'Gadgets', priceCents: 100 * i, totalOffers: i, bestRank: 100 + i, rating: null, reviewCount: null });
    }
    check('cursor seed: 30 rows upserted', productsLib.upsertProducts(curDb, curRows, 'spapi') === 30);
    const walkAll = (opts) => {
      const seen = []; let cursor = ''; let pages = 0; let total = null; let lastNext = 'x';
      for (;;) {
        const r = productsLib.searchProducts(curDb, { ...opts, cursor, pageSize: 7 });
        total = r.total; lastNext = r.nextCursor;
        seen.push(...r.items.map((x) => x.asin)); pages++;
        if (!r.hasMore) break;
        cursor = r.nextCursor;
        if (pages > 20) break;
      }
      return { seen, total, pages, lastNext };
    };
    const wRank = walkAll({ sort: 'rank' });
    check('cursor walk (rank): all 30 rows exactly once across 5 pages, exact total, ends with nextCursor null',
      wRank.seen.length === 30 && new Set(wRank.seen).size === 30 && wRank.total === 30 && wRank.pages === 5 && wRank.lastNext === null, wRank);
    const wPrice = walkAll({ sort: 'price-desc' });
    check('cursor walk (price-desc): complete with no duplicates',
      wPrice.seen.length === 30 && new Set(wPrice.seen).size === 30, wPrice.seen.length);
    const firstPrice = productsLib.searchProducts(curDb, { sort: 'price-desc', cursor: '', pageSize: 1 });
    check('cursor mode: first price-desc row is the most expensive, hasMore true',
      firstPrice.items[0].priceCents === 3000 && firstPrice.hasMore === true && typeof firstPrice.nextCursor === 'string', firstPrice.items[0]);
    const wNew = walkAll({ sort: 'newest' });
    check('cursor walk (newest, identical timestamps): tiebreak keeps it complete, no duplicates',
      wNew.seen.length === 30 && new Set(wNew.seen).size === 30, wNew.seen.length);
    const wQ = walkAll({ q: 'cursor widget', brand: 'CursorBrand' });
    check('cursor walk with text + brand filter: only the 15 matching rows',
      wQ.total === 15 && wQ.seen.length === 15, wQ);
    const cf = productsLib.productFacets(curDb, { brand: 'CursorBrand' });
    check('facets under a filter: total respects it; brand facet excludes its own filter; category facet respects it',
      cf.total === 15 &&
      cf.brands.find((b) => b.brand === 'OtherBrand').count === 15 &&
      cf.brands.find((b) => b.brand === 'CursorBrand').count === 15 &&
      cf.categories.reduce((a, c) => a + c.count, 0) === 15, cf);
    rawCur.close();

    // ---- federated live search (in-process) ----
    process.env.EBAY_API_BASE = stubBase;
    process.env.EBAY_AUTH_BASE = stubBase;
    const fedLib = require('../lib/federated');
    fedLib.clearCache();
    const rawFed = new Database(path.join(dataDir, 'fed-test.db'));
    const fedDb = wrapHandle(rawFed);
    fedDb.exec(productsLib.PRODUCTS_SCHEMA);
    fedDb.exec(arbLibT.ARBITRAGE_SCHEMA);
    productsLib.ensureFts(fedDb);
    productsLib.upsertProducts(fedDb, [{ asin: 'B0FEDLOCAL', title: 'Federated Local Widget', brand: 'FedBrand', category: 'Widgets', priceCents: 1100, totalOffers: 3, bestRank: 55 }], 'spapi');
    const fed = await fedLib.liveSearch(fedDb, {
      q: 'widget', limit: 24,
      amazonSearch: async () => [{ asin: 'B0FEDAMZ01', title: 'Federated Amazon Widget', priceCents: 1500, totalOffers: 5, bestRank: 42, imageUrl: null, brand: 'FedBrand', category: 'Widgets' }],
      ebayCfg: { appId: EBAY_CREDS.appId, certId: EBAY_CREDS.certId },
      proxyKey: null,
    });
    const fedSources = Object.fromEntries(fed.sources.map((s) => [s.source, s]));
    check('federated: four sources report status — amazon/ebay/aliexpress live ok, database answers locally',
      fed.sources.length === 4 && fedSources.amazon.status === 'ok' && fedSources.ebay.status === 'ok' &&
      fedSources.aliexpress.status === 'ok' && fedSources.database.count >= 1, fed.sources);
    check('federated: merged items carry customer-safe source badges; local + amazon items present',
      fed.items.some((i) => i.source === 'database' && i.asin === 'B0FEDLOCAL') &&
      fed.items.some((i) => i.source === 'amazon' && i.asin === 'B0FEDAMZ01') &&
      fed.items.every((i) => typeof i.sourceLabel === 'string' && i.sourceLabel.length > 0),
      fed.items.map((i) => [i.source, i.asin || i.externalId]));
    fedLib.clearCache();
    const fedOff = await fedLib.liveSearch(fedDb, { q: 'widget', limit: 24, amazonSearch: null, ebayCfg: null, proxyKey: null });
    check('federated: unconfigured sources report off — never an error, never invented rows',
      fedOff.sources.find((s) => s.source === 'amazon').status === 'off' &&
      fedOff.sources.find((s) => s.source === 'ebay').status === 'off', fedOff.sources);
    rawFed.close();

    // ---- federated live search + cursor mode over HTTP ----
    await call('freshds', 'POST', '/api/auth/signup', { name: 'DS Tester', email: 'ds-tester@test.com', password: 'userpass123' });
    const liveSearch = await call('freshds', 'GET', '/api/products/live-search?q=widget&limit=12');
    check('live-search route: merged sources over HTTP with the Amazon leg live via the SP-API stub',
      liveSearch.status === 200 && Array.isArray(liveSearch.json.sources) && liveSearch.json.sources.length === 4 &&
      liveSearch.json.sources.find((s) => s.source === 'amazon').status === 'ok' &&
      liveSearch.json.items.some((i) => i.source === 'amazon'), liveSearch.json && liveSearch.json.sources);
    const cursorHttp = await call('freshds', 'GET', '/api/products/search?cursor=&pageSize=5&sort=price-desc');
    check('products search over HTTP: cursor mode shape (page null, hasMore/nextCursor consistent)',
      cursorHttp.status === 200 && cursorHttp.json.page === null && typeof cursorHttp.json.total === 'number' &&
      (cursorHttp.json.hasMore ? typeof cursorHttp.json.nextCursor === 'string' : cursorHttp.json.nextCursor === null), cursorHttp.json);
    if (cursorHttp.json && cursorHttp.json.hasMore) {
      const cursorHttp2 = await call('freshds', 'GET', `/api/products/search?cursor=${encodeURIComponent(cursorHttp.json.nextCursor)}&pageSize=5&sort=price-desc`);
      check('products search over HTTP: the second cursor page differs from the first',
        cursorHttp2.status === 200 &&
        JSON.stringify(cursorHttp2.json.items.map((i) => i.asin)) !== JSON.stringify(cursorHttp.json.items.map((i) => i.asin)), null);
    }
  } finally {
    child.kill('SIGTERM');
    stub.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
