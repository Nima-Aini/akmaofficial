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
          AND coalesce(a.raw_gateway_response->>'reason','') IN ('','finalization_failed','late_payment','snapshot_invalid'),false) evidence,
        coalesce(o.payment_status='paid' AND o.payment_ref_id=a.verified_ref AND o.payment_track_id=a.track_id
          AND o.total_amount=a.amount AND a.status='paid'
          AND (i.id IS NULL OR (i.order_id=o.id AND i.customer_id=o.customer_id AND i.status='paid')),false) linked
      FROM payment_attempts a LEFT JOIN payment_rechecks r ON r.attempt_id=a.id LEFT JOIN checkout_intents i ON i.id=a.checkout_intent_id
      LEFT JOIN orders o ON o.id=a.order_id
;

