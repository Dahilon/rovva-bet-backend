-- Rovva Bet development schema.
-- PostgreSQL schema reference for Rovva Bet.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  auth_provider TEXT,
  auth_subject TEXT,
  email TEXT,
  phone TEXT,
  is_synthetic BOOLEAN NOT NULL DEFAULT false,
  persona JSONB,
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
  status TEXT NOT NULL,
  period TEXT NOT NULL DEFAULT 'FULL_MATCH',
  line NUMERIC(12, 4)
);

CREATE TABLE selections (
  id TEXT PRIMARY KEY,
  market_id TEXT NOT NULL REFERENCES markets(id),
  provider_selection_id TEXT,
  outcome TEXT NOT NULL,
  market_id TEXT REFERENCES markets(id),
  selection_id TEXT REFERENCES selections(id),
  market_type TEXT NOT NULL DEFAULT 'MATCH_RESULT',
  period TEXT NOT NULL DEFAULT 'FULL_MATCH',
  line NUMERIC(12, 4),
  selection_label TEXT,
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
  avatar_url TEXT,
  description TEXT NOT NULL DEFAULT '',
  position_sharing_mode TEXT NOT NULL DEFAULT 'all',
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE squad_members (
  squad_id TEXT NOT NULL REFERENCES squads(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  role TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (squad_id, user_id)
);

CREATE TABLE squad_invites (
  id TEXT PRIMARY KEY,
  squad_id TEXT NOT NULL REFERENCES squads(id),
  code TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_by TEXT REFERENCES users(id),
  accepted_at TIMESTAMPTZ
);

CREATE TABLE squad_posts (
  id TEXT PRIMARY KEY,
  squad_id TEXT NOT NULL REFERENCES squads(id),
  user_id TEXT NOT NULL REFERENCES users(id),
  bet_id TEXT REFERENCES bets(id),
  body TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE match_chat_messages (
  seq BIGSERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  event_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  author_name TEXT,
  body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 240),
  kind TEXT NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'pick', 'system')),
  bet_id TEXT REFERENCES bets(id),
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX match_chat_event_seq_idx ON match_chat_messages (event_id, seq DESC);
CREATE INDEX match_chat_event_time_idx ON match_chat_messages (event_id, created_at DESC);

CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE external_market_links (
  provider TEXT NOT NULL CHECK (provider IN ('kalshi', 'polymarket')),
  provider_event_id TEXT NOT NULL,
  provider_market_id TEXT NOT NULL,
  provider_series_ticker TEXT,
  rovva_event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
  title TEXT,
  outcome TEXT,
  status TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_market_id)
);

CREATE INDEX external_market_links_rovva_event_idx ON external_market_links (rovva_event_id);

CREATE TABLE market_price_history (
  provider TEXT NOT NULL CHECK (provider IN ('kalshi', 'polymarket')),
  provider_market_id TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT '',
  observed_at TIMESTAMPTZ NOT NULL,
  price NUMERIC(16, 8) NOT NULL CHECK (price >= 0 AND price <= 1),
  resolution_seconds INTEGER,
  volume NUMERIC(24, 8),
  open_price NUMERIC(16, 8),
  high_price NUMERIC(16, 8),
  low_price NUMERIC(16, 8),
  close_price NUMERIC(16, 8),
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, provider_market_id, outcome, observed_at)
);

CREATE INDEX market_price_history_lookup_idx ON market_price_history (provider, provider_market_id, observed_at DESC);

CREATE TABLE sportsbook_odds_snapshots (
  provider TEXT NOT NULL,
  provider_event_id TEXT NOT NULL,
  sport_key TEXT,
  league TEXT,
  home_team TEXT,
  away_team TEXT,
  scheduled_at TIMESTAMPTZ,
  market_key TEXT NOT NULL,
  bookmaker_key TEXT NOT NULL,
  bookmaker_name TEXT,
  outcome_key TEXT,
  outcome_name TEXT NOT NULL,
  point NUMERIC(16, 8) NOT NULL DEFAULT 0,
  decimal_odds NUMERIC(16, 8) NOT NULL CHECK (decimal_odds > 1),
  observed_at TIMESTAMPTZ NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  raw JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY (provider, provider_event_id, market_key, bookmaker_key, outcome_name, point, observed_at)
);

CREATE INDEX sportsbook_odds_event_idx ON sportsbook_odds_snapshots (provider, provider_event_id, observed_at DESC);
