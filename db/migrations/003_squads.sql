ALTER TABLE squads ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE squads ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
ALTER TABLE squads ADD COLUMN IF NOT EXISTS position_sharing_mode TEXT NOT NULL DEFAULT 'all' CHECK (position_sharing_mode IN ('all', 'manual'));
ALTER TABLE squads ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

CREATE UNIQUE INDEX IF NOT EXISTS squad_members_no_duplicate_idx ON squad_members(squad_id, user_id);

CREATE TABLE IF NOT EXISTS squad_invites (
  id TEXT PRIMARY KEY,
  squad_id TEXT NOT NULL REFERENCES squads(id),
  code TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL REFERENCES users(id),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'revoked')) DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_by TEXT REFERENCES users(id),
  accepted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS squad_invites_squad_idx ON squad_invites(squad_id);

INSERT INTO squads (id, owner_id, name, description, visibility, position_sharing_mode, created_at, updated_at)
VALUES ('demo-squad', 'demo-user', 'Demo Squad', 'Seeded squad for the Skip Login demo path.', 'public', 'all', '2026-09-27T12:00:00.000Z', '2026-09-27T12:00:00.000Z')
ON CONFLICT (id) DO NOTHING;

INSERT INTO squad_members (squad_id, user_id, role, created_at)
VALUES ('demo-squad', 'demo-user', 'owner', '2026-09-27T12:00:00.000Z')
ON CONFLICT (squad_id, user_id) DO NOTHING;
