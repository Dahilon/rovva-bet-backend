import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';

const A = 'dev:11111111-1111-4111-8111-111111111111';
const B = 'dev:22222222-2222-4222-8222-222222222222';

async function call(handler, method, url, userId, body) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  Object.assign(req, { method, url, headers: { origin: 'http://127.0.0.1:5175', ...(userId ? { 'x-rovva-dev-user': userId } : {}) } });
  let status;
  let result = '';
  await handler(req, { writeHead(code) { status = code; }, setHeader() {}, end(value = '') { result = String(value); } });
  return { status, body: result ? JSON.parse(result) : {} };
}

test('authenticated profile edits survive provider metadata sync', async () => {
  const store = createDevelopmentStore({ persist: false });
  const handler = createRovvaRequestHandler({ store, authenticate: async () => ({ id: 'auth-profile-1', user_metadata: { name: 'Provider Name' }, email: 'player@example.test' }) });
  const first = await call(handler, 'GET', '/api/auth/me', null);
  assert.equal(first.body.user.name, 'Provider Name');
  assert.equal((await call(handler, 'PATCH', '/api/auth/profile', null, { name: 'Chosen Name' })).status, 200);
  const refreshed = await call(handler, 'GET', '/api/auth/me', null);
  assert.equal(refreshed.body.user.name, 'Chosen Name');
  assert.equal(refreshed.body.user.email, 'player@example.test');
});

test('display name edits persist for their account and do not affect another account', async () => {
  const previous = { mode: process.env.NODE_ENV, dev: process.env.ROVVA_DEV_AUTH };
  process.env.NODE_ENV = 'test';
  process.env.ROVVA_DEV_AUTH = '1';
  try {
    const store = createDevelopmentStore({ persist: false });
    const handler = createRovvaRequestHandler({ store, authenticate: async () => null });
    assert.equal((await call(handler, 'GET', '/api/auth/me', A)).body.user.name, 'Demo Player');
    const saved = await call(handler, 'PATCH', '/api/auth/profile', A, { name: '  Dahilon   Test  ' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.user.name, 'Dahilon Test');
    assert.equal((await call(handler, 'GET', '/api/auth/me', A)).body.user.name, 'Dahilon Test');
    assert.equal((await call(handler, 'GET', '/api/auth/me', B)).body.user.name, 'Demo Player');
    assert.equal((await call(handler, 'PATCH', '/api/auth/profile', A, { name: ' ' })).status, 400);
    assert.equal((await call(handler, 'GET', '/api/auth/me', A)).body.user.name, 'Dahilon Test');
    assert.equal((await call(handler, 'PATCH', '/api/auth/profile', null, { name: 'Intruder' })).status, 401);
  } finally {
    if (previous.mode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous.mode;
    if (previous.dev === undefined) delete process.env.ROVVA_DEV_AUTH; else process.env.ROVVA_DEV_AUTH = previous.dev;
  }
});
