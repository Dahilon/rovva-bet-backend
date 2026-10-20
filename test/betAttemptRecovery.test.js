import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';
import { createBetAttemptStore, resumeBetAttempt } from '../../RovvaBetApp/src/domain/betAttempt.js';

test('client recovery with actual handler: lost response, missing quote after handler restart, one stake', async () => {
  const store = createDevelopmentStore({ persist: false });
  const makeHandler = () => createRovvaRequestHandler({ provider: createMockSportsbookProvider(), store, authenticate: async () => ({ id: 'demo-user' }) });
  let handler = makeHandler();
  const call = async (method, url, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    Object.assign(req, { method, url, headers: { 'content-type': 'application/json', ...(body?.idempotencyKey ? { 'idempotency-key': body.idempotencyKey } : {}) } });
    let status;
    let result;
    await handler(req, { writeHead(value) { status = value; }, end(value) { result = JSON.parse(String(value)); } });
    if (status >= 400) throw Object.assign(new Error(result.error), { status });
    return result;
  };
  const { quote } = await call('POST', '/api/quotes', { eventId: 'st-george-bunna', outcome: 'home' });
  const body = { eventId: quote.eventId, outcome: quote.outcome, quoteId: quote.id, stake: 10, idempotencyKey: 'recovery-original-key' };
  const data = new Map();
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const attempts = createBetAttemptStore(storage, 'fixture');
  const record = attempts.save('demo-user', body, {});
  let submissions = 0;
  const deps = {
    getOperation: async key => (await call('GET', `/api/bet-operations/${key}`)).operation,
    getBets: async () => (await call('GET', '/api/bets')).bets,
    getWallet: async () => (await call('GET', '/api/wallet')).wallet,
    submit: async payload => { submissions++; await call('POST', '/api/bets', payload); throw new Error('Lost response'); },
  };
  await assert.rejects(resumeBetAttempt(record, deps), /Lost response/);
  handler = makeHandler(); // New provider has no original in-memory quote.
  const reloaded = createBetAttemptStore(storage, 'fixture');
  const recovered = await resumeBetAttempt(reloaded.read('demo-user'), deps);
  assert.equal(recovered.duplicate, true);
  assert.equal(submissions, 1);
  assert.equal(store.state.bets.length, 1);
  assert.equal(store.state.ledger.length, 1);
  // Exact-body server replay resolves acceptance before consulting missing quote.
  const replay = await call('POST', '/api/bets', body);
  assert.equal(replay.bet.id, recovered.bet.id);
  assert.equal(store.state.ledger.length, 1);
});

test('operation lookup requires identity and never reveals another owner or invents rejection', async () => {
  const store = createDevelopmentStore({ persist: false });
  store.state.bets.push({ id: 'private-ticket', userId: 'alice', idempotencyKey: 'private-attempt' });
  async function lookup(owner, key = 'private-attempt') {
    const handler = createRovvaRequestHandler({ provider: createMockSportsbookProvider(), store, authenticate: async () => owner ? { id: owner } : null });
    const req = Readable.from([]);
    Object.assign(req, { method: 'GET', url: `/api/bet-operations/${key}`, headers: {} });
    let status;
    let body;
    await handler(req, { writeHead(value) { status = value; }, end(value) { body = JSON.parse(String(value)); } });
    return { status, body };
  }
  assert.equal((await lookup(null)).status, 401);
  const other = await lookup('bob');
  assert.equal(other.status, 200);
  assert.deepEqual(other.body.operation, { operationKey: 'private-attempt', state: 'not_seen', terminal: false, reasonCode: null, betId: null });
  const unknown = await lookup('bob', 'unknown-attempt');
  assert.equal(unknown.body.operation.terminal, false);
  assert.equal((await lookup('bob', 'bad')).status, 400);
});
