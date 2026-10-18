CREATE TABLE IF NOT EXISTS chapa_payment_intents (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  tx_ref TEXT NOT NULL UNIQUE,
  idempotency_key TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('deposit', 'withdrawal')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  status TEXT NOT NULL CHECK (status IN ('initializing', 'pending', 'success', 'failed')),
  checkout_url TEXT,
  provider_reference TEXT,
  provider_response JSONB NOT NULL DEFAULT '{}'::jsonb,
  funds_reserved BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(user_id, idempotency_key)
);

ALTER TABLE chapa_payment_intents ADD COLUMN IF NOT EXISTS funds_reserved BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS chapa_payment_intents_user_created_idx
  ON chapa_payment_intents(user_id, created_at DESC);
