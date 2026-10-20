import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPaymentSimulator } from '../server/paymentSimulator.js';
import { verifyLedger } from '../server/ledger/index.js';

const env = { NODE_ENV: 'test', ROVVA_PAYMENT_SIMULATOR: '1' };
test('payment simulator fails closed without explicit opt-in or in production', () => {
  assert.throws(() => createPaymentSimulator({ env: {} }), /disabled/);
  assert.throws(() => createPaymentSimulator({ env: { ...env, NODE_ENV: 'production' } }), /disabled/);
});
test('PostgreSQL simulator persists, isolates, reserves and settles exactly once', { skip: !process.env.ROVVA_TEST_DATABASE_URL }, async () => {
  const url = process.env.ROVVA_TEST_DATABASE_URL;
  assert.ok(new URL(url).pathname.endsWith('_test'), 'Refusing non-test database');
  const pool = new pg.Pool({ connectionString: url });
  const sim = () => createPaymentSimulator({ pool, env });
  const user = `dev:${randomUUID()}`, other = `dev:${randomUUID()}`;
  try {
    await pool.query('INSERT INTO users (id,name,is_synthetic,created_at) VALUES ($1,$1,true,now()),($2,$2,true,now())', [user, other]);
    const create = (direction, amountMinor = 10000) => sim().create(user, { direction, amountMinor, idempotencyKey: randomUUID() });
    const deposit = await create('deposit');
    assert.equal(deposit.wallet.pendingInMinor, 10000);
    await assert.rejects(() => sim().get(other, deposit.payment.id), { statusCode: 404 });
    await Promise.all(Array.from({ length: 4 }, () => sim().resolve(user, deposit.payment.id, 'success')));
    assert.equal((await sim().get(user, deposit.payment.id)).wallet.availableMinor, 110000);
    const key = randomUUID();
    const request = { direction: 'withdrawal', amountMinor: 10000, idempotencyKey: key };
    const withdrawals = await Promise.all([sim().create(user, request), sim().create(user, request)]);
    assert.equal(withdrawals[0].payment.id, withdrawals[1].payment.id);
    assert.equal(withdrawals[1].wallet.heldMinor, 10000);
    await assert.rejects(() => sim().create(user, { ...request, amountMinor: 20000 }), { statusCode: 409 });
    const id = withdrawals[0].payment.id;
    assert.equal((await sim().resolve(user, id, 'timeout')).wallet.heldMinor, 10000);
    // New service instance reads the original durable operation, never resubmits it.
    assert.equal((await sim().resolve(user, id, 'failed')).wallet.availableMinor, 110000);
    assert.equal((await sim().resolve(user, id, 'failed')).wallet.heldMinor, 0);
    for (const outcome of ['failed', 'cancelled']) {
      const d = await create('deposit');
      assert.equal((await sim().resolve(user, d.payment.id, outcome)).wallet.availableMinor, 110000);
    }
    const w = await create('withdrawal');
    await sim().resolve(user, w.payment.id, 'success');
    assert.equal((await sim().resolve(user, w.payment.id, 'success')).wallet.availableMinor, 100000);
    await assert.rejects(() => create('withdrawal', 10000000));
    const mismatch = await create('deposit');
    assert.equal((await sim().resolve(user, mismatch.payment.id, 'amount_mismatch')).payment.state, 'reconciliation_required');
    assert.equal((await sim().resolve(user, deposit.payment.id, 'reversal')).wallet.availableMinor, 100000);
    assert.ok((await sim().list(user)).payments.length >= 6);
    const report = await verifyLedger(pool);
    assert.equal(report.ok, true, JSON.stringify(report));
  } finally { await pool.end(); }
});
