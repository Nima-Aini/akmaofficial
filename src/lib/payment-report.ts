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
    )
    SELECT (SELECT row_to_json(h) FROM (SELECT *,succeeded IS NULL OR succeeded<now()-interval '3 minutes' AS stale FROM payment_worker_health WHERE singleton) h) health,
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
