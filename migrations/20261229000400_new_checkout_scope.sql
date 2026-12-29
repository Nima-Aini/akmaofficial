-- Only new application inserts opt in. Never backfill, including on rollback.
SET LOCAL lock_timeout='2s';
ALTER TABLE checkout_intents ADD COLUMN IF NOT EXISTS recovery_v1 boolean;
