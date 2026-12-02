import { createHash } from 'node:crypto';
import { paymentCaseAssignees, paymentStaffPermissions } from './security/paymentStaff.js';

const fail = (message, statusCode = 400, code = 'invalid_support_case_action') => Object.assign(new Error(message), { statusCode, code });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const requestColumns = `id,topic,reason,message,status,assigned_to AS "assignedTo",case_version AS "caseVersion",bet_id AS "betId",transaction_id AS "transactionId",source_page AS "sourcePage",locale,created_at AS "createdAt",updated_at AS "updatedAt"`;
const actionColumns = `id,request_id AS "requestId",actor_id AS "actorId",kind,body,assignee_id AS "assigneeId",next_status AS "nextStatus",case_version AS "caseVersion",created_at AS "createdAt"`;

function filters(params) {
  const allowed = new Set(['status', 'topic', 'assignee', 'limit']);
  for (const key of params.keys()) if (!allowed.has(key) || params.getAll(key).length !== 1) throw fail('Unknown or repeated support queue filter.');
  const status = params.get('status') || 'submitted';
  if (!['submitted', 'in_review', 'needs_information', 'resolved', 'all'].includes(status)) throw fail('Invalid support status filter.');
  const topic = params.get('topic') || '';
  if (topic && !['bet', 'wallet', 'account', 'technical', 'responsible_play', 'casino', 'other'].includes(topic)) throw fail('Invalid support topic filter.');
  const assignee = params.get('assignee') || '';
  if (assignee && !['unassigned', 'me', ...paymentCaseAssignees().map(item => item.id)].includes(assignee)) throw fail('Invalid support assignee filter.');
  const limit = Number(params.get('limit') || 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fail('Invalid support queue limit.');
  return { status, topic, assignee, limit };
}

export async function readSupportQueue(db, params, { actorId, role }) {
  if (!paymentStaffPermissions(role, actorId).view) throw fail('Staff access required.', 403, 'support_staff_forbidden');
  const filter = filters(params);
  const args = [];
  const where = [];
  const add = (sql, value) => { args.push(value); where.push(sql.replace('?', `$${args.length}`)); };
  if (filter.status !== 'all') add('status=?', filter.status);
  if (filter.topic) add('topic=?', filter.topic);
  if (filter.assignee === 'unassigned') where.push('assigned_to IS NULL');
  else if (filter.assignee === 'me') add('assigned_to=?', actorId);
  else if (filter.assignee) add('assigned_to=?', filter.assignee);
  args.push(filter.limit);
  const result = await db.query(`SELECT ${requestColumns} FROM support_requests ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC,id DESC LIMIT $${args.length}`, args);
  return { schemaVersion: 1, items: result.rows, assignees: paymentCaseAssignees(), filters: filter };
}

export async function readSupportCase(db, id, { actorId, role }) {
  if (!paymentStaffPermissions(role, actorId).view) throw fail('Staff access required.', 403, 'support_staff_forbidden');
  const request = (await db.query(`SELECT ${requestColumns} FROM support_requests WHERE id=$1`, [id])).rows[0];
  if (!request) return null;
  const actions = (await db.query(`SELECT ${actionColumns} FROM support_request_actions WHERE request_id=$1 ORDER BY case_version,id`, [id])).rows;
  const messages = (await db.query(`SELECT id,author_type AS "authorType",author_id AS "authorId",body,created_at AS "createdAt" FROM support_request_messages WHERE request_id=$1 ORDER BY created_at,id`, [id])).rows;
  return { request, actions, messages };
}

export async function addSupportStaffReply(db, input, role) {
  if (!paymentStaffPermissions(role, input.actorId).comment) throw fail('Your staff role cannot reply to support cases.', 403, 'support_reply_forbidden');
  const body = String(input.body || '').trim();
  if (!body || body.length > 4000) throw fail('Reply must be between 1 and 4000 characters.');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const request = (await client.query('SELECT id,user_id FROM support_requests WHERE id=$1 FOR UPDATE', [input.requestId])).rows[0];
    if (!request) throw fail('Support request not found.', 404, 'support_request_not_found');
    const message = (await client.query(`INSERT INTO support_request_messages (id,request_id,author_type,author_id,body) VALUES ($1,$2,'staff',$3,$4) RETURNING id,author_type AS "authorType",body,created_at AS "createdAt"`, [input.id, input.requestId, input.actorId, body])).rows[0];
    await client.query(`INSERT INTO notifications (id,user_id,kind,title,body,request_id) VALUES ($1,$2,'support_reply','Rovva support replied',$3,$4)`, [`NOTIF-${input.id}`, request.user_id, 'There is a new reply on your support request.', input.requestId]);
    await client.query("UPDATE support_requests SET updated_at=now(),status=CASE WHEN status='submitted' THEN 'in_review' ELSE status END WHERE id=$1", [input.requestId]);
    await client.query('COMMIT');
    return { message };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

export async function applySupportCaseAction(db, input, role) {
  const permission = input.kind === 'assignment' ? 'assign' : 'comment';
  if (!paymentStaffPermissions(role, input.actorId)[permission]) throw fail(`Your staff role cannot ${permission} support cases.`, 403, 'support_action_forbidden');
  if (!input.idempotencyKey || typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length > 200) throw fail('An idempotency key is required.');
  if (!['note', 'assignment', 'status'].includes(input.kind)) throw fail('Invalid support action.');
  if (input.kind === 'note' && (typeof input.body !== 'string' || input.body.trim().length < 1 || input.body.length > 4000)) throw fail('A note is required.');
  if (input.kind === 'assignment' && !paymentCaseAssignees().some(item => item.id === input.assigneeId)) throw fail('Choose an eligible staff assignee.', 400, 'invalid_assignee');
  if (input.kind === 'status' && !['submitted', 'in_review', 'needs_information', 'resolved'].includes(input.nextStatus)) throw fail('Choose a valid support status.');
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const existing = (await client.query(`SELECT ${actionColumns} FROM support_request_actions WHERE request_id=$1 AND actor_id=$2 AND idempotency_key=$3`, [input.requestId, input.actorId, input.idempotencyKey])).rows[0];
    if (existing) { await client.query('COMMIT'); return { duplicate: true, action: existing, request: (await client.query(`SELECT ${requestColumns} FROM support_requests WHERE id=$1`, [input.requestId])).rows[0] }; }
    const request = (await client.query(`SELECT ${requestColumns} FROM support_requests WHERE id=$1 FOR UPDATE`, [input.requestId])).rows[0];
    if (!request) throw fail('Support request not found.', 404, 'support_request_not_found');
    const version = Number(request.caseVersion) + 1;
    const action = { id: input.id, requestId: input.requestId, actorId: input.actorId, kind: input.kind, body: input.kind === 'note' ? input.body.trim() : null, assigneeId: input.kind === 'assignment' ? input.assigneeId : null, nextStatus: input.kind === 'status' ? input.nextStatus : null, caseVersion: version };
    await client.query(`INSERT INTO support_request_actions (id,request_id,actor_id,kind,body,assignee_id,next_status,case_version,idempotency_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [action.id, action.requestId, action.actorId, action.kind, action.body, action.assigneeId, action.nextStatus, version, input.idempotencyKey]);
    await client.query(`UPDATE support_requests SET case_version=$2,updated_at=now(),assigned_to=CASE WHEN $3 THEN $4 ELSE assigned_to END,status=CASE WHEN $5 THEN $6 ELSE status END WHERE id=$1`, [input.requestId, version, input.kind === 'assignment', action.assigneeId, input.kind === 'status', action.nextStatus]);
    const updated = (await client.query(`SELECT ${requestColumns} FROM support_requests WHERE id=$1`, [input.requestId])).rows[0];
    await client.query('COMMIT');
    return { duplicate: false, action, request: updated };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
