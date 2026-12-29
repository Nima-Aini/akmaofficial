import { referenceInUse } from "./payment-reference";
import crypto from "node:crypto";
import { db } from "@/db";
import { checkoutIntents, orders, paymentAttempts, type OrderItem } from "@/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { createPayment, getConfiguredPaymentProvider, verifyPayment, tomansToRials, type PaymentProvider, type PaymentVerifyResult } from "./payment";
import { scheduleCommittedPaymentSms } from "./sms-outbox";
export { repairPaidSms } from "./sms-outbox";

export type CheckoutSnapshot = {
  orderType: "retail" | "wholesale";
  customerName: string; customerPhone: string; customerAddress: string;
  customerProvince: string; customerCity: string; postalCode: string;
  notes: string; items: OrderItem[];
};

// Validate the historical snapshot only. Never fetch today's product or tier prices.
function consistentSnapshot(data:CheckoutSnapshot,total:number):boolean {
  const positive=(n:unknown):n is number=>typeof n==="number" && Number.isSafeInteger(n) && n>0;
  if(!data || !["retail","wholesale"].includes(data.orderType) ||
      !Array.isArray(data.items) || !data.items.length ||
      ![data.customerName,data.customerAddress,data.customerPhone].every(v=>typeof v==="string" && v.trim()) ||
      typeof data.postalCode!=="string" || !/^\d{10}$/.test(data.postalCode) ||
      ![data.customerCity,data.customerProvince,data.notes].every(v=>typeof v==="string")) return false;
  let sum=0;
  for(const item of data.items){
    if(!item || !positive(item.productId) || !positive(item.quantity) || !positive(item.price) ||
        typeof item.productName!=="string" || !item.productName.trim() ||
        (item.mode!==undefined && item.mode!==data.orderType) ||
        (item.selectedQuantity!==undefined && item.selectedQuantity!==item.quantity) ||
        (item.unitOrPackPrice!==undefined && item.unitOrPackPrice!==item.price)) return false;
    const line=item.price*item.quantity;
    if(!positive(line) || (item.lineTotal!==undefined && item.lineTotal!==line)) return false;
    if(data.orderType==="wholesale"){
      if(item.packCount!==undefined && item.packCount!==item.quantity) return false;
      if(item.unitsPerPack!==undefined && !positive(item.unitsPerPack)) return false;
      if(item.totalUnits!==undefined && (!positive(item.unitsPerPack) ||
          !positive(item.totalUnits) || item.totalUnits!==item.quantity*item.unitsPerPack)) return false;
    } else if(item.packCount!==undefined || item.unitsPerPack!==undefined ||
        (item.totalUnits!==undefined && item.totalUnits!==item.quantity)) return false;
    sum+=line;
    if(!positive(sum)) return false;
  }
  return sum===total;
}

function requireDatabase() {
  if (!db) throw new Error("اتصال به پایگاه داده برای پرداخت الزامی است");
  return db;
}

// Serialize only the short reservation. No bank calls while holding a database lock.
export async function reserveCheckout(customerId:number,snapshot:CheckoutSnapshot,totalAmount:number) {
  tomansToRials(totalAmount);
  const database=requireDatabase();
  const id=await database.transaction(async(tx:any)=>{
    await tx.execute(sql`SELECT pg_advisory_xact_lock(17106,${customerId}::int)`);
    const match=await tx.execute(sql`
      SELECT i.id FROM checkout_intents i
      WHERE i.customer_id=${customerId} AND i.order_id IS NULL
        AND (i.recovery_v1 IS TRUE OR (i.status='pending' AND i.expires_at>now()))
        AND i.order_data=${JSON.stringify(snapshot)}::jsonb AND i.total_amount=${totalAmount}
        AND (EXISTS (SELECT 1 FROM payment_attempts a WHERE a.checkout_intent_id=i.id
          AND a.status IN ('pending','needs_reconciliation','paid','duplicate_paid'))
          OR (i.created_at>now()-interval '2 minutes' AND NOT EXISTS
            (SELECT 1 FROM payment_attempts a WHERE a.checkout_intent_id=i.id)))
      ORDER BY i.created_at DESC LIMIT 1`);
    if(match.rows.length) return {intentId:match.rows[0].id,existing:true};
    const intentId=crypto.randomUUID();
    await tx.insert(checkoutIntents).values({recoveryV1:true,id:intentId,customerId,orderData:snapshot,totalAmount,
      status:"pending",expiresAt:new Date(Date.now()+1800000),createdAt:new Date(),updatedAt:new Date()});
    return {intentId,existing:false};
  });
  if(id.existing) return {intentId:id.intentId,totalAmount,paymentLink:null};
  return requestIntentPayment(id.intentId,customerId);
}

export async function startPaidCheckout(customerId: number, snapshot: CheckoutSnapshot, totalAmount: number) {
  const database = requireDatabase();
  tomansToRials(totalAmount);
  const id = crypto.randomUUID();
  const now = new Date();
  await database.insert(checkoutIntents).values({
    recoveryV1: true, id, customerId, orderData: snapshot, totalAmount, status: "pending",
    expiresAt: new Date(now.getTime() + 30 * 60_000), createdAt: now, updatedAt: now,
  });
  return requestIntentPayment(id, customerId);
}

export async function requestIntentPayment(id: string, customerId: number) {
  const database = requireDatabase();
  const intent = (await database.select().from(checkoutIntents).where(and(eq(checkoutIntents.id, id), eq(checkoutIntents.customerId, customerId))).limit(1))[0];
  if (!intent || intent.status !== "pending" || intent.expiresAt < new Date()) {
    throw new Error("نشست پرداخت معتبر نیست؛ لطفاً از سبد خرید دوباره اقدام کنید");
  }
  const flagged = (await database.select({ id: paymentAttempts.id }).from(paymentAttempts)
    .where(and(eq(paymentAttempts.checkoutIntentId, id), eq(paymentAttempts.status, "needs_reconciliation"))).limit(1))[0];
  if (flagged) throw new Error("این پرداخت نیازمند بررسی بانکی است؛ لطفاً دوباره پرداخت نکنید");
  const existing = (await database.select().from(paymentAttempts).where(and(eq(paymentAttempts.checkoutIntentId, id), eq(paymentAttempts.status, "pending"))).limit(1))[0];
  if (existing?.paymentLink) return { intentId: id, paymentLink: existing.paymentLink, totalAmount: intent.totalAmount };

  if (!intent.recoveryV1) throw new Error("برای پرداخت جدید به سبد خرید بازگردید");
  const provider = getConfiguredPaymentProvider();
  const result = await createPayment({
    trackingCode: `INT-${id}`, totalAmount: intent.totalAmount,
    customerPhone: intent.orderData.customerPhone, customerName: intent.orderData.customerName,
    orderType: intent.orderData.orderType,
  }, provider);
  if (!result.success || !result.paymentUrl || !result.trackId) {
    throw new Error(result.error || "خطا در اتصال به درگاه پرداخت؛ لطفاً دوباره تلاش کنید");
  }
  // Do not send the customer to the gateway until its authority is durable.
  const selected = await database.transaction(async (tx: any) => {
    const locked = (await tx.select().from(checkoutIntents).where(eq(checkoutIntents.id, id)).for("update").limit(1))[0];
    if (!locked || locked.status !== "pending" || locked.expiresAt < new Date()) return null;
    const review = (await tx.select({ id: paymentAttempts.id }).from(paymentAttempts).where(and(eq(paymentAttempts.checkoutIntentId, id), eq(paymentAttempts.status, "needs_reconciliation"))).limit(1))[0];
    if (review) throw new Error("این پرداخت نیازمند بررسی بانکی است");
    const pending = (await tx.select().from(paymentAttempts).where(and(eq(paymentAttempts.checkoutIntentId, id), eq(paymentAttempts.status, "pending"))).limit(1))[0];
    if (pending?.paymentLink) return pending.paymentLink;
    await tx.insert(paymentAttempts).values({
      checkoutIntentId: id, orderId: null, provider: result.provider, trackId: result.trackId,
      amount: intent.totalAmount, amountRials: tomansToRials(intent.totalAmount),
      paymentLink: result.paymentUrl, status: "pending",
    });
    return result.paymentUrl;
  });
  if (!selected) throw new Error("نشست پرداخت منقضی شده است؛ لطفاً دوباره اقدام کنید");
  return { intentId: id, paymentLink: selected, totalAmount: intent.totalAmount };
}

export async function verifyIntentPayment(
  id: string, trackId: string, provider: PaymentProvider,
  verifyOverride?: (trackId: string, amount: number, provider: PaymentProvider) => Promise<PaymentVerifyResult>,
  forceGatewayCheck = false,
  automatic = false,
) {
  const database = requireDatabase();
  const attempt = (await database.select().from(paymentAttempts).where(and(eq(paymentAttempts.provider, provider), eq(paymentAttempts.trackId, trackId), eq(paymentAttempts.checkoutIntentId, id))).limit(1))[0];
  if (!attempt) return { success: false, error: "تلاش پرداخت برای این نشست یافت نشد" };
  const intent = (await database.select().from(checkoutIntents).where(eq(checkoutIntents.id, id)).limit(1))[0];
  if (!intent || attempt.amount !== intent.totalAmount || attempt.amountRials !== tomansToRials(intent.totalAmount)) {
    return { success: false, error: "مبلغ یا نشست پرداخت معتبر نیست" };
  }
  if (attempt.status === "paid" && attempt.orderId) {
    const prior = (await database.select().from(orders).where(eq(orders.id, attempt.orderId)).limit(1))[0];
    if (prior?.paymentStatus === "paid" && prior.customerId===intent.customerId &&
        intent.orderId===prior.id && prior.paymentTrackId===trackId && prior.paymentRefId===attempt.verifiedRef &&
        (await database.execute(sql`SELECT 1 FROM payment_review_ledger WHERE id=${attempt.id} AND linked AND evidence`)).rows.length) return { success: true, trackingCode: prior.trackingCode, refNumber: prior.paymentRefId };
    return {success:false,needsReconciliation:true,error:"ارتباط پرداخت با سفارش نیازمند بررسی است"};
  }

  const review = { success: false, needsReconciliation: true, error: "پرداخت نیازمند بررسی است؛ دوباره پرداخت نکنید" };
  // Unmarked sessions can only complete an ordinary live callback, never a replay or repair.
  if (!intent.recoveryV1 && (automatic || forceGatewayCheck || attempt.status !== "pending" ||
      intent.status !== "pending" || intent.orderId || attempt.orderId || intent.expiresAt <= new Date())) return review;
  const saved = attempt.rawGatewayResponse;
  if (attempt.status === "duplicate_paid") return review;
  const lateOnPaid = saved?.reason === "late_payment" && intent.status === "paid" && !!intent.orderId;
  if (attempt.status === "needs_reconciliation" && saved?.reason !== "finalization_failed" && !lateOnPaid) return review;
  const resume = !forceGatewayCheck && attempt.status === "needs_reconciliation" && (saved?.reason === "finalization_failed" || lateOnPaid) && saved &&
    saved.rawAmountRials === attempt.amountRials && typeof saved.resultCode === "number" && [100, provider === "zibal" ? 201 : 101].includes(saved.resultCode) && !!attempt.verifiedRef.trim();
  const verified: PaymentVerifyResult = resume
    ? { success: true, refNumber: attempt.verifiedRef, rawAmountRials: attempt.amountRials, resultCode: Number(saved?.resultCode), paidAt: typeof saved?.paidAt === "string" ? new Date(saved.paidAt) : undefined }
    : verifyOverride
    ? await verifyOverride(trackId, intent.totalAmount, provider)
    : await verifyPayment(provider, trackId, intent.totalAmount);
  if(verified.unavailable) return {...review,gatewayUnavailable:true};
  if(verified.invalidEvidence){
    await database.update(paymentAttempts).set({status:"needs_reconciliation",
      rawGatewayResponse:{reason:"invalid_gateway_evidence",resultCode:verified.resultCode},updatedAt:new Date()
    }).where(and(eq(paymentAttempts.id,attempt.id),eq(paymentAttempts.status,"pending")));
    return review;
  }
  if (forceGatewayCheck && attempt.verifiedRef && verified.refNumber !== attempt.verifiedRef) return review;
  if (!verified.success) {
    if (verified.confirmedFailure) {
      await database.update(paymentAttempts).set({ status: "failed", rawGatewayResponse: { resultCode: verified.resultCode }, updatedAt: new Date() })
        .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "pending")));
    }
    if (!verified.confirmedFailure || attempt.status === "needs_reconciliation") return review;
    return { success: false, error: verified.error || "پرداخت تأیید نشد" };
  }
  if (![100,provider==="zibal"?201:101].includes(verified.resultCode) ||
      verified.refNumber?.trim() !== verified.refNumber || verified.refNumber === "0" ||
      !Number.isSafeInteger(verified.rawAmountRials) || verified.rawAmountRials !== tomansToRials(intent.totalAmount) || !verified.refNumber?.trim()) {
    await database.update(paymentAttempts).set({ status: "needs_reconciliation", rawGatewayResponse: { reason: "amount_or_reference_mismatch" }, updatedAt: new Date() }).where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "pending")));
    return { success: false, needsReconciliation: true, error: "مبلغ یا کد مرجع پرداخت با نشست مطابقت ندارد؛ بررسی بانکی لازم است" };
  }

  try {
    // Commit bank evidence independently so a rolled-back order can be recovered.
    if (!resume) {
      await database.transaction(async (tx: any) => {
        const [parent] = await tx.select().from(checkoutIntents).where(eq(checkoutIntents.id, id)).for("update");
        const [row] = await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)).for("update");
        if (!parent || !row || row.provider!==provider || row.trackId!==trackId || row.checkoutIntentId!==id ||
            parent.customerId!==intent.customerId || parent.totalAmount!==row.amount || row.amountRials!==verified.rawAmountRials ||
            row.status === "paid" || row.status === "duplicate_paid") return;
        const legacy = row.status === "needs_reconciliation" && row.rawGatewayResponse?.reason === "finalization_failed" && !row.verifiedRef;
        if (!legacy && !["pending", "failed"].includes(row.status)) return;
        const late = row.status === "failed" || (parent.status !== "paid" &&
          (!["pending", "expired"].includes(parent.status) || row.createdAt > parent.expiresAt));
        await tx.update(paymentAttempts).set({
          status: "needs_reconciliation", verifiedRef: verified.refNumber, updatedAt: new Date(),
          rawGatewayResponse: { reason: late ? "late_payment" : "finalization_failed",
            resultCode: verified.resultCode, rawAmountRials: verified.rawAmountRials, paidAt: verified.paidAt?.toISOString() },
        }).where(eq(paymentAttempts.id, row.id));
      });
    }
    const result = await database.transaction(async (tx: any) => {
      // Lock the parent first: concurrent callbacks for different attempts serialize here.
      const fresh = (await tx.select().from(checkoutIntents).where(eq(checkoutIntents.id, id)).for("update").limit(1))[0];
      const payment = (await tx.select().from(paymentAttempts).where(eq(paymentAttempts.id, attempt.id)).for("update").limit(1))[0];
      if (!fresh || !payment || payment.provider!==provider || payment.trackId!==trackId || fresh.customerId!==intent.customerId || payment.checkoutIntentId !== id || payment.amountRials !== verified.rawAmountRials) {
        return { success: false, error: "نشست یا تلاش پرداخت تغییر کرده است" };
      }
      if (payment.status !== "paid" && (payment.status !== "needs_reconciliation" ||
          (payment.rawGatewayResponse?.reason !== "finalization_failed" &&
           !(payment.rawGatewayResponse?.reason === "late_payment" && fresh.status === "paid" && fresh.orderId)) || payment.verifiedRef !== verified.refNumber ||
          payment.rawGatewayResponse.rawAmountRials !== verified.rawAmountRials || fresh.totalAmount !== payment.amount)) return review;
      if (fresh.status === "paid" && fresh.orderId) {
        const previous = (await tx.select().from(orders).where(eq(orders.id, fresh.orderId)).limit(1))[0];
        if (payment.status !== "paid") {
          if (payment.orderId || !previous || previous.customerId !== fresh.customerId ||
              !(await tx.execute(sql`SELECT 1 FROM payment_review_ledger WHERE order_id=${fresh.orderId}
                AND checkout_intent_id=${id} AND linked AND evidence`)).rows.length) return review;
          if (await referenceInUse(tx, provider, verified.refNumber!, payment.id)) {
            await tx.update(paymentAttempts).set({
              rawGatewayResponse: { ...payment.rawGatewayResponse, reason: "reference_conflict" },
              updatedAt: new Date(),
            }).where(eq(paymentAttempts.id, payment.id));
            return review;
          }
          await tx.update(paymentAttempts).set({ status: "duplicate_paid", verifiedRef: verified.refNumber, updatedAt: new Date() }).where(eq(paymentAttempts.id, payment.id));
          return { success: false, needsReconciliation: true, error: "پرداخت دوم برای این خرید ثبت شده و نیازمند بررسی و استرداد است" };
        }
        if(!previous || payment.orderId!==fresh.orderId || previous.customerId!==fresh.customerId ||
           !(await tx.execute(sql`SELECT 1 FROM payment_review_ledger WHERE id=${payment.id} AND linked AND evidence`)).rows.length) return review;
        return { success: true, trackingCode: previous.trackingCode, refNumber: previous.paymentRefId };
      }
      if (!["pending", "expired"].includes(fresh.status) || fresh.orderId || payment.orderId || payment.status === "paid" || payment.provider !== provider || payment.trackId !== trackId || fresh.customerId !== intent.customerId) return review;
      if (await referenceInUse(tx,provider,verified.refNumber!,payment.id)) {
        await tx.update(paymentAttempts).set({ rawGatewayResponse: { ...payment.rawGatewayResponse, reason: "reference_conflict" } }).where(eq(paymentAttempts.id, payment.id));
        return review;
      }
      const data = fresh.orderData as CheckoutSnapshot;
      if(!consistentSnapshot(data,fresh.totalAmount) ||
          JSON.stringify(data)!==JSON.stringify(intent.orderData)){
        await tx.update(paymentAttempts).set({
          rawGatewayResponse:{...payment.rawGatewayResponse,reason:"snapshot_invalid"},updatedAt:new Date()
        }).where(eq(paymentAttempts.id,payment.id));
        return review;
      }
      const now = verified.paidAt || new Date();
      const trackingCode = `AKM-${crypto.randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
      const order = (await tx.insert(orders).values({
        orderType:data.orderType,items:data.items,customerName:data.customerName,
        customerPhone:data.customerPhone,customerAddress:data.customerAddress,
        customerProvince:data.customerProvince,customerCity:data.customerCity,
        postalCode:data.postalCode,notes:data.notes,
        customerId: fresh.customerId, trackingCode, totalAmount: fresh.totalAmount,
        status: "pending", paymentStatus: "paid", paymentMethod: "online",
        paymentLink: payment.paymentLink, paymentRefId: verified.refNumber,
        paymentTrackId: trackId, paidAt: now, createdAt: now, updatedAt: now,
      }).returning())[0];
      const settlement = {
        smsPending: true,
        resultCode: verified.resultCode, rawAmountRials: verified.rawAmountRials,
        paidAt: verified.paidAt?.toISOString(),
        finalizedBy: automatic && forceGatewayCheck ? "historical" : forceGatewayCheck ? "admin" : automatic ? "worker" : resume ? "resumed" : "callback",
      };
      await tx.update(paymentAttempts).set({ status: "paid", orderId: order.id, verifiedRef: verified.refNumber, rawGatewayResponse: settlement, updatedAt: now }).where(eq(paymentAttempts.id, payment.id));
      await tx.update(checkoutIntents).set({ status: "paid", orderId: order.id, updatedAt: now }).where(eq(checkoutIntents.id, id));
      return { success: true, trackingCode, refNumber: verified.refNumber };
    });
    if (result.success) await scheduleCommittedPaymentSms(attempt.id);
    return result;
  } catch {
    // The attempt stays recoverable; a verified payment is never silently discarded.
    console.error("Paid checkout finalization requires reconciliation");
    await database.update(paymentAttempts).set({ status: "needs_reconciliation", rawGatewayResponse: { reason: "finalization_failed" }, updatedAt: new Date() })
      .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "pending"))).catch(() => {});
    return { success: false, needsReconciliation: true, error: "پرداخت تأیید شد اما ثبت نهایی نیازمند بررسی است؛ دوباره پرداخت نکنید" };
  }
}

