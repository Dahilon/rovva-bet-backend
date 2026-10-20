-- Durable bet-operation decisions (LAUNCH-1 task 1.4).
-- One row per deliberate placement attempt, scoped by owner, environment and execution source.
-- A decision is terminal and immutable: accepted (ticket exists), rejected (definitive refusal, no ticket)
-- or cancelled (the customer abandoned an unresolved placement attempt; never a cancelled ticket).
-- Absence of a row is NOT a decision.
CREATE TABLE IF NOT EXISTS bet_operations (
  user_id TEXT NOT NULL REFERENCES users(id),
  environment TEXT NOT NULL,
  execution_source TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  -- 1 = canonicalBetRequest/sha256 as computed by server/index.js; 0 = copied unchanged from a pre-014 ticket.
  fingerprint_version SMALLINT NOT NULL DEFAULT 1,
  request_fingerprint TEXT,
  state TEXT NOT NULL CHECK (state IN ('accepted', 'rejected', 'cancelled')),
  reason_code TEXT,
  message TEXT,
  http_status SMALLINT,
  bet_id TEXT REFERENCES bets(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, environment, execution_source, operation_key),
  CONSTRAINT bet_operations_accepted_has_ticket CHECK ((state = 'accepted') = (bet_id IS NOT NULL)),
  CONSTRAINT bet_operations_declined_has_reason CHECK (state = 'accepted' OR reason_code IS NOT NULL),
  CONSTRAINT bet_operations_key_shape CHECK (operation_key ~ '^[A-Za-z0-9:_-]{8,120}$')
);

CREATE INDEX IF NOT EXISTS bet_operations_bet_idx ON bet_operations (bet_id) WHERE bet_id IS NOT NULL;

-- A terminal decision never changes. Rows go away only when their owner is purged (simulation cleanup deletes them first).
CREATE OR REPLACE FUNCTION bet_operations_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'bet_operations decisions are immutable (%)', OLD.operation_key USING ERRCODE = 'integrity_constraint_violation';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS bet_operations_no_update ON bet_operations;
CREATE TRIGGER bet_operations_no_update BEFORE UPDATE ON bet_operations
  FOR EACH ROW EXECUTE FUNCTION bet_operations_immutable();

-- Existing accepted tickets become accepted operations. Fingerprints are copied exactly as recorded (possibly NULL)
-- and marked version 0: they are never recomputed or reinterpreted. Keys outside the new shape stay readable
-- through the bets table fallback and are not backfilled.
INSERT INTO bet_operations (user_id, environment, execution_source, operation_key, fingerprint_version, request_fingerprint, state, bet_id, created_at, resolved_at)
SELECT user_id, 'local', 'rovva_fake_money_demo', idempotency_key, 0, request_fingerprint, 'accepted', id, accepted_at, accepted_at
FROM bets
WHERE idempotency_key ~ '^[A-Za-z0-9:_-]{8,120}$'
ON CONFLICT DO NOTHING;
