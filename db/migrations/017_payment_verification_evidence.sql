-- Redacted observations, independent of later application success. No historical evidence is fabricated.
CREATE TABLE payment_verifications (
  id BIGSERIAL PRIMARY KEY,
  transaction_id TEXT NOT NULL REFERENCES financial_transactions(id),
  intent_id TEXT NOT NULL REFERENCES chapa_payment_intents(id),
  evidence_hash TEXT NOT NULL CHECK (evidence_hash ~ '^[0-9a-f]{64}$'),
  snapshot JSONB NOT NULL CHECK (snapshot->>'schemaVersion' = '1' AND snapshot->>'environment' = 'test'),
  observed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (transaction_id,evidence_hash)
);
CREATE INDEX payment_verifications_transaction_observed_idx ON payment_verifications (transaction_id,observed_at,id);
CREATE FUNCTION protect_payment_verification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Payment verification evidence is append-only';
END;
$$;
CREATE TRIGGER payment_verifications_immutable BEFORE UPDATE OR DELETE ON payment_verifications
FOR EACH ROW EXECUTE FUNCTION protect_payment_verification();
CREATE TRIGGER payment_verifications_no_truncate BEFORE TRUNCATE ON payment_verifications
FOR EACH STATEMENT EXECUTE FUNCTION protect_payment_verification();
