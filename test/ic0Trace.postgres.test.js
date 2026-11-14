// IC-0 evidence trace. Explicit, isolated fake-money database only; never Chapa Live.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';

const url = process.env.ROVVA_IC0_DATABASE_URL;

test('IC-0: stored deposit and pending withdrawal trace to one owner, state history and ledger legs', {
  skip: !url && 'requires an explicit ROVVA_IC0_DATABASE_URL',
}, async () => {
  const expected = decodeURIComponent(new URL(url).pathname.slice(1));
  assert.match(expected, /^rovva_ic0_[a-z0-9_]+_test$/);
  assert.notEqual(expected, 'rovva_dev');
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  let store;
  try {
    assert.equal((await pool.query('SELECT current_database() AS name')).rows[0].name, expected);
    await migratePostgres({ connectionString: url });
    store = createPostgresStore({ connectionString: url });
    const owner = `ic0-${randomUUID()}`;
    const other = `ic0-${randomUUID()}`;
    await store.upsertUser({ id: owner, name: 'IC0 fixture owner', isSynthetic: true });
    await store.upsertUser({ id: other, name: 'IC0 fixture other', isSynthetic: true });
    const otherBefore = await store.wallet(other);
    const now = new Date().toISOString();
    const deposit = { id: `PAY-${randomUUID()}`, userId: owner, txRef: `rv${randomUUID().replaceAll('-', '').slice(0, 18)}`, idempotencyKey: `ic0-${randomUUID()}`, direction: 'deposit', amountMinor: 2500, createdAt: now };
    assert.equal((await store.createChapaIntent(deposit)).created, true);
    assert.equal((await store.completeChapaIntent({ txRef: deposit.txRef, userId: owner, status: 'success', providerReference: `fixture-${randomUUID()}`, ledgerId: `TX-${randomUUID()}`, description: 'IC0 simulated provider confirmation', createdAt: now })).duplicate, false);
    const withdrawal = { id: `PAY-${randomUUID()}`, userId: owner, txRef: `rv${randomUUID().replaceAll('-', '').slice(0, 18)}`, idempotencyKey: `ic0-${randomUUID()}`, direction: 'withdrawal', amountMinor: 700, createdAt: now };
    assert.equal((await store.createChapaIntent(withdrawal)).created, true);
    assert.equal((await store.reserveChapaWithdrawal({ txRef: withdrawal.txRef, userId: owner, ledgerId: `TX-${randomUUID()}`, description: 'IC0 pending payout fixture', createdAt: now })).duplicate, false);

    for (const [intent, expectedState, expectedStates] of [
      [deposit, 'succeeded', ['created', 'pending', 'succeeded']],
      [withdrawal, 'held', ['created', 'held']],
    ]) {
      const trace = await pool.query(`SELECT i.id AS intent_id, i.user_id, i.transaction_id, f.id AS financial_id, f.intent_id AS financial_intent_id, f.user_id AS financial_user_id, f.state,
        (SELECT array_agg(to_state ORDER BY id) FROM financial_transaction_events WHERE transaction_id=f.id) AS states,
        (SELECT count(*)::int FROM ledger_entries WHERE transaction_id=f.id) AS legs
        FROM chapa_payment_intents i JOIN financial_transactions f ON f.id=i.transaction_id WHERE i.tx_ref=$1`, [intent.txRef]);
      assert.equal(trace.rowCount, 1);
      const row = trace.rows[0];
      assert.equal(row.intent_id, row.financial_intent_id);
      assert.equal(row.transaction_id, row.financial_id);
      assert.equal(row.user_id, owner);
      assert.equal(row.financial_user_id, owner);
      assert.equal(row.state, expectedState);
      assert.deepEqual(row.states, expectedStates);
      assert.equal(row.legs, 2);
      assert.equal(await store.chapaIntentByRef(intent.txRef, other), null);
    }
    const wallet = await store.wallet(owner);
    assert.deepEqual([wallet.availableMinor, wallet.heldMinor], [101800, 700]);
    const otherAfter = await store.wallet(other);
    assert.deepEqual([otherAfter.availableMinor, otherAfter.heldMinor], [otherBefore.availableMinor, otherBefore.heldMinor]);
    assert.equal((await store.verifyLedger()).ok, true);
  } finally {
    await store?.close();
    await pool.end();
  }
});
