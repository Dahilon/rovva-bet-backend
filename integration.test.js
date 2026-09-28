import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from './server/index.js';
import { createDevelopmentStore } from './server/store.js';

async function request(handler, method, url, body, headers = {}) {
  const requestBody = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(requestBody ? [requestBody] : []);
  req.method = method;
  req.url = url;
  req.headers = headers;
  let statusCode;
  let responseBody = '';
  const res = {
    writeHead(status) { statusCode = status; },
    end(value = '') { responseBody = value; },
  };
  await handler(req, res);
  return { statusCode, body: JSON.parse(responseBody || '{}') };
}

test('backend integration completes quote, bet, settlement, and ledger flow', async () => {
  const handler = createRovvaRequestHandler({ store: createDevelopmentStore({ persist: false }) });
  const eventsResponse = await request(handler, 'GET', '/api/events');
  assert.ok(eventsResponse.body.events.some((event) => event.id === 'st-george-bunna'));

  const quoteResponse = await request(handler, 'POST', '/api/quotes', { eventId: 'st-george-bunna', outcome: 'home' }, { 'content-type': 'application/json' });
  const { quote } = quoteResponse.body;
  const betResponse = await request(handler, 'POST', '/api/bets', { eventId: 'st-george-bunna', outcome: 'home', quoteId: quote.id, stake: 20 }, { 'content-type': 'application/json', 'idempotency-key': 'integration-key' });
  const placed = betResponse.body;
  assert.equal(placed.bet.status, 'accepted');
  assert.equal(placed.wallet.balance, 980);

  const duplicateResponse = await request(handler, 'POST', '/api/bets', { eventId: 'st-george-bunna', outcome: 'home', quoteId: quote.id, stake: 20 }, { 'content-type': 'application/json', 'idempotency-key': 'integration-key' });
  assert.equal(duplicateResponse.body.duplicate, true);

  const settledResponse = await request(handler, 'POST', `/api/bets/${placed.bet.id}/settle`, { result: 'won' }, { 'content-type': 'application/json' });
  const settled = settledResponse.body;
  assert.equal(settled.bet.status, 'won');
  assert.equal(settled.wallet.balance, 1022);

  const ledgerResponse = await request(handler, 'GET', '/api/wallet/ledger');
  assert.equal(ledgerResponse.body.ledger.length, 2);
});
