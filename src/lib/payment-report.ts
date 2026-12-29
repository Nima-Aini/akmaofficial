import { pool } from "@/db";
import { requireAdmin } from "@/lib/auth";

export const states: Record<string,string> = {
  pending:"در انتظار", paid:"پرداخت‌شده", failed:"ناموفق", duplicate_paid:"تکراری",
  needs_reconciliation:"نیازمند بررسی", superseded:"جایگزین‌شده"
};
export async function paymentReport(q: URLSearchParams) {
  if (!await requireAdmin()) return null;
  if (!pool) throw new Error("Database unavailable");
  const page = Math.max(1,Math.min(1000000,Math.trunc(Number(q.get("page"))) || 1));
  const day = (k:string) => {
    const v = q.get(k) || "";
    return /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v)) && Number(v.slice(0,4))>0 && new Date(v).toISOString().startsWith(v) ? v : null;
  };
  const args = [(q.get("q")||"").trim().slice(0,100).replace(/[۰-۹]/g,c=>String(c.charCodeAt(0)-1776)),
    q.get("provider")||"",q.get("mode")||"",q.get("status")||"",day("from"),day("to"),q.get("view")||"", (page-1)*25];
  const { rows:[report] } = await pool.query(`
    WITH ledger AS (
      SELECT a.*,
        EXISTS(SELECT 1 FROM payment_attempts src WHERE src.id=a.id AND
          src.raw_gateway_response->>'finalizedBy' IN ('worker','admin','resumed','historical')) recovered,
        EXISTS(SELECT 1 FROM payment_admin_events e WHERE e.attempt_id=a.id AND e.action='refund_review') referred
      FROM payment_review_ledger a
      WHERE ($2='' OR a.provider=$2) AND ($4='' OR a.status=$4)
        AND ($5::date IS NULL OR a.created_at >= $5::date) AND ($6::date IS NULL OR a.created_at < $6::date+1)
    ), filtered AS (
      SELECT * FROM ledger WHERE ($3='' OR mode=$3)
      AND ($1='' OR strpos(lower(concat_ws(' ',customer,phone,track_id,verified_ref,tracking_code)),lower($1))>0)
      AND CASE $7 WHEN 'missing' THEN evidence AND tracking_code IS NULL
        WHEN 'linked' THEN linked WHEN 'unlinked' THEN tracking_code IS NULL
        WHEN 'refund' THEN referred WHEN 'issue' THEN (status='pending' AND (tries>=5 OR created_at<now()-interval '1 hour')) OR status IN ('duplicate_paid','needs_reconciliation') OR (status='paid' AND NOT (linked AND evidence))
        ELSE true END
    ), order_rows AS (
      SELECT o.id,o.total_amount,o.order_type AS mode,
        coalesce(binding.provider,'unknown') AS provider,binding.provider IS NULL AS unproven
      FROM orders o
      LEFT JOIN (
        SELECT order_id,CASE WHEN count(*)=1 THEN min(provider) END provider
        FROM payment_review_ledger WHERE evidence AND linked GROUP BY order_id
      ) binding ON binding.order_id=o.id
      WHERE o.payment_status='paid'
        AND ($5::date IS NULL OR coalesce(o.paid_at,o.created_at)>=$5::date)
        AND ($6::date IS NULL OR coalesce(o.paid_at,o.created_at)<$6::date+1)
        AND ($3='' OR o.order_type=$3)
        AND ($2='' OR binding.provider=$2)
        AND ((($1='' OR strpos(lower(concat_ws(' ',o.customer_name,o.customer_phone,o.payment_track_id,o.payment_ref_id,o.tracking_code)),lower($1))>0)
          AND $4='' AND $7='') OR EXISTS(SELECT 1 FROM filtered f WHERE f.order_id=o.id))
    ), groups AS (
      SELECT provider,mode,count(*) FILTER(WHERE evidence) AS confirmed,
        coalesce(sum(amount) FILTER(WHERE evidence),0) AS confirmed_total,
        count(*) FILTER(WHERE evidence AND order_id IS NULL) AS missing,
        count(*) FILTER(WHERE status='duplicate_paid') AS duplicates,
        count(*) FILTER(WHERE reason='amount_or_reference_mismatch') AS mismatches,
        count(*) FILTER(WHERE status IN ('pending','needs_reconciliation')) AS unresolved,
        count(*) FILTER(WHERE referred) AS referrals,
        count(DISTINCT order_id) FILTER(WHERE linked AND evidence AND recovered) AS recovered,
        0::bigint AS paid_orders,0::numeric AS order_total,0::bigint AS unproven
      FROM filtered GROUP BY provider,mode
      UNION ALL
      SELECT provider,mode,0,0,0,0,0,0,0,0,count(*),sum(total_amount),count(*) FILTER(WHERE unproven)
      FROM order_rows GROUP BY provider,mode
    ), summary AS (
      SELECT provider,mode,sum(confirmed)::text confirmed,sum(confirmed_total)::text confirmed_total,
        sum(missing)::text missing,sum(duplicates)::text duplicates,sum(mismatches)::text mismatches,
        sum(unresolved)::text unresolved,sum(referrals)::text referrals,sum(recovered)::text recovered,
        sum(paid_orders)::text paid_orders,sum(order_total)::text order_total,sum(unproven)::text unproven
      FROM groups GROUP BY provider,mode ORDER BY provider,mode
    )
    SELECT (SELECT coalesce(json_agg(summary),'[]') FROM summary) breakdown,
      (SELECT count(*) FROM order_rows) paid_orders,
      (SELECT coalesce(sum(total_amount),0) FROM order_rows) order_total,
      (SELECT count(*) FROM order_rows WHERE unproven) unproven,
      count(DISTINCT order_id) FILTER(WHERE linked AND evidence AND recovered) recovered,
      (SELECT row_to_json(h) FROM (SELECT *,
        (SELECT count(*) FROM payment_check_events WHERE started>=payment_worker_health.attempted
          AND outcome='gateway_unavailable') gateway_errors,
        (SELECT count(*) FROM payment_attempts WHERE status IN ('pending','needs_reconciliation')) backlog,
        (SELECT min(created_at) FROM payment_attempts WHERE status IN ('pending','needs_reconciliation')) oldest,
        succeeded IS NULL OR succeeded<now()-interval '3 minutes' AS stale FROM payment_worker_health WHERE singleton) h) health,
      count(*) FILTER(WHERE referred) referrals,
      count(*) FILTER(WHERE reason='amount_or_reference_mismatch') mismatches,
      count(*) total,count(*) FILTER(WHERE evidence) verified,
      coalesce(sum(amount) FILTER(WHERE evidence),0) verified_amount,
      count(*) FILTER(WHERE evidence AND tracking_code IS NULL) missing,
      count(*) FILTER(WHERE status='pending') pending,count(*) FILTER(WHERE status='failed') failed,
      count(*) FILTER(WHERE status='duplicate_paid') duplicates,
      count(*) FILTER(WHERE status='needs_reconciliation') review,
      count(*) FILTER(WHERE linked AND evidence) matched,
      (SELECT coalesce(json_agg(t),'[]') FROM (SELECT * FROM filtered ORDER BY created_at DESC,id DESC LIMIT 25 OFFSET $8) t) entries
    FROM filtered`,args);
  return {...report,page};
}
export function csvCell(value:unknown) {
  const s = String(value ?? "").replace(/[\r\n\t]/g," ");
  return '"' + (/^\s*[=+@-]/.test(s) ? "'" : "") + s.replaceAll('"','""') + '"';
}

export const financialColumns:Record<string,string>={
  confirmed:"تعداد پرداخت با شواهد",confirmed_total:"مبلغ پرداخت با شواهد (تومان)",
  paid_orders:"سفارش پرداخت‌شده",order_total:"مبلغ سفارش‌ها (تومان)",unproven:"سفارش بدون شواهد منطبق",
  missing:"پرداخت بدون سفارش",duplicates:"تکراری",mismatches:"مغایرت مبلغ یا مرجع",
  unresolved:"بلاتکلیف",referrals:"ارجاع بررسی استرداد",recovered:"سفارش بازیابی‌شده"
};
export const groupLabel=(code:string)=>({retail:"تکی",wholesale:"عمده",zibal:"زیبال",zarinpal:"زرین‌پال"} as Record<string,string>)[code]||"نامشخص";
