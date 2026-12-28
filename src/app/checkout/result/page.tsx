import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { checkoutIntents, orders, paymentAttempts } from "@/db/schema";
import { getCurrentCustomer } from "@/lib/customer-auth";
import Result from "./result";

export const dynamic = "force-dynamic";

export default async function PaymentResultPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { trackingCode, trackId, status, intent } = await searchParams;
  if (status !== "success") return <Result intent={typeof intent==="string"?intent:undefined} review={status !== "failed" && status !== "canceled"} />;
  const customer = await getCurrentCustomer();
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
    eq(orders.paymentTrackId, trackId), eq(orders.paymentStatus, "paid"))).limit(1);
  if (!receipt?.ref) return <Result review />;
  return <Result receipt={{ ...receipt, items: receipt.items.map(
    ({ productId, quantity }: { productId: number; quantity: number }) => ({ productId, quantity })
  ) }} />;
}
