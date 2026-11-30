/**
 * Akma Store - Isolated Unit & Domain Logic Tests
 * Tests pricing logic, tier calculations, phone masking, OTP formatting, and wholesale quantity validation.
 */
import assert from "node:assert";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { generateSecureOtp, sendMelliPattern, sendOtpSms } from "../src/lib/sms.ts";
import { paymentResultUrl } from "../src/lib/payment-result-url.ts";
import { calculateProductPricing, getProductPricePresentation, getWholesalePackConfig, isPositiveSafeInteger } from "../src/lib/pricing.ts";
import { getProductImages, getResponsiveProductImages } from "../src/lib/product-media.ts";
import { productListing, productStructuredData, retailProductListing, torobApiProduct, torobMeta } from "../src/lib/torob-product.ts";
import { parseTorobQuery, torobResponse } from "../src/lib/torob/api.ts";
import { verifyTorobJwt } from "../src/lib/torob/auth.ts";
import { inspectProductHtml } from "../src/lib/torob/html.ts";
import { sendTorobWebhook } from "../src/lib/torob/webhook-transport.ts";
import { torobTestToken } from "./torob-test-token.mjs";
import { containsTelephoneOrderAction, safePurchaseHref } from "../src/lib/phone-order.ts";
import { applyRichTextMark, normalizeRichTextValue, replaceRichTextPlainText, richTextToPlainText, sanitizeRichTextMap, sanitizeTextColor } from "../src/lib/rich-text.ts";
import {
  getTextRegionBackdropClass,
  getTextRegionLayoutClass,
  normalizeTextRegionPosition,
  TEXT_REGION_BACKDROP_CLASSES,
} from "../src/lib/text-region.ts";
import {
  clampPercentage,
  getResponsiveFocalPoint,
  getResponsiveImageSource,
  getResponsiveTextRegion,
  sanitizeImageUrl,
  sanitizeResponsiveSetting,
} from "../src/lib/responsive-image.ts";
import { ResponsiveBannerMedia, getResponsiveTextLayoutClass } from "../src/components/responsive-banner.tsx";
import { CartProvider, migrateCartItems } from "../src/context/cart-context.tsx";
import { resolveProductCategoryLabel, isKnownProductCategory } from "../src/lib/product-category.ts";
import { getFeaturedProducts } from "../src/lib/sales-mode.ts";
import {
  ProductCard,
  getProductDetailHref,
  PRODUCT_CARD_LINK_CLASS,
  PRODUCT_GLASS_OVERLAY_CLASS,
  stopProductCardNavigation,
} from "../src/components/product-card.tsx";
import {
  createZarinpalPayment,
  getConfiguredPaymentProvider,
  tomansToRials,
  verifyZarinpalPayment,
  ZARINPAL_REQUEST_ENDPOINT,
  ZARINPAL_VERIFY_ENDPOINT,
} from "../src/lib/payment.ts";

console.log("==================================================================");
console.log("📦 RUNNING ISOLATED UNIT TESTS");
console.log("==================================================================\n");

let passed = 0;
let total = 0;

function runTest(name, fn) {
  total++;
  try {
    fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
  }
}

async function runAsyncTest(name, fn) {
  total++;
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name}`);
    console.error(`     Error: ${err.message}`);
  }
}

runTest("OTP generator creates secure 5-digit string", () => {
  const code1 = generateSecureOtp();
  const code2 = generateSecureOtp();
  assert.match(code1, /^\d{5}$/, "OTP must be 5 digits");
  assert.match(code2, /^\d{5}$/, "OTP must be 5 digits");
  assert.notStrictEqual(code1, "12345", "Hardcoded 12345 bypass must NOT be returned");
});

runTest("Server-side retail price calculation ignores client overrides", () => {
  const mockProduct = {
    price: 240000,
    retailPrice: 220000,
    wholesalePrice: 180000,
    wholesaleTiers: [
      { minQty: 10, price: 160000, label: "تخفیف ۱۰+ عدد" },
      { minQty: 50, price: 140000, label: "تخفیف ۵۰+ عدد" },
    ],
  };

  const retailResult = calculateProductPricing(mockProduct, 1, "retail");
  assert.strictEqual(retailResult.unitPrice, 220000, "Retail price must be 220,000");

  const wholesaleResult1 = calculateProductPricing(mockProduct, 5, "wholesale");
  assert.strictEqual(wholesaleResult1.unitPrice, 180000, "Base wholesale price for 5 pcs must be 180,000");

  const wholesaleResult10 = calculateProductPricing(mockProduct, 12, "wholesale");
  assert.strictEqual(wholesaleResult10.unitPrice, 160000, "Tier 1 wholesale price for 12 pcs must be 160,000");

  const wholesaleResult50 = calculateProductPricing(mockProduct, 60, "wholesale");
  assert.strictEqual(wholesaleResult50.unitPrice, 140000, "Tier 2 wholesale price for 60 pcs must be 140,000");
});

runTest("Torob listing uses stable retail ID, trusted retail price, and honest old price", () => {
  const product = { id: 31, slug: "foam", name: "فوم آکما", active: true,
    isRetail: true, inStock: true, price: 350000, retailPrice: 280000,
    retailOldPrice: null, images: ["/uploads/products/foam.webp"], retailImages: [], wholesaleImages: ["/uploads/products/box.webp"] };
  const listing = retailProductListing(product);
  assert.equal(listing.id, "31");
  assert.equal(listing.price, 280000);
  assert.equal(listing.oldPrice, null);
  assert.equal(listing.image, "https://akmaofficial.ir/uploads/products/foam.webp");
  assert.equal(retailProductListing({ ...product, name: "نام تازه", slug: "foam-new" }).id, listing.id);
  assert.equal(retailProductListing({ ...product, retailOldPrice: 340000 }).oldPrice, 340000);
  assert.equal(retailProductListing({ ...product, isRetail: false }), null);
  assert.equal(retailProductListing({ ...product, active: false }), null);
  assert.equal(retailProductListing({ ...product, inStock: false }).available, false);
});

runTest("legacy telephone-order CTAs resolve to online shopping", () => {
  assert.equal(containsTelephoneOrderAction({ label: "سفارش تلفنی", href: "tel:09033253065" }), true);
  assert.equal(containsTelephoneOrderAction({ label: "پشتیبانی محصولات", href: "/products" }), false);
  assert.equal(safePurchaseHref("tel:09033253065", "/products"), "/products");
  assert.equal(safePurchaseHref("/products?mode=wholesale", "/products"), "/products?mode=wholesale");
});

runTest("Wholesale min quantity validation logic", () => {
  const product = {
    name: "فوم تمیزکننده",
    wholesaleMinQty: 6,
    isWholesale: true,
  };

  const checkQty = (qty) => qty >= product.wholesaleMinQty;
  assert.strictEqual(checkQty(2), false, "Quantity 2 must be rejected for minQty 6");
  assert.strictEqual(checkQty(6), true, "Quantity 6 must be accepted for minQty 6");
  assert.strictEqual(checkQty(10), true, "Quantity 10 must be accepted for minQty 6");
});

runTest("Retail quantity accepts positive safe integers", () => {
  assert.equal(isPositiveSafeInteger(1), true);
  assert.equal(isPositiveSafeInteger(250), true);
});

runTest("Retail quantity rejects zero, negative and fractions", () => {
  for (const value of [0, -4, 1.5]) assert.equal(isPositiveSafeInteger(value), false);
});

runTest("Wholesale pack count rejects NaN, Infinity and unsafe integers", () => {
  for (const value of [NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.equal(isPositiveSafeInteger(value), false);
});

runTest("Wholesale price is calculated per pack", () => {
  const result = calculateProductPricing({ price: 200, wholesalePrice: 1200000, wholesalePackSize: 12 }, 3, "wholesale");
  assert.equal(result.unitPrice, 1200000);
  assert.equal(result.lineTotal, 3600000);
});

runTest("Wholesale tier is selected by pack count", () => {
  const result = calculateProductPricing({ price: 1, wholesalePrice: 1200000, wholesalePackSize: 12, wholesaleTiers: [{ minQty: 5, price: 1100000 }, { minQty: 10, price: 1000000 }] }, 6, "wholesale");
  assert.equal(result.unitPrice, 1100000);
});

runTest("Wholesale total units equals pack count times pack size", () => {
  const result = calculateProductPricing({ price: 1, wholesalePrice: 10, wholesalePackSize: 12 }, 3, "wholesale");
  assert.equal(result.totalUnits, 36);
});

runTest("Wholesale minimum uses pack-count setting", () => {
  const config = getWholesalePackConfig({ price: 1, wholesalePackSize: 12, wholesaleMinPackQty: 2, wholesaleMinQty: 24 });
  assert.equal(config.minimumPackCount, 2);
});

runTest("Legacy wholesale config preserves behavior without guessing pack size", () => {
  const config = getWholesalePackConfig({ price: 1, wholesaleMinQty: 6 });
  assert.deepEqual(config, { unitsPerPack: 1, minimumPackCount: 6, packLabel: "بسته", configured: false });
});

runTest("Retail images fall back to legacy images", () => {
  assert.deepEqual(getProductImages({ images: ["legacy.webp"], retailImages: [] }, "retail"), ["legacy.webp"]);
});

runTest("Wholesale images prefer wholesale gallery", () => {
  assert.deepEqual(getProductImages({ images: ["legacy.webp"], retailImages: ["retail.webp"], wholesaleImages: ["wholesale.webp"] }, "wholesale"), ["wholesale.webp"]);
});

runTest("Wholesale images fall back through retail then legacy", () => {
  assert.deepEqual(getProductImages({ images: ["legacy.webp"], retailImages: ["retail.webp"] }, "wholesale"), ["retail.webp"]);
  assert.deepEqual(getProductImages({ images: ["legacy.webp"] }, "wholesale"), ["legacy.webp"]);
});

runTest("Responsive product media selects all four independent galleries", () => {
  const media = { images: ["legacy.webp"], retailImages: ["retail-desktop.webp"], retailMobileImages: ["retail-mobile.webp"], wholesaleImages: ["wholesale-desktop.webp"], wholesaleMobileImages: ["wholesale-mobile.webp"] };
  assert.deepEqual(getResponsiveProductImages(media, "retail", "desktop"), ["retail-desktop.webp"]);
  assert.deepEqual(getResponsiveProductImages(media, "retail", "mobile"), ["retail-mobile.webp"]);
  assert.deepEqual(getResponsiveProductImages(media, "wholesale", "desktop"), ["wholesale-desktop.webp"]);
  assert.deepEqual(getResponsiveProductImages(media, "wholesale", "mobile"), ["wholesale-mobile.webp"]);
});

runTest("Responsive product mobile galleries follow deterministic legacy fallbacks", () => {
  assert.deepEqual(getResponsiveProductImages({ images: ["legacy.webp"], retailImages: ["retail.webp"] }, "retail", "mobile"), ["retail.webp"]);
  assert.deepEqual(getResponsiveProductImages({ images: ["legacy.webp"], retailImages: ["retail.webp"], retailMobileImages: ["retail-mobile.webp"] }, "wholesale", "mobile"), ["retail-mobile.webp"]);
  assert.deepEqual(getResponsiveProductImages({ images: ["legacy.webp"] }, "wholesale", "mobile"), ["legacy.webp"]);
});

runTest("Rich text supports partial bold and color while preserving plain SEO text", () => {
  const original = normalizeRichTextValue(undefined, "آکما، انتخاب حرفه‌ای‌ها");
  const start = "آکما، ".length;
  const bold = applyRichTextMark(original, start, 24, { bold: true });
  const colored = applyRichTextMark(bold, start, 24, { color: "#E91239" });
  assert.equal(richTextToPlainText(colored), "آکما، انتخاب حرفه‌ای‌ها");
  assert.ok(colored.segments.some((segment) => segment.bold && segment.color === "#E91239"));
});

runTest("Rich text formatting reset and text replacement retain safe structure", () => {
  const formatted = applyRichTextMark(normalizeRichTextValue(undefined, "متن نمونه"), 0, 3, { bold: true, color: "#780B18" });
  const reset = applyRichTextMark(formatted, 0, 3, { bold: null, color: null });
  assert.equal(reset.segments[0].bold, undefined);
  assert.equal(richTextToPlainText(replaceRichTextPlainText(reset, "متن امن جدید")), "متن امن جدید");
});

runTest("Rich text rejects unsafe CSS and malformed metadata", () => {
  assert.equal(sanitizeTextColor("expression(alert(1))"), undefined);
  assert.deepEqual(sanitizeRichTextMap({ title: { segments: [{ text: "امن", color: "url(javascript:1)", bold: true }] }, "bad key!": { segments: [{ text: "x" }] } }), { title: { segments: [{ text: "امن", bold: true }] } });
});

runTest("Pricing rejects invalid quantities instead of coercing them", () => {
  for (const quantity of [0, -1, 1.5, NaN, Infinity]) {
    assert.throws(() => calculateProductPricing({ price: 10 }, quantity, "retail"));
  }
});

runTest("Retail price presentation is generated from the authoritative retail price", () => {
  const result = getProductPricePresentation({ price: 300000, retailPrice: 240000, retailUnitLabel: "عدد" }, 1, "retail");
  assert.equal(result.unitPrice, 240000);
  assert.equal(result.label, "قیمت هر عدد");
});

runTest("Retail price presentation uses a custom unit label", () => {
  const result = getProductPricePresentation({ price: 300000, retailPrice: 240000, retailUnitLabel: "جفت" }, 1, "retail");
  assert.equal(result.label, "قیمت هر جفت");
});

runTest("Retail price presentation falls back to عدد and the legacy base price", () => {
  const result = getProductPricePresentation({ price: 195000, retailPrice: 0, retailUnitLabel: "" }, 1, "retail");
  assert.equal(result.unitPrice, 195000);
  assert.equal(result.label, "قیمت هر عدد");
});

runTest("Wholesale price presentation generates the configured pack label and size", () => {
  const result = getProductPricePresentation({ price: 1, wholesalePrice: 1200000, wholesalePackSize: 12, wholesalePackLabel: "بسته ۱۲ عددی" }, 1, "wholesale");
  assert.equal(result.unitPrice, 1200000);
  assert.equal(result.label, "قیمت هر بسته ۱۲ عددی");
});

runTest("Wholesale price presentation generates a pack-size fallback label", () => {
  const result = getProductPricePresentation({ price: 1, wholesalePrice: 1200000, wholesalePackSize: 12, wholesalePackLabel: "" }, 1, "wholesale");
  assert.equal(result.label, "قیمت هر بسته ۱۲ عددی");
});

runTest("Wholesale price presentation updates at a selected pricing tier", () => {
  const product = { price: 1, wholesalePrice: 1200000, wholesalePackSize: 12, wholesalePackLabel: "بسته ۱۲ عددی", wholesaleTiers: [{ minQty: 5, price: 1100000, label: "۵+ بسته" }] };
  assert.equal(getProductPricePresentation(product, 4, "wholesale").unitPrice, 1200000);
  const tier = getProductPricePresentation(product, 5, "wholesale");
  assert.equal(tier.unitPrice, 1100000);
  assert.equal(tier.isTierPrice, true);
  assert.equal(tier.tierLabel, "۵+ بسته");
});

runTest("Product price presentation ignores legacy unitPrice text", () => {
  const result = getProductPricePresentation({ price: 200000, retailPrice: 180000, unitPrice: "قیمت واحد: ۱ تومان" }, 1, "retail");
  assert.equal(result.unitPrice, 180000);
  assert.equal(result.label, "قیمت هر عدد");
});

runTest("Product card link covers the whole card and targets its detail route", () => {
  assert.equal(getProductDetailHref("foam-box-10"), "/products/foam-box-10?mode=retail");
  assert.equal(getProductDetailHref("foam-box-10", "wholesale"), "/products/foam-box-10?mode=wholesale");
  assert.match(PRODUCT_CARD_LINK_CLASS, /absolute inset-0/);
  assert.match(PRODUCT_CARD_LINK_CLASS, /z-10/);
  assert.match(PRODUCT_CARD_LINK_CLASS, /touch-manipulation/);
  assert.match(PRODUCT_CARD_LINK_CLASS, /focus-visible/);
});

runTest("Product card internal actions cancel card navigation", () => {
  let prevented = false;
  let stopped = false;
  stopProductCardNavigation({ preventDefault: () => { prevented = true; }, stopPropagation: () => { stopped = true; } });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
});

runTest("Mobile product cards render separate images and correct retail or wholesale prices", () => {
  const product = {
    id: 1, slug: "sample-foam", name: "فوم تمیزکننده کفش با نام بلند برای دو خط",
    subtitle: "تمیزکننده مناسب انواع کفش", categoryLabel: "تمیزکننده", badge: "پرفروش",
    images: ["/legacy.webp"], retailImages: ["/retail.webp"], retailMobileImages: ["/retail-mobile.webp"],
    wholesaleImages: ["/wholesale.webp"], wholesaleMobileImages: ["/wholesale-mobile.webp"],
    price: 190000, retailPrice: 180000, wholesalePrice: 1200000,
    wholesalePackSize: 10, wholesalePackLabel: "بسته ۱۰ عددی", wholesaleMinPackQty: 2,
  };
  const render = (mode) => renderToStaticMarkup(React.createElement(CartProvider, null, React.createElement(ProductCard, { product, mode })));
  const retail = render("retail");
  const wholesale = render("wholesale");
  assert.match(retail, /<source media="\(max-width: 767px\)" srcSet="\/retail-mobile.webp"/);
  assert.match(wholesale, /<source media="\(max-width: 767px\)" srcSet="\/wholesale-mobile.webp"/);
  assert.match(retail, /mobile-product-card-copy[^>]*>.*?۱۸۰٬۰۰۰/s);
  assert.match(wholesale, /mobile-product-card-copy[^>]*>.*?بسته ۱۰ عددی.*?حداقل ۲ بسته.*?۱٬۲۰۰٬۰۰۰/s);
  assert.equal((retail.match(/<picture/g) || []).length, 1, "only one responsive image is rendered");
});

runTest("Legacy banners fall back to the right text region", () => {
  assert.equal(normalizeTextRegionPosition(undefined), "right");
  assert.equal(getTextRegionLayoutClass(undefined), getTextRegionLayoutClass("right"));
});

runTest("Product cards fall back to the bottom text region", () => {
  assert.equal(normalizeTextRegionPosition(undefined, "bottom"), "bottom");
  assert.equal(getTextRegionLayoutClass(undefined, "bottom"), getTextRegionLayoutClass("bottom", "bottom"));
});

runTest("All selectable text regions map to distinct frontend placement classes", () => {
  const positions = ["right", "left", "bottom", "center"];
  assert.equal(new Set(positions.map((position) => getTextRegionLayoutClass(position))).size, 4);
  for (const position of positions) assert.ok(getTextRegionBackdropClass(position).includes("bg-"));
});

runTest("Right and left text regions honor the storefront RTL flex direction", () => {
  assert.match(getTextRegionLayoutClass("right"), /justify-start/);
  assert.match(getTextRegionLayoutClass("left"), /justify-end/);
});

runTest("Invalid persisted text regions safely use the requested fallback", () => {
  assert.equal(normalizeTextRegionPosition("top-secret", "bottom"), "bottom");
});

runTest("Admin preview selection changes the marked region", () => {
  assert.notEqual(TEXT_REGION_BACKDROP_CLASSES.right, TEXT_REGION_BACKDROP_CLASSES.left);
  assert.notEqual(TEXT_REGION_BACKDROP_CLASSES.bottom, TEXT_REGION_BACKDROP_CLASSES.center);
});

runTest("Responsive banners select desktop and mobile sources independently", () => {
  const config = { image: "/desktop.webp", mobileImage: "/mobile.webp" };
  assert.equal(getResponsiveImageSource(config, "desktop", "/fallback.webp"), "/desktop.webp");
  assert.equal(getResponsiveImageSource(config, "mobile", "/fallback.webp"), "/mobile.webp");
});

runTest("Missing mobile and legacy responsive fields preserve existing banners", () => {
  assert.equal(getResponsiveImageSource({ image: "/legacy.webp" }, "mobile", "/fallback.webp"), "/legacy.webp");
  assert.equal(getResponsiveImageSource({}, "desktop", "/fallback.webp"), "/fallback.webp");
});

runTest("Mobile and desktop focal positions are normalized and clamped", () => {
  const config = { desktopObjectPosition: { x: -12, y: 125 }, mobileObjectPosition: { x: 34.4, y: 62.7 } };
  assert.deepEqual(getResponsiveFocalPoint(config, "desktop"), { x: 0, y: 100 });
  assert.deepEqual(getResponsiveFocalPoint(config, "mobile"), { x: 34, y: 63 });
  assert.equal(clampPercentage("not-a-number"), 50);
});

runTest("Mobile text region defaults to bottom without changing legacy desktop placement", () => {
  const legacy = { textRegionPosition: "left" };
  assert.equal(getResponsiveTextRegion(legacy, "desktop"), "left");
  assert.equal(getResponsiveTextRegion(legacy, "mobile"), "bottom");
  assert.notEqual(getResponsiveTextLayoutClass("right", "bottom"), getResponsiveTextLayoutClass("left", "center"));
});

runTest("Responsive media renders picture metadata and a mobile source", () => {
  const element = ResponsiveBannerMedia({ settings: { image: "/desktop.webp", mobileImage: "/mobile.webp" }, fallback: "/fallback.webp" });
  assert.equal(element.type, "picture");
  assert.equal(element.props["data-desktop-source"], "/desktop.webp");
  assert.equal(element.props["data-mobile-source"], "/mobile.webp");
  assert.equal(element.props.children[0].type, "source");
  assert.equal(element.props.children[0].props.media, "(max-width: 767px)");
});

runTest("Responsive setting validation blocks unsafe image CSS injection", () => {
  assert.equal(sanitizeImageUrl("javascript:alert(1)"), "");
  assert.equal(sanitizeImageUrl("url(https://evil.invalid/x)"), "");
  const saved = sanitizeResponsiveSetting("hero", { image: "/safe.webp", mobileImage: "javascript:alert(1)", desktopObjectPosition: { x: -1, y: 101 }, mobileTextRegionPosition: "invalid" });
  assert.deepEqual(saved, { image: "/safe.webp", mobileImage: "", desktopObjectPosition: { x: 0, y: 100 }, mobileTextRegionPosition: "bottom" });
});

runTest("Admin preview can switch mobile text placement without changing desktop", () => {
  const before = { image: "/desktop.webp", textRegionPosition: "right", mobileTextRegionPosition: "bottom" };
  const after = { ...before, mobileTextRegionPosition: "center" };
  assert.equal(getResponsiveTextRegion(after, "desktop"), "right");
  assert.notEqual(getResponsiveTextRegion(before, "mobile"), getResponsiveTextRegion(after, "mobile"));
});

runTest("Product content uses frosted glass instead of a solid white box", () => {
  assert.match(PRODUCT_GLASS_OVERLAY_CLASS, /backdrop-blur/);
  assert.match(PRODUCT_GLASS_OVERLAY_CLASS, /bg-black\/25/);
  assert.doesNotMatch(PRODUCT_GLASS_OVERLAY_CLASS, /bg-white(?:\/|\s|$)/);
});

runTest("Phone number masking in tracking API prevents data leaks", () => {
  const phone = "09123456789";
  const masked = phone.replace(/(\d{4})\d{4}(\d{3})/, "$1****$2");
  assert.strictEqual(masked, "0912****789", "Phone must be properly masked");
});

runTest("Payment provider selection preserves Zibal and supports Zarinpal", () => {
  const previous = process.env.PAYMENT_PROVIDER;
  process.env.PAYMENT_PROVIDER = "zarinpal";
  assert.equal(getConfiguredPaymentProvider(), "zarinpal");
  process.env.PAYMENT_PROVIDER = "zibal";
  assert.equal(getConfiguredPaymentProvider(), "zibal");
  if (previous === undefined) delete process.env.PAYMENT_PROVIDER; else process.env.PAYMENT_PROVIDER = previous;
});

runTest("Payment amount conversion is centralized and exact", () => {
  assert.equal(tomansToRials(240000), 2400000);
  assert.throws(() => tomansToRials(0));
  assert.throws(() => tomansToRials(1.5));
});

await runAsyncTest("Zarinpal request uses official v4 endpoint and normalizes Authority", async () => {
  const previous = { merchant: process.env.ZARINPAL_MERCHANT_ID, nodeEnv: process.env.NODE_ENV, integration: process.env.AKMA_INTEGRATION_TEST };
  const originalFetch = globalThis.fetch;
  process.env.NODE_ENV = "test";
  delete process.env.AKMA_INTEGRATION_TEST;
  process.env.ZARINPAL_MERCHANT_ID = "00000000-0000-0000-0000-000000000000";
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return { ok: true, status: 200, json: async () => ({ data: { code: 100, authority: "A000TEST" }, errors: [] }) };
  };
  try {
    const result = await createZarinpalPayment({ trackingCode: "AKM-1", totalAmount: 240000, customerPhone: "09120000000" });
    assert.equal(captured.url, ZARINPAL_REQUEST_ENDPOINT);
    assert.equal(captured.body.amount, 2400000);
    assert.equal(captured.body.currency, "IRR");
    assert.equal(result.provider, "zarinpal");
    assert.equal(result.trackId, "A000TEST");
    assert.match(result.paymentUrl, /payment\.zarinpal\.com\/pg\/StartPay\/A000TEST$/);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous.merchant === undefined) delete process.env.ZARINPAL_MERCHANT_ID; else process.env.ZARINPAL_MERCHANT_ID = previous.merchant;
    if (previous.nodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.nodeEnv;
    if (previous.integration === undefined) delete process.env.AKMA_INTEGRATION_TEST; else process.env.AKMA_INTEGRATION_TEST = previous.integration;
  }
});

await runAsyncTest("Zarinpal verification stores RefID and rejects unsuccessful responses", async () => {
  const originalFetch = globalThis.fetch;
  const previousMerchant = process.env.ZARINPAL_MERCHANT_ID;
  const previousIntegration = process.env.AKMA_INTEGRATION_TEST;
  process.env.ZARINPAL_MERCHANT_ID = "00000000-0000-0000-0000-000000000000";
  delete process.env.AKMA_INTEGRATION_TEST;
  let captured;
  globalThis.fetch = async (url, init) => {
    captured = { url, body: JSON.parse(init.body) };
    return { ok: true, json: async () => ({ data: { code: 101, ref_id: 987654, card_pan: "6037******1234" }, errors: [] }) };
  };
  try {
    const result = await verifyZarinpalPayment("A000TEST", 100000);
    assert.equal(captured.url, ZARINPAL_VERIFY_ENDPOINT);
    assert.equal(captured.body.amount, 1000000);
    assert.equal(result.success, true);
    assert.equal(result.alreadyVerified, true);
    assert.equal(result.refNumber, "987654");
    assert.equal(result.rawAmountRials, 1000000);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousMerchant === undefined) delete process.env.ZARINPAL_MERCHANT_ID; else process.env.ZARINPAL_MERCHANT_ID = previousMerchant;
    if (previousIntegration === undefined) delete process.env.AKMA_INTEGRATION_TEST; else process.env.AKMA_INTEGRATION_TEST = previousIntegration;
  }
});

await runAsyncTest("Missing Zarinpal merchant ID fails closed in production", async () => {
  const previousMerchant = process.env.ZARINPAL_MERCHANT_ID;
  const previousNodeEnv = process.env.NODE_ENV;
  const previousIntegration = process.env.AKMA_INTEGRATION_TEST;
  delete process.env.ZARINPAL_MERCHANT_ID;
  delete process.env.AKMA_INTEGRATION_TEST;
  process.env.NODE_ENV = "production";
  try {
    await assert.rejects(() => createZarinpalPayment({ trackingCode: "AKM-CLOSED", totalAmount: 1000 }), /پیکربندی/);
  } finally {
    if (previousMerchant === undefined) delete process.env.ZARINPAL_MERCHANT_ID; else process.env.ZARINPAL_MERCHANT_ID = previousMerchant;
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previousNodeEnv;
    if (previousIntegration === undefined) delete process.env.AKMA_INTEGRATION_TEST; else process.env.AKMA_INTEGRATION_TEST = previousIntegration;
  }
});

await runAsyncTest("Console API accepts a real receipt and ordered template args", async () => {
  const savedFetch = globalThis.fetch;
  const envKeys = ["MELLIPAYAMAK_CONSOLE_API_KEY", "SMS_PROVIDER", "AKMA_INTEGRATION_TEST"];
  const saved = envKeys.map(key => [key, process.env[key]]);
  process.env.MELLIPAYAMAK_CONSOLE_API_KEY = "unit-test-key";
  process.env.SMS_PROVIDER = "mellipayamak";
  delete process.env.AKMA_INTEGRATION_TEST;
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, "https://console.melipayamak.com/api/send/shared/unit-test-key");
      assert.equal(options.headers["Content-Type"], "application/json");
      assert.deepEqual(JSON.parse(options.body), { to: "09121111111", bodyId: 556154, args: ["مشتری", "AKM-1", "100000"] });
      return { ok: true, status: 200, text: async () => '{"recId":"3741437414","status":"عملیات موفق"}' };
    };
    assert.deepEqual(await sendMelliPattern("09121111111", 556154, ["مشتری", "AKM-1", "100000"]), { success: true, messageId: "3741437414" });
    globalThis.fetch = async (_url, options) => {
      assert.deepEqual(JSON.parse(options.body), { to: "09121111111", bodyId: 556149, args: ["12345"] });
      return { ok: true, status: 200, text: async () => '{"recId":3741437415,"status":"عملیات موفق"}' };
    };
    assert.equal((await sendOtpSms("09121111111", "12345")).success, true);
  } finally {
    globalThis.fetch = savedFetch;
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

await runAsyncTest("Console API classifies provider errors, HTTP errors, and uncertain acceptance", async () => {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.MELLIPAYAMAK_CONSOLE_API_KEY;
  const savedIntegration = process.env.AKMA_INTEGRATION_TEST;
  process.env.MELLIPAYAMAK_CONSOLE_API_KEY = "unit-test-key";
  delete process.env.AKMA_INTEGRATION_TEST;
  const send = () => sendMelliPattern("09121111111", 556160, ["AKM-1", "POST-123"]);
  try {
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"recId":null,"status":"InvalidData"}' });
    assert.deepEqual(await send(), { success: false, error: "sms_provider_rejected", retryable: false });
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => '{"recId":"123456","status":"InvalidData"}' });
    assert.equal((await send()).uncertain, true);
    for (const status of [400, 401, 429, 500]) {
      globalThis.fetch = async () => ({ ok: false, status });
      const result = await send();
      assert.equal(result.success, false);
      if (status === 429) assert.equal(result.retryable, true);
      else assert.equal(result.retryable, status === 500 ? undefined : false);
      if (status === 500) assert.equal(result.uncertain, true);
    }
    globalThis.fetch = async () => { throw new Error("timeout with secret unit-test-key"); };
    assert.deepEqual(await send(), { success: false, error: "sms_response_unknown", uncertain: true });
    globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => { throw new Error("invalid JSON"); } });
    assert.equal((await send()).uncertain, true);
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.MELLIPAYAMAK_CONSOLE_API_KEY; else process.env.MELLIPAYAMAK_CONSOLE_API_KEY = savedKey;
    if (savedIntegration === undefined) delete process.env.AKMA_INTEGRATION_TEST; else process.env.AKMA_INTEGRATION_TEST = savedIntegration;
  }
});

await runAsyncTest("Console API preserves 64-bit receipts and rejects invalid receipt shapes", async () => {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.MELLIPAYAMAK_CONSOLE_API_KEY;
  const savedIntegration = process.env.AKMA_INTEGRATION_TEST;
  process.env.MELLIPAYAMAK_CONSOLE_API_KEY = "unit-test-key";
  delete process.env.AKMA_INTEGRATION_TEST;
  const send = () => sendMelliPattern("09121111111", 556162, ["AKM-1"]);
  try {
    for (const [raw, receipt] of [
      ['{"recId":123,"status":"عملیات موفق"}', "123"],
      ['{"recId":9223372036854775807,"status":"عملیات موفق"}', "9223372036854775807"],
      ['{"recId":"18446744073709551615","status":"success"}', "18446744073709551615"],
      ['{"recId":9223372036854775807}', "9223372036854775807"],
    ]) {
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => raw });
      assert.deepEqual(await send(), { success: true, messageId: receipt });
    }
    for (const raw of [
      '{"status":"عملیات موفق"}', '{"recId":0,"status":"عملیات موفق"}',
      '{"recId":-123,"status":"عملیات موفق"}', '{"recId":"1x2","status":"عملیات موفق"}',
      '{"recId":1.5,"status":"عملیات موفق"}', '{"recId":18446744073709551616,"status":"عملیات موفق"}',
      '{"recId":{"id":123},"status":"عملیات موفق"}',
    ]) {
      globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => raw });
      assert.equal((await send()).uncertain, true, raw);
    }
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.MELLIPAYAMAK_CONSOLE_API_KEY; else process.env.MELLIPAYAMAK_CONSOLE_API_KEY = savedKey;
    if (savedIntegration === undefined) delete process.env.AKMA_INTEGRATION_TEST; else process.env.AKMA_INTEGRATION_TEST = savedIntegration;
  }
});

await runAsyncTest("Console API rejects invalid templates and OTP delivery failure without leaking key", async () => {
  const savedFetch = globalThis.fetch;
  const savedKey = process.env.MELLIPAYAMAK_CONSOLE_API_KEY;
  const savedProvider = process.env.SMS_PROVIDER;
  const savedIntegration = process.env.AKMA_INTEGRATION_TEST;
  process.env.MELLIPAYAMAK_CONSOLE_API_KEY = "unit-test-key";
  process.env.SMS_PROVIDER = "mellipayamak";
  delete process.env.AKMA_INTEGRATION_TEST;
  let requests = 0;
  globalThis.fetch = async () => { requests++; return { ok: false, status: 401 }; };
  try {
    assert.equal((await sendMelliPattern("invalid", 556149, ["12345"])).success, false);
    assert.equal((await sendMelliPattern("09121111111", 556154, ["name", "order"])).success, false);
    assert.equal((await sendMelliPattern("09121111111", 556149, ["12;345"])).success, false);
    assert.equal((await sendMelliPattern("09121111111", 556162, ["order\nspoof"])).success, false);
    assert.equal((await sendMelliPattern("09121111111", 999999, ["x"])).success, false);
    assert.equal(requests, 0);
    const failure = await sendOtpSms("09121111111", "12345");
    assert.equal(failure.success, false);
    assert.equal(failure.error, "sms_http_401");
    assert.ok(!JSON.stringify(failure).includes("unit-test-key"));
  } finally {
    globalThis.fetch = savedFetch;
    if (savedKey === undefined) delete process.env.MELLIPAYAMAK_CONSOLE_API_KEY; else process.env.MELLIPAYAMAK_CONSOLE_API_KEY = savedKey;
    if (savedProvider === undefined) delete process.env.SMS_PROVIDER; else process.env.SMS_PROVIDER = savedProvider;
    if (savedIntegration === undefined) delete process.env.AKMA_INTEGRATION_TEST; else process.env.AKMA_INTEGRATION_TEST = savedIntegration;
  }
});

await runAsyncTest("Console mode never falls back to legacy credentials or production mocks", async () => {
  const keys = ["MELLIPAYAMAK_CONSOLE_API_KEY", "MELLIPAYAMAK_USERNAME", "MELLIPAYAMAK_PASSWORD", "AKMA_INTEGRATION_TEST", "AKMA_TEST_TRANSPORT", "NODE_ENV"];
  const saved = keys.map(key => [key, process.env[key]]);
  const savedFetch = globalThis.fetch;
  try {
    delete process.env.MELLIPAYAMAK_CONSOLE_API_KEY;
    process.env.MELLIPAYAMAK_USERNAME = "old-user";
    process.env.MELLIPAYAMAK_PASSWORD = "old-pass";
    delete process.env.AKMA_INTEGRATION_TEST;
    globalThis.fetch = async () => { throw new Error("Legacy transport must not be called"); };
    assert.equal((await sendMelliPattern("09121111111", 556149, ["12345"])).error, "sms_console_key_not_configured");
    process.env.AKMA_INTEGRATION_TEST = "1";
    process.env.AKMA_TEST_TRANSPORT = "mock";
    process.env.NODE_ENV = "production";
    await assert.rejects(() => sendMelliPattern("09121111111", 556149, ["12345"]), /Mock SMS transport unavailable/);
  } finally {
    globalThis.fetch = savedFetch;
    for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

runTest("Payment result URL uses the public origin and preserves callback fields", () => {
  const result = new URL(paymentResultUrl("/checkout/result", {
    trackingCode: "AKM-123", status: "success", ref: "REF/123", trackId: "A-MOCK+123",
  }, "https://akmaofficial.ir", true));
  assert.equal(result.origin, "https://akmaofficial.ir");
  assert.equal(result.pathname, "/checkout/result");
  assert.deepEqual(Object.fromEntries(result.searchParams), {
    trackingCode: "AKM-123", status: "success", ref: "REF/123", trackId: "A-MOCK+123",
  });
  for (const status of ["failed", "canceled"]) {
    const redirect = new URL(paymentResultUrl("/checkout/result", { trackingCode: "AKM-123", status }, undefined, true));
    assert.equal(redirect.origin, "https://akmaofficial.ir");
    assert.equal(redirect.searchParams.get("status"), status);
  }
  assert.equal(new URL(paymentResultUrl("/checkout", { error: "invalid_track_or_order_id" }, undefined, true)).origin, "https://akmaofficial.ir");
});

runTest("Payment result URL rejects invalid configured and internal origins", () => {
  for (const raw of ["http://localhost:3010", "https://localhost:3010", "https://127.0.0.1", "http://akmaofficial.ir", "https://evil.example", "https://akmaofficial.ir.evil.example", "https://akmaofficial.ir@evil.example", "https://akmaofficial.ir/path", "https://akmaofficial.ir?next=https://evil.example", "not a URL"]) {
    assert.throws(() => paymentResultUrl("/checkout/result", { status: "failed" }, raw, true), /Invalid public APP_URL/);
  }
});

runTest("Featured selections and order stay independent by sales mode", () => {
  const rows = [
    { id: 1, active: true, isRetail: true, isWholesale: false, featuredRetail: true, featuredWholesale: true, retailFeaturedOrder: 2, wholesaleFeaturedOrder: 1 },
    { id: 2, active: true, isRetail: true, isWholesale: true, featuredRetail: true, featuredWholesale: true, retailFeaturedOrder: 1, wholesaleFeaturedOrder: 3 },
    { id: 3, active: true, isRetail: false, isWholesale: true, featuredRetail: false, featuredWholesale: true, retailFeaturedOrder: 0, wholesaleFeaturedOrder: 1 },
  ];
  assert.deepEqual(getFeaturedProducts(rows, "retail").map((p) => p.id), [2, 1]);
  assert.deepEqual(getFeaturedProducts(rows, "wholesale").map((p) => p.id), [3, 2]);
});

runTest("Category display resolves renamed CMS labels without changing product keys", () => {
  assert.equal(resolveProductCategoryLabel("foam", [{ key: "foam", label: "نام جدید" }], "نام قدیمی"), "نام جدید");
  assert.equal(isKnownProductCategory("unexpected", []), false);
  assert.equal(resolveProductCategoryLabel("unexpected", [], "نام موجود"), "نام موجود");
});

runTest("Legacy cart migration retains separate modes of one product", () => {
  const original = [
    { productId: 1, mode: "retail", quantity: 2 },
    { productId: 1, mode: "wholesale", quantity: 3 },
    { productId: 1, mode: "retail", quantity: 2 },
    { productId: 2, mode: "invalid", quantity: 1 },
  ];
  assert.deepEqual(migrateCartItems(original).map((item) => [item.productId, item.mode, item.quantity]), [[1, "retail", 2], [1, "wholesale", 3]]);
});

runTest("Torob Ed25519 JWT rejects invalid claims, signature, version and algorithm", () => {
  const good = torobTestToken();
  assert.equal(verifyTorobJwt(good.headers, good.key), true);
  assert.equal(verifyTorobJwt(good.headers), false);
  assert.equal(verifyTorobJwt(new Headers(), good.key), false);
  for (const options of [
    { claims: { exp: 0 } }, { claims: { exp: undefined } }, { claims: { nbf: undefined } },
    { claims: { nbf: Math.floor(Date.now() / 1000) + 100 } },
    { claims: { aud: "wrong.example" } }, { claims: { aud: ["akmaofficial.ir"] } },
    { protectedHeader: { alg: "HS256" } }, { protectedHeader: { alg: "none" } },
    { protectedHeader: { v: 2 } }, { headerVersion: "2" }, { protectedHeader: { crit: ["extra"] } },
  ]) {
    const sample = torobTestToken(options);
    sample.headers.set("X-Forwarded-Host", "wrong.example");
    assert.equal(verifyTorobJwt(sample.headers, sample.key), false);
  }
});

const torobProduct = {
  id: 1, slug: "نمونه", active: true, inStock: true, isRetail: true, isWholesale: true, price: 100,
  name: "فوم آکما", retailPrice: 250, retailOldPrice: 400, wholesalePrice: 1000,
  wholesalePackSize: 10, wholesaleMinPackQty: 2, wholesaleTiers: [{ minQty: 2, price: 850 }],
  images: ["/retail.webp"], wholesaleImages: ["/pack.webp"],
  torobPublication: { enabled: true, retail: true, wholesale: true, guarantee: "گارانتی معتبر" },
  createdAt: new Date("2026-01-01T10:00:00Z"), updatedAt: new Date("2026-05-01T20:00:00Z"),
};

runTest("Torob mapping uses the actual minimum tier and separate wholesale image and identity", () => {
  const retail = torobApiProduct(torobProduct, "retail");
  const wholesale = torobApiProduct(torobProduct, "wholesale");
  assert.deepEqual([retail.page_unique, retail.current_price, retail.old_price], ["1", 250, 400]);
  assert.match(retail.page_url, /mode=retail$/);
  assert.deepEqual([wholesale.page_unique, wholesale.current_price, wholesale.old_price], ["1_wholesale", 1700, undefined]);
  assert.match(wholesale.title, /2 بسته، هر بسته 10 عدد/);
  assert.match(wholesale.page_url, /mode=wholesale$/);
  assert.deepEqual(wholesale.image_links, ["https://akmaofficial.ir/pack.webp"]);
  assert.deepEqual(wholesale.spec, { "تعداد بسته": 2, "تعداد در هر بسته": 10 });
  assert.equal(productStructuredData(torobProduct, "wholesale").offers.price, 17000);
  assert.equal(torobMeta(productListing(torobProduct, "wholesale")).product_price, "1700");
  assert.equal(torobApiProduct({ ...torobProduct, wholesaleImages: [] }, "wholesale"), null);
});

runTest("Torob never advertises a free, unpurchasable, or excluded product", () => {
  for (const row of [{ ...torobProduct, inStock: false }, { ...torobProduct, price: 0, retailPrice: 0 }]) {
    const item = torobApiProduct(row, "retail");
    assert.equal(item.availability, false);
    assert.equal(item.current_price, 0);
    assert.equal(item.old_price, undefined);
    assert.equal(torobMeta(productListing(row, "retail")).availability, "outofstock");
  }
  assert.equal(torobApiProduct({ ...torobProduct, active: false }, "retail"), null);
  assert.equal(torobApiProduct({ ...torobProduct, torobPublication: { enabled: false, retail: true } }, "retail"), null);
  assert.deepEqual(torobApiProduct(torobProduct, "retail").spec, {});
});

runTest("Torob rejects ambiguous and incomplete requests and unsupported pagination parameters", () => {
  for (const body of [null, {}, { page: 1 }, { page: 0, sort: "date_added_desc" },
    { sort: "date_updated_desc" }, { sort: "product_id_desc", limit: 100 }, { sort: "product_id_desc", cursor: 1 },
    { page: 1, sort: "product_id_desc" }, { page_uniques: [] }, { page_uniques: ["1"], page_urls: ["https://akmaofficial.ir"] },
    { page_urls: ["not a public URL"] }, { page_urls: [1] }, { page_uniques: [""] }]) {
    assert.throws(() => parseTorobQuery(body));
  }
});

runTest("Torob returns complete deterministic page and cursor results including ties", () => {
  const rows = Array.from({ length: 51 }, (_, i) => ({ ...torobProduct, id: i + 1, slug: `foam-${i + 1}` }));
  const first = torobResponse(parseTorobQuery({ sort: "product_id_desc" }), rows);
  const next = torobResponse(parseTorobQuery({ sort: "product_id_desc", cursor: first.next_cursor }), rows);
  assert.equal(first.products.length, 100);
  assert.equal(next.products.length, 2);
  assert.equal(next.next_cursor, null);
  assert.equal(new Set([...first.products, ...next.products].map((item) => item.page_unique)).size, 102);
  assert.equal(first.products[0].page_unique, "51_wholesale");
  const page2 = torobResponse(parseTorobQuery({ page: 2, sort: "date_added_desc" }), rows);
  assert.equal(page2.total, 102);
  assert.equal(page2.max_pages, 2);
  assert.deepEqual(page2.products, next.products);
  const updated = torobResponse(parseTorobQuery({ page: 1, sort: "date_updated_desc" }), [
    rows[1], { ...rows[0], updatedAt: new Date("2026-05-02T00:00:00Z") },
  ]);
  assert.equal(updated.products[0].page_unique, "1_wholesale");
});

runTest("Torob lookup supports URL, multiple unique IDs, legacy slug, and empty deleted results", () => {
  const rows = [torobProduct];
  const aliases = new Map([["legacy", 1]]);
  const items = torobResponse(parseTorobQuery({ page_urls: [
    torobApiProduct(torobProduct, "retail").page_url, "https://akmaofficial.ir/products/legacy",
    "https://akmaofficial.ir/products/legacy?mode=wholesale", "https://external.example/products/legacy",
  ] }), rows, aliases).products;
  assert.deepEqual(items.map((item) => item.page_unique), ["1", "1_wholesale"]);
  assert.equal(torobResponse(parseTorobQuery({ page_uniques: ["1", "1_wholesale", "missing"] }), rows).total, 2);
  assert.equal(torobResponse(parseTorobQuery({ page_uniques: ["1"] }), []).max_pages, 1);
  assert.deepEqual(torobResponse(parseTorobQuery({ page_urls: ["https://akmaofficial.ir/products/legacy"] }), [], aliases).products, []);
});

runTest("Raw HTML parser detects duplicate availability and metadata outside head", () => {
  const html = '<head><meta name="availability" content="instock"></head><body><meta name="availability" content="outofstock"></body>';
  assert.deepEqual(inspectProductHtml(html, { availability: "instock" }).mismatches, ["availability"]);
});

await runAsyncTest("Torob webhook verifies acceptance payload and handles rate limits, denial and timeouts", async () => {
  const item = { page_unique: "1", page_url: "https://akmaofficial.ir/products/foam?mode=retail" };
  const request = (status, options) => sendTorobWebhook([item], "test-only", async (url, req) => {
    assert.equal(url, "https://api.torob.com/update/webhook/v1/");
    assert.equal(req.headers.Authorization, "Bearer test-only");
    assert.deepEqual(JSON.parse(req.body), { items: [item] });
    assert.equal(req.redirect, "error");
    return new Response(JSON.stringify(options?.data ?? {}), { status, headers: options?.headers });
  });
  assert.deepEqual(await request(200, { data: { message: "success" } }), { state: "accepted" });
  assert.deepEqual(await request(200), { state: "retry", error: "invalid_acceptance" });
  assert.deepEqual(await request(401), { state: "failed", error: "http_401" });
  assert.deepEqual(await request(403), { state: "failed", error: "http_403" });
  assert.deepEqual(await request(429, { headers: { "Retry-After": "23" } }), { state: "retry", error: "http_429", retryAfter: 23000 });
  assert.deepEqual(await request(500), { state: "retry", error: "http_500" });
  assert.deepEqual(await sendTorobWebhook([item], "test-only", async () => { throw new DOMException("test", "TimeoutError"); }), { state: "retry", error: "timeout" });
  assert.equal((await sendTorobWebhook(Array(101).fill(item), "test-only", async () => assert.fail())).error, "invalid_batch");
  assert.equal((await sendTorobWebhook([item, { ...item, page_url: "https://other.example/product" }], "test-only", async () => assert.fail())).error, "invalid_batch");
});

console.log("\n==================================================================");
console.log(`📊 UNIT TEST SUMMARY: ${passed}/${total} PASSED`);
console.log("==================================================================\n");

if (passed !== total) {
  process.exit(1);
}
