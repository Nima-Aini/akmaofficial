CREATE OR REPLACE VIEW payment_review_ledger AS
SELECT a.id,a.order_id,a.checkout_intent_id, r.tries,r.checked_at,r.outcome, a.provider,a.track_id,a.verified_ref,a.status,a.amount,a.created_at,a.updated_at,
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
          AND (i.id IS NULL OR (i.order_id=o.id AND i.customer_id=o.customer_id AND i.status='paid')),false) linked
      FROM payment_attempts a LEFT JOIN payment_rechecks r ON r.attempt_id=a.id LEFT JOIN checkout_intents i ON i.id=a.checkout_intent_id
      LEFT JOIN orders o ON o.id=a.order_id
;

CREATE OR REPLACE VIEW payment_current_issues AS
SELECT 'attempt'::text AS subject,id AS subject_id,
  CASE WHEN status='duplicate_paid' THEN 'duplicate'
       WHEN reason IN ('amount_or_reference_mismatch','reference_conflict') THEN reason
       WHEN evidence AND order_id IS NULL THEN 'missing_order'
       WHEN status='paid' THEN 'broken_link'
       WHEN reason='finalization_failed' THEN 'finalization'
       WHEN status='pending' THEN 'overdue'
       ELSE 'review' END AS kind
FROM payment_review_ledger
WHERE status IN ('duplicate_paid','needs_reconciliation')
   OR (status='paid' AND NOT (linked AND evidence))
   OR (status='pending' AND (tries>=5 OR created_at<now()-interval '1 hour'))
UNION ALL
SELECT 'order',o.id,'missing_evidence' FROM orders o
WHERE o.payment_status='paid' AND NOT EXISTS (
  SELECT 1 FROM payment_review_ledger a WHERE a.order_id=o.id AND a.linked AND a.evidence
)
UNION ALL
SELECT 'worker',0,'unhealthy' FROM payment_worker_health
WHERE failures>=2 OR coalesce(succeeded,attempted)<now()-interval '3 minutes';

CREATE TABLE IF NOT EXISTS payment_incidents (
  id bigserial PRIMARY KEY,
  subject text NOT NULL,
  subject_id integer NOT NULL,
  kind text NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS payment_incident_active ON payment_incidents(subject,subject_id,kind)
  WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS payment_incident_history ON payment_incidents(subject,subject_id,opened_at DESC);
