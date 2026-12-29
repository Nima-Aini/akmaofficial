import { sql } from "drizzle-orm";

// Called after locking the target attempt. Serialize different checkouts and legacy
// order settlements before either can claim the same provider reference.
export async function referenceInUse(tx:any, provider:string, reference:string, attemptId:number) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(17107,hashtext(${provider + ":" + reference}))`);
  const result=await tx.execute(sql`SELECT EXISTS (
    SELECT 1 FROM payment_attempts WHERE provider=${provider} AND btrim(verified_ref)=${reference}
      AND id<>${attemptId} AND status IN ('paid','duplicate_paid')
    UNION ALL
    SELECT 1 FROM orders o WHERE payment_status='paid' AND btrim(payment_ref_id)=${reference}
      AND NOT EXISTS (SELECT 1 FROM payment_attempts p WHERE p.order_id=o.id AND p.status='paid'
        AND p.provider IN ('zibal','zarinpal') AND p.provider<>${provider}
        AND p.track_id=o.payment_track_id AND p.verified_ref=o.payment_ref_id)
  ) AS occupied`);
  return result.rows[0].occupied===true;
}
