ALTER TABLE reconciliation_case_actions DROP CONSTRAINT reconciliation_case_actions_kind_check;
ALTER TABLE reconciliation_case_actions DROP CONSTRAINT reconciliation_case_actions_check;
ALTER TABLE reconciliation_case_actions ADD CHECK (kind IN ('note','assignment','resolution'));
ALTER TABLE reconciliation_case_actions ADD CHECK (
  (kind IN ('note','resolution') AND body IS NOT NULL AND assignee_id IS NULL)
  OR (kind='assignment' AND body IS NULL AND corrects_action_id IS NULL));
CREATE TABLE reconciliation_case_resolutions (
  action_id TEXT PRIMARY KEY REFERENCES reconciliation_case_actions(id),
  resolution TEXT NOT NULL CHECK (resolution IN ('resolved','dismissed')),
  evidence_references JSONB NOT NULL CHECK (jsonb_typeof(evidence_references)='array' AND jsonb_array_length(evidence_references) BETWEEN 1 AND 10)
);
CREATE TRIGGER reconciliation_case_resolutions_immutable BEFORE UPDATE OR DELETE ON reconciliation_case_resolutions
FOR EACH ROW EXECUTE FUNCTION protect_reconciliation_case_action();
CREATE TRIGGER reconciliation_case_resolutions_no_truncate BEFORE TRUNCATE ON reconciliation_case_resolutions
FOR EACH STATEMENT EXECUTE FUNCTION protect_reconciliation_case_action();
