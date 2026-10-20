import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';
import { createPaymentSimulator } from '../server/paymentSimulator.js';

const url = process.env.ROVVA_TASK15_DATABASE_URL;
const skip = !url && 'Requires explicit ROVVA_TASK15_DATABASE_URL for dedicated scratch database';
const env = { NODE_ENV: 'test', ROVVA_PAYMENT_SIMULATOR: '1' };

async function fixture() {
  assert.match(new URL(url).pathname, /\/rovva_task15_[a-z0-9_]+_test$/);
  const pool = new pg.Pool({ connectionString: url, max: 12, options: '-c lock_timeout=3000 -c statement_timeout=10000' });
  const database = (await pool.query('SELECT current_database() AS name')).rows[0].name;
  assert.equal(database, new URL(url).pathname.slice(1));
  await migratePostgres({ connectionString: url });
  const store = createPostgresStore({ pool });
  const simulator = createPaymentSimulator({ pool, env });
  const provider = createMockSportsbookProvider();
  function handlerFor(repository = store) {
    return createRovvaRequestHandler({ store: repository, provider, authenticate: async req => ({ id: req.headers['test-owner'] }) });
  }
  async function call(owner, method, path, body, handler = handlerFor()) {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    Object.assign(req, { method, url: path, headers: { 'content-type': 'application/json', 'test-owner': owner, ...(body?.idempotencyKey ? { 'idempotency-key': body.idempotencyKey } : {}) } });
    let status, payload;
    await handler(req, { writeHead(value) { status = value; }, end(value) { payload = JSON.parse(String(value)); } });
    return { status, payload };
  }
  async function user() {
    const id = `dev:${randomUUID()}`;
    await pool.query('INSERT INTO users (id,name,is_synthetic,created_at) VALUES ($1,$1,true,now())', [id]);
    await store.wallet(id);
    const funding = await simulator.create(id, { direction: 'withdrawal', amountMinor: 90000, idempotencyKey: randomUUID() });
    await simulator.resolve(id, funding.payment.id, 'success'); // ETB 100 remains, no direct balance rewrite.
    return id;
  }
  async function bet(owner, stake = 60, idempotencyKey = randomUUID(), handler) {
    const quote = await call(owner, 'POST', '/api/quotes', { eventId: 'st-george-bunna', outcome: 'home' });
    assert.equal(quote.status, 201);
    const body = { eventId: quote.payload.quote.eventId, outcome: 'home', quoteId: quote.payload.quote.id, stake, idempotencyKey };
    return { body, send: () => call(owner, 'POST', '/api/bets', body, handler) };
  }
  async function verify(owner, available, held, ticketCount) {
    const wallet = await store.wallet(owner);
    assert.equal(wallet.availableMinor, available);
    assert.equal(wallet.heldMinor, held);
    const bets = await store.bets(owner);
    assert.equal(bets.length, ticketCount);
    const stakes = (await pool.query("SELECT count(DISTINCT t.id)::int AS transactions, count(e.id)::int AS legs FROM financial_transactions t LEFT JOIN ledger_entries e ON e.transaction_id=t.id WHERE t.user_id=$1 AND t.kind='bet_stake'", [owner])).rows[0];
    assert.equal(stakes.transactions, ticketCount);
    assert.equal(stakes.legs, ticketCount * 2);
    const obligations = (await pool.query("SELECT COALESCE(SUM(amount_minor),0)::bigint AS amount FROM financial_transactions WHERE user_id=$1 AND kind IN ('bet_stake','withdrawal') AND state IN ('held','submitted')", [owner])).rows[0];
    assert.equal(Number(obligations.amount), held);
    const rebuilt = await store.rebuildWallet(owner);
    assert.equal(rebuilt.ledger.availableMinor, available);
    assert.equal(rebuilt.ledger.heldMinor, held);
    assert.equal((await store.verifyLedger()).ok, true);
    console.log(JSON.stringify({ database, owner, availableMinor: available, heldMinor: held, tickets: ticketCount, verifier: true }));
  }
  return { pool, store, simulator, user, bet, call, verify, handlerFor, close: () => pool.end() };
}

test('HC01 two distinct bets cannot overspend; HC03 duplicates reserve once', { skip, timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    const owner = await f.user();
    const a = await f.bet(owner), b = await f.bet(owner);
    const results = await Promise.all([a.send(), b.send()]);
    assert.equal(results.filter(r => r.status === 201).length, 1, JSON.stringify(results));
    assert.equal(results.filter(r => r.status >= 500).length, 0, JSON.stringify(results));
    await f.verify(owner, 4000, 6000, 1);
    const second = await f.user();
    const duplicate = await f.bet(second);
    const responses = await Promise.all(Array.from({ length: 12 }, duplicate.send));
    await f.verify(second, 4000, 6000, 1);
    assert.equal(responses.filter(r => r.status === 201).length, 1);
    assert.equal(responses.filter(r => r.status === 200).length, 11, JSON.stringify(responses.map(r => ({ status: r.status, error: r.payload.error }))));
  } finally { await f.close(); }
});

test('HC11 a held wallet lock causes bounded failure with no partial acceptance', { skip, timeout: 60000 }, async () => {
  const f = await fixture();
  const blocker = await f.pool.connect();
  try {
    const owner = await f.user();
    const attempt = await f.bet(owner);
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM wallets WHERE user_id=$1 FOR UPDATE', [owner]);
    const started = Date.now();
    const response = await attempt.send();
    const elapsed = Date.now() - started;
    assert.ok(response.status >= 400, JSON.stringify(response));
    assert.ok(elapsed < 15000, `Request exceeded bounded wait: ${elapsed}ms`);
    await blocker.query('ROLLBACK');
    await f.verify(owner, 10000, 0, 0);
    console.log(JSON.stringify({ case: 'HC11', status: response.status, elapsedMs: elapsed, lockTimeoutMs: 3000 }));
  } finally { await blocker.query('ROLLBACK'); blocker.release(); await f.close(); }
});

test('HC03 deterministic late balance rejection returns the concurrently accepted decision', { skip, timeout: 60000 }, async () => {
  const f = await fixture();
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let arrived;
  const atBalanceRead = new Promise(resolve => { arrived = resolve; });
  try {
    const owner = await f.user();
    const attempt = await f.bet(owner);
    const delayedStore = { ...f.store, wallet: async userId => {
      arrived();
      await wait;
      return f.store.wallet(userId);
    } };
    // Second request has already observed no decision and read the old bet list.
    // Hold it before reading funds, then let the first request commit the stake.
    const late = f.call(owner, 'POST', '/api/bets', attempt.body, f.handlerFor(delayedStore));
    await atBalanceRead;
    const accepted = await attempt.send();
    assert.equal(accepted.status, 201);
    release();
    const recovered = await late;
    assert.equal(recovered.status, 200, JSON.stringify(recovered));
    assert.equal(recovered.payload.duplicate, true);
    assert.equal(recovered.payload.bet.id, accepted.payload.bet.id);
    await f.verify(owner, 4000, 6000, 1);
  } finally { release?.(); await f.close(); }
});

test('HC02 bet versus withdrawal cannot spend the same money; HC04 both funded operations succeed', { skip, timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    for (const stake of [60, 40]) {
      const owner = await f.user();
      const bet = await f.bet(owner, stake);
      const results = await Promise.allSettled([bet.send(), f.simulator.create(owner, { direction: 'withdrawal', amountMinor: 6000, idempotencyKey: randomUUID() })]);
      const accepted = results[0].status === 'fulfilled' && results[0].value.status === 201;
      const withdrawn = results[1].status === 'fulfilled';
      if (stake === 60) {
        assert.equal(Number(accepted) + Number(withdrawn), 1, JSON.stringify(results));
        await f.verify(owner, 4000, 6000, Number(accepted));
      } else {
        assert.ok(accepted && withdrawn, JSON.stringify(results));
        await f.verify(owner, 0, 10000, 1);
      }
    }
  } finally { await f.close(); }
});

test('HC05-08 held money stays unavailable and final payout effects happen once', { skip, timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    for (const outcome of ['failed', 'success']) {
      const owner = await f.user();
      const payment = await f.simulator.create(owner, { direction: 'withdrawal', amountMinor: 6000, idempotencyKey: randomUUID() });
      await f.simulator.resolve(owner, payment.payment.id, 'timeout');
      const bet = await f.bet(owner);
      assert.notEqual((await bet.send()).status, 201);
      await f.verify(owner, 4000, 6000, 0);
      await Promise.all(Array.from({ length: 8 }, () => f.simulator.resolve(owner, payment.payment.id, outcome)));
      await f.verify(owner, outcome === 'failed' ? 10000 : 4000, 0, 0);
    }
  } finally { await f.close(); }
});

test('HC09 two owners may use the same key without sharing wallets', { skip, timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    const owners = await Promise.all([f.user(), f.user()]);
    const key = randomUUID();
    const bets = await Promise.all(owners.map(owner => f.bet(owner, 60, key)));
    assert.deepEqual((await Promise.all(bets.map(b => b.send()))).map(r => r.status), [201, 201]);
    for (const owner of owners) await f.verify(owner, 4000, 6000, 1);
  } finally { await f.close(); }
});

test('HC10 audit persistence failure rolls back ticket and all stake postings', { skip, timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    const owner = await f.user();
    let injected = false;
    const wrappedPool = {
      query: (...args) => f.pool.query(...args),
      connect: async () => {
        const c = await f.pool.connect();
        return { release: () => c.release(), query: (sql, values) => {
          if (/INSERT INTO audit_events/i.test(sql) && values?.[1] === 'bet.accepted') { injected = true; throw new Error('HC10 injected audit failure'); }
          return c.query(sql, values);
        } };
      },
    };
    const faultStore = createPostgresStore({ pool: wrappedPool });
    const attempt = await f.bet(owner, 60, randomUUID(), f.handlerFor(faultStore));
    const response = await attempt.send();
    assert.ok(injected);
    assert.ok(response.status >= 400);
    await f.verify(owner, 10000, 0, 0);
    const count = await f.pool.query("SELECT count(*)::int AS n FROM financial_transactions WHERE user_id=$1 AND kind='bet_stake'", [owner]);
    assert.equal(count.rows[0].n, 0);
  } finally { await f.close(); }
});
