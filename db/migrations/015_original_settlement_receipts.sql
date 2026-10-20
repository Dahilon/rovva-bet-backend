-- Durable original-result evidence and stable receipt. Existing settlements are
-- deliberately not assigned fabricated provider identities or fingerprints.
CREATE TABLE original_settlement_receipts (
  user_id TEXT NOT NULL REFERENCES users(id),
  bet_id TEXT NOT NULL REFERENCES bets(id),
  environment TEXT NOT NULL,
  source TEXT NOT NULL,
  source_result_id TEXT NOT NULL,
  result_version INTEGER NOT NULL CHECK (result_version = 1),
  fingerprint_version INTEGER NOT NULL CHECK (fingerprint_version = 1),
  fingerprint TEXT NOT NULL,
  settlement_id TEXT NOT NULL REFERENCES settlements(id),
  receipt JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (environment, source, bet_id, source_result_id),
  UNIQUE (bet_id),
  UNIQUE (settlement_id)
);
CREATE INDEX original_settlement_receipts_owner_idx ON original_settlement_receipts(user_id, bet_id);
CREATE FUNCTION protect_original_settlement_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Original settlement receipts are immutable';
END;
$$;
CREATE TRIGGER original_settlement_receipts_immutable BEFORE UPDATE OR DELETE ON original_settlement_receipts
FOR EACH ROW EXECUTE FUNCTION protect_original_settlement_receipt();
