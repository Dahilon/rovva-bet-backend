ALTER TABLE reconciliation_items ADD COLUMN assigned_to TEXT;
ALTER TABLE reconciliation_items ADD COLUMN case_version INTEGER NOT NULL DEFAULT 0 CHECK (case_version >= 0);
CREATE TABLE reconciliation_case_actions (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES reconciliation_items(id),
  actor_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('note','assignment')),
  body TEXT CHECK (body IS NULL OR length(body) BETWEEN 1 AND 2000),
  assignee_id TEXT,
  corrects_action_id TEXT REFERENCES reconciliation_case_actions(id),
  case_version INTEGER NOT NULL CHECK (case_version > 0),
  idempotency_key TEXT NOT NULL,
  request_fingerprint TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind='note' AND body IS NOT NULL AND assignee_id IS NULL) OR (kind='assignment' AND body IS NULL AND corrects_action_id IS NULL)),
  UNIQUE (case_id,actor_id,idempotency_key),
  UNIQUE (case_id,case_version)
);
CREATE INDEX reconciliation_case_actions_case_idx ON reconciliation_case_actions (case_id,case_version);
CREATE FUNCTION protect_reconciliation_case_action() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Case action history is append-only'; END;
$$;
CREATE TRIGGER reconciliation_case_actions_immutable BEFORE UPDATE OR DELETE ON reconciliation_case_actions
FOR EACH ROW EXECUTE FUNCTION protect_reconciliation_case_action();
CREATE TRIGGER reconciliation_case_actions_no_truncate BEFORE TRUNCATE ON reconciliation_case_actions
FOR EACH STATEMENT EXECUTE FUNCTION protect_reconciliation_case_action();
