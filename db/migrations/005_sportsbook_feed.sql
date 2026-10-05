CREATE TABLE IF NOT EXISTS sportsbook_odds_snapshots (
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

CREATE INDEX IF NOT EXISTS sportsbook_odds_event_idx
  ON sportsbook_odds_snapshots (provider, provider_event_id, observed_at DESC);
