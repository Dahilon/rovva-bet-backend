import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chapaTestModeEnabled,
  initializeChapaDeposit,
  verifyChapaDeposit,
  listChapaBanks,
  initiateChapaTestTransfer,
  verifyChapaTransfer,
} from '../server/chapa.js';

const originalEnv = {
  NODE_ENV: process.env.NODE_ENV,
  ROVVA_CHAPA_MODE: process.env.ROVVA_CHAPA_MODE,
  CHAPA_SECRET_KEY: process.env.CHAPA_SECRET_KEY,
};

function useTestConfig() {
  process.env.NODE_ENV = 'test';
  process.env.ROVVA_CHAPA_MODE = 'test';
  process.env.CHAPA_SECRET_KEY = 'CHAPA_TEST_PRIV_unit-test-key';
}

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return body; } };
}

test.after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('test mode rejects missing, live and production credentials', () => {
  useTestConfig();
  assert.equal(chapaTestModeEnabled(), true);
  process.env.CHAPA_SECRET_KEY = 'CHAPA_TEST_PRIV_unit-test-key';
  assert.equal(chapaTestModeEnabled(), true);
  process.env.CHAPA_SECRET_KEY = 'CHASECK_TEST-legacy-key';
  assert.equal(chapaTestModeEnabled(), false);
  process.env.CHAPA_SECRET_KEY = 'CHAPA_TEST_PRIV_unit-test-key';
  process.env.NODE_ENV = 'production';
  assert.equal(chapaTestModeEnabled(), false);
});

test('deposit initialization sends ETB test checkout fields and only accepts trusted checkout URLs', async () => {
  useTestConfig();
  let request;
  const fetchImpl = async (url, options) => {
    request = { url, options, body: JSON.parse(options.body) };
    return jsonResponse({ status: 'success', data: { checkout_url: 'https://checkout.chapa.global/payment/provider-ref' } });
  };
  const result = await initializeChapaDeposit({ amount: 12.5, email: 'test@example.com', firstName: 'Demo', phoneNumber: '0912345678', txRef: 'ref/with spaces', returnUrl: 'http://localhost:5173/wallet', callbackUrl: 'https://example.test/callback', fetchImpl });
  assert.equal(result.checkoutUrl, 'https://checkout.chapa.global/payment/provider-ref');
  assert.equal(result.providerReference, 'provider-ref');
  assert.equal(request.url, 'https://api.chapa.global/v2/payments/hosted');
  assert.equal(request.options.headers.Authorization, 'Bearer CHAPA_TEST_PRIV_unit-test-key');
  assert.equal(request.body.amount, 12.5);
  assert.equal(request.body.currency, 'ETB');
  assert.equal(request.body.merchant_reference, 'ref/with spaces');
  assert.equal(request.body.customer.last_name, 'Test User');
  assert.equal(request.body.customer.phone_number, '+251912345678');
  assert.equal(request.body.return_url, undefined, 'plain-HTTP localhost return URLs are not sent to Chapa');
  await assert.rejects(initializeChapaDeposit({ amount: 1, txRef: 'x', fetchImpl: async () => jsonResponse({ status: 'success', data: { checkout_url: 'https://evil.example/pay' } }) }), /trusted hosted checkout URL/);
});

test('deposit verification preserves failed/pending outcomes and ETB major-unit amounts', async () => {
  useTestConfig();
  const failed = await verifyChapaDeposit('deposit-failed', { fetchImpl: async (url) => { assert.equal(url, 'https://api.chapa.global/v2/payments/deposit-failed/verify'); return jsonResponse({ status: 'success', data: { status: 'failed', amount: 10, currency: 'ETB', merchant_reference: 'local-ref', chapa_reference: 'deposit-failed' } }); } });
  assert.deepEqual(failed, { status: 'failed', amount: 10, currency: 'ETB', mode: '', merchantReference: 'local-ref', providerReference: 'deposit-failed' });
  const pending = await verifyChapaDeposit('deposit-pending', { fetchImpl: async () => jsonResponse({ status: 'success', data: { status: 'pending', amount: '10', currency: 'ETB', chapa_reference: 'r' } }) });
  assert.equal(pending.status, 'pending');
  assert.equal(pending.amount, 10);
  assert.equal(pending.providerReference, 'r');
});

test('unknown v2 payment references remain errors rather than being treated as pending', async () => {
  useTestConfig();
  await assert.rejects(verifyChapaDeposit('bad-reference', { fetchImpl: async () => jsonResponse({ status: 'failed', message: 'Transaction not found' }, 404) }), (error) => error.statusCode === 400);
});

test('v2 payout uses bank slug and idempotency; creation remains pending until verified', async () => {
  useTestConfig();
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options, body: JSON.parse(options.body) });
    return jsonResponse({ status: 'success', data: { status: 'pending', chapa_reference: 'provider-ref-1' } });
  };
  const transfer = await initiateChapaTestTransfer({ amount: 3, bankSlug: 'cbe', bankName: 'Commercial Bank of Ethiopia', accountName: 'Sandbox User', accountNumber: '12345678', reference: 'ref-1', idempotencyKey: 'withdraw-test-1', fetchImpl });
  assert.equal(transfer.status, 'pending');
  assert.equal(transfer.providerReference, 'provider-ref-1');
  assert.equal(requests[0].url, 'https://api.chapa.global/v2/payouts');
  assert.equal(requests[0].options.headers['Idempotency-Key'], 'withdraw-test-1');
  assert.equal(requests[0].body.currency, 'ETB');
  assert.equal(requests[0].body.amount, 3);
  assert.deepEqual(requests[0].body.account, { account_name: 'Sandbox User', account_number: '12345678', bank_slug: 'cbe', bank_name: 'Commercial Bank of Ethiopia' });
  await assert.rejects(initiateChapaTestTransfer({ amount: 3, bankSlug: '', accountName: 'A', accountNumber: '1234', reference: 'r', fetchImpl }), /Choose a supported/);
  assert.equal(requests.length, 1, 'invalid simulated status must not call Chapa');
});

test('Chapa API failures and bank-list shape are handled without exposing request secrets in errors', async () => {
  useTestConfig();
  await assert.rejects(listChapaBanks({ fetchImpl: async () => jsonResponse({ message: 'invalid key details' }, 401) }), (error) => error.statusCode === 400 && /invalid key details/.test(error.message));
  const banks = await listChapaBanks({ fetchImpl: async (url) => { assert.equal(url, 'https://api.chapa.global/v2/payouts/banks?country=ET'); return jsonResponse({ data: { items: [{ bank_slug: 'cbe', bank_name: 'Commercial Bank', is_active: true }, { bank_slug: 'inactive', bank_name: 'Inactive', is_active: false }, { id: 9 }] } }); } });
  assert.deepEqual(banks, [{ id: 'cbe', name: 'Commercial Bank', type: undefined }]);
  const transfer = await verifyChapaTransfer('x/y', { fetchImpl: async (url) => { assert.equal(url, 'https://api.chapa.global/v2/payouts/x%2Fy/verify'); return jsonResponse({ status: 'success', data: { status: 'completed', amount: 10, currency: 'ETB', chapa_reference: 'provider-ref' } }); } });
  assert.equal(transfer.status, 'success');
  assert.equal(transfer.providerReference, 'provider-ref');
});

test('provider network failures become retry-safe upstream errors without exposing credentials', async () => {
  useTestConfig();
  await assert.rejects(listChapaBanks({ fetchImpl: async () => { throw new Error('socket timeout for CHASECK_TEST-unit-test-key'); } }), (error) => {
    assert.equal(error.statusCode, 502);
    assert.match(error.message, /could not be reached or timed out/);
    assert.doesNotMatch(error.message, /CHASECK_TEST/);
    return true;
  });
});

test('incomplete or reversed payout verification remains pending so funds stay held', async () => {
  useTestConfig();
  for (const status of ['incomplete', 'reversed']) {
    const result = await verifyChapaTransfer('fixture', { fetchImpl: async () => jsonResponse({ status: 'success', data: { status } }) });
    assert.equal(result.status, 'pending');
  }
});
