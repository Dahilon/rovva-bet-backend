ALTER TABLE bets ADD COLUMN IF NOT EXISTS request_fingerprint TEXT;

-- Keys identify one request per account, not one request globally.
ALTER TABLE bets DROP CONSTRAINT IF EXISTS bets_idempotency_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS bets_user_id_idempotency_key_idx
  ON bets (user_id, idempotency_key);
