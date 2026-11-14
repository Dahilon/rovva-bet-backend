import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentVerificationEvidence } from '../server/paymentVerification.js';

const intent = { amountMinor: 1000, txRef: 'rovva-ref' };
const verified = { status: 'success', amount: 10, currency: 'ETB', mode: 'test', merchantReference: 'rovva-ref', providerReference: 'provider-ref' };
const capture = (response = verified, more = {}) => paymentVerificationEvidence({ intent, verified: response, channel: 'deposit_status', ...more });

test('verification evidence allowlists fields and keeps stable digests without retaining secrets or PII', () => {
  const plain = capture();
  const sensitive = capture({ ...verified, phone: 'private-phone', accountNumber: 'private-account', secret: 'private-key', raw: { email: 'private-email' } });
  assert.deepEqual(sensitive, plain);
  assert.ok(!JSON.stringify(sensitive).includes('private-'));
  assert.equal(plain.snapshot.amountMinor, 1000);
  assert.equal(plain.snapshot.source, 'fixture');
  assert.equal(capture(verified, { source: 'chapa_test_api' }).snapshot.source, 'chapa_test_api');
  assert.notEqual(capture({ ...verified, amount: 11 }).digest, plain.digest);
  assert.equal(capture({ ...verified, providerReference: 'CHAPA_TEST_PRIV_should-not-be-retained' }).snapshot.providerReference, null);
});
test('missing and invalid provider facts are explicit; fractional cents never become a matched amount', () => {
  for (const amount of [null, undefined, NaN, Infinity, -1, 10.001, '10', true]) {
    const observation = capture({ ...verified, amount });
    assert.equal(observation.snapshot.amountMinor, null);
    assert.ok(observation.snapshot.issues.includes('amount_missing_or_invalid'));
  }
  assert.deepEqual(capture({ ...verified, amount: 11, currency: 'USD', merchantReference: 'other', mode: 'live' }).snapshot.issues, ['amount_mismatch', 'currency_mismatch', 'reference_mismatch', 'mode_mismatch']);
  assert.equal(capture({}, { unavailable: true }).snapshot.status, 'unavailable');
  assert.equal(capture({ status: 'pending' }).snapshot.mode, 'unknown');
  assert.throws(() => capture(verified, { channel: 'untrusted' }), /Unknown/);
});
