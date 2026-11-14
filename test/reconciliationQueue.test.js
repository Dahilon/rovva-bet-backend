import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { queueFilters } from '../server/reconciliationQueue.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';

test('queue filters reject unknown, repeated, oversized and invalid values', () => {
  assert.equal(queueFilters(new URLSearchParams('assignee=me'), 'staff').assignee, 'staff');
  assert.equal(queueFilters(new URLSearchParams(), 'staff').limit, 25);
  for (const input of ['limit=101','limit=0','limit=1e2','limit=25&limit=25','sort=sql','status=','status=paid','provider=anything','minAgeHours=-1','assignee=stranger']) {
    assert.throws(() => queueFilters(new URLSearchParams(input), 'staff'), e => e.statusCode === 400, input);
  }
});

test('queue HTTP requires staff principal and marks responses private', async () => {
  const previous = process.env.ROVVA_PAYMENT_STAFF_ROLES;
  process.env.ROVVA_PAYMENT_STAFF_ROLES = '{"support":"support","finance":"finance","auditor":"auditor"}';
  try {
    const store = createDevelopmentStore({ persist: false }); let calls = 0;
    store.reconciliationQueue = async (params, access) => { calls++; return { items: [], role: access.role }; };
    for (const [id, expected] of [[null,401],['customer',403],['support',200],['finance',200],['auditor',200]]) {
      const handler = createRovvaRequestHandler({ store, authenticate: async () => id ? { id } : null });
      const req = Readable.from([]); Object.assign(req, { method: 'GET', url: '/api/operator/reconciliation/queue', headers: {} });
      let code; let headers;
      await handler(req, { writeHead(status, h) { code = status; headers = h; }, end() {} });
      assert.equal(code, expected);
      if (expected === 200) assert.equal(headers['Cache-Control'], 'no-store');
    }
    assert.equal(calls, 3);
  } finally { if (previous === undefined) delete process.env.ROVVA_PAYMENT_STAFF_ROLES; else process.env.ROVVA_PAYMENT_STAFF_ROLES = previous; }
});
