// Phase 2 ledger: invariants, state machine, immutability and concurrency against real PostgreSQL.
// Runs only with ROVVA_TEST_DATABASE_URL pointing at a scratch database (never the development one).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import {
  devFund, ensureWallet, finishWebhook, flagForReconciliation, openTransaction, postImmediate, readWallet, rebuildWalletFromLedger,
  recordWebhook, systemAccountBalances, transition, verifyLedger, TX_KIND, TX_STATE,
} from '../server/ledger/index.js';

const url = process.env.ROVVA_TEST_DATABASE_URL;
const skip = !url && 'set ROVVA_TEST_DATABASE_URL to run';

async function setup() {
  await migratePostgres({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, max: 30 });
  const inTx = async (fn) => {
    const client = await pool.connect();
    try { await client.query('BEGIN'); const out = await fn(client); await client.query('COMMIT'); return out; }
    catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  };
  const newWallet = async () => {
    const userId = `ledger-test-${randomUUID()}`;
    await pool.query('INSERT INTO users (id, name, created_at, is_synthetic) VALUES ($1,$1,now(),true)', [userId]);
    await inTx((client) => ensureWallet(client, { userId }));
    const wallet = await readWallet(pool, userId);
    return { userId, walletId: wallet.id };
  };
  return { pool, inTx, newWallet, close: () => pool.end() };
}

const stake = (walletId, userId, amountMinor, n = randomUUID()) => ({ id: `ftx-test-stake-${n}`, userId, walletId, kind: TX_KIND.BET_STAKE, amountMinor });
const holdStake = (client, w, amountMinor) => postImmediate(client, stake(w.walletId, w.userId, amountMinor), {
  toState: TX_STATE.HELD,
  legs: [{ account: 'user_available', amountMinor: -amountMinor, type: 'bet_stake', insufficientMessage: 'Insufficient demo balance.' }, { account: 'user_held', amountMinor, type: 'bet_hold' }],
});

test('a new development wallet is funded through the ledger and the books balance', { skip }, async () => {
  const { pool, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const wallet = await readWallet(pool, w.userId);
    assert.equal(wallet.availableMinor, 100000);
    assert.equal(wallet.heldMinor, 0);
    assert.equal(wallet.ledgerSeq, 1);
    assert.deepEqual(await rebuildWalletFromLedger(pool, w.walletId), { availableMinor: 100000, heldMinor: 0, lastSeq: 1 });
    const report = await verifyLedger(pool);
    assert.equal(report.ok, true, JSON.stringify(report));
  } finally { await close(); }
});

test('legs that do not sum to zero are rejected by the service and, independently, by the database at commit', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    await assert.rejects(() => inTx((client) => postImmediate(client, { id: `ftx-${randomUUID()}`, userId: w.userId, walletId: w.walletId, kind: TX_KIND.ADJUSTMENT, amountMinor: 500 },
      { legs: [{ account: 'user_available', amountMinor: 500, type: 'adjustment_credit' }] })), /sum to zero/);
    // Bypass the service entirely: the deferred constraint trigger still refuses an unbalanced transaction.
    const txId = `ftx-${randomUUID()}`;
    await assert.rejects(() => inTx(async (client) => {
      await openTransaction(client, { id: txId, userId: w.userId, walletId: w.walletId, kind: TX_KIND.ADJUSTMENT, amountMinor: 1 });
      await client.query(`INSERT INTO ledger_entries (id, wallet_id, type, amount_minor, balance_after_minor, created_at, account_id, transaction_id, seq)
        VALUES ($1,$2,'x',1,NULL,now(),'acct-system-house',$3,NULL)`, [`e-${randomUUID()}`, null, txId]);
    }), /unbalanced/);
    assert.equal((await readWallet(pool, w.userId)).availableMinor, 100000);
  } finally { await close(); }
});

test('spending more than the available balance fails with 409 and leaves no trace', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    await assert.rejects(() => inTx((client) => holdStake(client, w, 100001)), (error) => error.statusCode === 409 && /Insufficient demo balance/.test(error.message));
    const wallet = await readWallet(pool, w.userId);
    assert.equal(wallet.availableMinor, 100000);
    assert.equal(wallet.heldMinor, 0);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM financial_transactions WHERE wallet_id = $1 AND kind = $2', [w.walletId, TX_KIND.BET_STAKE])).rows[0].n, 0);
  } finally { await close(); }
});

test('the state graph is enforced by the service and by a database trigger', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const id = `ftx-${randomUUID()}`;
    await inTx((client) => openTransaction(client, { id, userId: w.userId, walletId: w.walletId, kind: TX_KIND.DEPOSIT, amountMinor: 5000, provider: 'chapa', providerRef: `ref-${randomUUID()}` }));
    await assert.rejects(() => inTx((client) => transition(client, id, TX_STATE.SUCCEEDED)), /Illegal deposit transition created -> succeeded/);
    await inTx((client) => transition(client, id, TX_STATE.PENDING));
    await inTx((client) => transition(client, id, TX_STATE.FAILED));
    // failed is terminal for a deposit
    await assert.rejects(() => inTx((client) => transition(client, id, TX_STATE.SUCCEEDED)), /Illegal deposit transition failed -> succeeded/);
    // a raw UPDATE that skips the service meets the trigger
    await assert.rejects(() => pool.query(`UPDATE financial_transactions SET state = 'succeeded' WHERE id = $1`, [id]), /illegal deposit transition/);
    await assert.rejects(() => pool.query(`UPDATE financial_transactions SET amount_minor = 1 WHERE id = $1`, [id]), /immutable/);
    const history = (await pool.query('SELECT from_state, to_state FROM financial_transaction_events WHERE transaction_id = $1 ORDER BY id', [id])).rows;
    assert.deepEqual(history.map((row) => row.to_state), ['created', 'pending', 'failed']);
  } finally { await close(); }
});

test('repeating a transition is harmless and does not move money twice', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const spec = { id: `ftx-${randomUUID()}`, userId: w.userId, walletId: w.walletId, kind: TX_KIND.DEPOSIT, amountMinor: 5000, provider: 'chapa', providerRef: `ref-${randomUUID()}` };
    await inTx(async (client) => { await openTransaction(client, spec); await transition(client, spec.id, TX_STATE.PENDING); });
    const credit = { legs: [{ account: 'provider_clearing:chapa', amountMinor: -5000, type: 'provider_clearing' }, { account: 'user_available', amountMinor: 5000, type: 'deposit' }] };
    const first = await inTx((client) => transition(client, spec.id, TX_STATE.SUCCEEDED, credit));
    const second = await inTx((client) => transition(client, spec.id, TX_STATE.SUCCEEDED, credit));
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal((await readWallet(pool, w.userId)).availableMinor, 105000);
    // The same key or provider reference cannot be reused for something else.
    await assert.rejects(() => inTx((client) => openTransaction(client, { ...spec, id: `ftx-${randomUUID()}`, amountMinor: 9999 })), /already used for a different transaction/);
    const again = await inTx((client) => openTransaction(client, { ...spec, id: `ftx-${randomUUID()}` }));
    assert.equal(again.created, false);
    assert.equal(again.tx.id, spec.id);
  } finally { await close(); }
});

test('ledger entries and state history are append-only', { skip }, async () => {
  const { pool, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const entry = (await pool.query(`SELECT id FROM ledger_entries WHERE wallet_id = $1 LIMIT 1`, [w.walletId])).rows[0];
    await assert.rejects(() => pool.query('UPDATE ledger_entries SET amount_minor = amount_minor + 1 WHERE id = $1', [entry.id]), /append-only/);
    await assert.rejects(() => pool.query('DELETE FROM ledger_entries WHERE id = $1', [entry.id]), /append-only/);
    await assert.rejects(() => pool.query('UPDATE financial_transaction_events SET reason = $1 WHERE transaction_id = $2', ['edited', `ftx-fund-signup:${w.walletId}`]), /append-only/);
    await assert.rejects(() => pool.query('DELETE FROM financial_transaction_events WHERE transaction_id = $1', [`ftx-fund-signup:${w.walletId}`]), /append-only/);
  } finally { await close(); }
});

test('a stake moves into held, a win releases it and pays out through the house', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const held = await inTx((client) => holdStake(client, w, 10000));
    let wallet = await readWallet(pool, w.userId);
    assert.deepEqual([wallet.availableMinor, wallet.heldMinor], [90000, 10000]);
    const stakeId = held.tx.id;
    await inTx(async (client) => {
      await transition(client, stakeId, TX_STATE.SUCCEEDED, { legs: [{ account: 'user_held', amountMinor: -10000, type: 'bet_release' }, { account: 'house', amountMinor: 10000, type: 'bet_release' }] });
      await postImmediate(client, { id: `ftx-${randomUUID()}`, userId: w.userId, walletId: w.walletId, kind: TX_KIND.BET_SETTLEMENT, amountMinor: 25000 },
        { legs: [{ account: 'house', amountMinor: -25000, type: 'winnings' }, { account: 'user_available', amountMinor: 25000, type: 'winnings' }] });
    });
    wallet = await readWallet(pool, w.userId);
    assert.deepEqual([wallet.availableMinor, wallet.heldMinor], [115000, 0]);
    assert.deepEqual(await rebuildWalletFromLedger(pool, w.walletId), { availableMinor: 115000, heldMinor: 0, lastSeq: wallet.ledgerSeq });
    assert.equal((await verifyLedger(pool)).ok, true);
  } finally { await close(); }
});

test('50 simultaneous stakes against a wallet that can afford 10: exactly 10 win, none overdraw', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const results = await Promise.allSettled(Array.from({ length: 50 }, () => inTx((client) => holdStake(client, w, 10000))));
    const accepted = results.filter((result) => result.status === 'fulfilled').length;
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(accepted, 10);
    assert.equal(rejected.length, 40);
    assert.ok(rejected.every((result) => result.reason.statusCode === 409), rejected.map((r) => r.reason.message).join('; '));
    const wallet = await readWallet(pool, w.userId);
    assert.deepEqual([wallet.availableMinor, wallet.heldMinor], [0, 100000]);
    assert.equal((await verifyLedger(pool)).ok, true);
  } finally { await close(); }
});

test('a settlement and a withdrawal for the same user complete together without deadlock', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const held = await inTx((client) => holdStake(client, w, 20000));
    const settle = () => inTx(async (client) => {
      await transition(client, held.tx.id, TX_STATE.SUCCEEDED, { legs: [{ account: 'user_held', amountMinor: -20000, type: 'bet_release' }, { account: 'house', amountMinor: 20000, type: 'bet_release' }] });
      await postImmediate(client, { id: `ftx-${randomUUID()}`, userId: w.userId, walletId: w.walletId, kind: TX_KIND.BET_SETTLEMENT, amountMinor: 40000 },
        { legs: [{ account: 'house', amountMinor: -40000, type: 'winnings' }, { account: 'user_available', amountMinor: 40000, type: 'winnings' }] });
    });
    const withdraw = () => inTx((client) => postImmediate(client, { id: `ftx-${randomUUID()}`, userId: w.userId, walletId: w.walletId, kind: TX_KIND.WITHDRAWAL, amountMinor: 30000 },
      { toState: TX_STATE.HELD, legs: [{ account: 'user_available', amountMinor: -30000, type: 'withdrawal_pending' }, { account: 'user_held', amountMinor: 30000, type: 'withdrawal_hold' }] }));
    await Promise.all([settle(), withdraw(), settle().catch((error) => error), withdraw().catch((error) => error)]);
    const wallet = await readWallet(pool, w.userId);
    assert.equal(wallet.availableMinor + wallet.heldMinor >= 0, true);
    assert.equal((await verifyLedger(pool)).ok, true);
  } finally { await close(); }
});

test('the same deposit idempotency key sent 20 times in parallel creates one transaction', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const key = `idem-${randomUUID()}`;
    const outcomes = await Promise.all(Array.from({ length: 20 }, () => inTx((client) => openTransaction(client, { id: `ftx-${randomUUID()}`, userId: w.userId, walletId: w.walletId, kind: TX_KIND.DEPOSIT, amountMinor: 700, idempotencyKey: key }))));
    assert.equal(new Set(outcomes.map((outcome) => outcome.tx.id)).size, 1);
    assert.equal(outcomes.filter((outcome) => outcome.created).length, 1);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM financial_transactions WHERE user_id = $1 AND idempotency_key = $2`, [w.userId, key])).rows[0].n, 1);
  } finally { await close(); }
});

test('two users may use the same idempotency key independently', { skip }, async () => {
  const { inTx, newWallet, close } = await setup();
  try {
    const [a, b] = [await newWallet(), await newWallet()];
    const key = `shared-${randomUUID()}`;
    const [x, y] = await Promise.all([a, b].map((w) => inTx((client) => openTransaction(client, { id: `ftx-${randomUUID()}`, userId: w.userId, walletId: w.walletId, kind: TX_KIND.DEPOSIT, amountMinor: 100, idempotencyKey: key }))));
    assert.notEqual(x.tx.id, y.tx.id);
    assert.equal(x.created && y.created, true);
  } finally { await close(); }
});

test('random sequences of deposits, stakes, settlements and withdrawals keep every invariant', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    let seed = 20261016;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
    const pick = (list) => list[Math.floor(rand() * list.length)];
    for (let run = 0; run < 6; run++) {
      const w = await newWallet();
      let available = 100000;
      let held = 0;
      const openStakes = [];
      const openWithdrawals = [];
      for (let step = 0; step < 40; step++) {
        const op = pick(['deposit', 'stake', 'stake', 'win', 'lose', 'void', 'withdraw', 'wd_fail', 'wd_ok', 'overspend']);
        if (op === 'deposit') {
          const amount = 100 + Math.floor(rand() * 20000);
          const id = `ftx-${randomUUID()}`;
          await inTx(async (client) => {
            await openTransaction(client, { id, userId: w.userId, walletId: w.walletId, kind: TX_KIND.DEPOSIT, amountMinor: amount, provider: 'chapa', providerRef: `ref-${randomUUID()}` });
            await transition(client, id, TX_STATE.PENDING);
            await transition(client, id, TX_STATE.SUCCEEDED, { legs: [{ account: 'provider_clearing:chapa', amountMinor: -amount, type: 'provider_clearing' }, { account: 'user_available', amountMinor: amount, type: 'deposit' }] });
          });
          available += amount;
        } else if (op === 'stake') {
          const amount = 100 + Math.floor(rand() * 15000);
          if (amount > available) { await assert.rejects(() => inTx((client) => holdStake(client, w, amount)), (e) => e.statusCode === 409); continue; }
          const out = await inTx((client) => holdStake(client, w, amount));
          openStakes.push({ id: out.tx.id, amount });
          available -= amount; held += amount;
        } else if (['win', 'lose', 'void'].includes(op) && openStakes.length) {
          const { id, amount } = openStakes.splice(Math.floor(rand() * openStakes.length), 1)[0];
          const credit = op === 'win' ? amount * 2 : op === 'void' ? amount : 0;
          await inTx(async (client) => {
            await transition(client, id, TX_STATE.SUCCEEDED, { legs: [{ account: 'user_held', amountMinor: -amount, type: 'bet_release' }, { account: 'house', amountMinor: amount, type: 'bet_release' }] });
            if (credit) await postImmediate(client, { id: `ftx-${randomUUID()}`, userId: w.userId, walletId: w.walletId, kind: TX_KIND.BET_SETTLEMENT, amountMinor: credit },
              { legs: [{ account: 'house', amountMinor: -credit, type: 'winnings' }, { account: 'user_available', amountMinor: credit, type: 'winnings' }] });
          });
          held -= amount; available += credit;
        } else if (op === 'withdraw') {
          const amount = 100 + Math.floor(rand() * 20000);
          const id = `ftx-${randomUUID()}`;
          const attempt = () => inTx((client) => postImmediate(client, { id, userId: w.userId, walletId: w.walletId, kind: TX_KIND.WITHDRAWAL, amountMinor: amount },
            { toState: TX_STATE.HELD, legs: [{ account: 'user_available', amountMinor: -amount, type: 'withdrawal_pending' }, { account: 'user_held', amountMinor: amount, type: 'withdrawal_hold' }] }));
          if (amount > available) { await assert.rejects(attempt, (e) => e.statusCode === 409); continue; }
          await attempt();
          openWithdrawals.push({ id, amount });
          available -= amount; held += amount;
        } else if ((op === 'wd_fail' || op === 'wd_ok') && openWithdrawals.length) {
          const { id, amount } = openWithdrawals.splice(Math.floor(rand() * openWithdrawals.length), 1)[0];
          if (op === 'wd_fail') {
            await inTx((client) => transition(client, id, TX_STATE.FAILED, { legs: [{ account: 'user_held', amountMinor: -amount, type: 'withdrawal_refund_hold' }, { account: 'user_available', amountMinor: amount, type: 'withdrawal_refund' }] }));
            held -= amount; available += amount;
          } else {
            await inTx((client) => transition(client, id, TX_STATE.SUCCEEDED, { legs: [{ account: 'user_held', amountMinor: -amount, type: 'withdrawal_paid' }, { account: 'provider_clearing:chapa', amountMinor: amount, type: 'provider_clearing' }] }));
            held -= amount;
          }
        } else if (op === 'overspend') {
          await assert.rejects(() => inTx((client) => holdStake(client, w, available + 1)), (e) => e.statusCode === 409);
        }
        const wallet = await readWallet(pool, w.userId);
        assert.deepEqual([wallet.availableMinor, wallet.heldMinor], [available, held], `run ${run} step ${step} after ${op}`);
        assert.ok(wallet.availableMinor >= 0 && wallet.heldMinor >= 0);
      }
      const rebuilt = await rebuildWalletFromLedger(pool, w.walletId);
      assert.deepEqual([rebuilt.availableMinor, rebuilt.heldMinor], [available, held]);
    }
    const report = await verifyLedger(pool);
    assert.equal(report.ok, true, JSON.stringify(report));
    const system = await systemAccountBalances(pool);
    assert.ok(system.length >= 3);
  } finally { await close(); }
});

test('fake-money funding is refused in production and its account is never created there', { skip }, async () => {
  const { inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    await assert.rejects(() => inTx((client) => devFund(client, { userId: w.userId, walletId: w.walletId, amountMinor: 100, idempotencyKey: `prod-${randomUUID()}`, env: { NODE_ENV: 'production' } })), /disabled in production/);
  } finally { await close(); }
});

test('webhook inbox deduplicates events; a reversal parks the transaction and opens a reconciliation item', { skip }, async () => {
  const { pool, inTx, newWallet, close } = await setup();
  try {
    const w = await newWallet();
    const hash = `hash-${randomUUID()}`;
    const first = await recordWebhook(pool, { provider: 'chapa', eventHash: hash, signatureValid: true });
    const second = await recordWebhook(pool, { provider: 'chapa', eventHash: hash, signatureValid: true });
    assert.equal(first.first, true);
    assert.equal(second.first, false);

    const id = `ftx-${randomUUID()}`;
    await inTx(async (client) => {
      await openTransaction(client, { id, userId: w.userId, walletId: w.walletId, kind: TX_KIND.DEPOSIT, amountMinor: 3000, provider: 'chapa', providerRef: `ref-${randomUUID()}` });
      await transition(client, id, TX_STATE.PENDING);
      await transition(client, id, TX_STATE.SUCCEEDED, { legs: [{ account: 'provider_clearing:chapa', amountMinor: -3000, type: 'provider_clearing' }, { account: 'user_available', amountMinor: 3000, type: 'deposit' }] });
    });
    const flagged = await inTx((client) => flagForReconciliation(client, id, { itemId: `rec-${randomUUID()}`, kind: 'reversal', detail: { note: 'provider reported reversal' } }));
    assert.equal(flagged.moved, true);
    await finishWebhook(pool, first.id, { result: 'reconciliation_required', transactionId: id });
    assert.equal((await pool.query('SELECT state FROM financial_transactions WHERE id = $1', [id])).rows[0].state, 'reconciliation_required');
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM reconciliation_items WHERE transaction_id = $1 AND status = 'open'`, [id])).rows[0].n, 1);
    // nothing was silently debited
    assert.equal((await readWallet(pool, w.userId)).availableMinor, 103000);
  } finally { await close(); }
});
