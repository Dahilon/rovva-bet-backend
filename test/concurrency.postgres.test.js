// Runs only with ROVVA_TEST_DATABASE_URL pointing at a scratch database (never the development one).
// These are the race conditions the load harness (npm run load) found; they must stay fixed.
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createInvoker } from '../server/sim/invoke.js';
import { verifyLedger } from '../server/ledger/index.js';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';

const url = process.env.ROVVA_TEST_DATABASE_URL;
const skip = !url && 'set ROVVA_TEST_DATABASE_URL to run';

async function setup() {
  await migratePostgres({ connectionString: url });
  process.env.ROVVA_SIMULATION = '1';
  const store = createPostgresStore({ connectionString: url, max: 20 });
  const handler = createRovvaRequestHandler({ store, provider: createMockSportsbookProvider() });
  const invoke = createInvoker(handler);
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const events = (await invoke('GET', '/api/events?view=list')).body.events.filter((event) => event.odds?.home);
  return { store, invoke, pool, events, close: async () => { delete process.env.ROVVA_SIMULATION; await pool.end(); await store.close(); } };
}
const newUser = async (store, label) => { const id = `sim-8${String(Date.now()).slice(-6)}${Math.floor(Math.random() * 90 + 10)}`; await store.ensureSyntheticUser({ id, name: `${label}_${id}`, persona: {} }); return id; };

test('simultaneous first quotes for the same match do not fail', { skip }, async () => {
  const { store, invoke, pool, events, close } = await setup();
  try {
    const event = events[events.length - 1]; // a match no other test has quoted yet
    const users = await Promise.all(Array.from({ length: 25 }, (_, index) => newUser(store, `quoter${index}`)));
    const responses = await Promise.all(users.map((userId) => invoke('POST', '/api/quotes', { userId, body: { eventId: event.id, outcome: 'home' } })));
    assert.deepEqual([...new Set(responses.map((response) => response.status))], [201], JSON.stringify(responses.filter((r) => r.status !== 201).map((r) => r.body)));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM events WHERE id = $1', [event.id])).rows[0].n, 1);
  } finally { await close(); }
});

test('a double tap with the same idempotency key creates one bet and answers every request cleanly', { skip }, async () => {
  const { store, invoke, pool, events, close } = await setup();
  try {
    const event = events[0];
    const userId = await newUser(store, 'double_tapper');
    const quote = await invoke('POST', '/api/quotes', { userId, body: { eventId: event.id, outcome: 'home' } });
    const responses = await Promise.all(Array.from({ length: 30 }, () => invoke('POST', '/api/bets', { userId, headers: { 'idempotency-key': `tap-${userId}` }, body: { eventId: event.id, outcome: 'home', quoteId: quote.body.quote.id, stake: 25 } })));
    assert.equal(responses.filter((response) => response.status >= 500).length, 0, JSON.stringify(responses.find((r) => r.status >= 500)?.body));
    assert.equal(responses.filter((response) => response.status === 201).length, 1, 'exactly one request creates the bet');
    assert.ok(responses.filter((response) => response.status === 200).every((response) => response.body.duplicate === true && response.body.bet?.id), 'the others get the original bet back');
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM bets WHERE user_id = $1', [userId])).rows[0].n, 1);
    assert.equal(Number((await pool.query('SELECT balance_minor::bigint AS b FROM wallets WHERE user_id = $1', [userId])).rows[0].b), 97500, 'debited once');
  } finally { await close(); }
});

test('simultaneous bets can never spend more than the balance', { skip }, async () => {
  const { store, invoke, pool, events, close } = await setup();
  try {
    const event = events[1] || events[0];
    const userId = await newUser(store, 'big_spender');
    const responses = await Promise.all(Array.from({ length: 40 }, async (_, index) => {
      const quote = await invoke('POST', '/api/quotes', { userId, body: { eventId: event.id, outcome: 'home' } });
      return invoke('POST', '/api/bets', { userId, headers: { 'idempotency-key': `spend-${userId}-${index}` }, body: { eventId: event.id, outcome: 'home', quoteId: quote.body.quote.id, stake: 50 } });
    }));
    assert.equal(responses.filter((response) => response.status === 201).length, 20, 'a 1,000-ETB balance buys exactly twenty 50-ETB bets');
    assert.equal(responses.filter((response) => response.status >= 500).length, 0);
    assert.equal(Number((await pool.query('SELECT balance_minor::bigint AS b FROM wallets WHERE user_id = $1', [userId])).rows[0].b), 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM ledger_entries l JOIN ledger_accounts a ON a.id = l.account_id WHERE a.user_id = $1 AND a.kind = 'user_available' AND l.type = 'bet_stake'`, [userId])).rows[0].n, 20);
    assert.equal(Number((await pool.query(`SELECT held_minor::bigint AS h FROM wallets WHERE user_id = $1`, [userId])).rows[0].h), 20 * 5000, 'every accepted stake is held');
    assert.equal((await verifyLedger(pool)).ok, true);
  } finally { await close(); }
});
