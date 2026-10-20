// LAUNCH-1 task 1.4: durable bet-operation decisions on real PostgreSQL.
// Runs only with ROVVA_TEST_DATABASE_URL pointing at an isolated scratch database whose name ends in _test.
// Fake funds only; no Chapa, no live sportsbook calls. Skipped runs are not evidence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createInvoker } from '../server/sim/invoke.js';
import { verifyLedger } from '../server/ledger/index.js';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';

const url = process.env.ROVVA_TEST_DATABASE_URL;
const skip = !url && 'set ROVVA_TEST_DATABASE_URL to run';
let userCounter = 0;

// Verify the explicit URL and the live database name before any write happens.
async function assertScratchDatabase() {
  const expected = decodeURIComponent(new URL(url).pathname.slice(1));
  assert.match(expected, /_test$/, 'the database name must end in _test');
  assert.notEqual(expected, 'rovva_dev');
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const actual = (await client.query('SELECT current_database() AS name')).rows[0].name;
    assert.equal(actual, expected, 'connected database must be the one named in the URL');
    assert.match(actual, /_test$/);
  } finally { await client.end(); }
}

async function setup({ provider = createMockSportsbookProvider() } = {}) {
  await assertScratchDatabase();
  await migratePostgres({ connectionString: url });
  process.env.ROVVA_SIMULATION = '1';
  const store = createPostgresStore({ connectionString: url, max: 20 });
  const handler = createRovvaRequestHandler({ store, provider });
  const invoke = createInvoker(handler);
  const pool = new pg.Pool({ connectionString: url, max: 3 });
  const events = (await invoke('GET', '/api/events?view=list')).body.events.filter((event) => event.odds?.home);
  return { store, handler, invoke, pool, events, close: async () => { delete process.env.ROVVA_SIMULATION; await pool.end(); await store.close(); } };
}

const newUser = async (store, label) => {
  const id = `sim-8${String(Date.now()).slice(-6)}${String(++userCounter).padStart(3, '0')}`;
  await store.ensureSyntheticUser({ id, name: `${label}_${id}`, persona: {} });
  return id;
};
const keyFor = (label) => `op-${label}-${randomUUID()}`;
const quoteFor = async (invoke, userId, event) => (await invoke('POST', '/api/quotes', { userId, body: { eventId: event.id, outcome: 'home' } })).body.quote;
const place = (invoke, userId, key, quote, extra = {}) => invoke('POST', '/api/bets', { userId, headers: { 'idempotency-key': key }, body: { eventId: quote.eventId, outcome: 'home', quoteId: quote.id, stake: 10, ...extra } });
const lookup = (invoke, userId, key) => invoke('GET', `/api/bet-operations/${key}`, { userId });
const cancel = (invoke, userId, key) => invoke('POST', `/api/bet-operations/${key}/cancel`, { userId, body: {} });
const delayed = (ms, work) => new Promise((resolve, reject) => setTimeout(() => work().then(resolve, reject), ms));
const expire = (pool, quote) => pool.query(`UPDATE quotes SET expires_at = now() - interval '5 minutes' WHERE id = $1`, [quote.id]);

async function money(pool, userId) {
  const accounts = await pool.query(`SELECT kind, balance_minor::bigint AS balance FROM ledger_accounts WHERE user_id = $1 AND kind IN ('user_available','user_held')`, [userId]);
  const by = Object.fromEntries(accounts.rows.map((row) => [row.kind, Number(row.balance)]));
  const bets = Number((await pool.query('SELECT count(*)::int AS n FROM bets WHERE user_id = $1', [userId])).rows[0].n);
  const stakes = Number((await pool.query(`SELECT count(*)::int AS n FROM financial_transactions WHERE user_id = $1 AND kind = 'bet_stake'`, [userId])).rows[0].n);
  const decisions = (await pool.query('SELECT state, count(*)::int AS n FROM bet_operations WHERE user_id = $1 GROUP BY state', [userId])).rows;
  return { available: by.user_available, held: by.user_held ?? 0, bets, stakes, decisions: Object.fromEntries(decisions.map((row) => [row.state, row.n])) };
}
async function assertLedgerSound(pool) {
  const report = await verifyLedger(pool);
  assert.deepEqual({ unbalanced: report.unbalancedTransactions, accounts: report.accountMismatches, wallets: report.walletMismatches }, { unbalanced: [], accounts: [], wallets: [] }, JSON.stringify(report).slice(0, 600));
}

test('migration 014: decisions are keyed by owner/environment/source and are immutable', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'schema');
    const quote = await quoteFor(invoke, userId, events[0]);
    const key = keyFor('schema');
    assert.equal((await place(invoke, userId, key, quote)).status, 201);
    const row = (await pool.query('SELECT * FROM bet_operations WHERE user_id = $1', [userId])).rows[0];
    assert.equal(row.state, 'accepted');
    assert.equal(row.environment, 'local');
    assert.equal(row.execution_source, 'rovva_fake_money_demo');
    assert.equal(row.fingerprint_version, 1);
    assert.ok(row.bet_id && row.request_fingerprint);
    await assert.rejects(pool.query(`UPDATE bet_operations SET state = 'rejected', reason_code = 'x', bet_id = NULL WHERE user_id = $1`, [userId]), /immutable|integrity|violat/i);
    await assert.rejects(pool.query(`INSERT INTO bet_operations (user_id, environment, execution_source, operation_key, state) VALUES ($1,'local','rovva_fake_money_demo','short','rejected')`, [userId]), /bet_operations_key_shape|violates/i);
    await assert.rejects(pool.query(`INSERT INTO bet_operations (user_id, environment, execution_source, operation_key, state) VALUES ($1,'local','rovva_fake_money_demo','op-without-reason-01','rejected')`, [userId]), /bet_operations_declined_has_reason|violates/i);
  } finally { await close(); }
});

test('accepted response lost, identical retry: one ticket, one stake movement, original terms', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'lost_response');
    const quote = await quoteFor(invoke, userId, events[0]);
    const key = keyFor('lost');
    const first = await place(invoke, userId, key, quote); // the caller pretends this response never arrived
    assert.equal(first.status, 201);
    const retry = await place(invoke, userId, key, quote);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.duplicate, true);
    assert.equal(retry.body.bet.id, first.body.bet.id);
    assert.equal(retry.body.bet.odds, first.body.bet.odds);
    const found = await lookup(invoke, userId, key);
    assert.equal(found.status, 200);
    assert.deepEqual({ state: found.body.operation.state, terminal: found.body.operation.terminal, betId: found.body.operation.betId, reasonCode: found.body.operation.reasonCode }, { state: 'accepted', terminal: true, betId: first.body.bet.id, reasonCode: null });
    assert.equal(found.body.operation.bet.id, first.body.bet.id);
    const after = await money(pool, userId);
    assert.deepEqual({ available: after.available, held: after.held, bets: after.bets, stakes: after.stakes }, { available: 99000, held: 1000, bets: 1, stakes: 1 });
    await assertLedgerSound(pool);
  } finally { await close(); }
});

test('accepted response lost, then a restart (fresh store, handler and empty quote registry): lookup and retry recover the original ticket', { skip }, async () => {
  const first = await setup();
  let userId; let key; let quote; let original;
  try {
    userId = await newUser(first.store, 'restart_inproc');
    quote = await quoteFor(first.invoke, userId, first.events[0]);
    key = keyFor('restart');
    original = await place(first.invoke, userId, key, quote);
    assert.equal(original.status, 201);
  } finally { await first.close(); }
  const second = await setup(); // new pool, new handler, new provider: the provider's in-memory quote map is gone
  try {
    const found = await lookup(second.invoke, userId, key);
    assert.equal(found.body.operation.state, 'accepted');
    assert.equal(found.body.operation.betId, original.body.bet.id);
    const retry = await place(second.invoke, userId, key, quote);
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.bet.id, original.body.bet.id);
    assert.deepEqual(await money(second.pool, userId).then(({ bets, stakes }) => ({ bets, stakes })), { bets: 1, stakes: 1 });
    await assertLedgerSound(second.pool);
  } finally { await second.close(); }
});

async function freePort() {
  return new Promise((resolve, reject) => { const server = net.createServer(); server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); }); server.on('error', reject); });
}
async function startBackend(port) {
  // DATABASE_URL is passed explicitly: the server would otherwise fall back to the development database.
  const child = spawn(process.execPath, ['server/index.js'], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: url, ROVVA_SERVER_PORT: String(port), ROVVA_DEV_AUTH: '1' } });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`backend exited early: ${output.slice(0, 400)}`);
    try { const response = await fetch(`${base}/api/events?view=list`); if (response.ok) return { child, base }; } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill('SIGKILL');
  throw new Error(`backend did not start: ${output.slice(0, 400)}`);
}
const stopBackend = (child) => new Promise((resolve) => { child.once('exit', resolve); child.kill('SIGKILL'); });

test('real process restart: SIGKILL the backend after acceptance; the new process recovers the ticket; an unaccepted attempt becomes a durable rejection', { skip }, async () => {
  await assertScratchDatabase();
  await migratePostgres({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const devUser = `dev:${randomUUID()}`;
  const headers = { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:5173', 'X-Rovva-Dev-User': devUser };
  const call = async (base, method, path, body, extra = {}) => { const response = await fetch(`${base}${path}`, { method, headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: response.status, body: await response.json() }; };
  let backend;
  try {
    backend = await startBackend(await freePort());
    const events = (await call(backend.base, 'GET', '/api/events?view=list')).body.events.filter((event) => event.odds?.home);
    const makeQuote = async () => (await call(backend.base, 'POST', '/api/quotes', { eventId: events[0].id, outcome: 'home' })).body.quote;
    const acceptedQuote = await makeQuote();
    const unacceptedQuote = await makeQuote();
    const acceptedKey = keyFor('proc-accepted');
    const unacceptedKey = keyFor('proc-unaccepted');
    const body = (quote) => ({ eventId: quote.eventId, outcome: 'home', quoteId: quote.id, stake: 10 });
    const accepted = await call(backend.base, 'POST', '/api/bets', body(acceptedQuote), { 'Idempotency-Key': acceptedKey });
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    await stopBackend(backend.child); // the response is considered lost; the process is gone
    backend = await startBackend(await freePort());
    const found = await call(backend.base, 'GET', `/api/bet-operations/${acceptedKey}`);
    assert.equal(found.body.operation.state, 'accepted');
    assert.equal(found.body.operation.betId, accepted.body.bet.id);
    const retry = await call(backend.base, 'POST', '/api/bets', body(acceptedQuote), { 'Idempotency-Key': acceptedKey });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.bet.id, accepted.body.bet.id);
    // The restarted provider no longer knows the second quote, so an attempt that was never accepted is refused for good.
    const refused = await call(backend.base, 'POST', '/api/bets', body(unacceptedQuote), { 'Idempotency-Key': unacceptedKey });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'quote_expired');
    await stopBackend(backend.child);
    backend = await startBackend(await freePort());
    const replay = await call(backend.base, 'POST', '/api/bets', body(unacceptedQuote), { 'Idempotency-Key': unacceptedKey });
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, 'quote_expired');
    const state = await call(backend.base, 'GET', `/api/bet-operations/${unacceptedKey}`);
    assert.deepEqual({ state: state.body.operation.state, terminal: state.body.operation.terminal, reasonCode: state.body.operation.reasonCode }, { state: 'rejected', terminal: true, reasonCode: 'quote_expired' });
    const counts = await pool.query(`SELECT (SELECT count(*)::int FROM bets WHERE user_id = $1) AS bets, (SELECT count(*)::int FROM financial_transactions WHERE user_id = $1 AND kind = 'bet_stake') AS stakes`, [devUser]);
    assert.deepEqual(counts.rows[0], { bets: 1, stakes: 1 });
    await assertLedgerSound(pool);
  } finally { if (backend) await stopBackend(backend.child).catch(() => {}); await pool.end(); }
});

test('expired quote: durable rejection with a stable replay, and a new customer intent still works', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'expired');
    const quote = await quoteFor(invoke, userId, events[0]);
    const key = keyFor('expired');
    await expire(pool, quote);
    const first = await place(invoke, userId, key, quote);
    assert.equal(first.status, 409);
    assert.equal(first.body.code, 'quote_expired');
    assert.equal(first.body.operation.state, 'rejected');
    assert.equal(first.body.operation.terminal, true);
    // Even if the quote later looks valid and the wallet is funded, the registered attempt stays rejected.
    await pool.query(`UPDATE quotes SET expires_at = now() + interval '1 hour' WHERE id = $1`, [quote.id]);
    const replay = await place(invoke, userId, key, quote);
    assert.equal(replay.status, 409);
    assert.equal(replay.body.code, 'quote_expired');
    assert.equal(replay.body.operation.resolvedAt, first.body.operation.resolvedAt);
    const found = await lookup(invoke, userId, key);
    assert.deepEqual({ state: found.body.operation.state, terminal: found.body.operation.terminal, reasonCode: found.body.operation.reasonCode, betId: found.body.operation.betId }, { state: 'rejected', terminal: true, reasonCode: 'quote_expired', betId: null });
    assert.deepEqual(await money(pool, userId).then(({ bets, stakes, available, held }) => ({ bets, stakes, available, held })), { bets: 0, stakes: 0, available: 100000, held: 0 });
    // A changed payload under the rejected key is a conflict, not a reinterpretation.
    const changed = await place(invoke, userId, key, quote, { stake: 25 });
    assert.equal(changed.status, 409);
    assert.equal(changed.body.code, 'idempotency_conflict');
    // Safe new intent: a fresh key and fresh quote.
    const fresh = await quoteFor(invoke, userId, events[0]);
    const next = await place(invoke, userId, keyFor('fresh'), fresh);
    assert.equal(next.status, 201);
    assert.deepEqual(await money(pool, userId).then(({ bets, stakes, available, held }) => ({ bets, stakes, available, held })), { bets: 1, stakes: 1, available: 99000, held: 1000 });
    await assertLedgerSound(pool);
  } finally { await close(); }
});

test('not_seen stays nonterminal and an empty ticket list or timeout never becomes a rejection', { skip }, async () => {
  const { store, pool, invoke, close } = await setup();
  try {
    const userId = await newUser(store, 'not_seen');
    const key = keyFor('never');
    const found = await lookup(invoke, userId, key);
    assert.deepEqual(found.body.operation, { operationKey: key, state: 'not_seen', terminal: false, reasonCode: null, betId: null });
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM bet_operations WHERE user_id = $1', [userId])).rows[0].n, 0, 'a lookup writes nothing');
    // A malformed request is not a decision either.
    const malformed = await invoke('POST', '/api/bets', { userId, headers: { 'idempotency-key': keyFor('bad') }, body: { eventId: 'x', outcome: 'home', quoteId: 'no-such-quote', stake: -1 } });
    assert.equal(malformed.status, 422);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM bet_operations WHERE user_id = $1', [userId])).rows[0].n, 0);
    assert.equal((await invoke('GET', '/api/bet-operations/short', { userId })).status, 400);
  } finally { await close(); }
});

test('concurrent identical requests: one economic effect', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'identical');
    const quote = await quoteFor(invoke, userId, events[0]);
    const key = keyFor('identical');
    const responses = await Promise.all(Array.from({ length: 30 }, () => place(invoke, userId, key, quote)));
    assert.equal(responses.filter((response) => response.status >= 500).length, 0, JSON.stringify(responses.find((r) => r.status >= 500)?.body));
    assert.equal(responses.filter((response) => response.status === 201).length, 1);
    assert.ok(responses.filter((response) => response.status === 200).every((response) => response.body.duplicate === true));
    assert.equal(new Set(responses.map((response) => response.body.bet.id)).size, 1);
    assert.deepEqual(await money(pool, userId).then(({ bets, stakes, available, held, decisions }) => ({ bets, stakes, available, held, decisions })), { bets: 1, stakes: 1, available: 99000, held: 1000, decisions: { accepted: 1 } });
    await assertLedgerSound(pool);
  } finally { await close(); }
});

test('concurrent same-key requests with different payloads: one wins, the rest conflict, no extra money moves', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'changed');
    const quote = await quoteFor(invoke, userId, events[0]);
    const key = keyFor('changed');
    const responses = await Promise.all(Array.from({ length: 24 }, (_, index) => place(invoke, userId, key, quote, { stake: index % 2 ? 20 : 10 })));
    assert.equal(responses.filter((response) => response.status >= 500).length, 0, JSON.stringify(responses.find((r) => r.status >= 500)?.body));
    const winner = responses.find((response) => response.status === 201);
    assert.ok(winner);
    assert.equal(responses.filter((response) => response.status === 201).length, 1);
    for (const response of responses) {
      if (response.status === 409) assert.equal(response.body.code, 'idempotency_conflict');
      else assert.equal(response.body.bet.id, winner.body.bet.id);
    }
    assert.ok(responses.some((response) => response.status === 409), 'the other payload must conflict');
    const after = await money(pool, userId);
    assert.equal(after.bets, 1);
    assert.equal(after.stakes, 1);
    assert.equal(after.available + after.held, 100000);
    await assertLedgerSound(pool);
  } finally { await close(); }
});

test('rejection versus acceptance race: never contradictory terminal decisions', { skip }, async () => {
  const accepting = await setup();
  // A second handler on the same database whose provider refuses every quote, so it tries to persist a rejection for the same key.
  const refusingProvider = createMockSportsbookProvider();
  refusingProvider.validateBetQuote = async () => { throw new Error('Quote expired.'); };
  const refusingHandler = createRovvaRequestHandler({ store: accepting.store, provider: refusingProvider });
  const refusing = createInvoker(refusingHandler);
  try {
    const userId = await newUser(accepting.store, 'race');
    const tally = { accepted: 0, rejected: 0 };
    for (let round = 0; round < 24; round += 1) {
      const quote = await quoteFor(accepting.invoke, userId, accepting.events[round % accepting.events.length]);
      const key = keyFor(`race${round}`);
      // Sweep the head start from the refusing side leading by 20ms to the accepting side leading by 20ms so both orders really occur.
      const lead = (round - 12) * 1.7;
      const accept = () => place(accepting.invoke, userId, key, quote);
      const refuse = () => place(refusing, userId, key, quote);
      const responses = await Promise.all([delayed(Math.max(0, -lead), accept), delayed(Math.max(0, lead), refuse), delayed(Math.max(0, -lead), accept), delayed(Math.max(0, lead), refuse)]);
      const stored = (await accepting.pool.query('SELECT state FROM bet_operations WHERE user_id = $1 AND operation_key = $2', [userId, key])).rows;
      assert.equal(stored.length, 1, 'exactly one terminal decision');
      const ticket = (await accepting.pool.query('SELECT count(*)::int AS n FROM bets WHERE user_id = $1 AND idempotency_key = $2', [userId, key])).rows[0].n;
      if (stored[0].state === 'accepted') {
        tally.accepted += 1;
        assert.equal(ticket, 1);
        assert.ok(responses.every((response) => [200, 201].includes(response.status)), `accepted decision but responses ${responses.map((r) => r.status)}`);
      } else {
        tally.rejected += 1;
        assert.equal(stored[0].state, 'rejected');
        assert.equal(ticket, 0);
        assert.ok(responses.every((response) => response.status === 409 && response.body.code === 'quote_expired'), `rejected decision but responses ${responses.map((r) => r.status)}`);
      }
    }
    const after = await money(accepting.pool, userId);
    assert.equal(after.bets, tally.accepted);
    assert.equal(after.stakes, tally.accepted);
    assert.equal(after.available, 100000 - 1000 * tally.accepted);
    assert.equal(after.held, 1000 * tally.accepted);
    await assertLedgerSound(accepting.pool);
    console.log(`race outcomes over 24 rounds: ${JSON.stringify(tally)}`);
  } finally { await accepting.close(); }
});

test('cancellation: before first submission it leaves a tombstone; after acceptance it returns the ticket and moves nothing', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'cancel');
    // Before any submission: the key can never be accepted afterwards.
    const early = keyFor('cancel-early');
    const quote = await quoteFor(invoke, userId, events[0]);
    const cancelled = await cancel(invoke, userId, early);
    assert.equal(cancelled.status, 200);
    assert.deepEqual({ state: cancelled.body.operation.state, terminal: cancelled.body.operation.terminal, reasonCode: cancelled.body.operation.reasonCode, cancelled: cancelled.body.cancelled }, { state: 'cancelled', terminal: true, reasonCode: 'cancelled_by_customer', cancelled: true });
    assert.equal((await cancel(invoke, userId, early)).body.operation.state, 'cancelled', 'cancelling twice is harmless');
    const late = await place(invoke, userId, early, quote);
    assert.equal(late.status, 409);
    assert.equal(late.body.code, 'operation_cancelled');
    assert.equal((await money(pool, userId)).bets, 0);
    assert.equal((await lookup(invoke, userId, early)).body.operation.state, 'cancelled');
    // After acceptance: not a ticket cancellation.
    const accepted = keyFor('cancel-late');
    const placed = await place(invoke, userId, accepted, await quoteFor(invoke, userId, events[0]));
    assert.equal(placed.status, 201);
    const attempt = await cancel(invoke, userId, accepted);
    assert.equal(attempt.status, 200);
    assert.equal(attempt.body.cancelled, false);
    assert.equal(attempt.body.operation.state, 'accepted');
    assert.equal(attempt.body.operation.betId, placed.body.bet.id);
    const ticket = (await pool.query('SELECT status FROM bets WHERE id = $1', [placed.body.bet.id])).rows[0];
    assert.equal(ticket.status, 'accepted', 'the ticket is untouched');
    assert.deepEqual(await money(pool, userId).then(({ bets, stakes, available, held }) => ({ bets, stakes, available, held })), { bets: 1, stakes: 1, available: 99000, held: 1000 });
    await assertLedgerSound(pool);
  } finally { await close(); }
});

test('cancellation versus acceptance race: exactly one wins and every response agrees', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'cancel_race');
    const tally = { accepted: 0, cancelled: 0 };
    for (let round = 0; round < 24; round += 1) {
      const quote = await quoteFor(invoke, userId, events[round % events.length]);
      const key = keyFor(`cr${round}`);
      const lead = (round - 12) * 1.7;
      const accept = () => place(invoke, userId, key, quote);
      const abandon = () => cancel(invoke, userId, key);
      const responses = await Promise.all([delayed(Math.max(0, -lead), accept), delayed(Math.max(0, lead), abandon), delayed(Math.max(0, -lead), accept), delayed(Math.max(0, lead), abandon)]);
      assert.equal(responses.filter((response) => response.status >= 500).length, 0, JSON.stringify(responses.find((r) => r.status >= 500)?.body));
      const stored = (await pool.query('SELECT state FROM bet_operations WHERE user_id = $1 AND operation_key = $2', [userId, key])).rows;
      assert.equal(stored.length, 1);
      const tickets = (await pool.query('SELECT count(*)::int AS n FROM bets WHERE user_id = $1 AND idempotency_key = $2', [userId, key])).rows[0].n;
      if (stored[0].state === 'accepted') {
        tally.accepted += 1;
        assert.equal(tickets, 1);
        assert.ok(responses.every((response) => response.body.operation?.state === 'accepted' || response.body.bet), JSON.stringify(responses.map((r) => r.body.operation?.state)));
      } else {
        tally.cancelled += 1;
        assert.equal(stored[0].state, 'cancelled');
        assert.equal(tickets, 0);
        assert.ok(responses.every((response) => response.body.operation?.state === 'cancelled'));
      }
    }
    const after = await money(pool, userId);
    assert.equal(after.bets, tally.accepted);
    assert.equal(after.stakes, tally.accepted);
    assert.equal(after.held, 1000 * tally.accepted);
    await assertLedgerSound(pool);
    console.log(`cancel race outcomes over 24 rounds: ${JSON.stringify(tally)}`);
  } finally { await close(); }
});

test('two users with the same key are isolated; another owner learns nothing', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const alice = await newUser(store, 'alice');
    const bob = await newUser(store, 'bob');
    const shared = keyFor('shared');
    const [aliceQuote, bobQuote] = await Promise.all([quoteFor(invoke, alice, events[0]), quoteFor(invoke, bob, events[0])]);
    const [a, b] = await Promise.all([place(invoke, alice, shared, aliceQuote), place(invoke, bob, shared, bobQuote, { stake: 20 })]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.body.bet.id, b.body.bet.id);
    assert.equal((await lookup(invoke, alice, shared)).body.operation.betId, a.body.bet.id);
    assert.equal((await lookup(invoke, bob, shared)).body.operation.betId, b.body.bet.id);
    // Alice's private operation is invisible to a third user, and a third user cancelling it changes nothing for Alice.
    const aliceOnly = keyFor('alice-only');
    const placed = await place(invoke, alice, aliceOnly, await quoteFor(invoke, alice, events[0]));
    assert.equal(placed.status, 201);
    const mallory = await newUser(store, 'mallory');
    const peek = await lookup(invoke, mallory, aliceOnly);
    assert.deepEqual(peek.body.operation, { operationKey: aliceOnly, state: 'not_seen', terminal: false, reasonCode: null, betId: null });
    assert.doesNotMatch(JSON.stringify(peek.body), new RegExp(placed.body.bet.id));
    const meddle = await cancel(invoke, mallory, aliceOnly);
    assert.equal(meddle.body.operation.betId, null);
    assert.equal((await lookup(invoke, alice, aliceOnly)).body.operation.state, 'accepted');
    assert.equal((await money(pool, alice)).bets, 2);
    // A user id in the body is never trusted.
    const eve = await newUser(store, 'eve');
    const forged = await invoke('GET', `/api/bet-operations/${aliceOnly}?userId=${alice}`, { userId: eve, headers: { 'x-user-id': alice } });
    assert.equal(forged.body.operation.state, 'not_seen');
    await assertLedgerSound(pool);
  } finally { await close(); }
});

test('anonymous operation lookup, cancel and placement are 401', { skip }, async () => {
  const { invoke, close } = await setup();
  try {
    assert.equal((await invoke('GET', `/api/bet-operations/${keyFor('anon')}`)).status, 401);
    assert.equal((await invoke('POST', `/api/bet-operations/${keyFor('anon')}/cancel`, { body: {} })).status, 401);
    assert.equal((await invoke('POST', '/api/bets', { headers: { 'idempotency-key': keyFor('anon') }, body: { eventId: 'x', outcome: 'home', quoteId: 'q', stake: 10 } })).status, 401);
  } finally { await close(); }
});

test('insufficient funds is a stable durable rejection; later funding does not revive the attempt', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'broke');
    for (let index = 0; index < 2; index += 1) assert.equal((await place(invoke, userId, keyFor(`drain${index}`), await quoteFor(invoke, userId, events[0]), { stake: 500 })).status, 201);
    const short = keyFor('short');
    const shortQuote = await quoteFor(invoke, userId, events[0]);
    const refused = await place(invoke, userId, short, shortQuote, { stake: 500 });
    assert.equal(refused.status >= 400 && refused.status < 500, true, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'insufficient_funds');
    await store.creditSyntheticWallet(userId, 100000); // later funding
    const replay = await place(invoke, userId, short, shortQuote, { stake: 500 });
    assert.equal(replay.status, refused.status);
    assert.equal(replay.body.code, 'insufficient_funds');
    assert.equal((await lookup(invoke, userId, short)).body.operation.state, 'rejected');
    const after = await money(pool, userId);
    assert.equal(after.bets, 2);
    assert.equal(after.stakes, 2);
    assert.equal(after.held, 100000);
    await assertLedgerSound(pool);
  } finally { await close(); }
});

test('store level: many simultaneous rejection and cancellation writers produce exactly one decision', { skip }, async () => {
  const { store, pool, invoke, events, close } = await setup();
  try {
    const userId = await newUser(store, 'writers');
    for (let round = 0; round < 10; round += 1) {
      const key = keyFor(`writers${round}`);
      const results = await Promise.all(Array.from({ length: 20 }, (_, index) => index % 2
        ? store.recordBetOperationRejection({ userId, operationKey: key, requestFingerprint: 'f'.repeat(64), reasonCode: 'quote_expired', message: 'x', httpStatus: 409 })
        : store.cancelBetOperation({ userId, operationKey: key, reasonCode: 'cancelled_by_customer', message: 'x' })));
      assert.equal(results.filter((result) => result.created).length, 1, 'only one writer creates the decision');
      assert.equal(new Set(results.map((result) => result.decision.state)).size, 1, 'every writer sees the same final state');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM bet_operations WHERE user_id = $1 AND operation_key = $2', [userId, key])).rows[0].n, 1);
    }
    assert.equal((await money(pool, userId)).stakes, 0);
  } finally { await close(); }
});
