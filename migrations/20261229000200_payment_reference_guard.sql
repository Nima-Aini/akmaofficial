-- Fail closed if preflight finds historical collisions. Never rewrite evidence.
SET LOCAL lock_timeout='3s';
CREATE UNIQUE INDEX IF NOT EXISTS akma_paid_reference_guard
  ON payment_attempts(provider,btrim(verified_ref))
  WHERE status='paid' AND btrim(verified_ref)<>'';
CREATE UNIQUE INDEX IF NOT EXISTS akma_paid_checkout_guard
  ON payment_attempts(checkout_intent_id)
  WHERE status='paid' AND checkout_intent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS akma_paid_order_reference_lookup
  ON orders(btrim(payment_ref_id)) WHERE payment_status='paid';
