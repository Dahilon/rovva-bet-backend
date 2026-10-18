import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';

async function request(handler, url) {
  const req = Readable.from([]);
  req.method = 'GET';
  req.url = url;
  req.headers = {};
  let statusCode;
  let responseBody = '';
  const res = {
    writeHead(status) { statusCode = status; },
    end(value = '') { responseBody = value; },
  };
  await handler(req, res);
  return { statusCode, body: JSON.parse(responseBody || '{}') };
}

test('database failures are logged and returned as backend errors, not silent client validation errors', async () => {
  const databaseError = Object.assign(new Error('column "market_id" does not exist'), { code: '42703' });
  const handler = createRovvaRequestHandler({
    store: { upsertUser: async () => {}, serializeWallet: async () => { throw databaseError; } },
    authenticate: async () => ({ id: 'test-user' }),
  });
  const messages = [];
  const originalError = console.error;
  console.error = (message) => messages.push(String(message));
  try {
    const response = await request(handler, '/api/wallet?private=value');
    assert.equal(response.statusCode, 500);
    assert.equal(response.body.error, 'A backend error occurred. Check the backend log for details.');
    assert.match(messages[0], /GET \/api\/wallet failed \(500\): column "market_id" does not exist/);
    assert.doesNotMatch(messages[0], /private=value/);
  } finally {
    console.error = originalError;
  }
});
