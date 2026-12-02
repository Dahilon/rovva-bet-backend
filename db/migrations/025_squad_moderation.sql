ALTER TABLE squad_posts ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ;
ALTER TABLE squad_post_reports ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE squad_post_reports ADD COLUMN IF NOT EXISTS reviewed_by TEXT REFERENCES users(id);
CREATE TABLE IF NOT EXISTS squad_moderation_actions (
  id BIGSERIAL PRIMARY KEY,
  report_id TEXT NOT NULL REFERENCES squad_post_reports(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  decision TEXT NOT NULL CHECK (decision IN ('hide', 'dismiss')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
