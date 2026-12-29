import { referenceInUse } from "./payment-reference";
/**
 * Akma Official - Production Payment Gateway Integration (Zibal + Zarinpal)
 * Supports real online payment requests, relational payment attempts tracking,
 * verified callbacks, concurrency-safe retries, duplicate charge escalation, and fail-closed settlement.
 */

import crypto from "node:crypto";
import { assertMemoryStoreAllowed, db } from "@/db";
import { orders, paymentAttempts, type OrderRow, type PaymentAttemptRow } from "@/db/schema";
import { and, eq, ne } from "drizzle-orm";
import { getMemoryStore, getMemoryPaymentAttempts, getOrderByTrackingCode } from "./store";
import { enqueueOrderSms, scheduleCommittedPaymentSms } from "./sms-outbox";

function integrationMockEnabled(): boolean {
  if (process.env.AKMA_INTEGRATION_TEST !== "1") return false;
  if (process.env.NODE_ENV === "production") {
    throw new Error("Integration mock payment transport is forbidden in production.");
  }
  return true;
}

export interface PaymentRequestResult {
  success: boolean;
  provider: PaymentProvider;
  trackId?: string;
  paymentUrl?: string;
  error?: string;
}

export type PaymentProvider = "zibal" | "zarinpal";

export const ZARINPAL_REQUEST_ENDPOINT = "https://payment.zarinpal.com/pg/v4/payment/request.json";
export const ZARINPAL_VERIFY_ENDPOINT = "https://payment.zarinpal.com/pg/v4/payment/verify.json";
export const ZARINPAL_START_PAY_ENDPOINT = "https://payment.zarinpal.com/pg/StartPay/";

export function tomansToRials(amountTomans: number): number {
  if (!Number.isSafeInteger(amountTomans) || amountTomans <= 0) throw new Error("مبلغ سفارش نامعتبر است.");
  const rials = amountTomans * 10;
  if (!Number.isSafeInteger(rials)) throw new Error("مبلغ سفارش خارج از محدوده مجاز است.");
  return rials;
}

export function getConfiguredPaymentProvider(): PaymentProvider {
  const configured = (process.env.PAYMENT_PROVIDER || "zibal").trim().toLowerCase();
  if (configured !== "zibal" && configured !== "zarinpal") {
    throw new Error("PAYMENT_PROVIDER must be either zibal or zarinpal.");
  }
  return configured;
}

export interface PaymentVerifyResult {
  success: boolean;
  resultCode: number;
  refNumber?: string;
  rawAmountRials?: number;
  amountTomans?: number;
  cardNumber?: string;
  paidAt?: Date;
  alreadyVerified?: boolean;
  confirmedFailure?: boolean;
  invalidEvidence?: boolean;
  unavailable?: boolean;
  error?: string;
}

export interface OrderPaymentProcessResult {
  needsReconciliation?: boolean;
  success: boolean;
  alreadyPaid?: boolean;
  duplicatePaid?: boolean;
  refNumber?: string;
  amount?: number;
  paidAt?: Date;
  warning?: string;
  error?: string;
}

function safeGatewayMetadata(result: PaymentVerifyResult | { error?: string }): Record<string, unknown> {
  const verifyResult = result as PaymentVerifyResult;
  return {
    success: Boolean(verifyResult.success),
    ...(Number.isFinite(verifyResult.resultCode) ? { resultCode: verifyResult.resultCode } : {}),
    ...(verifyResult.refNumber ? { refNumber: verifyResult.refNumber } : {}),
    ...(typeof verifyResult.rawAmountRials === "number" ? { rawAmountRials: verifyResult.rawAmountRials } : {}),
    ...(verifyResult.alreadyVerified !== undefined ? { alreadyVerified: verifyResult.alreadyVerified } : {}),
    ...(verifyResult.paidAt ? { paidAt: verifyResult.paidAt.toISOString() } : {}),
    ...(result.error ? { error: result.error.slice(0, 1000) } : {}),
  };
}

function getZibalMerchant(): string {
  const merchant = process.env.ZIBAL_MERCHANT || process.env.ZIBAL_MERCHANT_ID || "";
  if (process.env.NODE_ENV === "production") {
    if (!merchant || merchant === "zibal") {
      throw new Error(
        "خطای امنیتی پیکربندی: کد مرچنت زیبال (ZIBAL_MERCHANT) در محیط پروداکشن تنظیم نشده است. استفاده از حالت آزمایشی (zibal) در محیط پروداکشن غیرمجاز است.",
      );
    }
  }
  return merchant || "zibal";
}

function getZarinpalMerchantId(): string {
  const merchantId = (process.env.ZARINPAL_MERCHANT_ID || "").trim();
  const valid = /^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$/.test(merchantId);
  if (!valid && process.env.NODE_ENV === "production") {
    throw new Error("خطای امنیتی پیکربندی: شناسه پذیرنده زرین‌پال تنظیم نشده یا نامعتبر است.");
  }
  if (!valid) throw new Error("ZARINPAL_MERCHANT_ID must be a valid 36-character merchant ID.");
  return merchantId;
}

function getBaseUrl(): string {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, "");
  if (process.env.NEXT_PUBLIC_APP_URL) return process.env.NEXT_PUBLIC_APP_URL.replace(/\/+$/, "");
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return "https://akmaofficial.ir";
}

/**
 * Creates a real online payment request with Zibal gateway.
 * Converts Iranian Tomans to Rials (x10).
 */
export async function createZibalPayment(order: {
  id?: number;
  trackingCode: string;
  totalAmount: number;
  customerPhone?: string;
  customerName?: string;
  orderType?: string;
}): Promise<PaymentRequestResult> {
  if (integrationMockEnabled()) {
    if (process.env.AKMA_TEST_TRANSPORT !== "mock") {
      throw new Error("Integration tests require AKMA_TEST_TRANSPORT=mock; real payment transport is disabled.");
    }
    const trackId = `mock-${order.id ?? order.trackingCode}-${crypto.randomUUID()}`;
    return { success: true, provider: "zibal", trackId, paymentUrl: `https://payments.invalid/start/${encodeURIComponent(trackId)}` };
  }
  const merchant = getZibalMerchant();
  const amountRials = tomansToRials(Number(order.totalAmount));
  const baseUrl = getBaseUrl();

  const callbackUrl = `${baseUrl}/api/payment/verify?orderId=${encodeURIComponent(order.trackingCode)}`;

  const description = `سفارش شماره ${order.trackingCode} (${
    order.orderType === "wholesale" ? "خرید عمده" : "خرید تکی"
  }) در فروشگاه آکما`;

  try {
    const res = await fetch("https://gateway.zibal.ir/v1/request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        merchant,
        amount: amountRials,
        callbackUrl,
        description,
        orderId: order.trackingCode,
        mobile: order.customerPhone || undefined,
      }),
    });

    const data = await res.json();

    if (data && data.result === 100 && data.trackId) {
      const trackId = String(data.trackId);
      const isSandbox = merchant === "zibal";
      const paymentUrl = isSandbox
        ? `https://gateway.zibal.ir/start/${trackId}?sandBox=true`
        : `https://gateway.zibal.ir/start/${trackId}`;

      return {
        success: true,
        provider: "zibal",
        trackId,
        paymentUrl,
      };
    }

    const message = data?.message || `خطای درگاه زیبال (کد: ${data?.result})`;
    console.error("[PAYMENT] Zibal request rejected");
    return {
      success: false,
      provider: "zibal",
      error: message,
    };
  } catch {
    console.error("[PAYMENT] Failed to reach Zibal API");
    return {
      success: false,
      provider: "zibal",
      error: "خطا در اتصال به درگاه پرداخت اینترنتی",
    };
  }
}

export type PaymentOrder = {
  id?: number;
  trackingCode: string;
  totalAmount: number;
  customerPhone?: string;
  customerName?: string;
  orderType?: string;
};

export async function createZarinpalPayment(order: PaymentOrder): Promise<PaymentRequestResult> {
  if (integrationMockEnabled()) {
    if (process.env.AKMA_TEST_TRANSPORT !== "mock") throw new Error("Integration tests require mock payment transport.");
    const authority = `A-MOCK-${order.id ?? order.trackingCode}-${crypto.randomUUID()}`;
    return { success: true, provider: "zarinpal", trackId: authority, paymentUrl: `https://payments.invalid/zarinpal/${encodeURIComponent(authority)}` };
  }
  const merchantId = getZarinpalMerchantId();
  const amountRials = tomansToRials(Number(order.totalAmount));
  const callbackUrl = `${getBaseUrl()}/api/payment/verify?orderId=${encodeURIComponent(order.trackingCode)}`;
  const description = `سفارش شماره ${order.trackingCode} (${order.orderType === "wholesale" ? "خرید عمده" : "خرید تکی"}) در فروشگاه آکما`;
  try {
    const res = await fetch(ZARINPAL_REQUEST_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        merchant_id: merchantId,
        amount: amountRials,
        currency: "IRR",
        callback_url: callbackUrl,
        description,
        metadata: { mobile: order.customerPhone || undefined, order_id: order.trackingCode },
      }),
    });
    const payload = await res.json();
    const data = payload?.data;
    if (res.ok && Number(data?.code) === 100 && typeof data?.authority === "string" && data.authority.trim()) {
      const authority = data.authority.trim();
      return { success: true, provider: "zarinpal", trackId: authority, paymentUrl: `${ZARINPAL_START_PAY_ENDPOINT}${encodeURIComponent(authority)}` };
    }
    console.error("[PAYMENT] Zarinpal request rejected:", { status: res.status, code: data?.code ?? payload?.errors?.code });
    return { success: false, provider: "zarinpal", error: "خطا در اتصال به درگاه پرداخت" };
  } catch {
    console.error("[PAYMENT] Failed to reach Zarinpal API");
    return { success: false, provider: "zarinpal", error: "خطا در اتصال به درگاه پرداخت" };
  }
}

export async function createPayment(order: PaymentOrder, provider = getConfiguredPaymentProvider()): Promise<PaymentRequestResult> {
  return provider === "zarinpal" ? createZarinpalPayment(order) : createZibalPayment(order);
}

/**
 * Verifies a transaction with Zibal using trackId.
 * Result 100 = Transaction successful.
 * Result 201 = Already verified (idempotent success).
 */
function decimal(value:unknown):number {
  if(typeof value!=="number" && !(typeof value==="string" && /^-?\d+$/.test(value))) return NaN;
  const n=Number(value);
  return Number.isSafeInteger(n)?n:NaN;
}

function reference(value:unknown):string|undefined {
  if(typeof value==="number") return Number.isSafeInteger(value) && value>0 ? String(value):undefined;
  if(typeof value!=="string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(value) ||
     /^(0+|null|undefined|false|true|nan|-\d+)$/i.test(value)) return undefined;
  return value;
}

function invalidEvidence(resultCode:number):PaymentVerifyResult {
  return {success:false,resultCode,invalidEvidence:true,error:"اطلاعات تأیید پرداخت نیازمند بررسی است"};
}

export async function verifyZibalPayment(trackId: string): Promise<PaymentVerifyResult> {
  if (integrationMockEnabled()) {
    if (process.env.AKMA_TEST_TRANSPORT !== "mock") {
      throw new Error("Integration tests require AKMA_TEST_TRANSPORT=mock; real payment transport is disabled.");
    }
    return { success: false, resultCode: -2, error: `Mock verification requires an explicit test override (${trackId}).` };
  }
  const merchant = getZibalMerchant();

  try {
    const res = await fetch("https://gateway.zibal.ir/v1/verify", {
      signal: AbortSignal.timeout(10000), redirect: "error",
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        merchant,
        trackId: String(decimal(trackId))===trackId && decimal(trackId)>0 ? decimal(trackId) : trackId,
      }),
    });

    const data = await res.json();
    const resultCode = decimal(data?.result);
    if(!res.ok) return {success:false,resultCode:-1,unavailable:true};
    if(data?.trackId!==undefined && reference(data.trackId)!==trackId) return invalidEvidence(resultCode);

    if (res.ok && (resultCode === 100 || resultCode === 201)) {
      const validAmountRials=decimal(data?.amount);
      const refNumber=reference(data.refNumber);
      if(!refNumber || !(validAmountRials>0) || validAmountRials%10!==0) return invalidEvidence(resultCode);
      const paidAt=typeof data.paidAt==="string" ? new Date(data.paidAt) : undefined;

      return {
        success: true,
        resultCode,
        refNumber,
        rawAmountRials: validAmountRials,
        amountTomans: validAmountRials / 10,
        cardNumber: data.cardNumber || undefined,
        paidAt: paidAt && Number.isFinite(paidAt.getTime()) ? paidAt : undefined,
        alreadyVerified: resultCode === 201,
      };
    }

    return {
      success: false,
      resultCode,
      confirmedFailure: res.ok && resultCode === 202 && [3, 4, 5, 6, 8, 9, 10, 11, 12].includes(decimal(data?.status)),
      error: `تراکنش ناموفق بود یا لغو گردید (کد: ${resultCode})`,
    };
  } catch {
    console.error("[PAYMENT] Zibal verification failed");
    return {
      success: false,
      resultCode: -1, unavailable:true,
      error: "خطا در استعلام وضعیت پرداخت از بانک",
    };
  }
}

export async function verifyZarinpalPayment(authority: string, expectedAmountTomans: number): Promise<PaymentVerifyResult> {
  const amountRials = tomansToRials(expectedAmountTomans);
  if (integrationMockEnabled()) {
    if (process.env.AKMA_TEST_TRANSPORT !== "mock") throw new Error("Integration tests require mock payment transport.");
    return { success: false, resultCode: -2, error: `Mock verification requires an explicit test override (${authority}).` };
  }
  const merchantId = getZarinpalMerchantId();
  try {
    const res = await fetch(ZARINPAL_VERIFY_ENDPOINT, {
      signal: AbortSignal.timeout(10000), redirect: "error",
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ merchant_id: merchantId, amount: amountRials, authority }),
    });
    const payload = await res.json();
    const data = payload?.data;
    const resultCode = decimal(data?.code ?? payload?.errors?.code ?? -1);
    if(!res.ok) return {success:false,resultCode:-1,unavailable:true};
    if (resultCode === 100 || resultCode === 101) {
      const refNumber=reference(data?.ref_id);
      if(!refNumber || decimal(data?.code)!==resultCode ||
          (data.authority!==undefined && data.authority!==authority) ||
          (data.amount!==undefined && decimal(data.amount)!==amountRials)) return invalidEvidence(resultCode);
      return {
        success: true,
        resultCode,
        refNumber,
        // Zarinpal v4 verifies the exact amount supplied by the merchant but does not
        // echo it in the response. Preserve that server-trusted IRR amount for the
        // common strict settlement comparison; never source it from callback data.
        rawAmountRials: amountRials,
        amountTomans: expectedAmountTomans,
        cardNumber: typeof data.card_pan === "string" ? data.card_pan : undefined,
        paidAt: new Date(),
        alreadyVerified: resultCode === 101,
      };
    }
    return { success: false, resultCode, error: "تأیید پرداخت ناموفق بود" };
  } catch {
    console.error("[PAYMENT] Zarinpal verification failed");
    return { success: false, resultCode: -1, unavailable:true, error: "خطا در استعلام وضعیت پرداخت از بانک" };
  }
}

export async function verifyPayment(
  provider: PaymentProvider,
  providerTransactionId: string,
  expectedAmountTomans: number,
): Promise<PaymentVerifyResult> {
  return provider === "zarinpal"
    ? verifyZarinpalPayment(providerTransactionId, expectedAmountTomans)
    : verifyZibalPayment(providerTransactionId);
}

/**
 * Relational lookup for a payment attempt by provider and trackId
 */
export async function findPaymentAttempt(provider: string, trackId: string): Promise<PaymentAttemptRow | null> {
  if (db || process.env.DATABASE_URL) {
    try {
      const rows = await db!
        .select()
        .from(paymentAttempts)
        .where(
          and(
            eq(paymentAttempts.provider, provider),
            eq(paymentAttempts.trackId, trackId),
          ),
        )
        .limit(1);
      return rows[0] || null;
    } catch (err) {
      if (process.env.DATABASE_URL) {
        console.error("Database error looking up payment attempt:", err);
        throw err;
      }
    }
  }

  assertMemoryStoreAllowed("payment-attempt lookup");
  const attempts = getMemoryPaymentAttempts();
  const match = attempts.find((a) => a.provider === provider && a.trackId === trackId);
  if (match) {
    return {
      id: match.id,
      orderId: match.orderId,
      checkoutIntentId: null,
      provider: match.provider,
      trackId: match.trackId,
      amount: match.amount,
      amountRials: match.amountRials,
      status: match.status,
      paymentLink: match.paymentLink,
      verifiedRef: match.verifiedRef,
      rawGatewayResponse: match.rawGatewayResponse || {},
      createdAt: match.createdAt,
      updatedAt: match.updatedAt,
    };
  }
  return null;
}

/**
 * Inserts or records a new payment attempt row bound to orderId.
 */
export async function recordPaymentAttempt(attempt: {
  orderId: number;
  provider?: string;
  trackId: string;
  amountTomans: number;
  paymentLink?: string;
  status?: string;
  rawGatewayResponse?: Record<string, unknown>;
}): Promise<PaymentAttemptRow> {
  const provider = attempt.provider || "zibal";
  const amountRials = Math.round(attempt.amountTomans * 10);
  const status = attempt.status || "pending";
  const paymentLink = attempt.paymentLink || "";
  const now = new Date();

  if (db || process.env.DATABASE_URL) {
    try {
      const inserted = await db!
        .insert(paymentAttempts)
        .values({
          orderId: attempt.orderId,
          provider,
          trackId: attempt.trackId,
          amount: attempt.amountTomans,
          amountRials,
          status,
          paymentLink,
          rawGatewayResponse: attempt.rawGatewayResponse || {},
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return inserted[0];
    } catch (err) {
      if (process.env.DATABASE_URL) {
        console.error("Database error inserting payment attempt:", err);
        throw err;
      }
    }
  }

  assertMemoryStoreAllowed("payment-attempt creation");
  const memAttempts = getMemoryPaymentAttempts();
  const newRow: PaymentAttemptRow = {
    id: memAttempts.length + 1,
    orderId: attempt.orderId,
    checkoutIntentId: null,
    provider,
    trackId: attempt.trackId,
    amount: attempt.amountTomans,
    amountRials,
    status,
    paymentLink,
    verifiedRef: "",
    rawGatewayResponse: attempt.rawGatewayResponse || {},
    createdAt: now,
    updatedAt: now,
  };
  memAttempts.push({
    ...newRow,
    status: newRow.status as "pending" | "paid" | "failed" | "superseded" | "duplicate_paid",
  });
  return newRow;
}

/**
 * Atomically updates an order with a new paymentTrackId and paymentLink upon payment retry,
 * creating an explicit payment_attempts row and enforcing that paymentStatus is NOT already 'paid'.
 */
export async function atomicUpdateOrderPaymentRetry(
  orderId: number,
  newTrackId: string,
  newPaymentLink: string,
  provider: PaymentProvider = "zibal",
): Promise<OrderRow | null> {
  const now = new Date();
  if (db || process.env.DATABASE_URL) {
    try {
      return await db!.transaction(async (tx: any) => {
        // 1. Lock order row for update and check current paymentStatus
        const currentOrders = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, orderId))
          .for("update")
          .limit(1);
        const existingOrder = currentOrders[0];

        if (!existingOrder || existingOrder.paymentStatus === "paid") {
          if (existingOrder) {
            await tx.insert(paymentAttempts).values({
              orderId,
              provider,
              trackId: newTrackId,
              amount: existingOrder.totalAmount,
              amountRials: Math.round(existingOrder.totalAmount * 10),
              status: "superseded",
              paymentLink: newPaymentLink,
              rawGatewayResponse: { reason: "order_already_paid_before_retry_activation" },
              createdAt: now,
              updatedAt: now,
            });
          }
          return null;
        }

        // 2. Mark previous pending attempts for this order as superseded
        await tx
          .update(paymentAttempts)
          .set({ status: "superseded", updatedAt: now })
          .where(
            and(
              eq(paymentAttempts.orderId, orderId),
              eq(paymentAttempts.status, "pending"),
            ),
          );

        // 3. Insert new payment attempt row (unique index on provider+trackId prevents collisions)
        await tx.insert(paymentAttempts).values({
          orderId,
          provider,
          trackId: newTrackId,
          amount: existingOrder.totalAmount,
          amountRials: Math.round(existingOrder.totalAmount * 10),
          status: "pending",
          paymentLink: newPaymentLink,
          createdAt: now,
          updatedAt: now,
        });

        // 4. Update active order trackId and paymentLink
        const updatedOrders = await tx
          .update(orders)
          .set({
            paymentTrackId: newTrackId,
            paymentLink: newPaymentLink,
            paymentStatus: "pending",
            updatedAt: now,
          })
          .where(
            and(
              eq(orders.id, orderId),
              ne(orders.paymentStatus, "paid"),
            ),
          )
          .returning();

        if (updatedOrders[0]) return updatedOrders[0];
        return null;
      });
    } catch (err) {
      if (process.env.DATABASE_URL) {
        console.error("Transaction error during order payment retry:", err);
        throw new Error("خطا در ثبت تلاش مجدد پرداخت در پایگاه داده");
      }
    }
  }

  // Explicit local demo-only memory fallback when DB is not configured.
  assertMemoryStoreAllowed("payment retry");
  const mem = getMemoryStore();
  const order = mem.orders.find((o: OrderRow) => o.id === orderId);
  if (order) {
    if (order.paymentStatus === "paid") return null;

    // Supersede older memory attempts
    const memAttempts = getMemoryPaymentAttempts();
    for (const a of memAttempts) {
      if (a.orderId === orderId && a.status === "pending") {
        a.status = "superseded";
        a.updatedAt = now;
      }
    }

    // Add new attempt
    memAttempts.push({
      id: memAttempts.length + 1,
      orderId,
      provider,
      trackId: newTrackId,
      amount: order.totalAmount,
      amountRials: Math.round(order.totalAmount * 10),
      status: "pending",
      paymentLink: newPaymentLink,
      verifiedRef: "",
      rawGatewayResponse: {},
      createdAt: now,
      updatedAt: now,
    });

    order.paymentTrackId = newTrackId;
    order.paymentLink = newPaymentLink;
    order.paymentStatus = "pending";
    order.updatedAt = now;
    return order;
  }
  return null;
}

/** Records a canceled/failed gateway callback against its exact relational attempt. */
export async function recordPaymentCallbackFailure(
  trackingCode: string,
  callbackTrackId: string,
  reason: string,
  provider: PaymentProvider = "zibal",
): Promise<boolean> {
  const cleanTrackId = String(callbackTrackId || "").trim();
  if (!trackingCode || !cleanTrackId) return false;
  const order = await getOrderByTrackingCode(trackingCode);
  const attempt = await findPaymentAttempt(provider, cleanTrackId);
  if (!order || !attempt || attempt.orderId !== order.id) return false;

  const metadata = safeGatewayMetadata({ error: reason });
  const now = new Date();
  if (db || process.env.DATABASE_URL) {
    return db!.transaction(async (tx: any) => {
      const lockedOrders = await tx.select().from(orders).where(eq(orders.id, order.id)).for("update").limit(1);
      const lockedAttempts = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)).for("update").limit(1);
      const lockedOrder = lockedOrders[0];
      const lockedAttempt = lockedAttempts[0];
      if (!lockedOrder || !lockedAttempt) return false;
      if (lockedAttempt.status === "paid" || lockedAttempt.status === "duplicate_paid") return true;
      await tx.update(paymentAttempts).set({ status: "failed", rawGatewayResponse: metadata, updatedAt: now }).where(eq(paymentAttempts.id, lockedAttempt.id));
      if (lockedOrder.paymentStatus !== "paid" && lockedOrder.paymentTrackId === cleanTrackId) {
        await tx.update(orders).set({ paymentStatus: "failed", updatedAt: now }).where(eq(orders.id, lockedOrder.id));
      }
      return true;
    });
  }

  assertMemoryStoreAllowed("failed payment callback");
  const memoryAttempt = getMemoryPaymentAttempts().find((item) => item.id === attempt.id);
  if (!memoryAttempt) return false;
  if (memoryAttempt.status !== "paid" && memoryAttempt.status !== "duplicate_paid") {
    memoryAttempt.status = "failed";
    memoryAttempt.rawGatewayResponse = metadata;
    memoryAttempt.updatedAt = now;
  }
  const memoryOrder = getMemoryStore().orders.find((item) => item.id === order.id);
  if (memoryOrder && memoryOrder.paymentStatus !== "paid" && memoryOrder.paymentTrackId === cleanTrackId) {
    memoryOrder.paymentStatus = "failed";
    memoryOrder.updatedAt = now;
  }
  return true;
}

/**
 * Securely processes payment verification bound to a specific order & relational payment attempt:
 * 1. Loads the order and performs relational lookup in payment_attempts
 * 2. Resolves the provider from the exact attempt and verifies with that provider
 * 3. FAILS CLOSED if amount is missing or not a positive number
 * 4. Verifies returned amount matches order total in Rials (order.totalAmount * 10)
 * 5. Reconciles payment:
 *    - Uses a PostgreSQL row-level locking transaction ('FOR UPDATE') on both the order and attempt
 *    - If order is already paid with a DIFFERENT refNumber -> flags as DUPLICATE CHARGE for refund
 *    - If order is not paid -> settles order as PAID and marks attempt as PAID
 */
export async function processOrderPaymentVerification(
  trackingCode: string,
  callbackTrackId: string,
  mockVerifyOverride?: (trackId: string, expectedAmountTomans: number, provider: PaymentProvider) => Promise<PaymentVerifyResult>,
  providerHint?: PaymentProvider,
): Promise<OrderPaymentProcessResult> {
  if (!trackingCode || !callbackTrackId) {
    return { success: false, error: "کد پیگیری سفارش و شناسه پرداخت الزامی است." };
  }

  // 1. Load the order first
  const order = await getOrderByTrackingCode(trackingCode);
  if (!order) {
    return { success: false, error: "سفارشی با این کد پیگیری یافت نشد." };
  }

  const cleanTrackId = String(callbackTrackId).trim();

  // 2. Exact relational lookup in payment_attempts
  const zibalAttempt = !providerHint || providerHint === "zibal" ? await findPaymentAttempt("zibal", cleanTrackId) : null;
  const zarinpalAttempt = !providerHint || providerHint === "zarinpal" ? await findPaymentAttempt("zarinpal", cleanTrackId) : null;
  if (zibalAttempt && zarinpalAttempt) {
    return { success: false, error: "شناسه تراکنش بین درگاه‌ها مبهم است." };
  }
  let attempt = zibalAttempt || zarinpalAttempt;
  let provider: PaymentProvider = attempt?.provider === "zarinpal" ? "zarinpal" : "zibal";

  // If no attempt row exists yet (e.g., initial creation without explicit attempt row), verify if cleanTrackId matches order.paymentTrackId
  if (!attempt) {
    if ((!providerHint || providerHint === "zibal") && order.paymentTrackId && cleanTrackId === order.paymentTrackId.trim()) {
      attempt = await recordPaymentAttempt({
        orderId: order.id,
        provider: "zibal",
        trackId: cleanTrackId,
        amountTomans: order.totalAmount,
        paymentLink: order.paymentLink,
      });
      provider = "zibal";
    } else {
      return {
        success: false,
        error: "شناسه تراکنش پرداخت در فهرست تلاش‌های این سفارش یافت نشد.",
      };
    }
  }

  // Verify attempt belongs to this order
  if (attempt.orderId !== order.id) {
    return {
      success: false,
      error: "شناسه تراکنش با شماره سفارش مطابقت ندارد. از پرداخت ناشی از سفارش دیگر جلوگیری شد.",
    };
  }

  // 3. Verify using the provider stored on this exact attempt, not the current environment selection.
  provider = attempt.provider === "zarinpal" ? "zarinpal" : "zibal";
  const verifyRes = mockVerifyOverride
    ? await mockVerifyOverride(cleanTrackId, order.totalAmount, provider)
    : await verifyPayment(provider, cleanTrackId, order.totalAmount);

  if (verifyRes.invalidEvidence) {
    if(db) await db.update(paymentAttempts).set({status:"needs_reconciliation",
      rawGatewayResponse:{reason:"invalid_gateway_evidence",resultCode:verifyRes.resultCode},updatedAt:new Date()
    }).where(and(eq(paymentAttempts.id,attempt.id),eq(paymentAttempts.status,"pending")));
    return {success:false,needsReconciliation:true,error:"اطلاعات درگاه نیازمند بررسی است"};
  }
  if (!verifyRes.success) {
    // Transport errors and ambiguous provider codes remain pending for later verification.
    if (!verifyRes.confirmedFailure) {
      return { success: false, needsReconciliation:true, error: verifyRes.error || "خطا در استعلام وضعیت پرداخت" };
    }
    if (db || process.env.DATABASE_URL) {
      await db!.transaction(async (tx: any) => {
        const freshOrder = (await tx.select().from(orders).where(eq(orders.id, order.id)).for("update").limit(1))[0];
        const freshAttempt = (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt!.id)).for("update").limit(1))[0];
        if (!freshOrder || !freshAttempt || freshOrder.paymentStatus === "paid" || freshAttempt.status !== "pending") return;
        await tx.update(paymentAttempts).set({ status: "failed", rawGatewayResponse: safeGatewayMetadata(verifyRes), updatedAt: new Date() }).where(eq(paymentAttempts.id, freshAttempt.id));
        await enqueueOrderSms(tx, "payment_failed", freshOrder, `payment-failed:${freshAttempt.id}`, freshAttempt.id);
      });
    } else {
      assertMemoryStoreAllowed("failed payment verification");
      const memoryAttempt = getMemoryPaymentAttempts().find((item) => item.id === attempt!.id);
      if (memoryAttempt) { memoryAttempt.status = "failed"; memoryAttempt.rawGatewayResponse = safeGatewayMetadata(verifyRes); memoryAttempt.updatedAt = new Date(); }
    }
    return {
      success: false,
      error: verifyRes.error || "تأیید تراکنش بانکی با خطا مواجه شد.",
    };
  }

  // 4. FAIL CLOSED: Reject if the provider result has no valid normalized amount
  if (typeof verifyRes.rawAmountRials !== "number" || isNaN(verifyRes.rawAmountRials) || verifyRes.rawAmountRials <= 0) {
    if (db) await db.update(paymentAttempts).set({ status: "needs_reconciliation",
      rawGatewayResponse: { ...safeGatewayMetadata(verifyRes), reason:"amount_or_reference_mismatch" }, updatedAt:new Date()
    }).where(and(eq(paymentAttempts.id,attempt.id),eq(paymentAttempts.status,"pending")));
    return {
      success: false,
      error: "مبلغ دریافتی از درگاه پرداخت نامعتبر یا ناموجود است.",
    };
  }

  // 5. Verify returned payment amount exactly matches order total in Rials (orderTotalTomans * 10)
  const expectedRials = Math.round(Number(order.totalAmount) * 10);
  if (verifyRes.rawAmountRials !== expectedRials) {
    if (db) await db.update(paymentAttempts).set({ status: "needs_reconciliation",
      rawGatewayResponse: { ...safeGatewayMetadata(verifyRes), reason:"amount_or_reference_mismatch" }, updatedAt:new Date()
    }).where(and(eq(paymentAttempts.id,attempt.id),eq(paymentAttempts.status,"pending")));
    return {
      success: false,
      error: `مبلغ پرداخت‌شده (${verifyRes.rawAmountRials} ریال) با مبلغ کل سفارش (${expectedRials} ریال) مغایرت دارد.`,
    };
  }

  const verifiedRefNumber = verifyRes.refNumber?.trim();
  if (!verifiedRefNumber) {
    if (db) await db.update(paymentAttempts).set({
      status: "needs_reconciliation", rawGatewayResponse: { reason: "missing_reference" }, updatedAt: new Date(),
    }).where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "pending")));
    return { success: false, needsReconciliation: true, error: "کد مرجع پرداخت نیازمند بررسی است" };
  }
  const now = verifyRes.paidAt || new Date();

  // 6. Database Transaction with row-level locking (FOR UPDATE) to prevent race conditions
  if (db || process.env.DATABASE_URL) {
    try {
      const txResult = await db!.transaction(async (tx: any) => {
        // Lock order row
        const freshOrders = await tx
          .select()
          .from(orders)
          .where(eq(orders.id, order.id))
          .for("update")
          .limit(1);
        const freshOrder = freshOrders[0];

        if (!freshOrder) {
          return { success: false, error: "سفارش در حین پردازش یافت نشد." };
        }

        // Lock attempt row
        const freshAttempts = await tx
          .select()
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, attempt!.id))
          .for("update")
          .limit(1);
        const freshAttempt = freshAttempts[0];

        if (!freshAttempt) {
          return { success: false, error: "تلاش پرداخت در حین پردازش یافت نشد." };
        }

        // Handle Already Paid / Duplicate Charges
        if (freshOrder.paymentStatus === "paid") {
          if (freshAttempt.orderId!==freshOrder.id || freshAttempt.trackId!==cleanTrackId ||
              freshAttempt.provider!==attempt!.provider || freshOrder.totalAmount!==order.totalAmount ||
              freshAttempt.amount!==freshOrder.totalAmount || freshAttempt.amountRials!==verifyRes.rawAmountRials ||
              freshAttempt.status==="needs_reconciliation") {
            return {success:false,needsReconciliation:true,error:"تراکنش نیازمند بررسی است"};
          }
          if (freshAttempt.status === "duplicate_paid" && freshAttempt.verifiedRef === verifiedRefNumber) {
            return {success:true,alreadyPaid:true,duplicatePaid:true,refNumber:verifiedRefNumber,
              amount:freshOrder.totalAmount,paidAt:freshAttempt.updatedAt};
          }
          if (freshAttempt.status === "paid" && freshAttempt.verifiedRef === verifiedRefNumber &&
              freshOrder.paymentRefId === verifiedRefNumber && freshOrder.paymentTrackId === cleanTrackId) {
            return {
              success: true,
              alreadyPaid: true,
              refNumber: freshOrder.paymentRefId || verifiedRefNumber,
              amount: freshOrder.totalAmount,
              paidAt: freshOrder.paidAt || freshOrder.updatedAt,
            };
          }

          if (freshAttempt.status === "paid" || freshAttempt.status === "duplicate_paid" || freshAttempt.verifiedRef) {
            return {success:false,needsReconciliation:true,error:"سوابق پرداخت نیازمند بررسی است"};
          }
          if (freshOrder.paymentTrackId === cleanTrackId || await referenceInUse(tx,freshAttempt.provider,verifiedRefNumber,freshAttempt.id)) {
            await tx.update(paymentAttempts).set({status:"needs_reconciliation",updatedAt:new Date(),
              rawGatewayResponse:{...safeGatewayMetadata(verifyRes),reason:"reference_conflict"}
            }).where(eq(paymentAttempts.id,freshAttempt.id));
            return {success:false,needsReconciliation:true,error:"شماره مرجع قبلاً استفاده شده است"};
          }

          // DUPLICATE CHARGE ESCALATION
          const warningMsg = `[هشدار پرداخت دوتایی]: تراکنش ثانویه به مبلغ ${freshOrder.totalAmount} تومان با کد مرجع ${verifiedRefNumber} انجام شد - نیاز به استرداد وجه`;

          await tx
            .update(paymentAttempts)
            .set({ status: "duplicate_paid", verifiedRef: verifiedRefNumber, rawGatewayResponse: safeGatewayMetadata(verifyRes), updatedAt: now })
            .where(eq(paymentAttempts.id, freshAttempt.id));

          await tx
            .update(orders)
            .set({
              adminNotes: `${freshOrder.adminNotes || ""} ${warningMsg}`.trim(),
              updatedAt: now,
            })
            .where(eq(orders.id, freshOrder.id));

          return {
            success: true,
            alreadyPaid: true,
            duplicatePaid: true,
            refNumber: verifiedRefNumber,
            amount: freshOrder.totalAmount,
            paidAt: now,
            warning: "تراکنش دوتایی به ثبت رسید؛ ارسال به مدیریت جهت بررسی و استرداد وجه.",
          };
        }

        if (freshAttempt.orderId!==freshOrder.id || freshAttempt.trackId!==cleanTrackId ||
            freshAttempt.provider!==attempt!.provider || freshOrder.totalAmount!==order.totalAmount ||
            freshAttempt.amount!==freshOrder.totalAmount || freshAttempt.amountRials!==verifyRes.rawAmountRials ||
            freshAttempt.status==="paid" || freshAttempt.status==="duplicate_paid" || freshAttempt.status==="needs_reconciliation") {
          return {success:false,needsReconciliation:true,error:"تراکنش نیازمند بررسی است"};
        }
        if (await referenceInUse(tx,freshAttempt.provider,verifiedRefNumber,freshAttempt.id)) {
          await tx.update(paymentAttempts).set({status:"needs_reconciliation",updatedAt:new Date(),
            rawGatewayResponse:{...safeGatewayMetadata(verifyRes),reason:"reference_conflict"}
          }).where(eq(paymentAttempts.id,freshAttempt.id));
          return {success:false,needsReconciliation:true,error:"شماره مرجع قبلاً استفاده شده است"};
        }
        // Fresh Order Settlement
        await tx
          .update(paymentAttempts)
          .set({
            status: "paid",
            verifiedRef: verifiedRefNumber,
            rawGatewayResponse: { ...safeGatewayMetadata(verifyRes), smsPending: freshOrder.status !== "cancelled" },
            updatedAt: now,
          })
          .where(eq(paymentAttempts.id, freshAttempt.id));

        await tx
          .update(orders)
          .set({
            paymentStatus: "paid",
            paymentRefId: verifiedRefNumber,
            paymentTrackId: cleanTrackId,
            paidAt: now,
            updatedAt: now,
          })
          .where(eq(orders.id, freshOrder.id));



        return {
          success: true,
          alreadyPaid: false,
          refNumber: verifiedRefNumber,
          amount: freshOrder.totalAmount,
          paidAt: now,
        };
      });

      if (txResult.success && !txResult.alreadyPaid) await scheduleCommittedPaymentSms(attempt.id);
      return txResult;
    } catch {
      console.error("Payment verification transaction failed");
      return { success: false, error: "خطا در ثبت وضعیت پرداخت در پایگاه داده" };
    }
  }

  // Explicit local demo-only memory fallback update.
  assertMemoryStoreAllowed("payment verification");
  const memStore = getMemoryStore();
  const memOrder = memStore.orders.find((o) => o.id === order.id);

  if (memOrder) {
    if (memOrder.paymentStatus === "paid") {
      if (attempt.verifiedRef === verifiedRefNumber || memOrder.paymentRefId === verifiedRefNumber) {
        return {
          success: true,
          alreadyPaid: true,
          refNumber: memOrder.paymentRefId || verifiedRefNumber,
          amount: memOrder.totalAmount,
          paidAt: memOrder.paidAt || memOrder.updatedAt,
        };
      }

      attempt.status = "duplicate_paid";
      attempt.verifiedRef = verifiedRefNumber;
      memOrder.adminNotes = `${memOrder.adminNotes || ""} [هشدار پرداخت دوتایی]: کد مرجع ${verifiedRefNumber}`.trim();

      return {
        success: true,
        alreadyPaid: true,
        duplicatePaid: true,
        refNumber: verifiedRefNumber,
        amount: memOrder.totalAmount,
        paidAt: now,
        warning: "تراکنش دوتایی به ثبت رسید؛ ارسال به مدیریت جهت بررسی و استرداد وجه.",
      };
    }

    memOrder.paymentStatus = "paid";
    memOrder.paymentRefId = verifiedRefNumber;
    memOrder.paymentTrackId = cleanTrackId;
    memOrder.paidAt = now;
  }

  return {
    success: true,
    alreadyPaid: false,
    refNumber: verifiedRefNumber,
    amount: order.totalAmount,
    paidAt: now,
  };
}
