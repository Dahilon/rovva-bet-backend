-- Append-only customer/staff conversation for support requests.
CREATE TABLE support_request_messages (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES support_requests(id),
  author_type TEXT NOT NULL CHECK (author_type IN ('customer','staff')),
  author_id TEXT NOT NULL,
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX support_request_messages_request_idx ON support_request_messages (request_id, created_at, id);

CREATE FUNCTION protect_support_request_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'Support messages are append-only'; END;
$$;
CREATE TRIGGER support_request_messages_immutable BEFORE UPDATE OR DELETE ON support_request_messages
FOR EACH ROW EXECUTE FUNCTION protect_support_request_message();
CREATE TRIGGER support_request_messages_no_truncate BEFORE TRUNCATE ON support_request_messages
FOR EACH STATEMENT EXECUTE FUNCTION protect_support_request_message();
