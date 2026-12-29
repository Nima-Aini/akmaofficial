import { pool } from "@/db";
import { getCurrentCustomer } from "@/lib/customer-auth";

export const dynamic="force-dynamic";
export async function GET(req:Request) {
  const reply=(state:object,status=200)=>Response.json(state,{status,headers:{"Cache-Control":"private, no-store"}});
  const customer=await getCurrentCustomer();
  if(!customer) return reply({},401);
  const id=new URL(req.url).searchParams.get("intent");
  if(!id || !/^[0-9a-f-]{36}$/i.test(id)) return reply({},404);
  if(!pool) return reply({},503);
  const {rows:[row]}=await pool.query(`
    SELECT CASE
      WHEN i.status='paid' AND o.payment_status='paid' AND o.customer_id=i.customer_id
        AND o.total_amount=i.total_amount AND a.status='paid' AND a.order_id=o.id
        AND a.track_id=o.payment_track_id AND a.verified_ref=o.payment_ref_id THEN 'paid'
      WHEN a.status='needs_reconciliation' AND a.raw_gateway_response->>'reason'='finalization_failed'
        AND i.order_id IS NULL THEN 'verified'
      ELSE 'pending' END state,o.tracking_code,a.track_id
    FROM checkout_intents i LEFT JOIN orders o ON o.id=i.order_id
    LEFT JOIN payment_attempts a ON a.checkout_intent_id=i.id
      AND a.provider IN ('zibal','zarinpal') AND trim(a.verified_ref)<>'' AND trim(a.track_id)<>''
      AND a.amount=i.total_amount AND a.amount>0 AND a.amount_rials=a.amount::numeric*10
      AND a.raw_gateway_response->>'rawAmountRials'=a.amount_rials::text
      AND (a.raw_gateway_response->>'resultCode'='100' OR
        a.raw_gateway_response->>'resultCode'=CASE a.provider WHEN 'zibal' THEN '201' ELSE '101' END)
    WHERE i.id=$1 AND i.customer_id=$2
    ORDER BY (a.order_id=i.order_id) DESC NULLS LAST,a.id DESC LIMIT 1`,[id,customer.id]);
  if(!row) return reply({},404);
  return reply(row.state==="paid"?{state:"paid",trackingCode:row.tracking_code,trackId:row.track_id}:{state:row.state});
}
