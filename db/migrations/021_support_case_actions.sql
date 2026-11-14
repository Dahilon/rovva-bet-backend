-- Internal support workflow foundation. These records investigate customer requests;
-- they never mutate bets, wallets, payments, ledgers, or settlements.
ALTER TABLE support_requests ADD COLUMN assigned_to TEXT;
ALTER TABLE support_requests ADD COLUMN case_version INTEGER NOT NULL DEFAULT 0 CHECK (case_version >= 0);

CREATE TABLE support_request_actions (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES support_requests(id),
  actor_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('note','assignment','status')),
  body TEXT CHECK (body IS NULL OR length(body) BETWEEN 1 AND 4000),
  assignee_id TEXT,
  next_status TEXT CHECK (next_status IS NULL OR next_status IN ('submitted','in_review','needs_information','resolved')),
  case_version INTEGER NOT NULL CHECK (case_version > 0),
  idempotency_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((kind='note' AND body IS NOT NULL AND assignee_id IS NULL AND next_status IS NULL)
      OR (kind='assignment' AND body IS NULL AND assignee_id IS NOT NULL AND next_status IS NULL)
      OR (kind='status' AND body IS NULL AND assignee_id IS NULL AND next_status IS NOT NULL)),
  UNIQUE (request_id, actor_id, idempotency_key),
  UNIQUE (request_id, case_version)
);

CREATE INDEX support_requests_staff_queue_idx ON support_requests (status, updated_at DESC, id DESC);
CREATE INDEX support_request_actions_request_idx ON support_request_actions (request_id, case_version);

CREATE FUNCTION protect_support_request_action() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Support case history is append-only'; END;
$$;
CREATE TRIGGER support_request_actions_immutable BEFORE UPDATE OR DELETE ON support_request_actions
FOR EACH ROW EXECUTE FUNCTION protect_support_request_action();
CREATE TRIGGER support_request_actions_no_truncate BEFORE TRUNCATE ON support_request_actions
FOR EACH STATEMENT EXECUTE FUNCTION protect_support_request_action();
