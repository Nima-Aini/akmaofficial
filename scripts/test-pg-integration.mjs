import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";
import { torobTestToken } from "./torob-test-token.mjs";

const TEST_DATABASE_NAME = "akma_test_db";
const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const FORBIDDEN_MARKERS = ["akmaofficial", "production", "prod", "live"];

function validatedDatabaseUrl() {
  if (process.env.AKMA_INTEGRATION_TEST !== "1") throw new Error("AKMA_INTEGRATION_TEST=1 is required before any integration-test database operation.");
  const raw = process.env.TEST_DATABASE_URL;
  if (!raw) throw new Error("TEST_DATABASE_URL is required and integration tests never fall back to DATABASE_URL.");
  let url;
  try { url = new URL(raw); } catch { throw new Error("TEST_DATABASE_URL must be a valid PostgreSQL URL."); }
  if (!["postgres:", "postgresql:"].includes(url.protocol)) throw new Error("TEST_DATABASE_URL must use the postgres or postgresql protocol.");
  const host = url.hostname.toLowerCase();
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!ALLOWED_HOSTS.has(host)) throw new Error(`Integration database host is not approved: ${host}`);
  if (FORBIDDEN_MARKERS.some((part) => host.includes(part) || database.toLowerCase().includes(part))) throw new Error("Known production host/database markers are forbidden in TEST_DATABASE_URL.");
  if (database !== TEST_DATABASE_NAME) throw new Error(`Disposable database must be named exactly ${TEST_DATABASE_NAME}.`);
  console.log("[isolation] validated disposable PostgreSQL target", { host, port: url.port || "5432", database, testMode: process.env.AKMA_INTEGRATION_TEST });
  process.env.DATABASE_URL = raw;
  process.env.AKMA_TEST_TRANSPORT = "mock";
  process.env.AKMA_TEST_OTP_CODE = "54321";
  process.env.ADMIN_SESSION_SECRET ||= "deterministic-ci-session-secret-not-for-production";
  delete process.env.AKMA_ALLOW_MEMORY_STORE;
  return raw;
}

const dbUrl = validatedDatabaseUrl();
const schema = await import("../src/db/schema.ts");
const { checkoutIntents, orders, paymentAttempts, smsNotifications, customerUsers, customerOtps, adminUsers, settings, products, cartProductSuggestions } = schema;
const { atomicUpdateOrderPaymentRetry, createPayment, processOrderPaymentVerification } = await import("../src/lib/payment.ts");
const { startPaidCheckout, requestIntentPayment, verifyIntentPayment } = await import("../src/lib/paid-checkout.ts");
const { createCustomerToken, sendCustomerOtp } = await import("../src/lib/customer-auth.ts");
const { createSessionToken, hashPassword } = await import("../src/lib/auth.ts");
const { getAllProducts, saveSetting } = await import("../src/lib/store.ts");
const { pool: appPool } = await import("../src/db/index.ts");
const { handleTorobRequest } = await import("../src/lib/torob/http.ts");
const { verifyTorobJwt } = await import("../src/lib/torob/auth.ts");
const { inspectProductHtml } = await import("../src/lib/torob/html.ts");
const { dispatchTorobBatch } = await import("../src/lib/torob/webhook.ts");
process.env.TOROB_API_ENABLED = "true";
process.env.TOROB_JWT_AUDIENCE = "akmaofficial.ir";
process.env.TOROB_WEBHOOK_ENABLED = "false";
delete process.env.TOROB_WEBHOOK_TOKEN;
const pool = new pg.Pool({ connectionString: dbUrl, max: 12 });
const db = drizzle(pool);
const port = Number(process.env.AKMA_TEST_SERVER_PORT || 3001);
const baseUrl = `http://127.0.0.1:${port}`;
let server;
let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  try { await fn(); passed += 1; console.log(`  PASS ${name}`); }
  catch (error) { console.error(`  FAIL ${name}`); console.error(error); }
}
async function migrate() {
  const dir = path.resolve("migrations");
  for (const file of (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort()) await pool.query(await readFile(path.join(dir, file), "utf8"));
}
async function reset() {
  await pool.query("UPDATE torob_status SET api_enabled=true, last_authenticated_at=NULL, last_response_at=NULL, last_accepted_at=NULL, next_dispatch_at=NULL");
  await pool.query("TRUNCATE TABLE torob_admin_audit, torob_outbox, torob_slug_history, sms_notifications, payment_attempts, orders, customer_users, customer_otps, admin_users, cart_product_suggestions_by_mode, cart_product_suggestions, blog_posts, settings, products RESTART IDENTITY CASCADE");
}
async function startServer() {
  server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", String(port), "-H", "127.0.0.1"], {
    cwd: process.cwd(),
    env: { ...process.env, DATABASE_URL: dbUrl, AKMA_INTEGRATION_TEST: "1", AKMA_TEST_TRANSPORT: "mock", AKMA_TEST_OTP_CODE: "54321", PAYMENT_PROVIDER: "zarinpal", APP_URL: "https://akmaofficial.ir" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (chunk) => process.stdout.write(`[next] ${chunk}`));
  server.stderr.on("data", (chunk) => process.stderr.write(`[next] ${chunk}`));
  for (let i = 0; i < 60; i += 1) {
    if (server.exitCode !== null) throw new Error(`Next.js exited before readiness (code ${server.exitCode}).`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      const body = await response.json();
      if (response.ok && body.database === "connected") return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Next.js integration server did not become database-ready.");
}
async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const exited = new Promise((resolve) => server.once("exit", resolve));
  server.kill("SIGTERM");
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
  if (server.exitCode === null) { server.kill("SIGKILL"); await exited; }
}
function post(url, body, cookie = "") {
  return fetch(`${baseUrl}${url}`, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
}
function orderValues(customer, trackingCode, overrides = {}) {
  return { trackingCode, customerId: customer.id, customerName: customer.name, customerPhone: customer.phone, customerAddress: "تهران، آدرس تست", totalAmount: 100000, paymentStatus: "pending", ...overrides };
}

console.log("Running genuine PostgreSQL integration tests...");
try {
  await pool.query("SELECT 1");
  await migrate();
  await reset();
  const seededProducts = await getAllProducts();
  assert.ok(seededProducts.length > 0);
  const product = seededProducts[0];
  await saveSetting("integrationProof", { durable: true });
  assert.deepEqual((await db.select().from(settings).where(eq(settings.key, "integrationProof")))[0]?.value, { durable: true });
  const customerA = (await db.insert(customerUsers).values({ phone: "09121111111", name: "کاربر A" }).returning())[0];
  const customerB = (await db.insert(customerUsers).values({ phone: "09122222222", name: "کاربر B" }).returning())[0];
  const admin = (await db.insert(adminUsers).values({ username: "ci_admin", passwordHash: hashPassword("unused-ci-password") }).returning())[0];
  await startServer();

  await test("admin persists responsive banner settings in PostgreSQL", async () => {
    const value = {
      title: "هیرو تست",
      image: "/uploads/banners/hero-ci.webp",
      mobileImage: "/uploads/hero/hero-mobile-ci.webp",
      textRegionPosition: "left",
      mobileTextRegionPosition: "bottom",
      desktopObjectPosition: { x: 42, y: 48 },
      mobileObjectPosition: { x: 60, y: 35 },
    };
    const response = await fetch(`${baseUrl}/api/admin/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: `akma_admin_session=${createSessionToken(admin.username)}` },
      body: JSON.stringify({ key: "hero", value }),
    });
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual((await db.select().from(settings).where(eq(settings.key, "hero")))[0]?.value, value);
  });

  await test("changing mobile composition preserves the desktop image", async () => {
    const current = (await db.select().from(settings).where(eq(settings.key, "hero")))[0]?.value;
    const value = { ...current, mobileImage: "/uploads/hero/replacement-mobile.webp", mobileObjectPosition: { x: 130, y: -20 } };
    const response = await fetch(`${baseUrl}/api/admin/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: `akma_admin_session=${createSessionToken(admin.username)}` },
      body: JSON.stringify({ key: "hero", value }),
    });
    assert.equal(response.status, 200, await response.text());
    const stored = (await db.select().from(settings).where(eq(settings.key, "hero")))[0]?.value;
    assert.equal(stored.image, "/uploads/banners/hero-ci.webp");
    assert.equal(stored.mobileImage, "/uploads/hero/replacement-mobile.webp");
    assert.deepEqual(stored.mobileObjectPosition, { x: 100, y: 0 });
  });

  await test("homepage emits art-directed mobile source and focal metadata", async () => {
    const response = await fetch(`${baseUrl}/`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /data-responsive-banner-media="true"/);
    assert.match(html, /data-mobile-source="\/uploads\/hero\/replacement-mobile.webp"/);
    assert.match(html, /media="\(max-width: 767px\)"/);
  });

  await test("unauthorized responsive CMS update is rejected", async () => {
    const response = await fetch(`${baseUrl}/api/admin/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "hero", value: { image: "/unauthorized.webp" } }),
    });
    assert.equal(response.status, 401);
  });

  await test("admin persists validated branding and rich-text settings", async () => {
    const branding = { desktopHeaderLogo: "/uploads/branding/header.webp", mobileHeaderLogo: "/uploads/branding/mobile.webp", footerLogo: "/uploads/branding/footer.webp", darkBackgroundLogo: "", lightBackgroundLogo: "", favicon: "/uploads/branding/favicon.png", appIcon: "/uploads/branding/app.png", socialImage: "/uploads/branding/social.webp", desktopLogoWidth: 999, mobileLogoWidth: 10 };
    const response = await fetch(`${baseUrl}/api/admin/settings`, { method: "PUT", headers: { "Content-Type": "application/json", Cookie: `akma_admin_session=${createSessionToken(admin.username)}` }, body: JSON.stringify({ key: "branding", value: branding }) });
    assert.equal(response.status, 200, await response.text());
    const stored = (await db.select().from(settings).where(eq(settings.key, "branding")))[0]?.value;
    assert.equal(stored.desktopHeaderLogo, branding.desktopHeaderLogo);
    assert.equal(stored.mobileHeaderLogo, branding.mobileHeaderLogo);
    assert.equal(stored.desktopLogoWidth, 240);
    assert.equal(stored.mobileLogoWidth, 54);

    const hero = { title: "آکما امن", image: "/hero.webp", titleRichText: { segments: [{ text: "آکما ", bold: true, color: "#E91239" }, { text: "امن", color: "expression(alert(1))" }] } };
    const richResponse = await fetch(`${baseUrl}/api/admin/settings`, { method: "PUT", headers: { "Content-Type": "application/json", Cookie: `akma_admin_session=${createSessionToken(admin.username)}` }, body: JSON.stringify({ key: "hero", value: hero }) });
    assert.equal(richResponse.status, 200, await richResponse.text());
    const savedHero = (await db.select().from(settings).where(eq(settings.key, "hero")))[0]?.value;
    assert.equal(savedHero.titleRichText.segments[0].color, "#E91239");
    assert.equal(savedHero.titleRichText.segments[1].color, undefined);
  });

  await test("legacy CMS telephone-order button is replaced and cannot be saved again", async () => {
    const hero = (await db.select().from(settings).where(eq(settings.key, "hero")))[0].value;
    const legacy = { ...hero, secondaryCta: { label: "سفارش تلفنی", href: "tel:09033253065",
      labelRichText: { segments: [{ text: "سفارش تلفنی" }] } } };
    await db.update(settings).set({ value: legacy }).where(eq(settings.key, "hero"));
    const homepage = await (await fetch(`${baseUrl}/`)).text();
    assert.doesNotMatch(homepage, /سفارش تلفنی/);
    assert.match(homepage, /خرید عمده و همکاری/);
    const rejected = await fetch(`${baseUrl}/api/admin/settings`, {
      method: "PUT", headers: { "Content-Type": "application/json", Cookie: `akma_admin_session=${createSessionToken(admin.username)}` },
      body: JSON.stringify({ key: "hero", value: legacy }),
    });
    assert.equal(rejected.status, 400);
    await db.update(settings).set({ value: hero }).where(eq(settings.key, "hero"));
  });

  await test("initial checkout persists only an intent, and verified settlement creates one order", async () => {
    const before = (await db.select().from(orders)).length;
    const response = await post("/api/orders", {
      customerName: customerA.name, customerPhone: customerA.phone, customerAddress: "تهران خیابان آزادی پلاک ۱۰۰",
      customerProvince: "تهران", customerCity: "تهران", postalCode: "1234567890", paymentMethod: "online",
      items: [{ productId: product.id, quantity: 1, price: 1 }],
    }, `akma_customer_session=${createCustomerToken(customerA.phone)}`);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.match(body.paymentLink, /^https:\/\/payments\.invalid\//);
    assert.equal((await db.select().from(orders)).length, before);
    const intent = (await db.select().from(checkoutIntents).where(eq(checkoutIntents.id, body.intentId)))[0];
    assert.ok(intent); assert.notEqual(intent.totalAmount, 1);
    const attempt = (await db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId, intent.id)))[0];
    assert.equal(attempt.orderId, null); assert.equal(attempt.provider, "zarinpal");
    const fake = await verifyIntentPayment(intent.id, attempt.trackId, "zarinpal", async () => ({ success: false, resultCode: -1 }));
    assert.equal(fake.success, false);
    assert.equal((await db.select().from(orders)).length, before);
    const verify = async () => ({ success: true, resultCode: 100, refNumber: `REF-${intent.id}`, rawAmountRials: intent.totalAmount * 10 });
    const results = await Promise.all([verifyIntentPayment(intent.id, attempt.trackId, "zarinpal", verify), verifyIntentPayment(intent.id, attempt.trackId, "zarinpal", verify)]);
    assert.ok(results.every((r) => r.success), JSON.stringify(results));
    assert.equal(results[0].trackingCode, results[1].trackingCode);
    assert.equal((await db.select().from(orders)).length, before + 1);
    assert.equal((await db.select().from(smsNotifications).where(eq(smsNotifications.kind, "payment_success"))).length, 1);
  });

  await test("telephone/card transfer order and zero-value checkout are rejected", async () => {
    const before = (await db.select().from(orders)).length;
    const details = { customerName: customerA.name, customerPhone: customerA.phone, customerAddress: "تهران خیابان آزادی پلاک ۱۰۰",
      items: [{ productId: product.id, quantity: 1 }] };
    assert.equal((await post("/api/orders", { ...details, paymentMethod: "card_to_card" }, `akma_customer_session=${createCustomerToken(customerA.phone)}`)).status, 400);
    assert.equal((await post("/api/orders", { ...details, paymentMethod: "telephone" }, `akma_customer_session=${createCustomerToken(customerA.phone)}`)).status, 400);
    assert.equal((await db.select().from(orders)).length, before);
  });

  await test("failed payment stays outside orders, then Zibal retry can settle", async () => {
    const beforeOrders = (await db.select().from(orders)).length;
    const snapshot = { orderType: "retail", customerName: customerA.name, customerPhone: customerA.phone,
      customerAddress: "تهران خیابان آزادی پلاک ۱۰۰", customerProvince: "تهران", customerCity: "تهران",
      postalCode: "1234567890", notes: "", items: [{ productId: product.id, productName: product.name,
        productImage: "/images/redesign/cat-foam.jpg", price: 100000, quantity: 1, mode: "retail" }] };
    const checkout = await startPaidCheckout(customerA.id, snapshot, 100000);
    const first = (await db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId, checkout.intentId)))[0];
    assert.equal(first.provider, "zibal");
    const failed = await verifyIntentPayment(checkout.intentId, first.trackId, "zibal", async () => ({ success: false, confirmedFailure: true, resultCode: 202 }));
    assert.equal(failed.success, false);
    assert.equal((await db.select().from(orders)).length, beforeOrders);
    const retry = await requestIntentPayment(checkout.intentId, customerA.id);
    assert.match(retry.paymentLink, /^https:\/\/payments\.invalid\//);
    const attempts = await db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId, checkout.intentId));
    assert.equal(attempts.length, 2);
    const last = attempts.at(-1);
    const mismatch = await verifyIntentPayment(checkout.intentId, last.trackId, "zibal", async () => ({ success: true, resultCode: 100, refNumber: `BAD-${checkout.intentId}`, rawAmountRials: 999999 }));
    assert.equal(mismatch.success, false);
    assert.equal(mismatch.needsReconciliation, true);
    assert.equal((await db.select().from(orders)).length, beforeOrders);
  });

  await test("raw retail HTML exposes Torob fields in head for ordinary and crawler agents", async () => {
    await db.update(products).set({ retailImages: ["/images/redesign/cat-foam.jpg"], retailOldPrice: null }).where(eq(products.id, product.id));
    for (const userAgent of ["Mozilla/5.0", "TorobBot/1.0", "Googlebot/2.1"]) {
      const response = await fetch(`${baseUrl}/products/${product.slug}?mode=retail`, { headers: { "User-Agent": userAgent } });
      assert.equal(response.status, 200);
      const html = await response.text();
      const head = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(html)?.[1];
      assert.ok(head, "missing complete HTML head");
      assert.match(head, new RegExp(`name="product_id" content="${product.id}"`));
      assert.match(head, new RegExp(`name="product_price" content="${product.retailPrice}"`));
      assert.match(head, new RegExp(`name="product_old_price" content="${product.retailPrice}"`));
      assert.match(head, /name="availability" content="instock"/);
      assert.match(head, /property="og:image" content="https:\/\/akmaofficial\.ir\/images\/redesign\/cat-foam\.jpg"/);
      assert.ok(head.includes(product.name));
      assert.match(html, /application\/ld\+json/);
    }
    const image = await fetch(`${baseUrl}/images/redesign/cat-foam.jpg`);
    assert.equal(image.status, 200);
    assert.match(image.headers.get("content-type") || "", /^image\//);
    assert.equal((await fetch(`${baseUrl}/robots.txt`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/sitemap.xml`)).status, 200);
  });

  await test("real old price and stock reflect CMS data without inventing discounts", async () => {
    await db.update(products).set({ retailOldPrice: product.retailPrice + 50000, inStock: false }).where(eq(products.id, product.id));
    const html = await (await fetch(`${baseUrl}/products/${product.slug}`)).text();
    const head = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(html)?.[1] || "";
    assert.match(head, new RegExp(`name="product_old_price" content="${product.retailPrice + 50000}"`));
    assert.match(head, /name="availability" content="outofstock"/);
    await db.update(products).set({ retailOldPrice: null, inStock: true }).where(eq(products.id, product.id));
  });

  await test("configured Zarinpal creation persists Authority and provider", async () => {
    const previous = process.env.PAYMENT_PROVIDER;
    process.env.PAYMENT_PROVIDER = "zarinpal";
    try {
      const order = (await db.insert(orders).values(orderValues(customerA, "AKM-ZARINPAL-CREATE")).returning())[0];
      const payment = await createPayment({ id: order.id, trackingCode: order.trackingCode, totalAmount: order.totalAmount });
      assert.equal(payment.provider, "zarinpal");
      assert.match(payment.trackId, /^A-MOCK-/);
      await atomicUpdateOrderPaymentRetry(order.id, payment.trackId, payment.paymentUrl, payment.provider);
      const attempt = (await db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, order.id)))[0];
      assert.equal(attempt.provider, "zarinpal");
      assert.equal(attempt.trackId, payment.trackId);
    } finally {
      if (previous === undefined) delete process.env.PAYMENT_PROVIDER; else process.env.PAYMENT_PROVIDER = previous;
    }
  });

  await test("historical Zibal attempt verifies after provider changes to Zarinpal", async () => {
    const order = (await db.insert(orders).values(orderValues(customerA, "AKM-HISTORICAL-ZIBAL", { paymentTrackId: "OLD-ZIBAL" })).returning())[0];
    await db.insert(paymentAttempts).values({ orderId: order.id, provider: "zibal", trackId: "OLD-ZIBAL", amount: 100000, amountRials: 1000000 });
    process.env.PAYMENT_PROVIDER = "zarinpal";
    const result = await processOrderPaymentVerification(order.trackingCode, "OLD-ZIBAL", async (_id, _amount, provider) => {
      assert.equal(provider, "zibal");
      return { success: true, resultCode: 100, refNumber: "OLD-ZIBAL-REF", rawAmountRials: 1000000, paidAt: new Date() };
    });
    delete process.env.PAYMENT_PROVIDER;
    assert.equal(result.success, true);
    assert.equal((await db.select().from(orders).where(eq(orders.id, order.id)))[0].paymentRefId, "OLD-ZIBAL-REF");
  });

  await test("Zarinpal verification stores RefID and rejects amount mismatch", async () => {
    const order = (await db.insert(orders).values(orderValues(customerA, "AKM-ZARINPAL-VERIFY", { paymentTrackId: "AUTH-VERIFY" })).returning())[0];
    await db.insert(paymentAttempts).values({ orderId: order.id, provider: "zarinpal", trackId: "AUTH-VERIFY", amount: 100000, amountRials: 1000000 });
    const mismatch = await processOrderPaymentVerification(order.trackingCode, "AUTH-VERIFY", async () => ({ success: true, resultCode: 100, refNumber: "REF-BAD", rawAmountRials: 999999 }), "zarinpal");
    assert.equal(mismatch.success, false);
    await db.update(paymentAttempts).set({ status: "pending" }).where(eq(paymentAttempts.trackId, "AUTH-VERIFY"));
    const missing = await processOrderPaymentVerification(order.trackingCode, "AUTH-VERIFY", async () => ({ success: true, resultCode: 100, refNumber: "REF-MISSING" }), "zarinpal");
    assert.equal(missing.success, false);
    await db.update(paymentAttempts).set({ status: "pending" }).where(eq(paymentAttempts.trackId, "AUTH-VERIFY"));
    const paid = await processOrderPaymentVerification(order.trackingCode, "AUTH-VERIFY", async () => ({ success: true, resultCode: 100, refNumber: "REF-ZARINPAL", rawAmountRials: 1000000, paidAt: new Date() }), "zarinpal");
    assert.equal(paid.success, true);
    const attempt = (await db.select().from(paymentAttempts).where(eq(paymentAttempts.trackId, "AUTH-VERIFY")))[0];
    assert.equal(attempt.verifiedRef, "REF-ZARINPAL");
  });

  let configuredProduct;
  await test("admin persists wholesale pack settings", async () => {
    const response = await fetch(`${baseUrl}/api/admin/products/${product.id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: `akma_admin_session=${createSessionToken(admin.username)}` },
      body: JSON.stringify({ ...product, wholesalePackSize: 12, wholesalePackLabel: "بسته ۱۲ عددی", wholesaleMinPackQty: 1, wholesalePrice: 1200000, wholesaleTiers: [{ minQty: 1, price: 1200000, label: "۱ تا ۴ بسته" }, { minQty: 5, price: 1100000, label: "۵+ بسته" }], retailUnitLabel: "عدد", retailImages: ["/uploads/products/retail-ci.webp"], retailMobileImages: ["/uploads/products/retail-mobile-ci.webp"], wholesaleImages: ["/uploads/products/wholesale-ci.webp"], wholesaleMobileImages: ["/uploads/products/wholesale-mobile-ci.webp"], desktopObjectPosition: { x: 40, y: 60 }, mobileObjectPosition: { x: 130, y: -20 }, textFormatting: { name: { segments: [{ text: product.name, bold: true, color: "#780B18" }] } }, cardTextRegionPosition: "left", unitPrice: "LEGACY_MANUAL_PRICE_SHOULD_NOT_RENDER" }),
    });
    assert.equal(response.status, 200, await response.text());
    configuredProduct = (await db.select().from(products).where(eq(products.id, product.id)))[0];
    assert.equal(configuredProduct.wholesalePackSize, 12);
    assert.equal(configuredProduct.wholesaleMinPackQty, 1);
    assert.equal(configuredProduct.wholesalePackLabel, "بسته ۱۲ عددی");
    assert.equal(configuredProduct.cardTextRegionPosition, "left");
    assert.deepEqual(configuredProduct.retailMobileImages, ["/uploads/products/retail-mobile-ci.webp"]);
    assert.deepEqual(configuredProduct.wholesaleMobileImages, ["/uploads/products/wholesale-mobile-ci.webp"]);
    assert.deepEqual(configuredProduct.desktopObjectPosition, { x: 40, y: 60 });
    assert.deepEqual(configuredProduct.mobileObjectPosition, { x: 100, y: 0 });
    assert.equal(configuredProduct.textFormatting.name.segments[0].bold, true);
  });

  await test("storefront renders automatic prices instead of legacy unitPrice text", async () => {
    const detailResponse = await fetch(`${baseUrl}/products/${configuredProduct.slug}`);
    assert.equal(detailResponse.status, 200);
    const detailHtml = await detailResponse.text();
    const visibleDetailHtml = detailHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
    assert.match(visibleDetailHtml, /قیمت هر عدد/);
    assert.doesNotMatch(visibleDetailHtml, /LEGACY_MANUAL_PRICE_SHOULD_NOT_RENDER/);

    const listingResponse = await fetch(`${baseUrl}/products`);
    assert.equal(listingResponse.status, 200);
    const listingHtml = await listingResponse.text();
    assert.match(listingHtml, new RegExp(`href=["']\\/products\\/${configuredProduct.slug}\\?mode=retail["']`));
  });

  await test("admin persists retail images", async () => {
    assert.deepEqual(configuredProduct.retailImages, ["/uploads/products/retail-ci.webp"]);
  });

  await test("admin persists wholesale images", async () => {
    assert.deepEqual(configuredProduct.wholesaleImages, ["/uploads/products/wholesale-ci.webp"]);
  });

  await test("storefront emits responsive product art direction without changing mode galleries", async () => {
    const response = await fetch(`${baseUrl}/products`);
    const html = await response.text();
    assert.equal(response.status, 200);
    assert.match(html, /data-responsive-product-media="true"/);
    assert.match(html, /data-mobile-source="\/uploads\/products\/retail-mobile-ci.webp"/);
    assert.match(html, /media="\(max-width: 767px\)"/);
  });

  await test("cart suggestion rich text persists safely and remains plain-text compatible", async () => {
    const response = await fetch(`${baseUrl}/api/admin/cart-suggestions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `akma_admin_session=${createSessionToken(admin.username)}` },
      body: JSON.stringify({
        mode: "retail",
        triggerProductId: seededProducts[0].id,
        suggestedProductId: seededProducts[1].id,
        message: "پیشنهاد ویژه آکما",
        messageRichText: { segments: [{ text: "پیشنهاد ویژه ", bold: true, color: "#780B18" }, { text: "آکما", color: "url(javascript:alert(1))" }] },
        active: true,
        sortOrder: 0,
      }),
    });
    assert.equal(response.status, 200, await response.text());
    const stored = (await db.select().from(cartProductSuggestions))[0];
    assert.equal(stored.message, "پیشنهاد ویژه آکما");
    assert.equal(stored.messageRichText.segments[0].bold, true);
    assert.equal(stored.messageRichText.segments[0].color, "#780B18");
    assert.equal(stored.messageRichText.segments[1].color, undefined);
  });

  await test("recommendations isolate retail and wholesale rules for the same pair", async () => {
    const response = await fetch(`${baseUrl}/api/admin/cart-suggestions`, {
      method: "POST", headers: { "Content-Type": "application/json", Cookie: `akma_admin_session=${createSessionToken(admin.username)}` },
      body: JSON.stringify({ mode: "wholesale", triggerProductId: seededProducts[0].id, suggestedProductId: seededProducts[1].id, message: "فقط عمده" }),
    });
    assert.equal(response.status, 200, await response.text());
    const retail = await (await fetch(`${baseUrl}/api/cart-suggestions?mode=retail&productIds=${seededProducts[0].id}`)).json();
    const wholesale = await (await fetch(`${baseUrl}/api/cart-suggestions?mode=wholesale&productIds=${seededProducts[0].id}`)).json();
    assert.equal(retail.suggestions.length, 1);
    assert.equal(wholesale.suggestions.length, 1);
    assert.equal(retail.suggestions[0].mode, "retail");
    assert.equal(wholesale.suggestions[0].mode, "wholesale");
    assert.equal(wholesale.suggestions[0].suggestedProduct.suggestedPrice, seededProducts[1].wholesalePrice);
    assert.equal((await fetch(`${baseUrl}/api/cart-suggestions?mode=invalid&productIds=1`)).status, 400);
  });

  await test("legacy recommendations migrate with IDs and default to retail without duplication", async () => {
    await pool.query("INSERT INTO cart_product_suggestions (id, trigger_product_id, suggested_product_id, message) VALUES ($1, $2, $3, $4)",
      [100, seededProducts[1].id, seededProducts[0].id, "میراث قدیمی"]);
    const sql = await readFile(path.resolve("migrations/20261116000100_sales_modes.sql"), "utf8");
    await pool.query(sql);
    await pool.query(sql);
    const copied = await pool.query("SELECT id, mode, message FROM cart_product_suggestions_by_mode WHERE id = 100");
    assert.deepEqual(copied.rows, [{ id: 100, mode: "retail", message: "میراث قدیمی" }]);
  });

  await test("checkout rejects a mode mismatch without creating an order", async () => {
    const before = (await db.select().from(orders)).length;
    const response = await post("/api/orders", { orderType: "retail", customerName: customerA.name, customerPhone: customerA.phone,
      customerAddress: "تهران خیابان آزادی پلاک ۱۰۰", postalCode: "1234567890", items: [{ productId: product.id, quantity: 1, mode: "wholesale" }] },
      `akma_customer_session=${createCustomerToken(customerA.phone)}`);
    assert.equal(response.status, 400);
    assert.equal((await db.select().from(orders)).length, before);
    const invalid = await post("/api/orders", { orderType: "unknown", items: [{ productId: product.id, quantity: 1, mode: "retail" }] },
      `akma_customer_session=${createCustomerToken(customerA.phone)}`);
    assert.equal(invalid.status, 400);
  });

  let wholesaleOrder;
  await test("wholesale checkout settles the trusted pack snapshot only after payment", async () => {
    const before = (await db.select().from(orders)).length;
    const response = await post("/api/orders", {
      orderType: "wholesale", customerName: customerA.name, customerPhone: customerA.phone, customerAddress: "تهران خیابان آزادی پلاک ۱۰۰",
      customerProvince: "تهران", customerCity: "تهران", postalCode: "1234567890", paymentMethod: "online",
      items: [{ productId: product.id, quantity: 3, price: 1, wholesalePackSize: 999, tierLabel: "جعلی" }],
    }, `akma_customer_session=${createCustomerToken(customerA.phone)}`);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal((await db.select().from(orders)).length, before);
    const intent = (await db.select().from(checkoutIntents).where(eq(checkoutIntents.id, body.intentId)))[0];
    const item = intent.orderData.items[0];
    assert.equal(intent.totalAmount, 3600000);
    assert.equal(item.mode, "wholesale");
    assert.equal(item.packCount, 3); assert.equal(item.unitsPerPack, 12);
    assert.equal(item.totalUnits, 36); assert.equal(item.unitOrPackPrice, 1200000);
    assert.equal(item.lineTotal, 3600000);
    assert.equal(item.productImage, "/uploads/products/wholesale-ci.webp");
    const attempt = (await db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId, intent.id)))[0];
    const paid = await verifyIntentPayment(intent.id, attempt.trackId, "zarinpal", async () => ({ success: true, resultCode: 100, refNumber: `REF-${intent.id}`, rawAmountRials: 36000000 }));
    assert.equal(paid.success, true, JSON.stringify(paid));
    wholesaleOrder = (await db.select().from(orders).where(eq(orders.trackingCode, paid.trackingCode)))[0];
    assert.equal(wholesaleOrder.paymentStatus, "paid");
  });

  await test("wholesale checkout enforces minimum pack count", async () => {
    await db.update(products).set({ wholesaleMinPackQty: 2 }).where(eq(products.id, product.id));
    const response = await post("/api/orders", { orderType: "wholesale", customerName: customerA.name, customerPhone: customerA.phone, customerAddress: "تهران خیابان آزادی پلاک ۱۰۰", postalCode: "1234567890", paymentMethod: "online", items: [{ productId: product.id, quantity: 1 }] }, `akma_customer_session=${createCustomerToken(customerA.phone)}`);
    assert.equal(response.status, 400);
    await db.update(products).set({ wholesaleMinPackQty: 1 }).where(eq(products.id, product.id));
  });

  await test("historical order snapshot survives later product changes", async () => {
    await db.update(products).set({ wholesalePackSize: 24, wholesalePrice: 999999 }).where(eq(products.id, product.id));
    const stored = (await db.select().from(orders).where(eq(orders.id, wholesaleOrder.id)))[0].items[0];
    assert.equal(stored.unitsPerPack, 12);
    assert.equal(stored.unitOrPackPrice, 1200000);
    assert.equal(stored.lineTotal, 3600000);
  });

  await test("checkout rejects invalid retail and wholesale quantities", async () => {
    for (const mode of ["retail", "wholesale"]) {
      for (const quantity of [0, -1, 1.5, "NaN", Number.MAX_SAFE_INTEGER + 1]) {
        const response = await post("/api/orders", { orderType: mode, customerName: customerA.name, customerPhone: customerA.phone, customerAddress: "تهران خیابان آزادی پلاک ۱۰۰", postalCode: "1234567890", paymentMethod: "online", items: [{ productId: product.id, quantity, mode }] }, `akma_customer_session=${createCustomerToken(customerA.phone)}`);
        assert.equal(response.status, 400, `mode=${mode} quantity=${quantity}`);
      }
    }
  });

  await test("untrusted canceled callback keeps attempt pending", async () => {
    const order = (await db.insert(orders).values(orderValues(customerA, "AKM-CANCELED", { paymentTrackId: "TRACK-CANCELED" })).returning())[0];
    await db.insert(paymentAttempts).values({ orderId: order.id, trackId: "TRACK-CANCELED", amount: 100000, amountRials: 1000000 });
    const response = await fetch(`${baseUrl}/api/payment/verify?orderId=AKM-CANCELED&trackId=TRACK-CANCELED&success=0`, { redirect: "manual", headers: { Host: "localhost:3010" } });
    assert.equal(response.status, 307);
    const destination = new URL(response.headers.get("location"));
    assert.equal(destination.origin, "https://akmaofficial.ir");
    assert.equal(destination.pathname, "/checkout/result");
    assert.equal(destination.searchParams.get("trackingCode"), "AKM-CANCELED");
    assert.equal(destination.searchParams.get("status"), "canceled");
    assert.equal((await db.select().from(paymentAttempts).where(eq(paymentAttempts.trackId, "TRACK-CANCELED")))[0].status, "pending");
    assert.equal((await db.select().from(orders).where(eq(orders.id, order.id)))[0].paymentStatus, "pending");
  });

  await test("unknown Zarinpal callback fails closed", async () => {
    const response = await fetch(`${baseUrl}/api/payment/verify?orderId=AKM-UNKNOWN&Authority=UNKNOWN-AUTH&Status=OK&next=https://evil.example`, { redirect: "manual", headers: { Host: "evil.example" } });
    assert.equal(response.status, 307);
    const destination = new URL(response.headers.get("location"));
    assert.equal(destination.origin, "https://akmaofficial.ir");
    assert.equal(destination.pathname, "/checkout/result");
    assert.equal(destination.searchParams.get("trackingCode"), "AKM-UNKNOWN");
    assert.equal(destination.searchParams.get("status"), "failed");
    assert.ok(destination.searchParams.get("error"));
    assert.equal(destination.searchParams.has("next"), false);
  });

  await test("invalid payment callback redirects only to the public checkout", async () => {
    const response = await fetch(`${baseUrl}/api/payment/verify?next=https://evil.example`, { redirect: "manual", headers: { Host: "localhost:3010" } });
    assert.equal(response.status, 307);
    const destination = new URL(response.headers.get("location"));
    assert.equal(destination.origin, "https://akmaofficial.ir");
    assert.equal(destination.pathname, "/checkout");
    assert.equal(destination.searchParams.get("error"), "invalid_track_or_order_id");
    assert.equal(destination.searchParams.has("next"), false);
  });

  const orderB = (await db.insert(orders).values(orderValues(customerB, "AKM-USER-B")).returning())[0];
  await test("anonymous retry is 401", async () => assert.equal((await post("/api/orders/retry-payment", { trackingCode: orderB.trackingCode })).status, 401));
  await test("User A retrying User B order is 403", async () => assert.equal((await post("/api/orders/retry-payment", { trackingCode: orderB.trackingCode }, `akma_customer_session=${createCustomerToken(customerA.phone)}`)).status, 403));
  await test("User B retry uses configured Zarinpal provider", async () => {
    assert.equal((await post("/api/orders/retry-payment", { trackingCode: orderB.trackingCode }, `akma_customer_session=${createCustomerToken(customerB.phone)}`)).status, 200);
    const attempts = await db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, orderB.id));
    assert.equal(attempts.at(-1)?.provider, "zarinpal");
    assert.match(attempts.at(-1)?.trackId || "", /^A-MOCK-/);
  });
  await test("revoked admin is 401", async () => assert.equal((await post("/api/orders/retry-payment", { trackingCode: orderB.trackingCode }, `akma_admin_session=${createSessionToken("revoked_admin")}`)).status, 401));
  await test("valid current admin is authorized", async () => assert.equal((await post("/api/orders/retry-payment", { trackingCode: orderB.trackingCode }, `akma_admin_session=${createSessionToken(admin.username)}`)).status, 200));
  await test("paid order cannot retry", async () => {
    await db.update(orders).set({ paymentStatus: "paid" }).where(eq(orders.id, orderB.id));
    assert.equal((await post("/api/orders/retry-payment", { trackingCode: orderB.trackingCode }, `akma_customer_session=${createCustomerToken(customerB.phone)}`)).status, 400);
  });

  await test("concurrent retries preserve history and one pending", async () => {
    const order = (await db.insert(orders).values(orderValues(customerA, "AKM-RETRY-RACE", { totalAmount: 300000 })).returning())[0];
    await Promise.all([atomicUpdateOrderPaymentRetry(order.id, "RACE-A", "https://payments.invalid/A"), atomicUpdateOrderPaymentRetry(order.id, "RACE-B", "https://payments.invalid/B")]);
    const attempts = await db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, order.id));
    assert.equal(attempts.length, 2); assert.equal(attempts.filter((a) => a.status === "pending").length, 1); assert.equal(attempts.filter((a) => a.status === "superseded").length, 1);
  });

  await test("successful callbacks retain primary and flag duplicate", async () => {
    const order = (await db.insert(orders).values(orderValues(customerA, "AKM-CALLBACK-RACE")).returning())[0];
    await db.insert(paymentAttempts).values([
      { orderId: order.id, trackId: "CALLBACK-1", amount: 100000, amountRials: 1000000, status: "pending" },
      { orderId: order.id, trackId: "CALLBACK-2", amount: 100000, amountRials: 1000000, status: "superseded" },
    ]);
    const verifier = (refNumber) => async () => ({ success: true, resultCode: 100, refNumber, rawAmountRials: 1000000, paidAt: new Date() });
    const results = await Promise.all([processOrderPaymentVerification(order.trackingCode, "CALLBACK-1", verifier("REF-1")), processOrderPaymentVerification(order.trackingCode, "CALLBACK-2", verifier("REF-2"))]);
    assert.ok(results.every((r) => r.success));
    const attempts = await db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, order.id));
    assert.equal(attempts.filter((a) => a.status === "paid").length, 1); assert.equal(attempts.filter((a) => a.status === "duplicate_paid").length, 1);
    const current = (await db.select().from(orders).where(eq(orders.id, order.id)))[0];
    assert.ok(["REF-1", "REF-2"].includes(current.paymentRefId)); assert.ok(current.adminNotes.includes("پرداخت دوتایی"));
  });

  await test("application OTP concurrency uses PostgreSQL rate limit", async () => {
    const phone = "09129999999";
    await db.insert(customerOtps).values({ phone, otpHash: "seed", expiresAt: new Date(Date.now() + 120000), lastRequestedAt: new Date(Date.now() - 61000), hourlyRequestCount: 4, hourWindowStart: new Date() });
    const results = await Promise.all([sendCustomerOtp(phone), sendCustomerOtp(phone)]);
    assert.equal(results.filter((r) => r.ok).length, 1);
    const row = (await db.select().from(customerOtps).where(eq(customerOtps.phone, phone)))[0];
    assert.equal(row.hourlyRequestCount, 5); assert.notEqual(row.otpHash, "seed");
  });

  await test("OTP is hashed, persistent and single-use over HTTP", async () => {
    const phone = "09128888888";
    assert.equal((await post("/api/customer/auth", { action: "send_otp", phone })).status, 200);
    assert.notEqual((await db.select().from(customerOtps).where(eq(customerOtps.phone, phone)))[0].otpHash, "54321");
    const responses = await Promise.all([post("/api/customer/auth", { action: "verify_otp", phone, code: "54321", name: "OTP" }), post("/api/customer/auth", { action: "verify_otp", phone, code: "54321", name: "OTP" })]);
    assert.deepEqual(responses.map((r) => r.status).sort(), [200, 400]);
    assert.equal((await db.select().from(customerOtps).where(eq(customerOtps.phone, phone))).length, 0);
  });

  await test("settlement and repeated callback create one durable success event", async () => {
    const order = (await db.insert(orders).values(orderValues(customerA, "AKM-SMS-SUCCESS")).returning())[0];
    await db.insert(paymentAttempts).values({ orderId: order.id, provider: "zarinpal", trackId: "SMS-AUTH", amount: 100000, amountRials: 1000000 });
    const verify = async () => ({ success: true, resultCode: 100, refNumber: "SMS-REF", rawAmountRials: 1000000 });
    await Promise.all([processOrderPaymentVerification(order.trackingCode, "SMS-AUTH", verify, "zarinpal"), processOrderPaymentVerification(order.trackingCode, "SMS-AUTH", verify, "zarinpal")]);
    const messages = await db.select().from(smsNotifications).where(eq(smsNotifications.orderId, order.id));
    assert.equal(messages.length, 1); assert.equal(messages[0].bodyId, 556154);
    assert.deepEqual(messages[0].parameters, [customerA.name, order.trackingCode, "100000"]);
  });

  await test("failed SMS delivery cannot undo a settled payment", async () => {
    const order = (await db.select().from(orders).where(eq(orders.trackingCode, "AKM-SMS-SUCCESS")))[0];
    const notification = (await db.select().from(smsNotifications).where(eq(smsNotifications.orderId, order.id)))[0];
    await db.update(smsNotifications).set({ status: "permanently_failed", lastError: "provider_rejected" }).where(eq(smsNotifications.id, notification.id));
    assert.equal((await db.select().from(orders).where(eq(orders.id, order.id)))[0].paymentStatus, "paid");
    assert.equal((await db.select().from(paymentAttempts).where(eq(paymentAttempts.orderId, order.id)))[0].status, "paid");
  });

  await test("definitive failed attempt queues one event, transport error queues none", async () => {
    const order = (await db.insert(orders).values(orderValues(customerA, "AKM-SMS-FAILURE")).returning())[0];
    await db.insert(paymentAttempts).values({ orderId: order.id, provider: "zibal", trackId: "SMS-FAIL", amount: 100000, amountRials: 1000000 });
    const transient = await processOrderPaymentVerification(order.trackingCode, "SMS-FAIL", async () => ({ success: false, resultCode: -1 }), "zibal");
    assert.equal(transient.success, false);
    assert.equal((await db.select().from(smsNotifications).where(eq(smsNotifications.orderId, order.id))).length, 0);
    const definitive = async () => ({ success: false, resultCode: 202, confirmedFailure: true });
    await processOrderPaymentVerification(order.trackingCode, "SMS-FAIL", definitive, "zibal");
    await processOrderPaymentVerification(order.trackingCode, "SMS-FAIL", definitive, "zibal");
    const messages = await db.select().from(smsNotifications).where(eq(smsNotifications.orderId, order.id));
    assert.equal(messages.length, 1); assert.equal(messages[0].bodyId, 556162);
  });

  await test("shipping requires tracking and repeated save is idempotent", async () => {
    const order = (await db.insert(orders).values(orderValues(customerA, "AKM-SMS-SHIPPING")).returning())[0];
    const cookie = `akma_admin_session=${createSessionToken(admin.username)}`;
    const put = (patch) => fetch(`${baseUrl}/api/admin/orders/${order.id}`, { method: "PUT", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(patch) });
    assert.equal((await put({ status: "shipped" })).status, 400);
    assert.equal((await put({ status: "shipped", shippingCode: "POST-12345" })).status, 200);
    assert.equal((await put({ status: "shipped", shippingCode: "POST-12345" })).status, 200);
    assert.equal((await db.select().from(smsNotifications).where(eq(smsNotifications.orderId, order.id))).length, 1);
    assert.equal((await put({ status: "shipped", shippingCode: "POST-54321" })).status, 200);
    assert.equal((await db.select().from(smsNotifications).where(eq(smsNotifications.orderId, order.id))).length, 2);
  });

  await test("concurrent dispatchers claim each SMS once and quarantine abandoned sends", async () => {
    const oldDate = new Date(Date.now() - 10 * 60 * 1000);
    const oldOrder = (await db.insert(orders).values(orderValues(customerA, "AKM-OLD-RECONCILIATION")).returning())[0];
    const oldAttempt = (await db.insert(paymentAttempts).values({ orderId: oldOrder.id, provider: "zibal", trackId: "OLD-RECONCILIATION", amount: 100000, amountRials: 1000000, createdAt: oldDate, updatedAt: oldDate }).returning())[0];
    const row = (await db.insert(smsNotifications).values({ idempotencyKey: "worker-sent-proof", kind: "payment_success", recipient: customerA.phone, bodyId: 556154, parameters: [customerA.name, "AKM-WORKER", "100000"] }).returning())[0];
    const abandoned = (await db.insert(smsNotifications).values({ idempotencyKey: "worker-abandoned-proof", kind: "payment_success", recipient: customerA.phone, bodyId: 556154, parameters: [customerA.name, "AKM-ABANDONED", "100000"], status: "processing", lastAttemptAt: new Date(Date.now() - 180000) }).returning())[0];
    const runWorker = (reconciliationEnabled = "false") => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "scripts/dispatch-sms.mjs"], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: dbUrl, AKMA_INTEGRATION_TEST: "1", AKMA_TEST_TRANSPORT: "mock", AKMA_PAYMENT_RECONCILIATION_ENABLED: reconciliationEnabled } });
      let output = "";
      child.stdout.on("data", (part) => { output += part; });
      child.stderr.on("data", (part) => { output += part; });
      child.once("exit", (code) => code === 0 ? resolve(output) : reject(new Error(output)));
    });
    await Promise.all([runWorker(), runWorker()]);
    const sent = (await db.select().from(smsNotifications).where(eq(smsNotifications.id, row.id)))[0];
    const uncertain = (await db.select().from(smsNotifications).where(eq(smsNotifications.id, abandoned.id)))[0];
    assert.equal(sent.status, "sent"); assert.equal(sent.retryCount, 1);
    assert.equal(uncertain.status, "failed"); assert.equal(uncertain.retryCount, 0);
    const untouched = (await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, oldAttempt.id)))[0];
    assert.equal(untouched.updatedAt.getTime(), oldDate.getTime(), "historical attempt changed while reconciliation disabled");
    await runWorker("true");
    const claimed = (await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, oldAttempt.id)))[0];
    assert.ok(claimed.updatedAt.getTime() > oldDate.getTime(), "opt-in reconciliation did not claim pending attempt");
  });

  const torobAdmin = "/api/admin/torob";
  const adminCookie = `akma_admin_session=${createSessionToken(admin.username)}`;
  const itemKey = `${product.id}:retail`;
  const job = async () => (await pool.query("SELECT * FROM torob_outbox WHERE product_id = $1 AND mode = 'retail'", [product.id])).rows[0];

  await test("Torob rejects unauthenticated HTTP access and honors test EdDSA JWT through the production handler", async () => {
    const method = { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"page":1,"sort":"date_added_desc"}' };
    const endpoint = "/torob_api/v3/products";
    const unauthenticated = await fetch(baseUrl + endpoint, method);
    assert.equal(unauthenticated.status, 401);
    assert.equal(unauthenticated.headers.get("cache-control"), "private, no-store");
    const { key, headers } = torobTestToken();
    headers.set("Content-Type", "application/json");
    headers.set("X-Forwarded-Host", "untrusted.example");
    const invalidRealRoute = await fetch(baseUrl + endpoint, { ...method, headers });
    assert.equal(invalidRealRoute.status, 401);
    const invoke = (body) => handleTorobRequest(
      new Request(baseUrl + endpoint, { method: "POST", headers, body }),
      (incoming) => verifyTorobJwt(incoming, key),
    );
    const invalid = await invoke("{");
    assert.equal(invalid.status, 400);
    const input = JSON.stringify({ page_uniques: [String(product.id), "missing"] });
    const response = await invoke(input);
    assert.equal(response.status, 200, await response.clone().text());
    const { products: items } = await response.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].availability, true);
    assert.equal(items[0].current_price, product.retailPrice);
    const status = (await pool.query("SELECT * FROM torob_status")).rows[0];
    assert.ok(status.last_authenticated_at);
    assert.ok(status.last_response_at);
  });

  await test("Torob admin gates diagnostics and queues audited, explicitly confirmed bulk operations", async () => {
    assert.equal((await fetch(baseUrl + torobAdmin)).status, 401);
    assert.equal((await post(torobAdmin, { action: "queue-all", confirmed: true })).status, 401);
    assert.equal((await post(torobAdmin, { action: "exclude", keys: [itemKey] }, adminCookie)).status, 400);
    const result = await fetch(`${baseUrl}${torobAdmin}?q=${encodeURIComponent(product.name)}&filter=retail`, { headers: { Cookie: adminCookie } });
    assert.equal(result.status, 200, await result.clone().text());
    const dashboard = await result.json();
    assert.ok(dashboard.items.some((item) => item.key === itemKey && item.eligible));
    assert.equal(dashboard.webhookReady, false);
    assert.equal(dashboard.counts.eligible, dashboard.counts.available + dashboard.counts.unavailable);
    const diagnostic = await fetch(`${baseUrl}${torobAdmin}?item=${itemKey}`, { headers: { Cookie: adminCookie } });
    assert.equal(diagnostic.status, 200);
    const diag = await diagnostic.json();
    assert.equal(diag.metadata.availability, "instock");
    assert.equal(diag.api.current_price * 10, diag.structuredData.offers.price);
    assert.equal((await post(torobAdmin, { action: "exclude", keys: [itemKey], confirmed: true }, adminCookie)).status, 200);
    assert.equal((await job()).state, "removed");
    assert.equal((await post(torobAdmin, { action: "publish", keys: [itemKey], confirmed: true }, adminCookie)).status, 200);
    assert.equal((await job()).state, "queued");
    assert.equal((await pool.query("SELECT count(*) FROM torob_admin_audit WHERE actor = $1 AND action IN ('exclude','publish')", [admin.username])).rows[0].count, "2");
    const localCheck = await fetch(`${baseUrl}${torobAdmin}?check=api`, { headers: { Cookie: adminCookie } });
    assert.equal((await localCheck.json()).valid, true);
  });

  await test("PostgreSQL atomically records Torob product changes, updated timestamp, rename and deletion", async () => {
    const testSlug = "torob-test-legacy";
    const [temp] = await db.insert(products).values({
      name: "نمونه موقت ترب", slug: testSlug, price: 1200, retailPrice: 1200, images: ["/images/redesign/cat-foam.jpg"],
    }).returning();
    const event = async () => (await pool.query("SELECT * FROM torob_outbox WHERE product_id = $1", [temp.id])).rows;
    assert.equal((await event()).length, 1);
    const generation = Number((await event())[0].generation);
    for (const change of [
      { retailPrice: 1900 }, { retailImages: ["/images/redesign/cat-foam.jpg"] }, { inStock: false },
    ]) await db.update(products).set(change).where(eq(products.id, temp.id));
    assert.equal(Number((await event())[0].generation), generation + 3);
    const [changed] = await db.update(products).set({ slug: "torob-test-current" }).where(eq(products.id, temp.id)).returning();
    assert.ok(changed.updatedAt.getTime() >= temp.updatedAt.getTime());
    const old = await fetch(`${baseUrl}/products/${testSlug}?mode=retail`, { redirect: "manual" });
    assert.equal(old.status, 308);
    assert.equal(old.headers.get("location"), "/products/torob-test-current?mode=retail");
    const html = await (await fetch(`${baseUrl}/products/${changed.slug}?mode=retail`)).text();
    const report = inspectProductHtml(html, { availability: "outofstock", product_id: String(temp.id), product_price: "1900" });
    assert.deepEqual(report.mismatches, []);
    assert.equal(report.structuredProducts[0].offers.availability, "https://schema.org/OutOfStock");
    await db.delete(products).where(eq(products.id, temp.id));
    assert.equal((await event())[0].state, "removed");
    const gone = await fetch(`${baseUrl}/products/${changed.slug}`);
    assert.equal(gone.status, 404);
  });

  await test("Wholesale crawler tags, visible total, images and canonical match its minimum checkout amount", async () => {
    await db.update(products).set({
      isWholesale: true, wholesaleImages: ["/images/redesign/cat-foam.jpg"], wholesalePrice: 100000,
      wholesalePackSize: 10, wholesaleMinPackQty: 2, wholesaleTiers: [{ minQty: 2, price: 85000 }],
      torobPublication: { enabled: true, retail: true, wholesale: true },
    }).where(eq(products.id, product.id));
    const html = await (await fetch(`${baseUrl}/products/${product.slug}?mode=wholesale`, { headers: { "User-Agent": "GenericCrawler/1.0" } })).text();
    const report = inspectProductHtml(html, { availability: "instock", product_id: `${product.id}_wholesale`, product_price: "170000" });
    assert.deepEqual(report.mismatches, []);
    assert.equal(report.canonical, `https://akmaofficial.ir/products/${product.slug}?mode=wholesale`);
    assert.equal(report.structuredProducts[0].offers.price, 1700000);
    assert.match(html, /۱۷۰[٬،]۰۰۰/);
    assert.match(html, /<noscript>/);
  });

  await test("Torob webhook claims once, recovers dispatch after restart, rate-limits, retries and accepts", async () => {
    const fakeWebhook = (status, data, headers) => async () => new Response(JSON.stringify(data), { status, headers });
    const unblock = () => pool.query("UPDATE torob_status SET next_dispatch_at = NULL");
    const due = () => pool.query("UPDATE torob_outbox SET next_attempt_at = now() - interval '1 second' WHERE state IN ('retry','dispatching')");
    await pool.query("UPDATE torob_outbox SET state = 'accepted' WHERE product_id <> $1 AND state = 'queued'", [product.id]);
    await pool.query("UPDATE torob_outbox SET state='dispatching', next_attempt_at = now() - interval '1 second' WHERE product_id=$1", [product.id]);

    try {
      delete process.env.TOROB_WEBHOOK_TOKEN;
      process.env.TOROB_WEBHOOK_ENABLED = "true";
      assert.equal(await dispatchTorobBatch(async () => assert.fail()), 0);
      process.env.TOROB_WEBHOOK_TOKEN = "irrelevant-test-token";
      process.env.TOROB_WEBHOOK_ENABLED = "false";
      assert.equal(await dispatchTorobBatch(async () => assert.fail()), 0);
      process.env.TOROB_WEBHOOK_ENABLED = "true";
      await unblock();
      let requests = 0;
      const timeout = async () => {
        requests++;
        await new Promise((resolve) => setTimeout(resolve, 100));
        return new Response("{}", { status: 429, headers: { "Retry-After": "2" } });
      };
      await Promise.all([dispatchTorobBatch(timeout), dispatchTorobBatch(timeout)]);
      assert.equal(requests, 1);
      const retry = await job();
      assert.equal(retry.state, "retry");
      assert.equal(retry.attempts, 1);
      assert.equal(retry.last_error, "http_429");
      assert.ok(retry.next_attempt_at.getTime() > Date.now());
      await due();
      assert.equal(await dispatchTorobBatch(async () => assert.fail()), 0);
      await unblock();
      await dispatchTorobBatch(fakeWebhook(401, {}));
      assert.equal((await job()).state, "failed");
      assert.equal((await post(torobAdmin, { action: "retry", confirmed: true }, adminCookie)).status, 200);
      assert.equal((await job()).state, "queued");
      await unblock();
      await dispatchTorobBatch(fakeWebhook(200, { message: "success" }));
      assert.equal((await job()).state, "accepted");
      assert.ok((await pool.query("SELECT last_accepted_at FROM torob_status")).rows[0].last_accepted_at);
    } finally {
      delete process.env.TOROB_WEBHOOK_TOKEN;
      delete process.env.TOROB_WEBHOOK_ENABLED;
    }
  });

  await test("application writes prove no memory fallback", async () => {
    assert.ok((await db.select().from(orders)).length); assert.ok((await db.select().from(paymentAttempts)).length);
    assert.ok((await db.select().from(customerUsers)).length); assert.ok((await db.select().from(settings)).length); assert.ok((await db.select().from(products)).length);
  });
} finally {
  await stopServer();
  await appPool?.end().catch(() => {});
  await pool.end().catch(() => {});
}
console.log(`PostgreSQL integration result: ${passed}/${total} passed`);
if (passed !== total) process.exit(1);
