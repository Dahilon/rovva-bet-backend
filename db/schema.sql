-- Rovva Bet development schema.
-- PostgreSQL schema reference for Rovva Bet.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  auth_provider TEXT,
  auth_subject TEXT,
  email TEXT,
  phone TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX users_auth_identity_idx
  ON users(auth_provider, auth_subject)
  WHERE auth_provider IS NOT NULL AND auth_subject IS NOT NULL;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE events (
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

CREATE TABLE markets (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  provider_market_id TEXT,
  type TEXT NOT NULL,
  status TEXT NOT NULL
);

CREATE TABLE selections (
  id TEXT PRIMARY KEY,
  market_id TEXT NOT NULL REFERENCES markets(id),
  provider_selection_id TEXT,
  outcome TEXT NOT NULL,
  label TEXT NOT NULL
);

CREATE TABLE quotes (
  id TEXT PRIMARY KEY,
  selection_id TEXT NOT NULL REFERENCES selections(id),
  version INTEGER NOT NULL,
  odds NUMERIC(12, 4) NOT NULL,
  quoted_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE wallets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  currency TEXT NOT NULL,
  balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (balance_minor >= 0),
  opening_balance_minor BIGINT NOT NULL DEFAULT 0 CHECK (opening_balance_minor >= 0)
);

CREATE TABLE bets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  event_id TEXT NOT NULL REFERENCES events(id),
  quote_id TEXT NOT NULL REFERENCES quotes(id),
  provider_bet_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  outcome TEXT NOT NULL,
  odds NUMERIC(12, 4) NOT NULL,
  stake_minor BIGINT NOT NULL,
  potential_return_minor BIGINT NOT NULL,
  status TEXT NOT NULL,
  accepted_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  settled_at TIMESTAMPTZ,
  settlement_reason TEXT
);

CREATE TABLE ledger_entries (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL REFERENCES wallets(id),
  bet_id TEXT REFERENCES bets(id),
  type TEXT NOT NULL,
  amount_minor BIGINT NOT NULL,
  balance_after_minor BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE settlements (
  id TEXT PRIMARY KEY,
  bet_id TEXT NOT NULL REFERENCES bets(id),
  result TEXT NOT NULL,
  credit_minor BIGINT NOT NULL,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE squads (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  visibility TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE squad_members (
  squad_id TEXT NOT NULL REFERENCES squads(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (squad_id, user_id)
);

CREATE TABLE squad_posts (
  id TEXT PRIMARY KEY,
  squad_id TEXT NOT NULL REFERENCES squads(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  bet_id TEXT REFERENCES bets(id),
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);
