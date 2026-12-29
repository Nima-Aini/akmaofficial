import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "@/db";
import { checkoutIntents, orders, paymentAttempts } from "@/db/schema";
import { getCurrentCustomer } from "@/lib/customer-auth";
import Result from "./result";

export const dynamic = "force-dynamic";

export default async function PaymentResultPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { trackingCode, trackId, status, intent, provider } = await searchParams;
  const customer = await getCurrentCustomer();
  if(status!=="success"){
    const id=typeof intent==="string"?intent:"";
    if(status==="failed" && pool && customer && typeof trackId==="string" &&
        (provider==="zibal" || provider==="zarinpal")){
      const {rowCount}=await pool.query(`
        SELECT 1 FROM payment_attempts a
        LEFT JOIN checkout_intents i ON i.id=a.checkout_intent_id
        LEFT JOIN orders o ON o.id=a.order_id
        WHERE a.provider=$1 AND a.track_id=$2 AND a.status='failed'
          AND ( (i.id=$3 AND i.customer_id=$4 AND i.order_id IS NULL AND i.status<>'paid')
            OR ($3='' AND a.checkout_intent_id IS NULL AND o.customer_id=$4 AND o.tracking_code=$5 AND o.payment_status='pending'))
          AND NOT EXISTS (SELECT 1 FROM payment_attempts b WHERE
            (b.checkout_intent_id=i.id OR b.order_id=o.id) AND b.status NOT IN ('failed','superseded'))
        LIMIT 1`,[provider,trackId,id,customer.id,typeof trackingCode==="string"?trackingCode:""]);
      if(rowCount) return <Result />;
    }
    return <Result intent={id} review />;
  }
  if (!db || !customer || typeof trackingCode !== "string" || !trackingCode ||
      typeof trackId !== "string" || !trackId) return <Result review />;
  const [receipt] = await db.select({
    trackingCode: orders.trackingCode, ref: orders.paymentRefId, trackId: orders.paymentTrackId,
    intentId: checkoutIntents.id, mode: orders.orderType, items: orders.items,
  }).from(orders).innerJoin(paymentAttempts, and(
    eq(paymentAttempts.orderId, orders.id), eq(paymentAttempts.trackId, orders.paymentTrackId),
    eq(paymentAttempts.verifiedRef, orders.paymentRefId), eq(paymentAttempts.amount, orders.totalAmount),
    eq(paymentAttempts.status, "paid"),
  )).leftJoin(checkoutIntents, and(
    eq(checkoutIntents.id, paymentAttempts.checkoutIntentId), eq(checkoutIntents.orderId, orders.id),
    eq(checkoutIntents.customerId, customer.id), eq(checkoutIntents.status, "paid"),
  )).where(and(eq(orders.customerId, customer.id), eq(orders.trackingCode, trackingCode),
    eq(orders.paymentTrackId, trackId), eq(orders.paymentStatus, "paid"),
    sql`EXISTS (SELECT 1 FROM payment_review_ledger l WHERE l.id=${paymentAttempts.id} AND l.linked AND l.evidence)`)).limit(1);
  if (!receipt?.ref) return <Result review />;
  return <Result receipt={{ ...receipt, items: receipt.items.map(
    ({ productId, quantity }: { productId: number; quantity: number }) => ({ productId, quantity })
  ) }} />;
}
