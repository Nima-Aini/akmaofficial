CREATE TABLE IF NOT EXISTS payment_rechecks (
  attempt_id integer PRIMARY KEY REFERENCES payment_attempts(id),
  tries integer NOT NULL DEFAULT 0,
  checked_at timestamptz NOT NULL DEFAULT now(),
  next_check timestamptz NOT NULL DEFAULT now(),
  outcome text NOT NULL DEFAULT 'claimed'
);
CREATE TABLE IF NOT EXISTS payment_worker_health (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  attempted timestamptz NOT NULL DEFAULT now(),
  succeeded timestamptz,
  failures integer NOT NULL DEFAULT 0,
  examined integer NOT NULL DEFAULT 0,
  resolved integer NOT NULL DEFAULT 0,
  errors integer NOT NULL DEFAULT 0,
  elapsed_ms bigint NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS payment_check_events (
  attempt_id integer NOT NULL REFERENCES payment_attempts(id),
  sequence integer NOT NULL,
  started timestamptz NOT NULL DEFAULT now(),
  finished timestamptz,
  outcome text NOT NULL DEFAULT 'claimed',
  PRIMARY KEY(attempt_id,sequence)
);
