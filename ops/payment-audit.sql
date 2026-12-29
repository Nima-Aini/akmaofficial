-- Aggregate release compatibility only. Must work before recovery_v1 exists.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '1s';
SELECT count(*) AS pending_direct_order_attempts
FROM payment_attempts
WHERE status='pending' AND order_id IS NOT NULL AND checkout_intent_id IS NULL;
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
