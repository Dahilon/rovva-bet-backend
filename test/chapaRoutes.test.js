import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';

async function request(handler, method, url, body, headers = {}) {
  const raw = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from(raw ? [raw] : []);
  req.method = method;
  req.url = url;
  req.headers = headers;
  let statusCode;
  let responseBody = '';
  await handler(req, { writeHead(status) { statusCode = status; }, end(value = '') { responseBody = value; } });
  return { statusCode, body: JSON.parse(responseBody || '{}') };
}

function setup(overrides = {}) {
  const calls = { initializeDeposit: 0, verifyDeposit: 0, initiateTransfer: 0, verifyTransfer: 0 };
  const chapa = {
    isConfigured: () => true,
    async listBanks() { return [{ id: 'cbe', name: 'Commercial Bank of Ethiopia' }]; },
    async initializeDeposit({ amount, txRef }) {
      calls.initializeDeposit++;
      return { checkoutUrl: `https://checkout.chapa.co/test/${txRef}`, providerReference: 'provider-deposit' };
    },
    async verifyDeposit(txRef) { calls.verifyDeposit++; return overrides.deposit?.(txRef) || { status: 'pending', amount: 10, currency: 'ETB', mode: 'test', providerReference: 'provider-deposit' }; },
    async initiateTransfer(args) { calls.initiateTransfer++; return overrides.transfer?.(args) || { status: 'pending', providerReference: 'provider-transfer' }; },
    async verifyTransfer(txRef) { calls.verifyTransfer++; return overrides.verifyTransfer?.(txRef) || { status: 'pending', providerReference: 'provider-transfer' }; },
  };
  const store = createDevelopmentStore({ persist: false });
  const handler = createRovvaRequestHandler({ store, chapa, authenticate: async () => ({ id: 'demo-user' }) });
  return { handler, store, calls };
}

const key = (value) => ({ 'content-type': 'application/json', 'idempotency-key': value });
const createDeposit = (handler, amount, idempotencyKey, phoneNumber = '0912345678') => request(handler, 'POST', '/api/wallet/chapa/deposits', { amount, phoneNumber }, key(idempotencyKey));

test('deposit validates bounds and idempotency key before provider call', async () => {
  const { handler, calls } = setup();
  assert.equal((await createDeposit(handler, 0, 'deposit-key-0001')).statusCode, 400);
  assert.equal((await createDeposit(handler, 10, 'x')).statusCode, 400);
  assert.equal((await createDeposit(handler, 10, 'deposit-key-0001', '091234567')).statusCode, 400);
  assert.equal((await createDeposit(handler, 10, 'deposit-key-0002', '0912345678')).statusCode, 201);
  assert.equal(calls.initializeDeposit, 1);
});

test('deposit duplicate requests reuse checkout, reject changed payload, and credit once after verified success', async () => {
  const { handler, store, calls } = setup({ deposit: () => ({ status: 'success', amount: 25, currency: 'ETB', mode: 'test', providerReference: 'verified-deposit' }) });
  const first = await createDeposit(handler, 25, 'deposit-idem-0001');
  const replay = await createDeposit(handler, 25, 'deposit-idem-0001');
  assert.equal(first.statusCode, 201);
  assert.equal(replay.statusCode, 200);
  assert.equal(replay.body.checkoutUrl, first.body.checkoutUrl);
  assert.equal(calls.initializeDeposit, 1);
  assert.equal((await createDeposit(handler, 26, 'deposit-idem-0001')).statusCode, 409);

  const settled = await request(handler, 'GET', `/api/wallet/chapa/deposits/${first.body.intent.txRef}`);
  assert.equal(settled.body.intent.status, 'success');
  assert.equal(settled.body.wallet.balance, 1025);
  const secondCheck = await request(handler, 'GET', `/api/wallet/chapa/deposits/${first.body.intent.txRef}`);
  assert.equal(secondCheck.body.wallet.balance, 1025);
  assert.equal(store.ledger('demo-user').filter((entry) => entry.type === 'deposit').length, 1);
  assert.equal(calls.verifyDeposit, 1, 'final state is immutable and need not be re-verified');
});

test('deposit pending, failure, amount/currency mismatch, and forged callback never credit funds', async () => {
  let verification = { status: 'pending', amount: 10, currency: 'ETB' };
  const { handler, store } = setup({ deposit: () => verification });
  const created = await createDeposit(handler, 10, 'deposit-state-0001');
  const txRef = created.body.intent.txRef;
  assert.equal((await request(handler, 'GET', `/api/wallet/chapa/deposits/${txRef}`)).body.intent.status, 'pending');
  assert.equal(store.wallet('demo-user').balanceMinor, 100000);
  verification = { status: 'success', amount: 11, currency: 'ETB', mode: 'test' };
  const amountMismatch = await request(handler, 'GET', `/api/wallet/chapa/deposits/${txRef}`);
  assert.equal(amountMismatch.statusCode, 409);
  assert.equal(amountMismatch.body.reconciliationRequired, true);
  assert.equal(store.reconciliationItems().some((item) => item.kind === 'amount_mismatch'), true);
  verification = { status: 'success', amount: 10, currency: 'USD', mode: 'test' };
  const currencyMismatch = await request(handler, 'GET', `/api/payments/chapa/callback?trx_ref=${txRef}&status=success`);
  assert.equal(currencyMismatch.statusCode, 409);
  assert.equal(currencyMismatch.body.reconciliationRequired, true);
  assert.equal(store.reconciliationItems().some((item) => item.kind === 'currency_mismatch'), true);
  assert.equal(store.wallet('demo-user').balanceMinor, 100000);
  verification = { status: 'failed', amount: 10, currency: 'ETB', mode: 'test' };
  assert.equal((await request(handler, 'GET', `/api/payments/chapa/callback?trx_ref=${txRef}&status=success`)).body.status, 'failed');
  assert.equal(store.wallet('demo-user').balanceMinor, 100000);
  assert.equal(store.ledger('demo-user').length, 0);
});

test('Chapa GET callback accepts the documented JSON reference body and still verifies server-side', async () => {
  const { handler, store } = setup({ deposit: () => ({ status: 'success', amount: 15, currency: 'ETB', mode: 'test' }) });
  const created = await createDeposit(handler, 15, 'deposit-callback-01');
  const callback = await request(handler, 'GET', '/api/payments/chapa/callback', { trx_ref: created.body.intent.txRef, status: 'failed' });
  assert.equal(callback.body.status, 'success', 'callback status supplied by the client/provider is not trusted');
  assert.equal(store.wallet('demo-user').balanceMinor, 101500);
});

test('signed payment webhooks re-verify test mode and amount, and duplicate delivery is idempotent', async () => {
  const previousSecret = process.env.CHAPA_WEBHOOK_SECRET;
  process.env.CHAPA_WEBHOOK_SECRET = 'test-webhook-secret';
  try {
    const { handler, store, calls } = setup({ deposit: () => ({ status: 'success', amount: 12, currency: 'ETB', mode: 'test', providerReference: 'verified' }) });
    const created = await createDeposit(handler, 12, 'deposit-hook-0001');
    const event = { webhook_type: 'payment', event: 'payment.success', status: 'success', merchant_reference: created.body.intent.txRef, chapa_reference: 'provider-deposit', amount: '12.00', currency: 'ETB', mode: 'test' };
    const signature = createHmac('sha256', process.env.CHAPA_WEBHOOK_SECRET).update(JSON.stringify(event)).digest('hex');
    const webhook = () => request(handler, 'POST', '/api/payments/chapa/webhook', event, { 'content-type': 'application/json', 'x-chapa-signature': signature });
    assert.equal((await request(handler, 'POST', '/api/payments/chapa/webhook', JSON.stringify(event, null, 2), { 'content-type': 'application/json', 'x-chapa-signature': signature })).statusCode, 401, 'signature must cover exact raw bytes');
    assert.equal((await webhook()).body.status, 'success');
    assert.equal((await webhook()).body.duplicate, true);
    assert.equal(calls.verifyDeposit, 1, 'an identical redelivery is recognised by the webhook inbox and does not call the provider again');
    assert.equal(store.state.paymentVerifications.length, 1);
    assert.equal(store.state.paymentVerifications[0].snapshot.source, 'fixture');
    assert.equal(store.wallet('demo-user').balanceMinor, 101200);
    assert.equal(store.ledger('demo-user').filter((entry) => entry.type === 'deposit').length, 1);
    assert.equal(store.state.webhookEvents.length, 1);
    assert.equal(store.state.webhookEvents[0].transactionId, store.state.chapaPaymentIntents[0].transactionId || store.state.chapaPaymentIntents[0].id);
    assert.equal(store.state.webhookEvents[0].result, 'processed_success');
    assert.equal((await request(handler, 'POST', '/api/payments/chapa/webhook', event, { 'content-type': 'application/json', 'x-chapa-signature': 'bad' })).statusCode, 401);
  } finally {
    if (previousSecret === undefined) delete process.env.CHAPA_WEBHOOK_SECRET;
    else process.env.CHAPA_WEBHOOK_SECRET = previousSecret;
  }
});

test('signed Chapa payout webhook reconciles the held wallet debit only after transfer verification', async () => {
  const previousSecret = process.env.CHAPA_WEBHOOK_SECRET;
  process.env.CHAPA_WEBHOOK_SECRET = 'test-webhook-secret';
  try {
    const { handler, store } = setup({ verifyTransfer: () => ({ status: 'success', amount: 35, currency: 'ETB', providerReference: 'verified-payout' }) });
    const withdrawal = await request(handler, 'POST', '/api/wallet/chapa/withdrawals', { amount: 35, bankSlug: 'cbe', accountName: 'Sandbox User', accountNumber: '12345678' }, key('withdraw-webhook-01'));
    const event = { webhook_type: 'payout', event: 'payout.success', status: 'success', merchant_reference: withdrawal.body.intent.txRef, chapa_reference: 'provider-transfer', amount: '35.00', currency: 'ETB', mode: 'test' };
    const signature = createHmac('sha256', process.env.CHAPA_WEBHOOK_SECRET).update(JSON.stringify(event)).digest('hex');
    const result = await request(handler, 'POST', '/api/payments/chapa/webhook', event, { 'content-type': 'application/json', 'x-chapa-signature': signature });
    assert.equal(result.body.status, 'success');
    assert.equal(store.wallet('demo-user').balanceMinor, 96500);
    assert.equal(store.ledger('demo-user').filter((entry) => entry.type === 'withdrawal_pending').length, 1);
    assert.equal(store.ledger('demo-user').filter((entry) => entry.type === 'withdrawal').length, 0);
  } finally {
    if (previousSecret === undefined) delete process.env.CHAPA_WEBHOOK_SECRET;
    else process.env.CHAPA_WEBHOOK_SECRET = previousSecret;
  }
});

test('refund and reversal webhooks are not silently treated as successful deposits', async () => {
  const previousSecret = process.env.CHAPA_WEBHOOK_SECRET;
  process.env.CHAPA_WEBHOOK_SECRET = 'test-webhook-secret';
  try {
    const { handler, store, calls } = setup({ deposit: () => ({ status: 'success', amount: 20, currency: 'ETB', mode: 'test' }) });
    const created = await createDeposit(handler, 20, 'deposit-refund-01');
    const event = { webhook_type: 'refund', event: 'payment.fully_refunded', status: 'fully_refunded', merchant_reference: created.body.intent.txRef, amount: '20.00', currency: 'ETB', mode: 'test' };
    const signature = createHmac('sha256', process.env.CHAPA_WEBHOOK_SECRET).update(JSON.stringify(event)).digest('hex');
    const response = await request(handler, 'POST', '/api/payments/chapa/webhook', event, { 'content-type': 'application/json', 'x-chapa-signature': signature });
    assert.equal(response.body.reconciliationRequired, true);
    assert.equal(calls.verifyDeposit, 0);
    assert.equal(store.wallet('demo-user').balanceMinor, 100000);
  } finally {
    if (previousSecret === undefined) delete process.env.CHAPA_WEBHOOK_SECRET;
    else process.env.CHAPA_WEBHOOK_SECRET = previousSecret;
  }
});

test('withdrawal reserves funds before payout, finalizes once, and refunds a verified failure', async () => {
  const { handler, store, calls } = setup();
  const body = { amount: 80, bankSlug: 'cbe', accountName: 'Sandbox User', accountNumber: '12345678' };
  const started = await request(handler, 'POST', '/api/wallet/chapa/withdrawals', body, key('withdraw-idem-001'));
  const txRef = started.body.intent.txRef;
  assert.equal(started.body.intent.status, 'pending');
  assert.equal(store.wallet('demo-user').balanceMinor, 92000);
  assert.equal(store.ledger('demo-user')[0].type, 'withdrawal_pending');
  assert.equal((await request(handler, 'POST', '/api/wallet/chapa/withdrawals', body, key('withdraw-idem-001'))).statusCode, 200);
  assert.equal(calls.initiateTransfer, 1);

  const { handler: successHandler, store: successStore } = setup({
    transfer: () => ({ status: 'success', providerReference: 'provider-transfer' }),
    verifyTransfer: () => ({ status: 'success', amount: 40, currency: 'ETB', providerReference: 'provider-transfer' }),
  });
  const paid = await request(successHandler, 'POST', '/api/wallet/chapa/withdrawals', { ...body, amount: 40 }, key('withdraw-success-01'));
  assert.equal(paid.body.intent.status, 'success');
  assert.equal(paid.body.wallet.balance, 960);
  assert.equal(successStore.ledger('demo-user').filter((entry) => entry.type === 'withdrawal').length, 0, 'reservation ledger is the debit; success must not debit twice');

  const { handler: failedHandler, store: failedStore } = setup({ transfer: () => ({ status: 'failed' }) });
  const failed = await request(failedHandler, 'POST', '/api/wallet/chapa/withdrawals', { ...body, amount: 40 }, key('withdraw-failed-01'));
  assert.equal(failed.body.intent.status, 'failed');
  assert.equal(failedStore.wallet('demo-user').balanceMinor, 100000);
  assert.deepEqual(failedStore.ledger('demo-user').map((entry) => entry.type), ['withdrawal_refund', 'withdrawal_pending']);
});

test('withdrawal rejects invalid recipient details and insufficient balance without calling provider', async () => {
  const { handler, calls } = setup();
  const base = { bankSlug: 'cbe', accountName: 'Sandbox User', accountNumber: '12345678' };
  assert.equal((await request(handler, 'POST', '/api/wallet/chapa/withdrawals', { ...base, amount: 1001 }, key('withdraw-over-001'))).statusCode, 409);
  assert.equal((await request(handler, 'POST', '/api/wallet/chapa/withdrawals', { ...base, amount: 10, accountNumber: '12' }, key('withdraw-invalid-1'))).statusCode, 400);
  assert.equal((await request(handler, 'POST', '/api/wallet/chapa/withdrawals', { ...base, amount: 10, accountName: '' }, key('withdraw-invalid-2'))).statusCode, 400);
  assert.equal(calls.initiateTransfer, 0);
});

test('payout success with a mismatched verified amount stays reserved and is not finalized', async () => {
  const { handler, store } = setup({
    transfer: () => ({ status: 'success', providerReference: 'provider-transfer' }),
    verifyTransfer: () => ({ status: 'success', amount: 39, currency: 'ETB', providerReference: 'provider-transfer' }),
  });
  const result = await request(handler, 'POST', '/api/wallet/chapa/withdrawals', { amount: 40, bankSlug: 'cbe', accountName: 'Sandbox User', accountNumber: '12345678' }, key('withdraw-mismatch-01'));
  assert.equal(result.statusCode, 409);
  assert.equal(result.body.reconciliationRequired, true);
  assert.equal(store.wallet('demo-user').balanceMinor, 96000);
  assert.equal(store.state.chapaPaymentIntents[0].fundsReserved, true);
  assert.equal(store.reconciliationItems().some((item) => item.kind === 'amount_mismatch'), true);
});

test('ambiguous payout transport failure keeps funds reserved for status reconciliation', async () => {
  const { handler, store } = setup({ transfer: () => { throw Object.assign(new Error('timeout'), { statusCode: 502 }); } });
  const result = await request(handler, 'POST', '/api/wallet/chapa/withdrawals', { amount: 50, bankSlug: 'cbe', accountName: 'Sandbox User', accountNumber: '12345678' }, key('withdraw-timeout-1'));
  assert.equal(result.statusCode, 202);
  assert.equal(result.body.reconciliationRequired, true);
  assert.equal(store.wallet('demo-user').balanceMinor, 95000);
  assert.equal(store.state.chapaPaymentIntents[0].status, 'pending');
  assert.equal(store.state.chapaPaymentIntents[0].fundsReserved, true);
});

test('pending withdrawal verification finalizes success once or releases the reserve on failure', async () => {
  let finalStatus = 'success';
  const setupWithStatus = setup({
    transfer: () => ({ status: 'pending', providerReference: 'provider-transfer' }),
    verifyTransfer: () => ({ status: finalStatus, amount: 70, currency: 'ETB', providerReference: 'provider-transfer' }),
  });
  const body = { amount: 70, bankSlug: 'cbe', accountName: 'Sandbox User', accountNumber: '12345678' };
  const created = await request(setupWithStatus.handler, 'POST', '/api/wallet/chapa/withdrawals', body, key('withdraw-reconcile-01'));
  const txRef = created.body.intent.txRef;
  const paid = await request(setupWithStatus.handler, 'GET', `/api/wallet/chapa/withdrawals/${txRef}`);
  assert.equal(paid.body.intent.status, 'success');
  assert.equal(paid.body.wallet.balance, 930);
  assert.equal(setupWithStatus.store.ledger('demo-user').filter((entry) => entry.type === 'withdrawal_pending').length, 1);

  finalStatus = 'failed';
  const failedSetup = setup({
    transfer: () => ({ status: 'pending' }),
    verifyTransfer: () => ({ status: 'failed' }),
  });
  const failedCreated = await request(failedSetup.handler, 'POST', '/api/wallet/chapa/withdrawals', body, key('withdraw-reconcile-02'));
  const failedStatus = await request(failedSetup.handler, 'GET', `/api/wallet/chapa/withdrawals/${failedCreated.body.intent.txRef}`);
  assert.equal(failedStatus.body.intent.status, 'failed');
  assert.equal(failedSetup.store.wallet('demo-user').balanceMinor, 100000);
  assert.deepEqual(failedSetup.store.ledger('demo-user').map((entry) => entry.type), ['withdrawal_refund', 'withdrawal_pending']);
});

test('simultaneous withdrawals cannot reserve more than the wallet balance', async () => {
  const { handler, store, calls } = setup({
    transfer: async ({ reference }) => ({ status: 'pending', providerReference: reference }),
  });
  const withdrawal = (id) => request(handler, 'POST', '/api/wallet/chapa/withdrawals', {
    amount: 600, bankSlug: 'cbe', accountName: 'Sandbox User', accountNumber: '12345678',
  }, key(`withdraw-race-${id}`));
  const results = await Promise.all([withdrawal('0001'), withdrawal('0002')]);
  assert.deepEqual(results.map((result) => result.statusCode).sort(), [201, 409]);
  assert.equal(calls.initiateTransfer, 1);
  assert.equal(store.wallet('demo-user').balanceMinor, 40000);
  assert.equal(store.state.chapaPaymentIntents.filter((intent) => intent.fundsReserved).length, 1);
});

test('account ownership and backend mode guard are enforced', async () => {
  const { handler } = setup();
  assert.equal((await request(handler, 'GET', '/api/wallet/chapa/deposits/not-owned')).statusCode, 404);
  const disabled = createRovvaRequestHandler({ store: createDevelopmentStore({ persist: false }), authenticate: async () => ({ id: 'demo-user' }), chapa: { isConfigured: () => false } });
  assert.equal((await request(disabled, 'GET', '/api/wallet/chapa/banks')).statusCode, 503);
});

test('missing verified amount cannot be replaced by a signed webhook amount', async () => {
  const previous = process.env.CHAPA_WEBHOOK_SECRET;
  process.env.CHAPA_WEBHOOK_SECRET = 'fixture-secret';
  try {
    const { handler, store } = setup({ deposit: () => ({ status: 'success', currency: 'ETB', mode: 'test' }) });
    const created = await createDeposit(handler, 10, 'missing-amount-hook');
    const event = { webhook_type: 'payment', merchant_reference: created.body.intent.txRef, amount: '10.00', currency: 'ETB', mode: 'test' };
    const signature = createHmac('sha256', process.env.CHAPA_WEBHOOK_SECRET).update(JSON.stringify(event)).digest('hex');
    assert.equal((await request(handler, 'POST', '/api/payments/chapa/webhook', event, { 'x-chapa-signature': signature })).statusCode, 409);
    assert.equal(store.wallet('demo-user').balanceMinor, 100000);
    assert.equal(store.state.paymentVerifications[0].snapshot.amountMinor, null);
    assert.equal(store.reconciliationItems()[0].kind, 'amount_mismatch');
  } finally { if (previous === undefined) delete process.env.CHAPA_WEBHOOK_SECRET; else process.env.CHAPA_WEBHOOK_SECRET = previous; }
});

test('evidence persistence failure prevents deposit credit and preserves a withdrawal hold', async () => {
  const deposit = setup({ deposit: () => ({ status: 'success', amount: 10, currency: 'ETB', mode: 'test' }) });
  const created = await createDeposit(deposit.handler, 10, 'evidence-failure-deposit');
  deposit.store.recordPaymentVerification = () => { throw Object.assign(new Error('evidence unavailable'), { statusCode: 503 }); };
  assert.equal((await request(deposit.handler, 'GET', `/api/wallet/chapa/deposits/${created.body.intent.txRef}`)).statusCode, 503);
  assert.equal(deposit.store.wallet('demo-user').balanceMinor, 100000);
  const payout = setup({ transfer: () => ({ status: 'success' }), verifyTransfer: () => ({ status: 'success', amount: 5, currency: 'ETB' }) });
  payout.store.recordPaymentVerification = deposit.store.recordPaymentVerification;
  const result = await request(payout.handler, 'POST', '/api/wallet/chapa/withdrawals', { amount: 5, bankSlug: 'cbe', accountName: 'Fixture User', accountNumber: '12345678' }, key('evidence-failure-payout'));
  assert.equal(result.statusCode, 202);
  assert.equal(payout.store.wallet('demo-user').heldMinor, 500);
  assert.equal(payout.calls.initiateTransfer, 1);
  assert.equal(payout.calls.verifyTransfer, 0);
});
