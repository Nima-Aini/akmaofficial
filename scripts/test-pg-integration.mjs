import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq } from "drizzle-orm";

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
const { repairPaidSms, startPaidCheckout, requestIntentPayment, verifyIntentPayment } = await import("../src/lib/paid-checkout.ts");
const { createCustomerToken, sendCustomerOtp } = await import("../src/lib/customer-auth.ts");
const { createSessionToken, hashPassword } = await import("../src/lib/auth.ts");
const { getAllProducts, saveSetting } = await import("../src/lib/store.ts");
const { pool: appPool } = await import("../src/db/index.ts");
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
  await pool.query("TRUNCATE TABLE sms_notifications, payment_attempts, orders, customer_users, customer_otps, admin_users, cart_product_suggestions_by_mode, cart_product_suggestions, blog_posts, settings, products RESTART IDENTITY CASCADE");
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
    const sendCheckout = () => post("/api/orders", {
      customerName: customerA.name, customerPhone: customerA.phone, customerAddress: "تهران خیابان آزادی پلاک ۱۰۰",
      customerProvince: "تهران", customerCity: "تهران", postalCode: "1234567890", paymentMethod: "online",
      items: [{ productId: product.id, quantity: 1, price: 1 }],
    }, `akma_customer_session=${createCustomerToken(customerA.phone)}`);
    const responses=await Promise.all([sendCheckout(),sendCheckout()]);
    const response=responses.find(r=>r.status===200);
    const duplicate=responses.find(r=>r.status===409);
    assert.ok(response && duplicate);
    const review=await duplicate.json();
    assert.equal(review.review,true);
    assert.equal(review.paymentLink,undefined);
    const lookup=user=>fetch(baseUrl+"/api/customer/payment-status?intent="+review.intentId,
      user?{headers:{Cookie:"akma_customer_session="+createCustomerToken(user.phone)}}:{});
    assert.equal((await lookup(null)).status,401);
    assert.equal((await lookup(customerB)).status,404);
    assert.deepEqual(await (await lookup(customerA)).json(),{state:"pending"});
        const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(review.intentId,body.intentId);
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
    const code = results[0].trackingCode;
    assert.deepEqual(await (await lookup(customerA)).json(),{state:"paid",trackingCode:code,trackId:attempt.trackId});
    assert.equal((await lookup(customerB)).status,404);
    const url = `${baseUrl}/checkout/result?status=success&trackingCode=${code}&trackId=`;
    const auth = user => ({headers: {Cookie: `akma_customer_session=${createCustomerToken(user.phone)}`}});
    const receipt = async (user, track = attempt.trackId) => {
      const response = await fetch(url + encodeURIComponent(track), user ? auth(user) : {});
      assert.equal(response.status, 200);
      return (await response.text()).includes("سفارش شما با موفقیت ثبت و پرداخت شد");
    };
    assert.ok(await receipt(customerA));
    const [originalEvidence]=await db.select().from(paymentAttempts).where(eq(paymentAttempts.id,attempt.id));
    await db.update(paymentAttempts).set({rawGatewayResponse:{}}).where(eq(paymentAttempts.id,attempt.id));
    try {
      assert.ok(!await receipt(customerA));
      const replay=await verifyIntentPayment(intent.id,attempt.trackId,"zarinpal",()=>{throw new Error("no bank call");});
      assert.ok(replay.needsReconciliation && !replay.success);
    } finally {
      await db.update(paymentAttempts).set({rawGatewayResponse:originalEvidence.rawGatewayResponse}).where(eq(paymentAttempts.id,attempt.id));
    }
    assert.ok(!await receipt(null));
    assert.ok(!await receipt(customerA, "wrong-id"));
    await db.update(orders).set({ customerPhone: customerB.phone }).where(eq(orders.trackingCode, code));
    try {
      assert.ok(!await receipt(customerB));
      for (const user of [customerA, customerB]) {
        const response = await fetch(baseUrl + "/api/customer/orders", auth(user));
        assert.equal(response.status, 200);
        assert.equal((await response.json()).orders.some(row => row.trackingCode === code), user === customerA);
      }
    } finally {
      await db.update(orders).set({ customerPhone: customerA.phone }).where(eq(orders.trackingCode, code));
    }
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

  await test("failed payment allows retry but mismatched Zibal amount stays quarantined", async () => {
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
    const last = attempts.find(row => row.id !== first.id);
    const mismatch = await verifyIntentPayment(checkout.intentId, last.trackId, "zibal", async () => ({ success: true, resultCode: 100, refNumber: `BAD-${checkout.intentId}`, rawAmountRials: 999999 }));
    assert.equal(mismatch.success, false);
    assert.equal(mismatch.needsReconciliation, true);
    const replay = await verifyIntentPayment(checkout.intentId, last.trackId, "zibal", () => { throw new Error("quarantine bypass"); });
    assert.ok(replay.needsReconciliation);
    await assert.rejects(requestIntentPayment(checkout.intentId, customerA.id));
    assert.equal((await db.select().from(orders)).length, beforeOrders);
  });

  await test("verified retry survives an order insert failure and resumes without bank access", async () => {
    const snapshot = { orderType: "retail", customerName: customerA.name, customerPhone: customerA.phone,
      customerAddress: "تهران خیابان آزادی پلاک ۱۰۰", customerProvince: "تهران", customerCity: "تهران",
      postalCode: "1234567890", notes: "", items: [{ productId: product.id, productName: product.name,
        productImage: "/images/redesign/cat-foam.jpg", price: 100000, quantity: 1, mode: "retail" }] };
    const { intentId } = await startPaidCheckout(customerA.id, snapshot, 100000);
    const attempts = () => db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId, intentId));
    const [first] = await attempts();
    await verifyIntentPayment(intentId, first.trackId, first.provider, async () => ({ success: false, confirmedFailure: true, resultCode: 202 }));
    await requestIntentPayment(intentId, customerA.id);
    const retry = (await attempts()).find(row => row.id !== first.id);
    const verify = fn => verifyIntentPayment(intentId, retry.trackId, retry.provider, fn);
    const runWorker = (apply=true) => new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,["--import","tsx","scripts/reconcile-payments.mjs",...(apply?["--apply"]:[])],
        {env:{...process.env,DATABASE_URL:dbUrl,AKMA_TEST_TRANSPORT:"mock",AKMA_INTENT_WORKER:"active",AKMA_PAYMENT_BATCH:"1"}});
      child.stderr.pipe(process.stderr);
      child.on("error",reject);
      child.on("close",code=>code===0?resolve():reject(new Error("worker exit "+code)));
    });
    const check = async()=> (await pool.query("SELECT *,next_check>now() AS delayed FROM payment_rechecks WHERE attempt_id=$1",[retry.id])).rows[0];
    const refNumber = "TEST-RECOVERY";
    await pool.query("ALTER TABLE orders ADD CONSTRAINT test_recovery CHECK (payment_ref_id <> 'TEST-RECOVERY') NOT VALID");
    try {
      const result = await verify(async () => ({ success: true, resultCode: 100, rawAmountRials: 1000000, refNumber }));
      assert.ok(result.needsReconciliation);
      assert.equal((await attempts()).find(row => row.id === retry.id).verifiedRef, refNumber);
      await assert.rejects(requestIntentPayment(intentId, customerA.id));
      await pool.query("UPDATE payment_attempts SET created_at=now()-interval '4 minutes' WHERE id=$1",[retry.id]);
      await runWorker(false);
      assert.equal(await check(),undefined);
      await runWorker();
      assert.equal((await check()).delayed,true);
      assert.equal((await check()).outcome,"review");
      await runWorker();
      assert.equal((await check()).tries,1);
      const issues=await pool.query("SELECT kind,resolved_at FROM payment_incidents WHERE subject='attempt' AND subject_id=$1",[retry.id]);
      assert.deepEqual(issues.rows,[{kind:"missing_order",resolved_at:null}]);
    } finally {
      await pool.query("ALTER TABLE orders DROP CONSTRAINT test_recovery");
    }
    await pool.query("UPDATE payment_rechecks SET next_check=now() WHERE attempt_id=$1",[retry.id]);
    await Promise.all([runWorker(),runWorker()]);
    assert.equal((await check()).tries,2);
    assert.equal((await check()).outcome,"resolved");
    const closed=await pool.query("SELECT resolved_at FROM payment_incidents WHERE subject='attempt' AND subject_id=$1",[retry.id]);
    assert.equal(closed.rowCount,1);
    assert.ok(closed.rows[0].resolved_at);
    const history=await fetch(baseUrl+"/admin/payments/incidents?history=1",{headers:{Cookie:"akma_admin_session="+createSessionToken(admin.username)}});
    assert.equal(history.status,200);
    assert.match(await history.text(),/پرداخت تأیید شده اما سفارش ثبت نشده است/);
    const resume = () => verify(() => { throw new Error("unexpected bank call"); });
    assert.ok((await resume()).success);
    assert.ok((await resume()).success);
    assert.equal((await db.select().from(orders).where(eq(orders.paymentRefId, refNumber))).length, 1);
  });

  await test("valid attempt survives expiry and outbox rollback with one durable repair", async () => {
    const snapshot = { orderType: "retail", customerName: customerA.name, customerPhone: customerA.phone,
      customerAddress: "تهران خیابان آزادی پلاک ۱۰۰", customerProvince: "تهران", customerCity: "تهران",
      postalCode: "1234567890", notes: "", items: [{ productId: product.id, productName: product.name,
        productImage: "/images/redesign/cat-foam.jpg", price: 100000, quantity: 1, mode: "retail" }] };
    const { intentId } = await startPaidCheckout(customerA.id, snapshot, 100000);
    await db.update(paymentAttempts).set({ createdAt: new Date(Date.now() - 60000) }).where(eq(paymentAttempts.checkoutIntentId, intentId));
    await db.update(checkoutIntents).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(checkoutIntents.id, intentId));
    const [attempt] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId, intentId));
    await pool.query("ALTER TABLE sms_notifications ADD CONSTRAINT test_sms_fault CHECK (payment_attempt_id IS DISTINCT FROM " + Number(attempt.id) + ") NOT VALID");
    try {
      const result = await verifyIntentPayment(intentId, attempt.trackId, attempt.provider, async () => ({
      success: true, resultCode: 100, rawAmountRials: 1000000, refNumber: "LATE-TEST"
    }));
      assert.ok(result.success);
    } finally {
      await pool.query("ALTER TABLE sms_notifications DROP CONSTRAINT test_sms_fault");
    }
    const [saved] = await db.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id));
    assert.equal(saved.rawGatewayResponse.smsPending, true);
    assert.equal(saved.verifiedRef, "LATE-TEST");
    assert.ok(saved.orderId);
    await Promise.all([repairPaidSms(attempt.id), repairPaidSms(attempt.id)]);
    const queued = await pool.query("SELECT id FROM sms_notifications WHERE payment_attempt_id=$1", [attempt.id]);
    assert.equal(queued.rowCount, 1);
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
    assert.equal(destination.searchParams.get("status"), "review");
    assert.equal((await db.select().from(paymentAttempts).where(eq(paymentAttempts.trackId, "TRACK-CANCELED")))[0].status, "pending");
    assert.equal((await db.select().from(orders).where(eq(orders.id, order.id)))[0].paymentStatus, "pending");
  });

  await test("forged cancellation and ambiguous callback identifiers cannot authorise a retry",async()=>{
    for(const query of ["status=canceled","status=failed&provider=zibal&trackId=TRACK-CANCELED&trackingCode=AKM-CANCELED"]){
      const page=await fetch(baseUrl+"/checkout/result?"+query,{headers:{Cookie:"akma_customer_session="+createCustomerToken(customerA.phone)}});
      assert.match(await page.text(),/مجدداً پرداخت نکنید/);
    }
    for(const query of ["trackId=one&Authority=two","trackId=one&trackId=two","trackId=one&orderId=other"]){
      const res=await fetch(baseUrl+"/api/payment/verify?orderId=AKM-CANCELED&"+query,{method:"POST",redirect:"manual"});
      assert.equal(res.status,303);
      assert.equal(new URL(res.headers.get("location")).pathname,"/checkout");
      assert.equal(res.headers.get("cache-control"),"no-store");
    }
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

  await test("legacy reference replay on another track cannot confirm a second charge", async()=>{
    const [order]=await db.insert(orders).values(orderValues(customerA,"AKM-REF-REPLAY")).returning();
    const verify=async()=>({success:true,resultCode:100,refNumber:"LEGACY-SHARED",rawAmountRials:1000000,paidAt:new Date()});
    const [primary,other]=await db.insert(paymentAttempts).values(["pending","superseded"].map(status=>({
      orderId:order.id,trackId:"REPLAY-"+status,amount:100000,amountRials:1000000,status
    }))).returning();
    const check=a=>processOrderPaymentVerification(order.trackingCode,a.trackId,verify);
    assert.ok((await check(primary)).success);
    assert.ok((await check(primary)).alreadyPaid);
    const replay=await check(other);
    assert.equal(replay.success,false);
    assert.ok(replay.needsReconciliation);
    const [saved]=await db.select().from(paymentAttempts).where(eq(paymentAttempts.id,other.id));
    assert.equal(saved.status,"needs_reconciliation");
    assert.equal(saved.rawGatewayResponse.reason,"reference_conflict");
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

  await test("payment admin interventions require session, origin and immutable server-side action constraints",async()=>{
    const {rows:[a]}=await pool.query("SELECT id,order_id FROM payment_attempts WHERE verified_ref='LATE-TEST'");
    const Cookie="akma_admin_session="+createSessionToken(admin.username);
    const post=(action,Origin="https://akmaofficial.ir",cookie=Cookie)=>fetch(baseUrl+"/api/admin/payments/action",{
      method:"POST",redirect:"manual",headers:{Cookie:cookie,Origin},body:new URLSearchParams({id:String(a.id),action,note:"CI-AUDIT"})});
    assert.equal((await post("note","https://akmaofficial.ir","")).status,401);
    assert.equal((await post("note","https://invalid.example")).status,403);
    assert.equal((await post("paid")).status,400);
    assert.equal((await post("recover")).status,409);
    assert.equal((await post("note")).status,303);
    assert.equal((await post("refund_review")).status,303);
    assert.equal((await post("refund_review")).status,409);
    const detail=await fetch(baseUrl+"/admin/payments/"+a.id,{headers:{Cookie}});
    assert.equal(detail.status,200);
    assert.match(await detail.text(),/CI-AUDIT/);
    const audit=await pool.query("SELECT actor FROM payment_admin_events WHERE attempt_id=$1",[a.id]);
    assert.equal(audit.rowCount,2);
    assert.equal(audit.rows[0].actor,admin.username);
    assert.equal((await pool.query("SELECT order_id FROM payment_attempts WHERE id=$1",[a.id])).rows[0].order_id,a.order_id);
  });

  await test("financial summary counts recovery once and separates paid orders without evidence",async()=>{
    const headers={Cookie:"akma_admin_session="+createSessionToken(admin.username)};
    const read=async q=>{
      const response=await fetch(baseUrl+"/api/admin/payments/export?summary=1&page=5&q="+q,{headers});
      assert.equal(response.status,200);
      const lines=(await response.text()).trim().split("\n");
      assert.equal(lines.length,2);
      return lines[1].replaceAll('"','').split(",");
    };
    const recovered=await read("TEST-RECOVERY");
    assert.deepEqual(recovered.slice(2,7),["1","100000","1","100000","0"]);
    assert.equal(recovered.at(-1),"1");
    await db.insert(orders).values(orderValues(customerA,"AKM-REPORT-UNBOUND",{totalAmount:83900,paymentStatus:"paid",orderType:"wholesale"}));
    const unbound=await read("AKM-REPORT-UNBOUND");
    assert.deepEqual(unbound.slice(0,7),["نامشخص","عمده","0","0","1","83900","1"]);
    assert.equal(unbound.at(-1),"0");
    const page=await fetch(baseUrl+"/admin/payments?q=AKM-REPORT-UNBOUND",{headers});
    assert.equal(page.status,200);
    assert.match(await page.text(),/۸۳٬۹۰۰/);
  });

  await test("payment CSV requires admin and filters verified attempts", async () => {
    const url = baseUrl + "/api/admin/payments/export?q=LATE-TEST&view=linked";
    const denied = await fetch(url,{redirect:"manual"});
    assert.ok([401,403,307].includes(denied.status));
    const headers = {Cookie: `akma_admin_session=${createSessionToken(admin.username)}`};
    const response = await fetch(url,{headers});
    assert.equal(response.status,200);
    const body = await response.text();
    assert.match(body,/LATE-TEST/);
    assert.match(body,/100000,.*دارد|100000",.*دارد/);
    assert.equal(body.split("\n").length,2);
    const missing = await fetch(url.replace("linked","missing"),{headers});
    assert.equal((await missing.text()).split("\n").length,1);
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
    assert.equal(claimed.updatedAt.getTime(),oldDate.getTime(),"stale opt-in must not touch legacy orders");
  });

  await test("concurrent independent intents cannot reuse a verified reference",async()=>{
    const snapshot = { orderType: "retail", customerName: customerA.name, customerPhone: customerA.phone,
      customerAddress: "تهران خیابان آزادی پلاک ۱۰۰", customerProvince: "تهران", customerCity: "تهران",
      postalCode: "1234567890", notes: "", items: [{ productId: product.id, productName: product.name,
        productImage: "/images/redesign/cat-foam.jpg", price: 100000, quantity: 1, mode: "retail" }] };

    const make=async()=>{
      const {intentId}=await startPaidCheckout(customerA.id,snapshot,100000);
      const [a]=await db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId,intentId));
      return a;
    };
    const pair=await Promise.all([make(),make()]);
    const settle=(a,refNumber)=>verifyIntentPayment(a.checkoutIntentId,a.trackId,a.provider,async()=>({
      success:true,refNumber,resultCode:a.provider==="zibal"?201:101,rawAmountRials:1000000
    }));
    const results=await Promise.all(pair.map(a=>settle(a,"CI-REF-RACE")));
    assert.equal(results.filter(r=>r.success).length,1);
    assert.equal((await pool.query("SELECT id FROM orders WHERE payment_ref_id='CI-REF-RACE'")).rowCount,1);
    const conflict=await pool.query("SELECT id FROM payment_attempts WHERE verified_ref='CI-REF-RACE' AND status='needs_reconciliation' AND raw_gateway_response->>'reason'='reference_conflict'");
    assert.equal(conflict.rowCount,1);
    await db.insert(orders).values(orderValues(customerA,"AKM-OLD-REF-GUARD",{paymentStatus:"paid",paymentRefId:"CI-OLD-REF"}));
    const third=await make();
    assert.equal((await settle(third,"CI-OLD-REF")).success,false);
    assert.equal((await pool.query("SELECT id FROM orders WHERE payment_ref_id='CI-OLD-REF'")).rowCount,1);
  });

  if(process.env.GITHUB_ACTIONS==="true" || process.env.AKMA_PAYMENT_BROWSER_TEST==="1"){
    await test("authenticated payment screens in Chrome at 360, 390 and 1440 pixels",async()=>{
      const {rows:[row]}=await pool.query("SELECT id FROM payment_attempts WHERE verified_ref='LATE-TEST'");
      await new Promise((resolve,reject)=>{
        const child=spawn(process.execPath,["scripts/capture-visual-qa.mjs","--payment-review"],{
          stdio:["pipe","inherit","inherit"],
          env:{PATH:process.env.PATH,HOME:process.env.HOME,CHROME_PATH:process.env.CHROME_PATH,
            AKMA_INTEGRATION_TEST:"1",AKMA_TEST_TRANSPORT:"mock",AKMA_VISUAL_BASE_URL:baseUrl,
            AKMA_VISUAL_PAYMENT_ID:String(row.id)}
        });
        child.once("error",reject);
        child.once("close",code=>code===0?resolve():reject(new Error("Payment browser test exit "+code)));
        child.stdin.end(createSessionToken(admin.username));
      });
    });
  }

  await test("legacy payment survives unavailable outbox and two concurrent repairs enqueue once",async()=>{
    const [order]=await db.insert(orders).values(orderValues(customerA,"AKM-LEGACY-OUTBOX")).returning();
    const [attempt]=await db.insert(paymentAttempts).values({orderId:order.id,provider:"zibal",trackId:"LEGACY-OUTBOX",amount:100000,amountRials:1000000}).returning();
    const current=async()=> (await db.select().from(paymentAttempts).where(eq(paymentAttempts.id,attempt.id)))[0];
    const queued=async()=>db.select().from(smsNotifications).where(eq(smsNotifications.orderId,order.id));
    await pool.query("ALTER TABLE sms_notifications ADD CONSTRAINT test_legacy_sms CHECK (payment_attempt_id IS DISTINCT FROM "+Number(attempt.id)+") NOT VALID");
    try {
      const result=await processOrderPaymentVerification(order.trackingCode,attempt.trackId,async()=>({
        success:true,resultCode:100,refNumber:"LEGACY-SAFE",rawAmountRials:1000000
      }),"zibal");
      assert.ok(result.success);
      assert.equal((await current()).rawGatewayResponse.smsPending,true);
      assert.equal((await current()).verifiedRef,"LEGACY-SAFE");
      assert.equal((await queued()).length,0);
      assert.equal((await db.select().from(orders).where(eq(orders.id,order.id)))[0].paymentStatus,"paid");
    } finally { await pool.query("ALTER TABLE sms_notifications DROP CONSTRAINT test_legacy_sms"); }
    await Promise.all([repairPaidSms(attempt.id),repairPaidSms(attempt.id)]);
    assert.equal((await current()).rawGatewayResponse.smsPending,false);
    const messages=await queued();
    assert.equal(messages.length,1);
    assert.equal(messages[0].bodyId,556154);
    assert.equal(messages[0].paymentAttemptId,attempt.id);
  });

  await test("expired wholesale recovery retains original prices, packs, recipient and timestamp",async()=>{
    const item={productId:product.id,productName:"Original pack",productImage:"/fixture.webp",price:71500,
      quantity:3,mode:"wholesale",packCount:3,unitsPerPack:8,totalUnits:24,lineTotal:214500,unitOrPackPrice:71500};
    const snapshot={orderType:"wholesale",customerName:customerA.name,customerPhone:customerA.phone,
      customerAddress:"تهران خیابان آزادی پلاک ۱۰۰",customerProvince:"تهران",customerCity:"تهران",
      postalCode:"1234567890",notes:"historical",items:[item]};
    const {intentId}=await startPaidCheckout(customerA.id,snapshot,214500);
    const [a]=await db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId,intentId));
    const paidAt=new Date("2026-10-12T12:15:00Z");
    await pool.query("UPDATE checkout_intents SET created_at=$2::timestamp-interval '10 minutes',expires_at=$2::timestamp+interval '15 minutes' WHERE id=$1",[intentId,paidAt]);
    await pool.query("UPDATE payment_attempts SET created_at=$2::timestamp-interval '5 minutes' WHERE id=$1",[a.id,paidAt]);
    const [current]=await db.select().from(products).where(eq(products.id,product.id));
    await db.update(products).set({wholesalePrice:888888}).where(eq(products.id,product.id));
    try {
      const result=await verifyIntentPayment(intentId,a.trackId,a.provider,async()=>({
        success:true,resultCode:100,refNumber:"CI-HISTORIC-PACK",rawAmountRials:2145000,paidAt
      }),false,true);
      assert.ok(result.success);
      const [saved]=await db.select().from(orders).where(eq(orders.trackingCode,result.trackingCode));
      assert.equal(saved.customerId,customerA.id);
      for(const field of Object.keys(snapshot)) assert.deepEqual(saved[field],snapshot[field]);
      assert.equal(saved.totalAmount,214500);
      assert.equal(saved.paidAt.toISOString(),paidAt.toISOString());
    } finally { await db.update(products).set({wholesalePrice:current.wholesalePrice}).where(eq(products.id,product.id)); }
  });

  await test("verified payment with inconsistent basket remains visible and cannot replay",async()=>{
    const snapshot={orderType:"retail",customerName:customerA.name,customerPhone:customerA.phone,
      customerAddress:"تهران خیابان آزادی پلاک ۱۰۰",customerProvince:"تهران",customerCity:"تهران",
      postalCode:"1234567890",notes:"",items:[{productId:product.id,productName:product.name,productImage:"/fixture.webp",quantity:1,price:100000,mode:"retail"}]};
    const {intentId}=await startPaidCheckout(customerA.id,snapshot,100000);
    const [a]=await db.select().from(paymentAttempts).where(eq(paymentAttempts.checkoutIntentId,intentId));
    await pool.query("UPDATE checkout_intents SET order_data=jsonb_set(order_data,'{items,0,quantity}','2') WHERE id=$1",[intentId]);
    const check=fn=>verifyIntentPayment(intentId,a.trackId,a.provider,fn);
    const result=await check(async()=>({success:true,resultCode:100,refNumber:"CI-BASKET",rawAmountRials:1000000}));
    assert.ok(result.needsReconciliation);
    assert.ok((await check(()=>{throw new Error("unexpected verification");})).needsReconciliation);
    const {rows:[row]}=await pool.query("SELECT evidence,reason,order_id,verified_ref FROM payment_review_ledger WHERE id=$1",[a.id]);
    assert.deepEqual(row,{evidence:true,reason:"snapshot_invalid",order_id:null,verified_ref:"CI-BASKET"});
    assert.equal((await pool.query("SELECT 1 FROM payment_current_issues WHERE subject='attempt' AND subject_id=$1",[a.id])).rowCount,1);
  });

  const {runPaymentBatch}=await import("./payment-batch.mjs");
  const isolatedBatch=async verify=>{
    const client=await pool.connect();
    try {return await runPaymentBatch(client,{apply:true,verify});}
    finally {client.release(true);}
  };
  const oldSettings={...process.env};
  try {
    process.env.AKMA_INTENT_WORKER="active";
    process.env.AKMA_PAYMENT_BATCH="1";
    const pendingFixture=async provider=>{
    const snapshot = { orderType: "retail", customerName: customerA.name, customerPhone: customerA.phone,
      customerAddress: "تهران خیابان آزادی پلاک ۱۰۰", customerProvince: "تهران", customerCity: "تهران",
      postalCode: "1234567890", notes: "", items: [{ productId: product.id, productName: product.name,
        productImage: "/images/redesign/cat-foam.jpg", price: 100000, quantity: 1, mode: "retail" }] };

      process.env.PAYMENT_PROVIDER=provider;
      const {intentId}=await startPaidCheckout(customerA.id,snapshot,100000);
      process.env.PAYMENT_PROVIDER=provider==="zibal"?"zarinpal":"zibal";
      const {rows:[row]}=await pool.query(`UPDATE payment_attempts SET created_at='2020-01-01'
        WHERE checkout_intent_id=$1 AND status='pending' RETURNING id,track_id`,[intentId]);
      return {...row,intentId,provider};
    };
    await test("unmarked checkouts reject batch, manual recovery and stale callbacks but accept a live return",async()=>{
      const a=await pendingFixture("zibal");
      await pool.query("UPDATE checkout_intents SET recovery_v1=NULL WHERE id=$1",[a.intentId]);
      const state=async()=> (await pool.query("SELECT * FROM payment_attempts WHERE id=$1",[a.id])).rows[0];
      const before=await state();
      const incident=await pool.query(`INSERT INTO payment_incidents(subject,subject_id,kind)
        VALUES ('attempt',$1,'overdue') RETURNING id`,[a.id]);
      let calls=0;
      const verify=async()=>{ calls++; return {success:true,refNumber:"LIVE-RETURN",resultCode:100,rawAmountRials:1000000}; };
      const client=await pool.connect();
      try {
        for(const apply of [false,true]){
          const result=await runPaymentBatch(client,{apply,attemptId:a.id,verify});
          assert.equal(apply?result.examined:result.candidatesInBatch,0);
        }
      } finally { client.release(true); }
      const preserved=await pool.query("SELECT resolved_at FROM payment_incidents WHERE id=$1",[incident.rows[0].id]);
      assert.equal(preserved.rows[0].resolved_at,null,"excluded payment must not be silently resolved");
      const post=await fetch(baseUrl+"/api/admin/payments/action",{method:"POST",redirect:"manual",
        headers:{Cookie:"akma_admin_session="+createSessionToken(admin.username),Origin:"https://akmaofficial.ir"},
        body:new URLSearchParams({id:String(a.id),action:"recover"})});
      assert.equal(post.status,409);
      for(const flags of [[true,false],[false,true]]){
        assert.ok((await verifyIntentPayment(a.intentId,a.track_id,a.provider,verify,...flags)).needsReconciliation);
      }
      assert.equal(calls,0);
      assert.deepEqual(await state(),before);
      assert.ok((await verifyIntentPayment(a.intentId,a.track_id,a.provider,verify)).success);
      assert.equal(calls,1);
      const stale=await pendingFixture("zarinpal");
      await pool.query("UPDATE checkout_intents SET recovery_v1=NULL,expires_at=now()-interval '1 hour' WHERE id=$1",[stale.intentId]);
      assert.ok((await verifyIntentPayment(stale.intentId,stale.track_id,stale.provider,verify)).needsReconciliation);
      assert.equal(calls,1);
      assert.equal((await pool.query("SELECT 1 FROM payment_rechecks WHERE attempt_id=ANY($1::int[])",[[a.id,stale.id]])).rowCount,0);
    });
    for(const provider of ["zibal","zarinpal"]){
      await test(provider+" worker discovers payment without callback after provider switch",async()=>{
        const a=await pendingFixture(provider);
        const calls=[];
        const result=await isolatedBatch(async(track,amount,stored)=>{
          calls.push([track,amount,stored]);
          return {success:true,resultCode:100,refNumber:"NO-CALLBACK-"+provider,rawAmountRials:1000000};
        });
        assert.deepEqual(calls,[[a.track_id,100000,provider]]);
        assert.deepEqual(result,{examined:1,resolved:1,errors:0});
        const {rows}=await pool.query(`SELECT o.total_amount,a.raw_gateway_response->>'finalizedBy' AS source
          FROM payment_attempts a JOIN checkout_intents i ON i.id=a.checkout_intent_id
          JOIN orders o ON a.order_id=o.id AND i.order_id=o.id
          WHERE a.id=$1 AND a.status='paid' AND o.payment_status='paid' AND o.payment_ref_id=$2`,
          [a.id,"NO-CALLBACK-"+provider]);
        assert.equal(rows.length,1);
        assert.equal(Number(rows[0].total_amount),100000);
        assert.equal(rows[0].source,"worker");
      });
    }
    await test("worker resumes expired claim while administrator and callback race to settle",async()=>{
      const a=await pendingFixture("zibal");
      await pool.query(`INSERT INTO payment_rechecks(attempt_id,tries,next_check) VALUES($1,1,'2019-01-01')`,[a.id]);
      await pool.query("INSERT INTO payment_check_events(attempt_id,sequence) VALUES($1,1)",[a.id]);
      const evidence=async()=>({success:true,resultCode:201,refNumber:"RESTART-RACE",rawAmountRials:1000000});
      let busy,others;
      const result=await isolatedBatch(async()=>{
        busy=await isolatedBatch(evidence);
        others=await Promise.all([false,true].map(admin=>verifyIntentPayment(a.intentId,a.track_id,a.provider,evidence,admin)));
        return evidence();
      });
      assert.deepEqual(busy,{busy:true});
      assert.ok(others.every(x=>x.success));
      assert.equal(result.resolved,1);
      const {rows}=await pool.query("SELECT id FROM orders WHERE payment_ref_id='RESTART-RACE'");
      assert.equal(rows.length,1);
      assert.equal((await pool.query("SELECT id FROM sms_notifications WHERE order_id=$1 AND kind='payment_success'",[rows[0].id])).rowCount,1);
      assert.equal((await pool.query("SELECT sequence FROM payment_check_events WHERE attempt_id=$1 AND outcome='resolved'",[a.id])).rows[0].sequence,2);
    });
    for (const same of [true,false]) await test("late payment on paid checkout, same reference="+same,async()=>{
      const a=await pendingFixture("zibal");
      const ref="LATE-FIRST-"+a.id;
      const verify=async()=>({success:true,resultCode:100,refNumber:ref,rawAmountRials:1000000});
      assert.ok((await verifyIntentPayment(a.intentId,a.track_id,a.provider,verify)).success);
      const [second]=await db.insert(paymentAttempts).values({checkoutIntentId:a.intentId,provider:"zibal",
        trackId:"LATE-SECOND-"+a.id,amount:100000,amountRials:1000000,status:"failed"}).returning();
      const check=fn=>verifyIntentPayment(a.intentId,second.trackId,a.provider,fn);
      assert.ok((await check(async()=>({...await verify(),refNumber:same?ref:ref+"-2"}))).needsReconciliation);
      let calls=0;
      await check(async()=>{calls++;return verify()});
      assert.equal(calls,0);
      const [row]=await db.select().from(paymentAttempts).where(eq(paymentAttempts.id,second.id));
      assert.equal(row.status,same?"needs_reconciliation":"duplicate_paid");
      if(same) assert.equal(row.rawGatewayResponse.reason,"reference_conflict");
      assert.equal(row.orderId,null);
      assert.equal((await pool.query("SELECT id FROM orders WHERE payment_ref_id IN ($1,$2)",[ref,ref+"-2"])).rowCount,1);
    });
    await test("incident storage failure cannot publish a healthy worker heartbeat",async()=>{
      const client=await pool.connect();
      try {
        const health=async()=> (await client.query(
          "SELECT failures,succeeded::text FROM payment_worker_health WHERE singleton")).rows[0];
        const before=await health();
        // Shadow the incident view only for this isolated connection.
        await client.query("CREATE TEMP TABLE payment_current_issues (invalid_column integer)");
        await assert.rejects(runPaymentBatch(client,{apply:true,verify:async()=>({success:false})}),
          err=>err.code==="42703");
        const after=await health();
        assert.equal(after.failures,before.failures+1);
        assert.equal(after.succeeded,before.succeeded);
      } finally {client.release(true);}
    });
    await test("targeted preview and recovery never substitute another pending attempt",async()=>{
      const other=await pendingFixture("zibal");
      const chosen=await pendingFixture("zarinpal");
      const calls=[];
      const run=async(apply,attemptId=chosen.id)=>{
        const client=await pool.connect();
        try {
          return await runPaymentBatch(client,{apply,attemptId,verify:async track=>{
            calls.push(track);
            return {success:true,resultCode:100,refNumber:"TARGETED-CI",rawAmountRials:1000000};
          }});
        } finally {client.release(true);}
      };
      const preview=await run(false);
      assert.deepEqual(preview.candidates,[{id:chosen.id,provider:"zarinpal",status:"pending",expired:false}]);
      assert.equal(calls.length,0);
      assert.equal((await pool.query("SELECT 1 FROM payment_rechecks WHERE attempt_id=$1",[chosen.id])).rowCount,0);
      await assert.rejects(run(true,0));
      assert.equal((await run(true)).resolved,1);
      assert.equal((await run(true)).examined,0);
      assert.deepEqual(calls,[chosen.track_id]);
      assert.equal((await pool.query("SELECT status FROM payment_attempts WHERE id=$1",[other.id])).rows[0].status,"pending");
      const results=await pool.query(await readFile("ops/payment-audit.sql","utf8"));
      assert.equal(results.at(-1).command,"ROLLBACK");
      assert.equal(results.at(-2).rows[0].duplicate_paid_intent_groups,"0");
      assert.equal(results.at(-3).rows[0].duplicate_paid_reference_groups,"0");
    });
  } finally {
    for(const key of ["AKMA_INTENT_WORKER","AKMA_PAYMENT_BATCH","PAYMENT_PROVIDER"]){
      if(oldSettings[key]===undefined) delete process.env[key]; else process.env[key]=oldSettings[key];
    }
  }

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
