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
      SELECT a.id, r.tries,r.checked_at,r.outcome, a.provider,a.track_id,a.verified_ref,a.status,a.amount,a.created_at,a.updated_at,
        a.raw_gateway_response->>'reason' reason, o.tracking_code,o.paid_at,
        coalesce(i.order_data->>'customerName',o.customer_name) customer,
        coalesce(i.order_data->>'customerPhone',o.customer_phone) phone,
        coalesce(i.order_data->>'orderType',o.order_type) mode,
        coalesce(a.status IN ('paid','duplicate_paid','needs_reconciliation')
          AND a.provider IN ('zibal','zarinpal') AND trim(a.verified_ref) <> '' AND trim(a.track_id)<>''
          AND a.amount>0 AND a.amount_rials=a.amount::numeric*10
          AND a.raw_gateway_response->>'rawAmountRials'=a.amount_rials::text
          AND (a.raw_gateway_response->>'resultCode'='100' OR
            (a.provider='zibal' AND a.raw_gateway_response->>'resultCode'='201') OR
            (a.provider='zarinpal' AND a.raw_gateway_response->>'resultCode'='101'))
          AND (i.id IS NULL OR i.total_amount=a.amount)
          AND coalesce(a.raw_gateway_response->>'reason','') IN ('','finalization_failed','late_payment'),false) evidence,
        coalesce(o.payment_status='paid' AND o.payment_ref_id=a.verified_ref AND o.payment_track_id=a.track_id
          AND o.total_amount=a.amount AND a.status='paid'
          AND (i.id IS NULL OR (i.order_id=o.id AND i.customer_id=o.customer_id)),false) linked
      FROM payment_attempts a LEFT JOIN payment_rechecks r ON r.attempt_id=a.id LEFT JOIN checkout_intents i ON i.id=a.checkout_intent_id
      LEFT JOIN orders o ON o.id=a.order_id
      WHERE ($2='' OR a.provider=$2) AND ($4='' OR a.status=$4)
        AND ($5::date IS NULL OR a.created_at >= $5::date) AND ($6::date IS NULL OR a.created_at < $6::date+1)
    ), filtered AS (
      SELECT * FROM ledger WHERE ($3='' OR mode=$3)
      AND ($1='' OR strpos(lower(concat_ws(' ',customer,phone,track_id,verified_ref,tracking_code)),lower($1))>0)
      AND CASE $7 WHEN 'missing' THEN evidence AND tracking_code IS NULL
        WHEN 'linked' THEN linked WHEN 'unlinked' THEN tracking_code IS NULL
        WHEN 'issue' THEN status IN ('duplicate_paid','needs_reconciliation') OR (status='paid' AND NOT (linked AND evidence))
        ELSE true END
    )
    SELECT (SELECT row_to_json(h) FROM (SELECT *,succeeded IS NULL OR succeeded<now()-interval '3 minutes' AS stale FROM payment_worker_health WHERE singleton) h) health,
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
