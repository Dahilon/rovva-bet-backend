-- Match chat plus the flag that marks simulated (demo/load-test) users so they can be excluded or purged.
ALTER TABLE users ADD COLUMN IF NOT EXISTS is_synthetic BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS persona JSONB;

CREATE TABLE IF NOT EXISTS match_chat_messages (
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

CREATE INDEX IF NOT EXISTS match_chat_event_seq_idx ON match_chat_messages (event_id, seq DESC);
CREATE INDEX IF NOT EXISTS match_chat_event_time_idx ON match_chat_messages (event_id, created_at DESC);
