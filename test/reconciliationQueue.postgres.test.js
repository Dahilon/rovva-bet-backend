import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { readReconciliationQueue } from '../server/reconciliationQueue.js';
import { createPostgresStore } from '../server/postgresStore.js';
const url = process.env.ROVVA_CASE_DATABASE_URL;
const skip = !url && 'Requires isolated ROVVA_CASE_DATABASE_URL ending in _test';

test('queue pages all cases including orphans and timestamp ties; cursors are bound and audit failure returns no data', { skip }, async () => {
  assert.match(new URL(url).pathname, /_test$/);
  await migratePostgres({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url });
  const staff = `queue-${randomUUID()}`; const access = { actorId: staff, role: 'support' };
  try {
    await pool.query(`INSERT INTO reconciliation_items (id,kind,provider,status,assigned_to,opened_at,detail)
      SELECT $1 || '-' || lpad(n::text,3,'0'),'manual_review','chapa','open',$1,
      '2026-01-01T00:00:00Z'::timestamptz + (n/3)*interval '1 microsecond', '{"secret":"must-not-leak"}'::jsonb
      FROM generate_series(1,126) n`, [staff]);
    const before = (await pool.query('SELECT count(*)::int AS count FROM ledger_entries')).rows[0].count;
    const seen = []; let cursor; let firstCursor;
    do {
      const params = new URLSearchParams('assignee=me&limit=25'); if (cursor) params.set('cursor', cursor);
      const result = await readReconciliationQueue(pool, params, access);
      seen.push(...result.items.map(i => i.id));
      assert.ok(result.items.every(i => i.linkStatus === 'missing' && i.amountMinor === null && i.investigationReference === null));
      assert.ok(!JSON.stringify(result).includes('must-not-leak'));
      cursor = result.nextCursor; firstCursor ||= cursor;
    } while (cursor);
    assert.equal(seen.length, 126); assert.equal(new Set(seen).size, 126);
    for (const [query, identity] of [[`assignee=me&limit=25&cursor=${firstCursor}x`, access], [`assignee=me&limit=26&cursor=${firstCursor}`, access], [`assignee=me&limit=25&cursor=${firstCursor}`, { ...access, actorId: 'other' }]]) {
      await assert.rejects(() => readReconciliationQueue(pool, new URLSearchParams(query), identity), e => e.statusCode === 400);
    }
    const filtered = await readReconciliationQueue(pool, new URLSearchParams('assignee=me&direction=deposit'), access);
    assert.equal(filtered.items.length, 0);
    const broken = { connect: async () => { const client = await pool.connect(); return { release: () => client.release(), query: (sql,args) => {
      if (sql.startsWith('INSERT INTO audit_events')) throw Error('injected queue audit failure'); return client.query(sql,args);
    } }; } };
    await assert.rejects(() => readReconciliationQueue(broken, new URLSearchParams('assignee=me'), access), /injected queue audit failure/);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM ledger_entries')).rows[0].count, before);
    const audit = await pool.query("SELECT count(*)::int AS count FROM audit_events WHERE action='reconciliation.queue_viewed' AND metadata->>'actorId'=$1", [staff]);
    assert.equal(audit.rows[0].count, 7);
  } finally { await pool.end(); }
});

test('linked and ambiguous payments produce one queue row and do not alter wallet or holds', { skip }, async () => {
  assert.match(new URL(url).pathname, /_test$/);
  await migratePostgres({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url }); const store = createPostgresStore({ connectionString: url });
  const actorId = `queue-linked-${randomUUID()}`; const owner = `owner-${randomUUID()}`;
  try {
    await store.upsertUser({ id: owner, name: 'Queue fixture', isSynthetic: true });
    const ref = `rv${randomUUID().replaceAll('-', '').slice(0, 18)}`;
    await store.createChapaIntent({ id: `PAY-${randomUUID()}`, userId: owner, txRef: ref, direction: 'withdrawal', amountMinor: 500, idempotencyKey: randomUUID(), createdAt: new Date().toISOString() });
    await store.reserveChapaWithdrawal({ userId: owner, txRef: ref, ledgerId: `TX-${randomUUID()}`, description: 'fixture', createdAt: new Date().toISOString() });
    await store.flagPaymentForReconciliation({ txRef: ref, kind: 'manual_review' });
    const item = (await store.paymentInvestigation(ref, { actorId, role: 'auditor' })).reviews[0];
    await pool.query('UPDATE reconciliation_items SET assigned_to=$2 WHERE id=$1', [item.id, actorId]);
    const before = await store.wallet(owner);
    const query = new URLSearchParams('assignee=me&direction=withdrawal'); const access = { actorId, role: 'finance' };
    const linked = await readReconciliationQueue(pool, query, access);
    assert.equal(linked.items.length, 1); assert.equal(linked.items[0].investigationReference, ref);
    assert.equal(linked.items[0].amountMinor, 500);
    // Deliberately inconsistent test-only import: two intent records point at one transaction.
    await pool.query(`INSERT INTO chapa_payment_intents (id,user_id,tx_ref,idempotency_key,direction,amount_minor,status,transaction_id)
      SELECT $1,user_id,$2,$3,direction,amount_minor,status,transaction_id FROM chapa_payment_intents WHERE tx_ref=$4`, [`PAY-${randomUUID()}`, `rv${randomUUID().replaceAll('-', '').slice(0,18)}`, randomUUID(), ref]);
    const ambiguous = await readReconciliationQueue(pool, query, access);
    assert.equal(ambiguous.items.length, 1); assert.equal(ambiguous.items[0].linkStatus, 'ambiguous');
    assert.equal(ambiguous.items[0].investigationReference, null);
    assert.deepEqual(await store.wallet(owner), before);
    assert.equal((await store.verifyLedger()).ok, true);
  } finally { await store.close(); await pool.end(); }
});
