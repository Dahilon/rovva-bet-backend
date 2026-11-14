// A reversal parks the payment for a human, pauses new withdrawals for that user only, and an operator can close the item.
// Runs on the JSON store (no database); the same behaviour is proven on PostgreSQL in test/reconciliation.postgres.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';

async function request(handler, method, url, body, headers = {}) {
  const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from(raw ? [raw] : []);
  Object.assign(req, { method, url, headers });
  let statusCode; let responseBody = '';
  await handler(req, { writeHead(status) { statusCode = status; }, end(value = '') { responseBody = value; } });
  return { statusCode, body: JSON.parse(responseBody || '{}') };
}

const json = (key) => ({ 'content-type': 'application/json', ...(key ? { 'idempotency-key': key } : {}) });
const withEnv = async (values, run) => {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  try { return await run(); } finally { for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } }
};

function setup(currentUser = { id: 'demo-user' }) {
  const chapa = {
    isConfigured: () => true,
    async listBanks() { return [{ id: 'cbe', name: 'Commercial Bank of Ethiopia' }]; },
    async initializeDeposit({ txRef }) { return { checkoutUrl: `https://checkout.chapa.co/test/${txRef}`, providerReference: 'provider-deposit' }; },
    async verifyDeposit() { return { status: 'success', amount: 20, currency: 'ETB', mode: 'test', providerReference: 'verified' }; },
    async initiateTransfer() { return { status: 'pending', providerReference: 'provider-transfer' }; },
    async verifyTransfer() { return { status: 'pending', providerReference: 'provider-transfer' }; },
  };
  const store = createDevelopmentStore({ persist: false });
  const session = { user: currentUser };
  const handler = createRovvaRequestHandler({ store, chapa, authenticate: async () => session.user });
  return { handler, store, session };
}

const withdraw = (handler, amount, key) => request(handler, 'POST', '/api/wallet/chapa/withdrawals', { amount, bankSlug: 'cbe', accountName: 'Sandbox User', accountNumber: '12345678' }, json(key));
const reversalFor = (txRef) => {
  const event = { webhook_type: 'refund', event: 'payment.fully_refunded', status: 'fully_refunded', merchant_reference: txRef, amount: '20.00', currency: 'ETB', mode: 'test' };
  return { event, signature: createHmac('sha256', process.env.CHAPA_WEBHOOK_SECRET).update(JSON.stringify(event)).digest('hex') };
};

test('a reversal opens an item, pauses that user\'s withdrawals, and resolving it lifts the pause', async () => withEnv({ CHAPA_WEBHOOK_SECRET: 'test-webhook-secret', ROVVA_OPERATOR_IDS: 'operator-1' }, async () => {
  const { handler, store, session } = setup();
  const deposit = await request(handler, 'POST', '/api/wallet/chapa/deposits', { amount: 20, phoneNumber: '0912345678' }, json('deposit-recon-0001'));
  const { event, signature } = reversalFor(deposit.body.intent.txRef);
  const hook = await request(handler, 'POST', '/api/payments/chapa/webhook', event, { ...json(), 'x-chapa-signature': signature });
  assert.equal(hook.body.reconciliationRequired, true);

  const items = await store.reconciliationItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'refund');
  assert.equal((await request(handler, 'GET', '/api/wallet')).body.wallet.withdrawalsBlocked, true);

  const blocked = await withdraw(handler, 10, 'withdraw-blocked-01');
  assert.equal(blocked.statusCode, 409);
  assert.equal(blocked.body.code, 'reconciliation_open');
  assert.equal(store.state.chapaPaymentIntents.filter((intent) => intent.direction === 'withdrawal').length, 0, 'a blocked withdrawal creates no payment record');
  assert.equal(store.wallet('demo-user').balanceMinor, 100000, 'and moves no money');

  // Another user is unaffected.
  session.user = { id: 'other-user' };
  const other = await withdraw(handler, 10, 'withdraw-other-01');
  assert.equal(other.statusCode, 201, JSON.stringify(other.body));

  // Only a named operator may resolve, and only with a note.
  session.user = { id: 'demo-user' };
  const asUser = await request(handler, 'POST', `/api/operator/reconciliation/${encodeURIComponent(items[0].id)}/resolve`, { resolution: 'resolved', note: 'self-service attempt' }, json());
  assert.equal(asUser.statusCode, 403);
  assert.equal((await request(handler, 'GET', '/api/operator/reconciliation')).statusCode, 403);

  session.user = { id: 'operator-1' };
  const listed = await request(handler, 'GET', '/api/operator/reconciliation');
  assert.equal(listed.body.items.length, 1);
  const noNote = await request(handler, 'POST', `/api/operator/reconciliation/${encodeURIComponent(items[0].id)}/resolve`, { resolution: 'resolved' }, json());
  assert.equal(noNote.statusCode, 403);
  const resolved = await request(handler, 'POST', `/api/operator/reconciliation/${encodeURIComponent(items[0].id)}/resolve`, { resolution: 'dismissed', note: 'Chapa confirmed the refund was for a different test payment.' }, json());
  assert.equal(resolved.statusCode, 403, 'legacy operator membership cannot bypass resolution controls');
  await store.resolveReconciliationItem({ id: items[0].id, resolution: 'dismissed', resolvedBy: 'fixture', note: 'Trusted JSON fixture only; HTTP resolution requires PostgreSQL.' });
  const again = await request(handler, 'POST', `/api/operator/reconciliation/${encodeURIComponent(items[0].id)}/resolve`, { resolution: 'resolved', note: 'second click' }, json());
  assert.equal(again.statusCode, 403);

  session.user = { id: 'demo-user' };
  assert.equal((await request(handler, 'GET', '/api/wallet')).body.wallet.withdrawalsBlocked, false);
  assert.equal((await withdraw(handler, 10, 'withdraw-unblocked-01')).statusCode, 201);
}));

test('an unknown-reference reversal is recorded but blocks nobody', async () => withEnv({ CHAPA_WEBHOOK_SECRET: 'test-webhook-secret' }, async () => {
  const { handler, store } = setup();
  const { event, signature } = reversalFor('rv-does-not-exist');
  const hook = await request(handler, 'POST', '/api/payments/chapa/webhook', event, { ...json(), 'x-chapa-signature': signature });
  assert.equal(hook.statusCode, 200);
  const items = await store.reconciliationItems();
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'unknown_reference');
  assert.equal((await request(handler, 'GET', '/api/wallet')).body.wallet.withdrawalsBlocked, false);
}));

test('operator routes fail closed without an identity and without the operator list', async () => withEnv({ ROVVA_OPERATOR_IDS: '' }, async () => {
  const { handler, session } = setup();
  session.user = null;
  assert.equal((await request(handler, 'GET', '/api/operator/reconciliation')).statusCode, 401);
  session.user = { id: 'demo-user' };
  assert.equal((await request(handler, 'GET', '/api/operator/reconciliation')).statusCode, 403, 'an empty operator list means nobody is an operator');
}));
