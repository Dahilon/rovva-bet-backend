// Reconciliation on real PostgreSQL: a reversal pauses withdrawals for that user only, money does not move, and an operator closes the item.
// Runs only with ROVVA_TEST_DATABASE_URL pointing at a scratch database (never the development one).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';
import { verifyLedger } from '../server/ledger/index.js';

const url = process.env.ROVVA_TEST_DATABASE_URL;
const skip = !url && 'set ROVVA_TEST_DATABASE_URL to run';

async function setup() {
  await migratePostgres({ connectionString: url });
  const store = createPostgresStore({ connectionString: url, max: 20 });
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const user = async () => { const id = `recon-${randomUUID()}`; await store.upsertUser({ id, name: id, isSynthetic: true }); return id; };
  const intent = async (userId, direction, amountMinor) => {
    const id = `PAY-${randomUUID()}`; const txRef = `rv${randomUUID().replaceAll('-', '').slice(0, 18)}`;
    const created = await store.createChapaIntent({ id, userId, txRef, idempotencyKey: `key-${id}`, direction, amountMinor, createdAt: new Date().toISOString() });
    assert.equal(created.created, true);
    return { id, txRef };
  };
  const hold = (userId, txRef, amountMinor) => store.reserveChapaWithdrawal({ txRef, userId, ledgerId: `TX-${randomUUID()}`, description: 'hold', createdAt: new Date().toISOString() });
  return { store, pool, user, intent, hold, close: async () => { await pool.end(); await store.close(); } };
}

test('a refund webhook parks the deposit, blocks that user\'s withdrawals, and an operator can lift the block', { skip }, async () => {
  const { store, pool, user, intent, hold, close } = await setup();
  try {
    const a = await user(); const b = await user();
    const deposit = await intent(a, 'deposit', 2000);
    await store.completeChapaIntent({ txRef: deposit.txRef, userId: a, status: 'success', providerReference: `fixture-${randomUUID()}`, ledgerId: `TX-${randomUUID()}`, description: 'deposit', createdAt: new Date().toISOString() });
    const before = await store.wallet(a);
    assert.equal(before.availableMinor, 102000);

    const flagged = await store.flagPaymentForReconciliation({ txRef: deposit.txRef, kind: 'refund', detail: { event: 'payment.fully_refunded' }, eventHash: 'hash-1' });
    assert.equal(flagged.flagged, true);
    const after = await store.wallet(a);
    assert.equal(after.availableMinor, before.availableMinor, 'a refund notice moves no money by itself');
    assert.equal(after.withdrawalsBlocked, true);
    assert.equal(after.openReconciliationItems, 1);
    assert.equal((await store.wallet(b)).withdrawalsBlocked, false, 'other users are unaffected');

    const blocked = await intent(a, 'withdrawal', 500);
    await assert.rejects(() => hold(a, blocked.txRef, 500), (error) => error.statusCode === 409 && error.code === 'reconciliation_open');
    assert.equal((await store.wallet(a)).heldMinor, 0, 'nothing was reserved');
    const other = await intent(b, 'withdrawal', 500);
    await hold(b, other.txRef, 500);
    assert.equal((await store.wallet(b)).heldMinor, 500);

    const [item] = (await store.reconciliationItems()).filter((candidate) => candidate.userId === a);
    assert.equal(item.kind, 'refund');
    assert.equal(item.transactionState, 'reconciliation_required');
    await assert.rejects(() => store.resolveReconciliationItem({ id: item.id, resolution: 'resolved', resolvedBy: 'op', note: '  ' }), /note/);
    await assert.rejects(() => store.resolveReconciliationItem({ id: item.id, resolution: 'maybe', resolvedBy: 'op', note: 'x' }), /Resolution/);
    const closed = await store.resolveReconciliationItem({ id: item.id, resolution: 'dismissed', resolvedBy: 'op-1', note: 'Chapa confirmed it was a different payment.' });
    assert.deepEqual([closed.alreadyClosed, closed.status], [false, 'dismissed']);
    assert.equal((await store.resolveReconciliationItem({ id: item.id, resolution: 'resolved', resolvedBy: 'op-2', note: 'again' })).alreadyClosed, true);
    const row = (await pool.query('SELECT status, resolved_by, detail FROM reconciliation_items WHERE id = $1', [item.id])).rows[0];
    assert.deepEqual([row.status, row.resolved_by, row.detail.resolutionNote], ['dismissed', 'op-1', 'Chapa confirmed it was a different payment.']);

    assert.equal((await store.wallet(a)).withdrawalsBlocked, false);
    const allowed = await intent(a, 'withdrawal', 500);
    await hold(a, allowed.txRef, 500);
    assert.equal((await store.wallet(a)).heldMinor, 500);
    assert.equal((await verifyLedger(pool)).ok, true);
  } finally { await close(); }
});

test('a reversal that arrives while a withdrawal is being reserved either blocks it or lets it finish cleanly', { skip }, async () => {
  const { store, pool, user, intent, hold, close } = await setup();
  try {
    for (let round = 0; round < 8; round += 1) {
      const a = await user();
      const deposit = await intent(a, 'deposit', 1000);
      await store.completeChapaIntent({ txRef: deposit.txRef, userId: a, status: 'success', ledgerId: `TX-${randomUUID()}`, description: 'deposit', createdAt: new Date().toISOString() });
      const withdrawal = await intent(a, 'withdrawal', 700);
      const [flag, reserve] = await Promise.allSettled([
        store.flagPaymentForReconciliation({ txRef: deposit.txRef, kind: 'reversal', eventHash: `race-${round}` }),
        hold(a, withdrawal.txRef, 700),
      ]);
      assert.equal(flag.status, 'fulfilled');
      if (reserve.status === 'rejected') assert.equal(reserve.reason.code, 'reconciliation_open');
      const wallet = await store.wallet(a);
      assert.equal(wallet.availableMinor + wallet.heldMinor, 101000, 'no money appears or disappears either way');
      assert.equal(wallet.withdrawalsBlocked, true);
    }
    assert.equal((await verifyLedger(pool)).ok, true);
  } finally { await close(); }
});
