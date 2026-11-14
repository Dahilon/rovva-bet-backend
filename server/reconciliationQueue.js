import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { paymentCaseAssignees } from './security/paymentStaff.js';

// Ephemeral signing key deliberately invalidates navigation cursors on restart.
// Cursors are navigation, not durable receipts; clients can restart the search.
const cursorKey = randomBytes(32);
const fail = message => Object.assign(new Error(message), { statusCode: 400 });
const kinds = ['reversal', 'refund', 'amount_mismatch', 'currency_mismatch', 'unknown_reference', 'shortfall', 'manual_review'];
const digest = value => createHash('sha256').update(value).digest('hex');
export function queueFilters(params, actorId) {
  const allowed = ['status', 'kind', 'provider', 'assignee', 'direction', 'minAgeHours', 'limit', 'cursor'];
  for (const key of params.keys()) if (!allowed.includes(key) || params.getAll(key).length !== 1) throw fail('Unknown or repeated queue filter.');
  const read = (key, values, fallback = '') => { const value = params.get(key) ?? fallback; if (value && !values.includes(value)) throw fail(`Invalid ${key} filter.`); return value; };
  const status = read('status', ['open', 'resolved', 'dismissed'], 'open');
  if (!status) throw fail('Choose a case status.');
  const assignee = params.get('assignee') || '';
  if (assignee && !['me', 'unassigned', ...paymentCaseAssignees().map(m => m.id)].includes(assignee)) throw fail('Invalid assignee filter.');
  const integer = (key, fallback, max) => {
    const raw = params.get(key) ?? String(fallback);
    if (!/^\d{1,6}$/.test(raw) || Number(raw) > max || (key === 'limit' && Number(raw) < 1)) throw fail(`Invalid ${key}.`);
    return Number(raw);
  };
  return { status, kind: read('kind', kinds), provider: read('provider', ['chapa']), assignee: assignee === 'me' ? actorId : assignee,
    direction: read('direction', ['deposit', 'withdrawal']), minAgeHours: integer('minAgeHours', 0, 87600), limit: integer('limit', 25, 100) };
}
function sign(body) { return createHmac('sha256', cursorKey).update(body).digest('base64url'); }
function encode(value) { const body = Buffer.from(JSON.stringify(value)).toString('base64url'); return `${body}.${sign(body)}`; }
function decode(raw, scope) {
  try {
    if (raw.length > 2000) throw Error();
    const [body, signature, extra] = raw.split('.');
    const expected = sign(body); if (extra || !signature || signature.length !== expected.length || !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) throw Error();
    const cursor = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (cursor.v !== 1 || cursor.scope !== scope || !Number.isFinite(Date.parse(cursor.cutoff)) || !Number.isFinite(Date.parse(cursor.opened)) || typeof cursor.id !== 'string' || cursor.id.length > 240) throw Error();
    return cursor;
  } catch { throw fail('Invalid or expired queue cursor. Refresh the queue.'); }
}

export async function readReconciliationQueue(db, params, { actorId, role }) {
  if (!actorId || !['support', 'finance', 'auditor'].includes(role)) throw Object.assign(new Error('Staff access required.'), { statusCode: 403 });
  const filters = queueFilters(params, actorId);
  const scope = digest(JSON.stringify({ actorId, role, filters }));
  const cursor = params.has('cursor') ? decode(params.get('cursor'), scope) : null;
  const client = await db.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
    await client.query("SET LOCAL statement_timeout='5s'");
    const capturedAt = (await client.query('SELECT now() AS captured')).rows[0].captured.toISOString();
    const cutoff = cursor?.cutoff || capturedAt;
    const args = [cutoff, filters.status];
    const where = ['r.opened_at <= $1::timestamptz', 'r.status=$2'];
    const add = (expression, value) => { args.push(value); where.push(expression.replace('?', `$${args.length}`)); };
    if (filters.kind) add('r.kind=?', filters.kind);
    if (filters.provider) add('r.provider=?', filters.provider);
    if (filters.assignee === 'unassigned') where.push('r.assigned_to IS NULL');
    else if (filters.assignee) add('r.assigned_to=?', filters.assignee);
    if (filters.direction) add('t.kind=?', filters.direction);
    if (filters.minAgeHours) add("r.opened_at <= $1::timestamptz - (?::int * interval '1 hour')", filters.minAgeHours);
    if (cursor) { args.push(cursor.opened, cursor.id); where.push(`(r.opened_at,r.id) > ($${args.length - 1}::timestamptz,$${args.length})`); }
    args.push(filters.limit + 1);
    // Lateral aggregate prevents duplicate cases when payment references are ambiguous.
    // Text timestamps preserve PostgreSQL microseconds across page boundaries.
    const result = await client.query(`SELECT r.id,r.kind,r.status,r.provider,r.assigned_to,r.case_version,
      r.opened_at::text AS opened_at,r.resolved_at::text AS resolved_at,r.transaction_id,
      t.kind AS direction,t.amount_minor,t.currency,t.state,
      p.link_count,p.reference
      FROM reconciliation_items r LEFT JOIN financial_transactions t ON t.id=r.transaction_id
      LEFT JOIN LATERAL (SELECT count(*)::int AS link_count,min(i.tx_ref) AS reference FROM chapa_payment_intents i WHERE i.transaction_id=r.transaction_id) p ON true
      WHERE ${where.join(' AND ')} ORDER BY r.opened_at,r.id LIMIT $${args.length}`, args);
    const hasMore = result.rows.length > filters.limit;
    const rows = result.rows.slice(0, filters.limit);
    const accessId = `AUDIT-${randomUUID()}`;
    await client.query('INSERT INTO audit_events (id,action,entity_id,created_at,metadata) VALUES ($1,$2,$3,now(),$4::jsonb)', [accessId, 'reconciliation.queue_viewed', 'reconciliation-queue', JSON.stringify({ schemaVersion: 1, actorId, role, filterDigest: scope, count: rows.length, hasMore })]);
    await client.query('COMMIT');
    const last = rows.at(-1);
    return { schemaVersion: 1, capturedAt, cutoff, accessId, environment: 'test', realMoneyEnabled: false, hasMore,
      nextCursor: hasMore ? encode({ v: 1, scope, cutoff, opened: last.opened_at, id: last.id }) : null,
      items: rows.map(r => ({ id: r.id, kind: r.kind, status: r.status, provider: r.provider, assignedTo: r.assigned_to, version: r.case_version,
        openedAt: r.opened_at, resolvedAt: r.resolved_at, transactionId: r.transaction_id,
        direction: r.direction || null, amountMinor: r.amount_minor == null ? null : Number(r.amount_minor), currency: r.currency || null, financialState: r.state || null,
        investigationReference: r.link_count === 1 ? r.reference : null, linkStatus: r.link_count === 1 ? 'available' : r.link_count > 1 ? 'ambiguous' : 'missing' })) };
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
