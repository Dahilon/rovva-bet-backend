-- Customer support request foundation.
-- Requests are investigative records only: they never move money or change bets.
CREATE TABLE IF NOT EXISTS support_requests (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  topic TEXT NOT NULL CHECK (topic IN ('bet','wallet','account','technical','responsible_play','casino','other')),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 80),
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 4000),
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted','in_review','needs_information','resolved')),
  bet_id TEXT REFERENCES bets(id),
  transaction_id TEXT REFERENCES financial_transactions(id),
  source_page TEXT CHECK (source_page IS NULL OR length(source_page) BETWEEN 1 AND 120),
  locale TEXT NOT NULL DEFAULT 'en' CHECK (locale IN ('en','am')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (topic <> 'bet' OR bet_id IS NOT NULL OR transaction_id IS NULL),
  CHECK (topic <> 'wallet' OR transaction_id IS NOT NULL OR bet_id IS NULL)
);

CREATE INDEX IF NOT EXISTS support_requests_user_idx ON support_requests (user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS support_requests_status_idx ON support_requests (status, updated_at DESC);

