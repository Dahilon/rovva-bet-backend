ALTER TABLE squad_invites ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE squad_invites ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ;
UPDATE squad_invites SET expires_at = created_at + INTERVAL '7 days' WHERE expires_at IS NULL;
CREATE INDEX IF NOT EXISTS squad_invites_active_code_idx ON squad_invites(code, status, expires_at);

CREATE TABLE IF NOT EXISTS squad_post_reports (
  id TEXT PRIMARY KEY,
  squad_id TEXT NOT NULL REFERENCES squads(id),
  post_id TEXT NOT NULL REFERENCES squad_posts(id),
  reporter_id TEXT NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  status TEXT NOT NULL CHECK (status IN ('open', 'reviewed', 'dismissed')) DEFAULT 'open',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (post_id, reporter_id)
);

CREATE INDEX IF NOT EXISTS squad_post_reports_status_idx ON squad_post_reports(status, created_at DESC);

CREATE TABLE IF NOT EXISTS squad_user_controls (
  squad_id TEXT NOT NULL REFERENCES squads(id),
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  target_user_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK (kind IN ('block', 'mute')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ,
  PRIMARY KEY (squad_id, actor_user_id, target_user_id, kind),
  CHECK (actor_user_id <> target_user_id)
);

CREATE INDEX IF NOT EXISTS squad_user_controls_target_idx ON squad_user_controls(squad_id, target_user_id, kind);
