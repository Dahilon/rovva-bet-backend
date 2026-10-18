import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';

async function request(handler, url) {
  const req = Readable.from([]);
  Object.assign(req, { method: 'GET', url, headers: {} });
  let status, payload = '';
  await handler(req, { writeHead(code) { status = code; }, end(value = '') { payload = String(value); } });
  return { status, body: JSON.parse(payload || '{}') };
}

test('anonymous visitors cannot read the shared demo wallet, ledger, or bet history', async () => {
  const store = {
    async bets() { throw new Error('anonymous request reached private bets'); },
    async serializeWallet() { throw new Error('anonymous request reached private wallet'); },
    async ledger() { throw new Error('anonymous request reached private ledger'); },
  };
  const handler = createRovvaRequestHandler({ store, authenticate: async () => null });
  for (const path of ['/api/bets', '/api/wallet', '/api/wallet/ledger']) {
    const response = await request(handler, path);
    assert.equal(response.status, 401, path);
    assert.equal(response.body.error, 'Authentication required.');
  }
});

test('authenticated account requests are scoped to the authenticated user', async () => {
  const store = {
    async upsertUser() {},
    async bets(userId) { return [{ id: `bet-for-${userId}`, stakeMinor: 1000, potentialReturnMinor: 2000 }]; },
  };
  const handler = createRovvaRequestHandler({ store, authenticate: async () => ({ id: 'user-17' }) });
  const response = await request(handler, '/api/bets');
  assert.equal(response.status, 200);
  assert.equal(response.body.bets[0].id, 'bet-for-user-17');
});

test('the local skip-login identity works only when development auth is explicitly enabled', async () => {
  const previous = process.env.ROVVA_DEV_AUTH;
  process.env.ROVVA_DEV_AUTH = '1';
  try {
    const store = { async upsertUser() {}, async bets(userId) { return [{ id: `bet-for-${userId}`, stakeMinor: 1000, potentialReturnMinor: 2000 }]; } };
    const handler = createRovvaRequestHandler({ store, authenticate: async () => null });
    const response = await (async () => {
      const req = Readable.from([]);
      Object.assign(req, { method: 'GET', url: '/api/bets', headers: { 'x-rovva-dev-user': 'dev:11111111-1111-4111-8111-111111111111', origin: 'http://localhost:5173' } });
      let status, payload = '';
      await handler(req, { writeHead(code) { status = code; }, end(value = '') { payload = String(value); } });
      return { status, body: JSON.parse(payload || '{}') };
    })();
    assert.equal(response.status, 200);
    assert.equal(response.body.bets[0].id, 'bet-for-dev:11111111-1111-4111-8111-111111111111');
  } finally {
    if (previous === undefined) delete process.env.ROVVA_DEV_AUTH;
    else process.env.ROVVA_DEV_AUTH = previous;
  }
});
