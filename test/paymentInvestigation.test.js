import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { paymentStaffRole } from '../server/security/paymentStaff.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';
import { readPaymentInvestigation } from '../server/paymentInvestigation.js';

async function call(handler, path, method = 'GET') {
  const req = Readable.from([]); Object.assign(req, { method, url: path, headers: {} });
  let status, headers, body;
  await handler(req, { writeHead(code, h) { status = code; headers = h; }, end(value) { body = JSON.parse(String(value)); } });
  return { status, headers, body };
}
test('staff membership fails closed and cannot be claimed by simulation or production development identities', () => {
  const principal = { userId: 'staff', kind: 'authenticated' };
  const env = { ROVVA_PAYMENT_STAFF_ROLES: '{"staff":"support"}', NODE_ENV: 'production' };
  assert.equal(paymentStaffRole(principal, env), 'support');
  assert.equal(paymentStaffRole({ ...principal, kind: 'development' }, env), null);
  assert.equal(paymentStaffRole({ ...principal, kind: 'simulation' }, { ...env, NODE_ENV: 'test' }), null);
  for (const config of ['[]', 'null', '{', '{"staff":"admin"}', '{}']) assert.equal(paymentStaffRole(principal, { ...env, ROVVA_PAYMENT_STAFF_ROLES: config }), null);
});
test('an access audit failure prevents evidence disclosure and rolls back the read', async () => {
  const queries = []; let released = false;
  const client = {
    async query(sql) {
      queries.push(sql);
      if (sql.startsWith('INSERT INTO audit_events')) throw new Error('audit unavailable');
      return { rows: sql.includes('FROM chapa_payment_intents') ? [{ id: 'payment', user_id: 'owner' }] : [] };
    },
    release() { released = true; },
  };
  await assert.rejects(() => readPaymentInvestigation({ connect: async () => client }, 'payment', { actorId: 'staff', role: 'auditor' }), /audit unavailable/);
  assert.equal(queries.at(-1), 'ROLLBACK');
  assert.equal(queries.some(sql => sql.includes('FROM ledger_entries')), false);
  assert.equal(released, true);
});
test('payment investigation denies anonymous and customers, authorizes staff, and never caches evidence', async () => {
  const previous = process.env.ROVVA_PAYMENT_STAFF_ROLES;
  process.env.ROVVA_PAYMENT_STAFF_ROLES = '{"staff":"auditor"}';
  try {
    let calls = 0;
    const store = createDevelopmentStore({ persist: false });
    store.paymentInvestigation = async (reference, access) => { calls++; assert.equal(reference, 'pay'); assert.deepEqual(access, { actorId: 'staff', role: 'auditor' }); return { test: true }; };
    const handler = user => createRovvaRequestHandler({ store, authenticate: async () => user ? { id: user } : null });
    const path = '/api/operator/payments/investigation?reference=pay';
    const anon = await call(handler(null), path); assert.equal(anon.status, 401); assert.equal(anon.headers['Cache-Control'], 'no-store');
    assert.equal((await call(handler('customer'), path)).status, 403); assert.equal(calls, 0);
    assert.equal((await call(handler('staff'), '/api/operator/payments/investigation?reference=pay&reference=other')).status, 400);
    const success = await call(handler('staff'), path); assert.equal(success.status, 200); assert.equal(success.headers['Cache-Control'], 'no-store'); assert.equal(calls, 1);
    assert.equal((await call(handler('staff'), path, 'POST')).status, 403);
    assert.equal(calls, 1, 'unsupported methods never invoke the investigation query');
  } finally { if (previous === undefined) delete process.env.ROVVA_PAYMENT_STAFF_ROLES; else process.env.ROVVA_PAYMENT_STAFF_ROLES = previous; }
});
