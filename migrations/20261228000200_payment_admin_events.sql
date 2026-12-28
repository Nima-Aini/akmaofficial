CREATE TABLE IF NOT EXISTS payment_admin_events (
  id bigserial PRIMARY KEY,
  attempt_id integer NOT NULL REFERENCES payment_attempts(id),
  actor text NOT NULL,
  action text NOT NULL CHECK (action IN ('note','refund_review','recover')),
  note text NOT NULL DEFAULT '' CHECK (length(note)<=800),
  created_at timestamptz NOT NULL DEFAULT now(),
  outcome text NOT NULL DEFAULT 'requested',
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS payment_admin_history ON payment_admin_events(attempt_id,created_at DESC);
CREATE INDEX IF NOT EXISTS payment_admin_rate ON payment_admin_events(actor,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS payment_refund_review_once ON payment_admin_events(attempt_id) WHERE action='refund_review';
