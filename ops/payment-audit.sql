-- Run with a read-only role against a consistent snapshot. No gateway calls.
-- These are local evidence candidates, never proof of settlement or bank deposits.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';
WITH attempts AS (
  SELECT a.*, i.expires_at, i.total_amount, i.order_id AS intent_order,
    i.order_data->>'orderType' AS mode, o.id AS linked,
    count(*) FILTER (WHERE a.verified_ref <> '') OVER
      (PARTITION BY a.provider, a.verified_ref) AS ref_count
  FROM payment_attempts a
  LEFT JOIN checkout_intents i ON i.id = a.checkout_intent_id
  LEFT JOIN orders o ON o.id = a.order_id
)
SELECT provider, mode, status, count(*) AS attempts,
  count(*) FILTER (WHERE linked IS NULL) AS missing_order,
  count(*) FILTER (WHERE linked IS NULL AND expires_at <= now()) AS expired_unlinked,
  count(*) FILTER (WHERE linked IS NULL AND verified_ref <> ''
    AND raw_gateway_response->>'rawAmountRials' = amount_rials::text
    AND amount_rials::numeric = amount::numeric * 10 AND amount = total_amount) AS evidence_candidates,
  count(*) FILTER (WHERE ref_count > 1) AS repeated_reference_rows,
  count(*) FILTER (WHERE raw_gateway_response->>'reason' = 'finalization_failed') AS finalization_flags,
  count(*) FILTER (WHERE amount_rials::numeric <> amount::numeric * 10
    OR amount <> total_amount) AS amount_conflicts,
  count(*) FILTER (WHERE status='paid' AND checkout_intent_id IS NOT NULL
    AND intent_order IS DISTINCT FROM linked) AS broken_links,
  min(created_at) FILTER (WHERE linked IS NULL AND status IN
    ('pending','needs_reconciliation','duplicate_paid','paid')) AS oldest_unresolved
FROM attempts GROUP BY provider, mode, status ORDER BY 1,2,3;
SELECT count(*) AS intents_without_attempt FROM checkout_intents i
WHERE i.order_id IS NULL AND NOT EXISTS
  (SELECT 1 FROM payment_attempts a WHERE a.checkout_intent_id=i.id);
SELECT order_type, count(*) AS paid_without_matching_evidence
FROM orders o WHERE payment_status='paid' AND NOT EXISTS (
  SELECT 1 FROM payment_attempts a WHERE a.order_id=o.id AND a.status='paid'
  AND a.verified_ref <> '' AND a.verified_ref=o.payment_ref_id AND a.track_id=o.payment_track_id
  AND a.amount=o.total_amount AND a.amount_rials::numeric=o.total_amount::numeric*10
  AND a.raw_gateway_response->>'rawAmountRials'=a.amount_rials::text
) GROUP BY order_type;
SELECT status, count(*) FROM sms_notifications WHERE kind='payment_success' GROUP BY status;
-- Both groups must be empty before applying the paid reference and intent indexes.
SELECT count(*) AS duplicate_paid_reference_groups FROM (
  SELECT provider,btrim(verified_ref) FROM payment_attempts
  WHERE status='paid' AND btrim(verified_ref)<>''
  GROUP BY provider,btrim(verified_ref) HAVING count(*)>1
) clashes;
SELECT count(*) AS duplicate_paid_intent_groups FROM (
  SELECT checkout_intent_id FROM payment_attempts
  WHERE status='paid' AND checkout_intent_id IS NOT NULL
  GROUP BY checkout_intent_id HAVING count(*)>1
) clashes;
ROLLBACK;
