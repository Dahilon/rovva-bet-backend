CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  competition_id TEXT,
  competition_name TEXT,
  home_team TEXT NOT NULL,
  away_team TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ,
  status TEXT NOT NULL,
  home_score INTEGER,
  away_score INTEGER,
  last_updated_at TIMESTAMPTZ,
  UNIQUE(provider, provider_event_id)
);

CREATE TABLE IF NOT EXISTS markets (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  provider_market_id TEXT,
  type TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS selections (
  id TEXT PRIMARY KEY,
  market_id TEXT NOT NULL REFERENCES markets(id),
  provider_selection_id TEXT,
  outcome TEXT NOT NULL,
  label TEXT NOT NULL,
  UNIQUE(market_id, outcome)
);

CREATE TABLE IF NOT EXISTS quotes (
  id TEXT PRIMARY KEY,
  selection_id TEXT NOT NULL REFERENCES selections(id),
  version INTEGER NOT NULL,
  odds NUMERIC(12, 4) NOT NULL CHECK (odds > 1),
  quoted_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS wallets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  currency TEXT NOT NULL CHECK (currency = 'ETB'),
  balance_minor BIGINT NOT NULL CHECK (balance_minor >= 0),
  opening_balance_minor BIGINT NOT NULL CHECK (opening_balance_minor >= 0)
);

CREATE TABLE IF NOT EXISTS bets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  event_id TEXT NOT NULL REFERENCES events(id),
  quote_id TEXT NOT NULL REFERENCES quotes(id),
  provider_bet_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  outcome TEXT NOT NULL CHECK (outcome IN ('home', 'draw', 'away')),
  odds NUMERIC(12, 4) NOT NULL CHECK (odds > 1),
  stake_minor BIGINT NOT NULL CHECK (stake_minor > 0),
  potential_return_minor BIGINT NOT NULL CHECK (potential_return_minor >= stake_minor),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'live', 'won', 'lost', 'void', 'cancelled', 'cashed_out', 'under_review', 'corrected')),
  accepted_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  settled_at TIMESTAMPTZ,
  settlement_reason TEXT
);

CREATE TABLE IF NOT EXISTS ledger_entries (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES wallets(id),
  bet_id TEXT REFERENCES bets(id),
  type TEXT NOT NULL,
  amount_minor BIGINT NOT NULL,
  balance_after_minor BIGINT NOT NULL CHECK (balance_after_minor >= 0),
  created_at TIMESTAMPTZ NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS settlements (
  id TEXT PRIMARY KEY,
  bet_id TEXT NOT NULL REFERENCES bets(id),
  result TEXT NOT NULL CHECK (result IN ('won', 'lost', 'void', 'cancelled', 'cashed_out', 'corrected')),
  credit_minor BIGINT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS settlements_one_final_result_idx ON settlements(bet_id) WHERE result <> 'corrected';

CREATE TABLE IF NOT EXISTS squads (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS squad_members (
  squad_id TEXT NOT NULL REFERENCES squads(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (squad_id, user_id)
);

CREATE TABLE IF NOT EXISTS squad_posts (
  id TEXT PRIMARY KEY,
  squad_id TEXT NOT NULL REFERENCES squads(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  bet_id TEXT REFERENCES bets(id),
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

INSERT INTO users (id, name, created_at)
VALUES ('demo-user', 'Demo Player', '2026-09-27T12:00:00.000Z')
ON CONFLICT (id) DO NOTHING;

INSERT INTO wallets (id, user_id, currency, balance_minor, opening_balance_minor)
VALUES ('demo-wallet', 'demo-user', 'ETB', 100000, 100000)
ON CONFLICT (id) DO NOTHING;
