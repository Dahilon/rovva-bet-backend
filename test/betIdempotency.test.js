import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';
import { createPostgresStore } from '../server/postgresStore.js';

async function request(handler, method, url, body, headers = {}) {
  const payload = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(payload ? [payload] : []);
  Object.assign(req, { method, url, headers });
  let statusCode;
  let responseBody = '';
  await handler(req, { writeHead(status) { statusCode = status; }, end(value = '') { responseBody = String(value); } });
  return { statusCode, body: JSON.parse(responseBody || '{}') };
}

async function makeFixture() {
  const store = createDevelopmentStore({ persist: false });
  const provider = createMockSportsbookProvider();
  let executionCalls = 0;
  provider.placeBet = async () => { executionCalls += 1; throw new Error('Demo flow must not execute a second provider-side bet.'); };
  const handler = createRovvaRequestHandler({ provider, store, authenticate: async () => ({ id: 'demo-user' }) });
  const { body: { quote } } = await request(handler, 'POST', '/api/quotes', { eventId: 'st-george-bunna', outcome: 'home' }, { 'content-type': 'application/json' });
  return { handler, store, quote, executionCalls: () => executionCalls };
}

test('same-key identical request returns the original bet without another provider execution', async () => {
  const { handler, store, quote, executionCalls } = await makeFixture();
  const payload = { eventId: quote.eventId, outcome: quote.outcome, quoteId: quote.id, stake: 10 };
  const headers = { 'content-type': 'application/json', 'idempotency-key': 'same-bet-attempt' };
  const first = await request(handler, 'POST', '/api/bets', payload, headers);
  const retry = await request(handler, 'POST', '/api/bets', payload, headers);

  assert.equal(first.statusCode, 201);
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.duplicate, true);
  assert.equal(retry.body.bet.id, first.body.bet.id);
  assert.equal(store.state.bets.length, 1);
  assert.equal(store.state.ledger.length, 1);
  assert.equal(executionCalls(), 0);
  assert.ok(store.state.bets[0].requestFingerprint);
  assert.equal(store.state.auditEvents.filter((event) => event.action === 'bet.idempotent_replay').length, 1);
});

test('same idempotency key with changed stake is rejected and does not create another bet', async () => {
  const { handler, store, quote } = await makeFixture();
  const headers = { 'content-type': 'application/json', 'idempotency-key': 'reused-key' };
  const first = await request(handler, 'POST', '/api/bets', { eventId: quote.eventId, outcome: quote.outcome, quoteId: quote.id, stake: 10 }, headers);
  const changed = await request(handler, 'POST', '/api/bets', { eventId: quote.eventId, outcome: quote.outcome, quoteId: quote.id, stake: 20 }, headers);

  assert.equal(first.statusCode, 201);
  assert.equal(changed.statusCode, 409);
  assert.match(changed.body.error, /different bet/i);
  assert.equal(store.state.bets.length, 1);
  assert.equal(store.state.ledger.length, 1);
});

test('insufficient balance writes a rejection audit and never calls provider execution', async () => {
  const { handler, store, quote, executionCalls } = await makeFixture();
  store.state.wallets.find((wallet) => wallet.userId === 'demo-user').balanceMinor = 500;
  const response = await request(handler, 'POST', '/api/bets', { eventId: quote.eventId, outcome: quote.outcome, quoteId: quote.id, stake: 10 }, { 'content-type': 'application/json', 'idempotency-key': 'insufficient-funds' });

  assert.equal(response.statusCode, 422);
  assert.match(response.body.error, /insufficient demo balance/i);
  assert.equal(store.state.bets.length, 0);
  assert.equal(store.state.ledger.length, 0);
  assert.equal(executionCalls(), 0);
  assert.ok(store.state.auditEvents.some((event) => event.action === 'bet.rejected' && event.idempotencyKey === 'insufficient-funds' && event.statusCode === 422));
});

test('quote issuance and accepted bet audit retain correlation and decision context', async () => {
  const { handler, store, quote } = await makeFixture();
  const quoteAudit = store.state.auditEvents.find((event) => event.action === 'quote.issued' && event.quoteId === quote.id);
  assert.ok(quoteAudit?.requestId);

  await request(handler, 'POST', '/api/bets', { eventId: quote.eventId, outcome: quote.outcome, quoteId: quote.id, stake: 10, displayedSelection: 'St. George', displayedOdds: quote.odds, clientAttemptId: 'attempt-correlation-1' }, { 'content-type': 'application/json', 'idempotency-key': 'audited-attempt' });
  const accepted = store.state.auditEvents.find((event) => event.action === 'bet.accepted');
  assert.equal(accepted.requestId, 'attempt-correlation-1');
  assert.equal(accepted.quoteId, quote.id);
  assert.equal(accepted.displayedOdds, quote.odds);
  assert.equal(accepted.execution, 'rovva_fake_money_demo');
});

test('PostgreSQL audit writer serializes attributable context into metadata', async () => {
  const calls = [];
  const store = createPostgresStore({ pool: { async query(...args) { calls.push(args); return { rows: [] }; } } });
  await store.addAuditEvent({ id: 'audit-1', action: 'bet.rejected', entityId: 'request-1', userId: 'player-1', requestId: 'request-1', statusCode: 409, reason: 'Price changed', createdAt: '2026-10-06T12:00:00.000Z' });
  const [sql, values] = calls[0];
  assert.match(sql, /metadata/);
  assert.deepEqual(JSON.parse(values[4]), { schemaVersion: 1, userId: 'player-1', requestId: 'request-1', statusCode: 409, reason: 'Price changed' });
});
