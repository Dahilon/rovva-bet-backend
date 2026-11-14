import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPostgresStore } from '../server/postgresStore.js';
import { migratePostgres } from '../server/database.js';
import { applyReconciliationCaseAction } from '../server/reconciliationCaseActions.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';

const url = process.env.ROVVA_CASE_DATABASE_URL;
const skip = !url && 'requires isolated ROVVA_CASE_DATABASE_URL ending in _test';
const savedRoles = process.env.ROVVA_PAYMENT_STAFF_ROLES;
test.before(() => { process.env.ROVVA_PAYMENT_STAFF_ROLES = '{"case-finance":"finance","case-support":"support","case-auditor":"auditor"}'; });
test.after(() => { if (savedRoles === undefined) delete process.env.ROVVA_PAYMENT_STAFF_ROLES; else process.env.ROVVA_PAYMENT_STAFF_ROLES = savedRoles; });
async function setup() {
  assert.match(new URL(url).pathname, /_test$/);
  await migratePostgres({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url });
  const store = createPostgresStore({ connectionString: url });
  const owner = `case-owner-${randomUUID()}`;
  await store.upsertUser({ id: owner, name: 'Case test account', isSynthetic: true });
  const txRef = `rv${randomUUID().replaceAll('-', '').slice(0, 18)}`;
  await store.createChapaIntent({ id: `PAY-${randomUUID()}`, userId: owner, txRef, direction: 'withdrawal', amountMinor: 500, idempotencyKey: randomUUID(), createdAt: new Date().toISOString() });
  await store.reserveChapaWithdrawal({ userId: owner, txRef, ledgerId: `TX-${randomUUID()}`, description: 'fixture', createdAt: new Date().toISOString() });
  await store.flagPaymentForReconciliation({ txRef, kind: 'manual_review' });
  const item = (await store.paymentInvestigation(txRef, { actorId: 'case-auditor', role: 'auditor' })).reviews[0];
  const input = extra => ({ caseId: item.id, actorId: 'case-support', kind: 'note', body: 'Investigating provider status.', idempotencyKey: randomUUID(), ...extra });
  return { store, pool, owner, txRef, item, input, close: async () => { await store.close(); await pool.end(); } };
}

test('resolution requires explicit permission and evidence, is atomic, durable and idempotent without money movement', { skip }, async () => {
  const f = await setup();
  const previous = process.env.ROVVA_CASE_RESOLVER_IDS;
  try {
    delete process.env.ROVVA_CASE_RESOLVER_IDS;
    const note = await f.store.applyReconciliationCaseAction(f.input(), 'support');
    const close = f.input({ kind: 'resolution', actorId: 'case-finance', resolution: 'resolved', body: 'Reviewed supporting investigation evidence; financial state remains unchanged.', expectedVersion: 1, evidenceReferences: [note.actionId] });
    await assert.rejects(() => f.store.applyReconciliationCaseAction(close, 'finance'), e => e.statusCode === 403);
    process.env.ROVVA_CASE_RESOLVER_IDS = 'case-finance';
    await assert.rejects(() => f.store.applyReconciliationCaseAction({ ...close, evidenceReferences: [] }, 'finance'), e => e.code === 'invalid_evidence');
    await assert.rejects(() => f.store.applyReconciliationCaseAction({ ...close, evidenceReferences: [`CASE-${randomUUID()}`] }, 'finance'), e => e.code === 'invalid_evidence');
    await assert.rejects(() => f.store.applyReconciliationCaseAction({ ...close, expectedVersion: 0 }, 'finance'), e => e.code === 'case_version_conflict');
    const before = await f.store.ledger(f.owner);
    const broken = { connect: async () => {
      const client = await f.pool.connect();
      return { release: () => client.release(), query: (sql, args) => {
        if (sql.startsWith('INSERT INTO audit_events')) throw new Error('injected audit failure');
        return client.query(sql, args);
      } };
    } };
    await assert.rejects(() => applyReconciliationCaseAction(broken, close, 'finance'), /injected audit failure/);
    assert.equal((await f.pool.query('SELECT status FROM reconciliation_items WHERE id=$1', [f.item.id])).rows[0].status, 'open');
    const races = await Promise.allSettled([f.store.applyReconciliationCaseAction(close, 'finance'), f.store.applyReconciliationCaseAction({ ...close, idempotencyKey: randomUUID(), resolution: 'dismissed' }, 'finance')]);
    assert.equal(races.filter(r => r.status === 'fulfilled').length, 1);
    const winner = races[0].status === 'fulfilled' ? close : null;
    if (winner) {
      assert.equal((await f.store.applyReconciliationCaseAction(close, 'finance')).duplicate, true);
      await assert.rejects(() => f.store.applyReconciliationCaseAction({ ...close, body: 'Changed explanation' }, 'finance'), e => e.code === 'idempotency_conflict');
    }
    const fresh = createPostgresStore({ connectionString: url });
    try {
      const view = await fresh.paymentInvestigation(f.txRef, { actorId: 'case-auditor', role: 'auditor' });
      assert.equal(view.reviews[0].actions.filter(a => a.kind === 'resolution').length, 1);
      assert.deepEqual(view.reviews[0].actions.at(-1).evidenceReferences, [note.actionId]);
      assert.equal(view.payment.financialState, 'reconciliation_required');
      assert.deepEqual(await fresh.ledger(f.owner), before);
      assert.equal((await fresh.verifyLedger()).ok, true);
    } finally { await fresh.close(); }
  } finally {
    if (previous === undefined) delete process.env.ROVVA_CASE_RESOLVER_IDS; else process.env.ROVVA_CASE_RESOLVER_IDS = previous;
    await f.close();
  }
});

test('case assignment, notes, correction and replay persist with audit history and unchanged balances', { skip }, async () => {
  const f = await setup();
  try {
    const before = await f.store.wallet(f.owner);
    const assignment = f.input({ kind: 'assignment', actorId: 'case-finance', assigneeId: 'case-support', expectedVersion: 0 });
    const first = await f.store.applyReconciliationCaseAction(assignment, 'finance');
    const note = await f.store.applyReconciliationCaseAction(f.input(), 'support');
    await f.store.applyReconciliationCaseAction(f.input({ body: 'Correction: provider response is still pending.', correctsActionId: note.actionId }), 'support');
    assert.equal((await f.store.applyReconciliationCaseAction(assignment, 'finance')).actionId, first.actionId);
    await assert.rejects(() => f.store.applyReconciliationCaseAction({ ...assignment, assigneeId: null }, 'finance'), error => error.code === 'idempotency_conflict');
    const fresh = createPostgresStore({ connectionString: url });
    try {
      const view = await fresh.paymentInvestigation(f.txRef, { actorId: 'case-auditor', role: 'auditor' });
      const item = view.reviews[0];
      assert.equal(item.assignedTo, 'case-support'); assert.equal(item.version, 3); assert.equal(item.actions.length, 3);
      assert.equal(item.actions[2].correctsActionId, note.actionId);
      assert.deepEqual(await fresh.wallet(f.owner), before);
      const audit = (await f.pool.query("SELECT metadata FROM audit_events WHERE entity_id=$1 AND action IN ('reconciliation.note_added','reconciliation.assignment_added')", [f.item.id])).rows;
      assert.equal(audit.length, 3); assert.ok(audit.every(row => !JSON.stringify(row).includes('Investigating')));
      await assert.rejects(() => f.pool.query('UPDATE reconciliation_case_actions SET body=body WHERE id=$1', [note.actionId]), /append-only/);
      await assert.rejects(() => f.pool.query('DELETE FROM reconciliation_case_actions WHERE id=$1', [note.actionId]), /append-only/);
      assert.equal((await fresh.verifyLedger()).ok, true);
      execFileSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { createPostgresStore } from './server/postgresStore.js';
        const store = createPostgresStore({ connectionString: process.env.ROVVA_CASE_DATABASE_URL });
        try {
          const view = await store.paymentInvestigation(process.env.ROVVA_CASE_RECOVERY_REF, { actorId: 'case-auditor', role: 'auditor' });
          assert.equal(view.reviews[0].version, 3);
          assert.equal(view.reviews[0].actions.length, 3);
          assert.equal(view.reviews[0].assignedTo, 'case-support');
        } finally { await store.close(); }
      `], { cwd: new URL('..', import.meta.url), env: { ...process.env, ROVVA_CASE_RECOVERY_REF: f.txRef }, stdio: 'pipe' });
      const result = await fresh.completeChapaIntent({ txRef: f.txRef, userId: f.owner, status: 'success' });
      assert.equal(result.status, 'pending'); assert.equal(result.reconciliationRequired, true);
      assert.equal((await fresh.chapaIntentByRef(f.txRef, f.owner)).reconciliationRequired, true);
    } finally { await fresh.close(); }
  } finally { await f.close(); }
});

test('concurrent stale assignments cannot silently overwrite each other', { skip }, async () => {
  const f = await setup();
  try {
    const actions = ['case-support', 'case-finance'].map(assigneeId => f.input({ kind: 'assignment', actorId: 'case-finance', assigneeId, expectedVersion: 0 }));
    const outcomes = await Promise.allSettled(actions.map(input => f.store.applyReconciliationCaseAction(input, 'finance')));
    assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal(outcomes.find(row => row.status === 'rejected').reason.code, 'case_version_conflict');
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM reconciliation_case_actions WHERE case_id=$1', [f.item.id])).rows[0].n, 1);
  } finally { await f.close(); }
});

test('twenty concurrent retries produce one permanent note and one case version', { skip }, async () => {
  const f = await setup();
  try {
    const input = f.input();
    const replies = await Promise.all(Array.from({ length: 20 }, () => f.store.applyReconciliationCaseAction(input, 'support')));
    assert.equal(new Set(replies.map(row => row.actionId)).size, 1);
    assert.equal(replies.filter(row => !row.duplicate).length, 1);
  } finally { await f.close(); }
});

test('wrong roles, unknown assignees, cross-case corrections and closed-case notes fail', { skip }, async () => {
  const f = await setup(); const other = await setup();
  try {
    await assert.rejects(() => f.store.applyReconciliationCaseAction(f.input(), 'auditor'), error => error.statusCode === 403);
    await assert.rejects(() => f.store.applyReconciliationCaseAction(f.input({ kind: 'assignment', expectedVersion: 0 }), 'support'), error => error.statusCode === 403);
    await assert.rejects(() => f.store.applyReconciliationCaseAction(f.input({ kind: 'assignment', actorId: 'case-finance', assigneeId: 'not-staff', expectedVersion: 0 }), 'finance'), error => error.statusCode === 400);
    const note = await other.store.applyReconciliationCaseAction(other.input(), 'support');
    await assert.rejects(() => f.store.applyReconciliationCaseAction(f.input({ correctsActionId: note.actionId }), 'support'), error => error.code === 'invalid_correction');
    await f.store.resolveReconciliationItem({ id: f.item.id, resolution: 'dismissed', resolvedBy: 'fixture-operator', note: 'Fixture resolution only' });
    await assert.rejects(() => f.store.applyReconciliationCaseAction(f.input(), 'support'), error => error.code === 'case_closed');
  } finally { await f.close(); await other.close(); }
});

test('failed action audit rolls back the note and assignment projection', { skip }, async () => {
  const f = await setup();
  try {
    const wrapped = { async connect() {
      const client = await f.pool.connect();
      return { query(sql, values) { if (sql.startsWith('INSERT INTO audit_events')) throw new Error('fixture audit outage'); return client.query(sql, values); }, release() { client.release(); } };
    } };
    await assert.rejects(() => applyReconciliationCaseAction(wrapped, f.input(), 'support'), /audit outage/);
    assert.equal((await f.pool.query('SELECT case_version FROM reconciliation_items WHERE id=$1', [f.item.id])).rows[0].case_version, 0);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM reconciliation_case_actions WHERE case_id=$1', [f.item.id])).rows[0].n, 0);
  } finally { await f.close(); }
});

test('a previously successful deposit under review is projected honestly without another provider call', { skip }, async () => {
  const f = await setup();
  try {
    const txRef = `rv${randomUUID().replaceAll('-', '').slice(0, 18)}`;
    await f.store.createChapaIntent({ id: `PAY-${randomUUID()}`, userId: f.owner, txRef, direction: 'deposit', amountMinor: 1000, idempotencyKey: randomUUID(), createdAt: new Date().toISOString() });
    await f.store.completeChapaIntent({ txRef, userId: f.owner, status: 'success', ledgerId: `TX-${randomUUID()}`, description: 'fixture', createdAt: new Date().toISOString() });
    await f.store.flagPaymentForReconciliation({ txRef, kind: 'refund' });
    const before = await f.store.wallet(f.owner);
    const handler = createRovvaRequestHandler({ store: f.store, authenticate: async () => ({ id: f.owner }), chapa: { isConfigured: () => true, verifyDeposit() { throw new Error('must not verify a parked payment'); } } });
    const req = Readable.from([]); Object.assign(req, { method: 'GET', url: `/api/wallet/chapa/deposits/${txRef}`, headers: {} });
    let status, body;
    await handler(req, { writeHead(code) { status = code; }, end(value) { body = JSON.parse(String(value)); } });
    assert.equal(status, 200); assert.equal(body.reconciliationRequired, true);
    assert.equal(body.intent.status, 'pending'); assert.equal(body.intent.intentStatus, 'success');
    assert.equal(body.intent.financialState, 'reconciliation_required');
    assert.deepEqual(await f.store.wallet(f.owner), before);
  } finally { await f.close(); }
});
