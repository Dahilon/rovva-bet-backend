import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { paymentVerificationEvidence } from '../server/paymentVerification.js';

const url = process.env.ROVVA_PAYMENT_DATABASE_URL;
async function request(handler, method, path, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  Object.assign(req, { method, url: path, headers });
  let status; let raw;
  await handler(req, { writeHead(code) { status = code; }, end(value) { raw = value; } });
  return { status, body: JSON.parse(raw || '{}') };
}

test('PostgreSQL payment evidence: duplicate webhook, mismatches, isolation and reopened-store recovery', { skip: !url }, async () => {
  assert.match(decodeURIComponent(new URL(url).pathname), /_test$/);
  const pool = new pg.Pool({ connectionString: url });
  let store;
  const previousSecret = process.env.CHAPA_WEBHOOK_SECRET;
  process.env.CHAPA_WEBHOOK_SECRET = 'payment-evidence-fixture-secret';
  try {
    assert.match((await pool.query('SELECT current_database() AS name')).rows[0].name, /_test$/);
    await migratePostgres({ connectionString: url });
    store = createPostgresStore({ connectionString: url });
    const owner = `evidence-${randomUUID()}`; const other = `evidence-${randomUUID()}`;
    let depositResult = { status: 'pending', amount: 10, currency: 'ETB', mode: 'test' };
    let payoutResult = { status: 'pending', amount: 5, currency: 'ETB' };
    let verifies = 0; let payouts = 0;
    const chapa = {
      isConfigured: () => true,
      listBanks: async () => [{ id: 'cbe', name: 'CBE' }],
      initializeDeposit: async ({ txRef }) => ({ checkoutUrl: `https://checkout.chapa.co/test/${txRef}`, providerReference: txRef }),
      verifyDeposit: async () => { verifies++; return depositResult; },
      initiateTransfer: async ({ reference }) => { payouts++; return { status: 'pending', providerReference: reference }; },
      verifyTransfer: async () => payoutResult,
    };
    const handler = (userId = owner) => createRovvaRequestHandler({ store, chapa, authenticate: async () => ({ id: userId }) });
    const headers = () => ({ 'content-type': 'application/json', 'idempotency-key': randomUUID() });
    const deposit = async () => {
      const result = await request(handler(), 'POST', '/api/wallet/chapa/deposits', { amount: 10, phoneNumber: '0900000000' }, headers());
      assert.equal(result.status, 201, JSON.stringify(result.body)); return result.body.intent;
    };
    const withdrawal = async () => {
      const result = await request(handler(), 'POST', '/api/wallet/chapa/withdrawals', { amount: 5, bankSlug: 'cbe', accountName: 'Fixture User', accountNumber: '12345678' }, headers());
      assert.equal(result.status, 201, JSON.stringify(result.body)); return result.body.intent;
    };
    const first = await deposit();
    const pendingWithdrawal = await withdrawal();
    await store.close();
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createPostgresStore } from './server/postgresStore.js';
      const store = createPostgresStore({ connectionString: process.env.ROVVA_PAYMENT_DATABASE_URL });
      try {
        const [owner, depositRef, withdrawalRef] = JSON.parse(process.env.ROVVA_PAYMENT_RECOVERY_FIXTURE);
        assert.equal((await store.chapaIntentByRef(depositRef, owner)).status, 'pending');
        assert.equal((await store.chapaIntentByRef(withdrawalRef, owner)).fundsReserved, true);
        assert.equal((await store.wallet(owner)).heldMinor, 500);
        assert.equal((await store.verifyLedger()).ok, true);
      } finally { await store.close(); }
    `], { cwd: new URL('..', import.meta.url), env: { ...process.env, ROVVA_PAYMENT_RECOVERY_FIXTURE: JSON.stringify([owner, first.txRef, pendingWithdrawal.txRef]) }, stdio: 'pipe' });
    store = createPostgresStore({ connectionString: url });
    assert.equal((await store.wallet(owner)).heldMinor, 500);
    depositResult = { ...depositResult, status: 'success' };
    const event = { webhook_type: 'payment', event: 'payment.success', merchant_reference: first.txRef, amount: '10.00', currency: 'ETB', mode: 'test' };
    const signature = createHmac('sha256', process.env.CHAPA_WEBHOOK_SECRET).update(JSON.stringify(event)).digest('hex');
    const hookHeaders = { 'x-chapa-signature': signature, 'content-type': 'application/json' };
    assert.equal((await request(handler(), 'POST', '/api/payments/chapa/webhook', event, hookHeaders)).status, 200);
    assert.equal((await request(handler(), 'POST', '/api/payments/chapa/webhook', event, hookHeaders)).body.duplicate, true);
    assert.equal(verifies, 1);
    const inbox = (await pool.query('SELECT w.transaction_id FROM webhook_inbox w JOIN chapa_payment_intents i ON i.transaction_id=w.transaction_id WHERE i.tx_ref=$1', [first.txRef])).rows;
    assert.equal(inbox.length, 1);
    payoutResult = { ...payoutResult, status: 'success' };
    assert.equal((await request(handler(), 'GET', `/api/wallet/chapa/withdrawals/${pendingWithdrawal.txRef}`)).body.intent.status, 'success');
    assert.equal(payouts, 1);
    assert.equal((await store.wallet(owner)).availableMinor, 100500);
    assert.equal((await store.wallet(owner)).heldMinor, 0);
    assert.equal((await request(handler(other), 'GET', `/api/wallet/chapa/deposits/${first.txRef}`)).status, 404);

    depositResult.status = 'pending'; payoutResult.status = 'pending';
    const mismatchDeposit = await deposit(); const mismatchWithdrawal = await withdrawal();
    depositResult = { ...depositResult, status: 'success', amount: 11 };
    assert.equal((await request(handler(), 'GET', `/api/wallet/chapa/deposits/${mismatchDeposit.txRef}`)).status, 409);
    payoutResult = { ...payoutResult, status: 'success', amount: 6 };
    assert.equal((await request(handler(), 'GET', `/api/wallet/chapa/withdrawals/${mismatchWithdrawal.txRef}`)).status, 409);
    assert.equal((await store.wallet(owner)).heldMinor, 500);
    const cases = (await store.reconciliationItems()).filter((item) => item.userId === owner);
    assert.equal(cases.length, 2); assert.ok(cases.every((item) => item.kind === 'amount_mismatch'));
    await store.close(); store = createPostgresStore({ connectionString: url });
    assert.equal((await store.wallet(owner)).heldMinor, 500);
    assert.equal((await store.reconciliationItems()).filter((item) => item.userId === owner).length, 2);
    assert.equal((await store.verifyLedger()).ok, true);
    const before = await store.wallet(owner);
    const view = await store.paymentInvestigation(mismatchWithdrawal.txRef, { actorId: owner, role: 'support' });
    assert.equal(view.payment.financialState, 'reconciliation_required');
    assert.equal(view.payment.fundsReserved, true);
    assert.notEqual(view.payment.accountReference, owner);
    assert.equal(view.movements.reduce((sum, row) => sum + row.amountMinor, 0), 0);
    assert.equal(view.reviews.length, 1);
    assert.ok(view.timeline.some(row => row.kind === 'review'));
    assert.ok(view.warnings.length);
    const successful = await store.paymentInvestigation(first.txRef, { actorId: owner, role: 'finance' });
    assert.equal(successful.payment.accountReference, owner);
    assert.ok(successful.timeline.some(row => row.kind === 'webhook' && row.signatureValid));
    assert.equal(successful.timeline.filter(row => row.kind === 'ledger').length, 2);
    const observation = successful.timeline.find(row => row.kind === 'verification');
    assert.equal(observation.source, 'fixture');
    assert.equal(observation.amountMinor, 1000);
    assert.equal(observation.status, 'success');
    assert.ok(successful.timeline.some(row => row.kind === 'state' && row.evidenceDigest === observation.evidenceDigest), 'committed state transition links to the retained verification');
    const snapshotRows = (await pool.query('SELECT v.id,v.snapshot FROM payment_verifications v JOIN chapa_payment_intents i ON i.id=v.intent_id WHERE i.tx_ref=$1', [first.txRef])).rows;
    assert.equal(snapshotRows.length, 1, 'duplicate webhook retains one observation');
    assert.equal(snapshotRows[0].snapshot.schemaVersion, 1);
    await assert.rejects(() => pool.query('UPDATE payment_verifications SET snapshot=snapshot WHERE id=$1', [snapshotRows[0].id]), /append-only/);
    await assert.rejects(() => pool.query('DELETE FROM payment_verifications WHERE id=$1', [snapshotRows[0].id]), /append-only/);
    const intent = await store.chapaIntentByRef(first.txRef, owner);
    const evidence = paymentVerificationEvidence({ intent, channel: 'deposit_status', verified: { status: 'pending', phone: 'discard-me' } });
    const repeats = await Promise.all(Array.from({ length: 8 }, () => store.recordPaymentVerification({ txRef: first.txRef, userId: owner, evidence })));
    assert.equal(new Set(repeats.map(row => row.id)).size, 1, 'concurrent equal observations deduplicate');
    await assert.rejects(() => store.recordPaymentVerification({ txRef: first.txRef, userId: other, evidence }), error => error.statusCode === 404);
    await assert.rejects(() => store.completeChapaIntent({ txRef: pendingWithdrawal.txRef, userId: owner, status: 'success', verificationDigest: evidence.digest }), /does not belong/);
    const mismatchedEvidence = view.timeline.filter(row => row.kind === 'verification');
    assert.ok(mismatchedEvidence.some(row => row.amountMinor === 600 && row.issues.includes('amount_mismatch')));
    const audit = (await pool.query('SELECT metadata FROM audit_events WHERE id=$1', [view.accessId])).rows[0].metadata;
    assert.equal(audit.actorId, owner); assert.equal(audit.role, 'support');
    assert.equal(audit.outcome, 'found'); assert.equal(audit.reference, undefined);
    await assert.rejects(() => store.paymentInvestigation('unknown', { actorId: owner, role: 'auditor' }), error => error.statusCode === 404);
    const sharedReference = `ambiguous-${randomUUID()}`;
    await pool.query('UPDATE chapa_payment_intents SET provider_reference=$1 WHERE tx_ref IN ($2,$3)', [sharedReference, first.txRef, mismatchDeposit.txRef]);
    await assert.rejects(() => store.paymentInvestigation(sharedReference, { actorId: owner, role: 'auditor' }), error => error.statusCode === 409);
    const outcomes = (await pool.query("SELECT metadata->>'outcome' AS outcome FROM audit_events WHERE action='payment.investigation_viewed' AND metadata->>'actorId'=$1", [owner])).rows.map(row => row.outcome);
    assert.ok(outcomes.includes('not_found')); assert.ok(outcomes.includes('ambiguous'));
    await assert.rejects(() => store.paymentInvestigation('x'.repeat(181), { actorId: owner, role: 'finance' }), error => error.statusCode === 400);
    assert.deepEqual(await store.wallet(owner), before, 'investigation changes no financial balances');
  } finally {
    await store?.close(); await pool.end();
    if (previousSecret === undefined) delete process.env.CHAPA_WEBHOOK_SECRET;
    else process.env.CHAPA_WEBHOOK_SECRET = previousSecret;
  }
});
