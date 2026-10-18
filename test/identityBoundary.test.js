// Phase 1 identity boundary (RovvaBetApp/docs/REAL_MONEY_WALLET_CHAPA_READINESS_PLAN.md, "Phase 1 implementation brief").
// These tests describe the target behaviour. Several fail until the principal/route-policy change lands.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';

const DEV_A = 'dev:11111111-1111-4111-8111-111111111111';
const DEV_B = 'dev:22222222-2222-4222-8222-222222222222';

async function call(handler, method, url, { headers = {}, body } = {}) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  Object.assign(req, { method, url, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } });
  let status, payload = '';
  await handler(req, { writeHead(code) { status = code; }, setHeader() {}, end(value = '') { payload = String(value); } });
  return { status, body: payload ? JSON.parse(payload) : {} };
}

// A store that records which user every account call was made for and refuses to run without one.
function recordingStore() {
  const seen = [];
  const record = (name) => async (userId, ...rest) => {
    if (!userId) throw new Error(`${name} called without userId`);
    seen.push({ name, userId });
    return name === 'ledger' || name === 'bets' || name === 'listSquads' ? [] : { id: `w-${userId}`, userId, balanceMinor: 0, balance: 0, currency: 'ETB' };
  };
  return {
    seen,
    async upsertUser() {},
    bets: record('bets'),
    ledger: record('ledger'),
    serializeWallet: record('serializeWallet'),
    listSquads: record('listSquads'),
  };
}

async function withEnv(vars, fn) {
  const previous = {};
  for (const key of Object.keys(vars)) { previous[key] = process.env[key]; if (vars[key] === undefined) delete process.env[key]; else process.env[key] = vars[key]; }
  try { await fn(); } finally { for (const key of Object.keys(vars)) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; } }
}

const ACCOUNT_ROUTES = [
  ['GET', '/api/wallet'],
  ['GET', '/api/wallet/ledger'],
  ['GET', '/api/bets'],
  ['POST', '/api/bets', { eventId: 'e', quoteId: 'q', stake: 10 }],
  ['POST', '/api/quotes', { eventId: 'e', outcome: 'home' }],
  ['POST', '/api/wallet/chapa/deposits', { amount: 100, phoneNumber: '0911000000' }],
  ['POST', '/api/wallet/chapa/withdrawals', { amount: 100 }],
  ['GET', '/api/squads'],
  ['POST', '/api/squads', { name: 'x' }],
  ['GET', '/api/auth/me'],
];

test('every account route fails closed with 401 when no identity is presented', async () => {
  await withEnv({ ROVVA_DEV_AUTH: undefined, ROVVA_AUTH_MODE: undefined, NODE_ENV: 'test' }, async () => {
    const store = recordingStore();
    const handler = createRovvaRequestHandler({ store, authenticate: async () => null, allowAnonymousAccount: false });
    for (const [method, path, body] of ACCOUNT_ROUTES) {
      const response = await call(handler, method, path, { body });
      assert.equal(response.status, 401, `${method} ${path} -> ${response.status}`);
    }
    assert.deepEqual(store.seen, [], 'no store method may be reached anonymously');
  });
});

test('the legacy shared "demo-user" header is rejected even with development auth on', async () => {
  await withEnv({ ROVVA_DEV_AUTH: '1', NODE_ENV: 'test' }, async () => {
    const store = recordingStore();
    const handler = createRovvaRequestHandler({ store, authenticate: async () => null, allowAnonymousAccount: false });
    const response = await call(handler, 'GET', '/api/wallet', { headers: { 'x-rovva-dev-user': 'demo-user' } });
    assert.equal(response.status, 401);
    assert.deepEqual(store.seen, []);
  });
});

test('a dev:<uuid> identity is rejected unless development auth is explicitly enabled', async () => {
  const headers = { 'x-rovva-dev-user': DEV_A };
  for (const env of [{ ROVVA_DEV_AUTH: undefined, NODE_ENV: 'test' }, { ROVVA_DEV_AUTH: '0', NODE_ENV: 'test' }, { ROVVA_DEV_AUTH: '1', NODE_ENV: 'production' }]) {
    await withEnv(env, async () => {
      const store = recordingStore();
      const handler = createRovvaRequestHandler({ store, authenticate: async () => null, allowAnonymousAccount: false });
      const response = await call(handler, 'GET', '/api/wallet', { headers });
      assert.equal(response.status, 401, JSON.stringify(env));
      assert.deepEqual(store.seen, []);
    });
  }
});

test('dev identities must be well-formed, local-origin, and in the dev: namespace', async () => {
  await withEnv({ ROVVA_DEV_AUTH: '1', NODE_ENV: 'test' }, async () => {
    const store = recordingStore();
    const handler = createRovvaRequestHandler({ store, authenticate: async () => null, allowAnonymousAccount: false });
    const forged = [
      { 'x-rovva-dev-user': 'dev:not-a-uuid' },
      { 'x-rovva-dev-user': 'sim:run-1:actor-1' },
      { 'x-rovva-dev-user': 'some-real-user-id' },
      { 'x-rovva-dev-user': `${DEV_A}; DROP TABLE users` },
      { 'x-rovva-dev-user': DEV_A, origin: 'https://evil.example' },
    ];
    for (const headers of forged) {
      const response = await call(handler, 'GET', '/api/wallet', { headers });
      assert.equal(response.status, 401, JSON.stringify(headers));
    }
    assert.deepEqual(store.seen, []);
  });
});

test('two development sessions are separate principals and each only reaches its own data', async () => {
  await withEnv({ ROVVA_DEV_AUTH: '1', NODE_ENV: 'test' }, async () => {
    const store = recordingStore();
    const handler = createRovvaRequestHandler({ store, authenticate: async () => null, allowAnonymousAccount: false });
    const a = await call(handler, 'GET', '/api/wallet', { headers: { 'x-rovva-dev-user': DEV_A, origin: 'http://127.0.0.1:5173' } });
    const b = await call(handler, 'GET', '/api/wallet', { headers: { 'x-rovva-dev-user': DEV_B, origin: 'http://localhost:5173' } });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(a.body.wallet.userId, DEV_A);
    assert.equal(b.body.wallet.userId, DEV_B);
    assert.deepEqual(store.seen.map((call) => call.userId), [DEV_A, DEV_B]);
  });
});

test('a verified user is scoped to their own id and ignores a dev header', async () => {
  await withEnv({ ROVVA_DEV_AUTH: '1', NODE_ENV: 'test' }, async () => {
    const store = recordingStore();
    const handler = createRovvaRequestHandler({ store, authenticate: async () => ({ id: 'user-17' }), allowAnonymousAccount: false });
    const response = await call(handler, 'GET', '/api/wallet', { headers: { authorization: 'Bearer t', 'x-rovva-dev-user': DEV_A } });
    assert.equal(response.status, 200);
    assert.equal(response.body.wallet.userId, 'user-17');
  });
});

test('public routes stay readable without any identity', async () => {
  await withEnv({ ROVVA_DEV_AUTH: undefined, NODE_ENV: 'test' }, async () => {
    const handler = createRovvaRequestHandler({ store: recordingStore(), authenticate: async () => null, allowAnonymousAccount: false });
    const response = await call(handler, 'GET', '/health');
    assert.equal(response.status, 200);
  });
});

test('the JSON development store refuses account reads without a userId (no implicit demo-user)', () => {
  const store = createDevelopmentStore({ persist: false });
  for (const method of ['user', 'wallet', 'serializeWallet', 'bets', 'ledger', 'listSquads']) {
    assert.throws(() => store[method](), undefined, `${method}() must throw without a userId`);
    assert.throws(() => store[method](''), undefined, `${method}('') must throw`);
  }
  assert.throws(() => store.bet('any-bet'), undefined, 'bet(id) must throw without a userId');
});

test('the development store keeps two users wallets and bets apart', async () => {
  const store = createDevelopmentStore({ persist: false });
  assert.equal(store.wallet('test:user-a'), null, 'unknown users have no wallet; nothing is shared with a seeded demo wallet');
  assert.equal(store.wallet('test:user-b'), null);
  assert.deepEqual(store.bets('test:user-a'), []);
});
