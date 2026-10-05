CREATE TABLE IF NOT EXISTS external_market_links (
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

CREATE INDEX IF NOT EXISTS external_market_links_rovva_event_idx
  ON external_market_links (rovva_event_id);

CREATE TABLE IF NOT EXISTS market_price_history (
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

CREATE INDEX IF NOT EXISTS market_price_history_lookup_idx
  ON market_price_history (provider, provider_market_id, observed_at DESC);
