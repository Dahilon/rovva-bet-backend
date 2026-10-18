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
  const handler = createRovvaRequestHandler({ store: createDevelopmentStore({ persist: false }), authenticate: async () => ({ id: 'demo-user' }), isSettlementOperator: async () => true });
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

test('ordinary player cannot choose a settlement result or bypass the quoted cash-out flow', async () => {
  const store = createDevelopmentStore({ persist: false });
  const handler = createRovvaRequestHandler({ store, authenticate: async () => ({ id: 'ordinary-player' }) });
  const { body: { quote } } = await request(handler, 'POST', '/api/quotes', { eventId: 'st-george-bunna', outcome: 'home' }, { 'content-type': 'application/json' });
  const { body: { bet } } = await request(handler, 'POST', '/api/bets', { eventId: 'st-george-bunna', outcome: 'home', quoteId: quote.id, stake: 10, idempotencyKey: 'unauthorized-settlement' }, { 'content-type': 'application/json', 'idempotency-key': 'unauthorized-settlement' });
  const attempt = await request(handler, 'POST', `/api/bets/${bet.id}/settle`, { result: 'won' }, { 'content-type': 'application/json' });
  assert.equal(attempt.statusCode, 403);
  const forgedCashout = await request(handler, 'POST', `/api/bets/${bet.id}/settle`, { result: 'cashed_out' }, { 'content-type': 'application/json' });
  assert.equal(forgedCashout.statusCode, 400);
  assert.equal(store.state.bets[0].status, 'accepted');
  assert.equal(store.state.settlements.length, 0);
});

test('URL-encoded provider event IDs resolve event detail and market routes', async () => {
  const event = { id: 'the-odds-api:fixture-1', home: 'Arsenal', away: 'Leeds United', league: 'EPL' };
  const markets = [{ id: 'market-1', eventId: event.id, outcome: 'home', odds: 1.36 }];
  const provider = {
    async getEvents() { return [event]; },
    async getEvent(eventId) { return eventId === event.id ? event : null; },
    async getMarkets(eventId) { return eventId === event.id ? markets : []; },
  };
  const handler = createRovvaRequestHandler({
    store: createDevelopmentStore({ persist: false }),
    provider,
    teamAssets: { remember() {}, enrich(value) { return value; } },
    authenticate: async () => null,
  });

  const detail = await request(handler, 'GET', '/api/events/the-odds-api%3Afixture-1');
  const marketResponse = await request(handler, 'GET', '/api/events/the-odds-api%3Afixture-1/markets');
  assert.equal(detail.body.event.id, event.id);
  assert.equal(marketResponse.body.eventId, event.id);
  assert.deepEqual(marketResponse.body.markets, markets);
});

test('SportsDataIO test route is opt-in, read-only, and isolated from the public event feed', async () => {
  const previous = process.env.ROVVA_ENABLE_SPORTSDATAIO_DEV;
  process.env.ROVVA_ENABLE_SPORTSDATAIO_DEV = '1';
  try {
    const calls = [];
    const sportsDataIo = {
      isConfigured: () => true,
      async getSoccerGamesByDate(args) { calls.push(args); return [{ GameId: 42 }]; },
      async getSoccerBettingEventsByDate() { return []; },
      async getSoccerBettingMarkets() { return []; },
      async getNflSchedule() { return []; },
      async getNbaCurrentSeason() { return 2026; },
    };
    const handler = createRovvaRequestHandler({ store: createDevelopmentStore({ persist: false }), sportsDataIo });
    const response = await request(handler, 'GET', '/api/dev/sportsdataio/soccer/games?date=2025-11-04', undefined, { origin: 'http://127.0.0.1:5173' });
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.provider, 'sportsdataio');
    assert.equal(response.body.simulationOnly, true);
    assert.deepEqual(response.body.data, [{ GameId: 42 }]);
    assert.deepEqual(calls, [{ competition: '3', date: '2025-11-04' }]);
    assert.equal((await request(handler, 'POST', '/api/dev/sportsdataio/soccer/games')).statusCode, 405);
    assert.equal((await request(handler, 'GET', '/api/events')).statusCode, 200, 'the existing app event feed remains independent');
  } finally {
    if (previous === undefined) delete process.env.ROVVA_ENABLE_SPORTSDATAIO_DEV;
    else process.env.ROVVA_ENABLE_SPORTSDATAIO_DEV = previous;
  }
});
