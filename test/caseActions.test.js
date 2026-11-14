import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { normalizeCaseAction } from '../server/reconciliationCaseActions.js';
import { createDevelopmentStore } from '../server/store.js';
import { createRovvaRequestHandler } from '../server/index.js';

test('case notes validate bounds, credentials and canonical retry fingerprints', () => {
  const input = { actorId: 'staff', caseId: 'case', kind: 'note', body: '  findings  ', idempotencyKey: 'case-key-123' };
  assert.equal(normalizeCaseAction(input, 'support').body, 'findings');
  assert.equal(normalizeCaseAction(input, 'support').fingerprint, normalizeCaseAction({ ...input, body: 'findings' }, 'support').fingerprint);
  for (const body of ['', 'x'.repeat(2001), 'bad\u0000note', 'Bearer pretend-token']) assert.throws(() => normalizeCaseAction({ ...input, body }, 'support'));
  assert.throws(() => normalizeCaseAction(input, 'auditor'), error => error.statusCode === 403);
});

test('case HTTP actions enforce staff role and ignore claimed actor IDs', async () => {
  const saved = process.env.ROVVA_PAYMENT_STAFF_ROLES;
  const savedOperators = process.env.ROVVA_OPERATOR_IDS;
  process.env.ROVVA_PAYMENT_STAFF_ROLES = '{"support":"support","finance":"finance","auditor":"auditor"}';
  try {
    const store = createDevelopmentStore({ persist: false }); let seen;
    store.applyReconciliationCaseAction = async (input, role) => { seen = { input, role }; return { duplicate: false }; };
    async function call(user, action) {
      const handler = createRovvaRequestHandler({ store, authenticate: async () => user ? { id: user } : null });
      const req = Readable.from([JSON.stringify({ body: 'note', actorId: 'finance' })]);
      Object.assign(req, { method: 'POST', url: `/api/operator/reconciliation/case/${action}`, headers: { 'content-type': 'application/json', 'idempotency-key': 'case-key-123' } });
      let status;
      await handler(req, { writeHead(code) { status = code; }, end() {} }); return status;
    }
    assert.equal(await call(null, 'notes'), 401);
    assert.equal(await call('customer', 'notes'), 403);
    assert.equal(await call('auditor', 'notes'), 403);
    assert.equal(await call('support', 'assignment'), 403);
    assert.equal(seen, undefined);
    assert.equal(await call('support', 'notes'), 201);
    assert.equal(seen.input.actorId, 'support'); assert.equal(seen.role, 'support');
    process.env.ROVVA_OPERATOR_IDS = 'auditor';
    assert.equal(await call('auditor', 'resolve'), 403, 'an auditor cannot use the legacy operator route to resolve a case');
  } finally {
    if (saved === undefined) delete process.env.ROVVA_PAYMENT_STAFF_ROLES; else process.env.ROVVA_PAYMENT_STAFF_ROLES = saved;
    if (savedOperators === undefined) delete process.env.ROVVA_OPERATOR_IDS; else process.env.ROVVA_OPERATOR_IDS = savedOperators;
  }
});
