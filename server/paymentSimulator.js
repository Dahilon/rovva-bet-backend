// Internal fake-money lab. No network provider, Chapa intent, or new ledger implementation.
import { createHash } from 'node:crypto';
import { ensureWallet, readWallet, openTransaction, getTransaction, transition, mapTransaction, flagForReconciliation, assertNoOpenReconciliation } from './ledger/index.js';

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const outcomes = new Set(['success', 'failed', 'cancelled', 'pending', 'timeout', 'amount_mismatch', 'currency_mismatch', 'reversal']);

export function createPaymentSimulator({ pool, env = process.env }) {
  const guard = () => {
    if (env.NODE_ENV === 'production' || env.ROVVA_PAYMENT_SIMULATOR !== '1') throw fail('Payment simulator disabled.', 403);
  };
  guard();
  async function run(userId, fn) {
    guard();
    if (!/^dev:[0-9a-f-]{36}$/.test(userId || '')) throw fail('Development account required.', 403);
    const c = await pool.connect();
    try {
      const db = (await c.query('SELECT current_database() AS name')).rows[0].name;
      if (!db.endsWith('_test')) throw fail('Simulator requires an isolated _test database.', 403);
      await c.query('BEGIN');
      // Same lock order for create, completion and duplicate concurrent requests.
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`payment-simulator:${userId}`]);
      const result = await fn(c);
      await c.query('COMMIT');
      return { ...result, provider: 'internal_simulator', mode: 'simulation', realMoneyEnabled: false };
    } catch (e) { await c.query('ROLLBACK'); throw e; }
    finally { c.release(); }
  }
  async function owned(c, userId, id) {
    const tx = await getTransaction(c, id);
    if (!tx || tx.userId !== userId || tx.provider !== 'internal_simulator') throw fail('Payment not found.', 404);
    return tx;
  }
  return {
    create(userId, { direction, amountMinor, idempotencyKey }) {
      return run(userId, async c => {
        if (!['deposit', 'withdrawal'].includes(direction)) throw fail('Invalid payment direction.');
        if (!Number.isSafeInteger(amountMinor) || amountMinor < 100 || amountMinor > 100000000) throw fail('Amount must be integer minor units between ETB 1 and 1,000,000.');
        if (!/^[a-zA-Z0-9:_-]{8,120}$/.test(idempotencyKey || '')) throw fail('Invalid idempotency key.');
        await ensureWallet(c, { userId, env });
        const wallet = await readWallet(c, userId);
        const id = `sim-pay-${createHash('sha256').update(`${userId}:${idempotencyKey}`).digest('hex')}`;
        const opened = await openTransaction(c, { id, userId, walletId: wallet.id, kind: direction, amountMinor, idempotencyKey: `sim:${idempotencyKey}`, provider: 'internal_simulator', providerRef: id });
        if (opened.created) {
          if (direction === 'withdrawal') {
            await assertNoOpenReconciliation(c, userId);
            await transition(c, id, 'held', { reason: 'Internal simulated withdrawal reserved', legs: [
              { account: 'user_available', amountMinor: -amountMinor, type: 'withdrawal_pending', description: 'Internal simulated withdrawal reserved' },
              { account: 'user_held', amountMinor, type: 'withdrawal_hold' },
            ] });
          } else await transition(c, id, 'pending', { reason: 'Internal simulated deposit awaiting outcome' });
        }
        return { payment: await owned(c, userId, id), duplicate: !opened.created, wallet: await readWallet(c, userId) };
      });
    },
    get(userId, id) { return run(userId, async c => ({ payment: await owned(c, userId, id), wallet: await readWallet(c, userId) })); },
    list(userId) { return run(userId, async c => ({ payments: (await c.query("SELECT * FROM financial_transactions WHERE user_id=$1 AND provider='internal_simulator' ORDER BY created_at DESC LIMIT 100", [userId])).rows.map(mapTransaction) })); },
    resolve(userId, id, outcome) {
      return run(userId, async c => {
        if (!outcomes.has(outcome)) throw fail('Unknown simulation outcome.');
        const tx = await owned(c, userId, id);
        let duplicate = ['succeeded', 'failed', 'cancelled', 'expired'].includes(tx.state) && tx.state === (outcome === 'success' ? 'succeeded' : outcome);
        if (['amount_mismatch', 'currency_mismatch', 'reversal'].includes(outcome)) {
          await flagForReconciliation(c, id, { itemId: `rec-${id}-${outcome}`, kind: outcome === 'reversal' ? 'reversal' : 'manual_review', detail: { simulation: true, outcome }, reason: `Simulated ${outcome}` });
        } else if (!['pending', 'timeout'].includes(outcome) && ['pending', 'held'].includes(tx.state)) {
          const success = outcome === 'success';
          const amount = tx.amountMinor;
          const legs = tx.kind === 'deposit' ? (success ? [
            { account: 'fake_funding', amountMinor: -amount, type: 'simulation_source' },
            { account: 'user_available', amountMinor: amount, type: 'deposit', description: 'Internal simulated deposit' },
          ] : []) : [
            { account: 'user_held', amountMinor: -amount, type: 'withdrawal_release' },
            { account: success ? 'fake_funding' : 'user_available', amountMinor: amount, type: success ? 'simulation_payout' : 'withdrawal_refund', description: 'Internal simulated withdrawal outcome' },
          ];
          await transition(c, id, success ? 'succeeded' : outcome, { actor: 'provider', reason: `Internal simulator: ${outcome}`, legs });
        } else if (!['pending', 'timeout'].includes(outcome) && tx.state !== (outcome === 'success' ? 'succeeded' : outcome)) {
          throw fail('Payment is already final or needs review.', 409);
        }
        return { payment: await owned(c, userId, id), wallet: await readWallet(c, userId), duplicate };
      });
    },
  };
}
