import { createHash, randomUUID } from 'node:crypto';
import { paymentCaseAssignees, paymentStaffPermissions } from './security/paymentStaff.js';

const error = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code });
export function normalizeCaseAction(input, role) {
  if (!input.actorId || !['support', 'finance'].includes(role)) throw error('This staff role cannot change cases.', 403, 'case_action_forbidden');
  if (!['note', 'assignment', 'resolution'].includes(input.kind) || (input.kind === 'assignment' && role !== 'finance')) throw error('Case assignment requires finance permission.', 403, 'case_assignment_forbidden');
  if (input.kind === 'resolution' && !paymentStaffPermissions(role, input.actorId).resolve) throw error('Separate case resolution permission is required.', 403, 'case_resolution_forbidden');
  if (typeof input.caseId !== 'string' || !input.caseId || input.caseId.length > 240) throw error('Invalid case reference.', 400, 'invalid_case');
  if (!/^[A-Za-z0-9:_-]{8,120}$/.test(input.idempotencyKey || '')) throw error('A valid Idempotency-Key is required.', 400, 'invalid_idempotency_key');
  const action = { kind: input.kind, body: null, assigneeId: null, correctsActionId: null, expectedVersion: null };
  if (input.kind === 'note' || input.kind === 'resolution') {
    if (typeof input.body !== 'string') throw error('Enter an investigation note.', 400, 'invalid_note');
    action.body = input.body.trim();
    if (!action.body || action.body.length > 2000 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(action.body)) throw error('Notes must contain 1–2000 characters without control characters.', 400, 'invalid_note');
    if (/CHAPA_(?:TEST|LIVE)_(?:PRIV|ENC)_|\bBearer\s+[A-Za-z0-9._-]+|-----BEGIN .*PRIVATE KEY/i.test(action.body)) throw error('Remove credentials from the note.', 400, 'sensitive_note');
    action.correctsActionId = input.correctsActionId || null;
    if (action.correctsActionId !== null && (typeof action.correctsActionId !== 'string' || action.correctsActionId.length > 120)) throw error('Invalid correction reference.', 400, 'invalid_correction');
  }
  if (input.kind === 'resolution') {
    if (!['resolved', 'dismissed'].includes(input.resolution)) throw error('Choose resolved or dismissed.', 400, 'invalid_resolution');
    if (!Array.isArray(input.evidenceReferences) || input.evidenceReferences.length < 1 || input.evidenceReferences.length > 10 || input.evidenceReferences.some(id => typeof id !== 'string' || !/^CASE-[0-9a-f-]{36}$/.test(id))) throw error('Select 1–10 supporting case notes.', 400, 'invalid_evidence');
    action.resolution = input.resolution;
    action.evidenceReferences = [...new Set(input.evidenceReferences)].sort();
    if (action.correctsActionId) throw error('A resolution cannot correct a note.', 400, 'invalid_correction');
  }
  if (input.kind !== 'note') {
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw error('Refresh the case before assigning it.', 400, 'invalid_case_version');
    action.expectedVersion = input.expectedVersion;
    action.assigneeId = input.kind === 'assignment' ? input.assigneeId || null : null;
    if (action.assigneeId !== null && (typeof action.assigneeId !== 'string' || action.assigneeId.length > 200)) throw error('Invalid staff assignee.', 400, 'invalid_assignee');
  }
  return { ...action, fingerprint: createHash('sha256').update(JSON.stringify(action)).digest('hex') };
}

export async function applyReconciliationCaseAction(db, input, role) {
  const action = normalizeCaseAction(input, role);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '5s'");
    const found = await client.query('SELECT id,status,case_version FROM reconciliation_items WHERE id=$1 FOR UPDATE', [input.caseId]);
    const item = found.rows[0];
    if (!item) throw error('Case not found.', 404, 'case_not_found');
    const existing = (await client.query('SELECT id,request_fingerprint,case_version FROM reconciliation_case_actions WHERE case_id=$1 AND actor_id=$2 AND idempotency_key=$3', [input.caseId, input.actorId, input.idempotencyKey])).rows[0];
    if (existing) {
      if (existing.request_fingerprint !== action.fingerprint) throw error('This action key was used with different details.', 409, 'idempotency_conflict');
      await client.query('COMMIT');
      return { actionId: existing.id, caseId: input.caseId, version: existing.case_version, duplicate: true };
    }
    if (action.kind === 'assignment' && action.assigneeId && !paymentCaseAssignees().some(member => member.id === action.assigneeId)) throw error('Choose an eligible staff assignee.', 400, 'invalid_assignee');
    if (item.status !== 'open') throw error('This case is closed. Refresh its history.', 409, 'case_closed');
    if (action.kind !== 'note' && action.expectedVersion !== item.case_version) throw error('This case changed. Refresh before changing it.', 409, 'case_version_conflict');
    if (action.kind === 'resolution') {
      const evidence = await client.query("SELECT id FROM reconciliation_case_actions WHERE case_id=$1 AND kind='note' AND id=ANY($2::text[])", [input.caseId, action.evidenceReferences]);
      if (evidence.rows.length !== action.evidenceReferences.length) throw error('Supporting evidence must be notes on this case.', 400, 'invalid_evidence');
    }
    if (action.correctsActionId) {
      const target = await client.query("SELECT id FROM reconciliation_case_actions WHERE id=$1 AND case_id=$2 AND kind='note'", [action.correctsActionId, input.caseId]);
      if (!target.rows.length) throw error('The correction must reference a note on this case.', 400, 'invalid_correction');
    }
    const version = item.case_version + 1; const id = `CASE-${randomUUID()}`;
    await client.query(`INSERT INTO reconciliation_case_actions (id,case_id,actor_id,kind,body,assignee_id,corrects_action_id,case_version,idempotency_key,request_fingerprint) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [id, input.caseId, input.actorId, action.kind, action.body, action.assigneeId, action.correctsActionId, version, input.idempotencyKey, action.fingerprint]);
    await client.query('UPDATE reconciliation_items SET case_version=$2,assigned_to=CASE WHEN $3 THEN $4 ELSE assigned_to END WHERE id=$1', [input.caseId, version, action.kind === 'assignment', action.assigneeId]);
    if (action.kind === 'resolution') {
      await client.query('INSERT INTO reconciliation_case_resolutions (action_id,resolution,evidence_references) VALUES ($1,$2,$3::jsonb)', [id, action.resolution, JSON.stringify(action.evidenceReferences)]);
      await client.query('UPDATE reconciliation_items SET status=$2,resolved_at=now(),resolved_by=$3 WHERE id=$1', [input.caseId, action.resolution, input.actorId]);
    }
    await client.query('INSERT INTO audit_events (id,action,entity_id,created_at,metadata) VALUES ($1,$2,$3,now(),$4::jsonb)', [`AUDIT-${randomUUID()}`, `reconciliation.${action.kind}_added`, input.caseId, JSON.stringify({ schemaVersion: 1, actorId: input.actorId, role, actionId: id, caseVersion: version })]);
    await client.query('COMMIT');
    return { actionId: id, caseId: input.caseId, version, duplicate: false };
  } catch (cause) {
    await client.query('ROLLBACK');
    if (['55P03', '57014', '40P01'].includes(cause.code)) throw error('This case is busy. Retry the same saved action.', 503, 'case_busy');
    throw cause;
  }
  finally { client.release(); }
}
