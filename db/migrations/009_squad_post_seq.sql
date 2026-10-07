-- A per-post sequence so squad chat can fetch only messages newer than the last one a client has seen.
ALTER TABLE squad_posts ADD COLUMN IF NOT EXISTS seq BIGSERIAL;
CREATE INDEX IF NOT EXISTS squad_posts_squad_seq_idx ON squad_posts (squad_id, seq DESC);
