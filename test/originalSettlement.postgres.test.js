import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';

const url = process.env.ROVVA_TASK16_DATABASE_URL;
const skip = !url && 'Requires dedicated ROVVA_TASK16_DATABASE_URL';

async function setup() {
  assert.match(new URL(url).pathname, /\/rovva_task16_[a-z0-9_]+_test$/);
  const pool = new pg.Pool({ connectionString: url, max: 8, options: '-c lock_timeout=3000 -c statement_timeout=10000' });
  const name = (await pool.query('SELECT current_database() AS name')).rows[0].name;
  assert.equal(name, new URL(url).pathname.slice(1));
  await migratePostgres({ connectionString: url });
  const store = createPostgresStore({ pool });
  const provider = createMockSportsbookProvider();
  const originalQuote = provider.getQuote.bind(provider);
  provider.getQuote = async ids => { const quote = await originalQuote(ids); quote.odds = 2.5; return quote; };
  const makeHandler = (operator = false, repository = store) => createRovvaRequestHandler({
    store: repository, provider,
    authenticate: async req => req.headers['test-owner'] ? { id: req.headers['test-owner'] } : null,
    // Injected server-side fixture authority, never an HTTP production bypass.
    isSettlementOperator: async () => operator,
  });
  async function call(owner, method, path, body, handler = makeHandler()) {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    Object.assign(req, { method, url: path, headers: { 'content-type': 'application/json', ...(owner ? { 'test-owner': owner } : {}), ...(body?.idempotencyKey ? { 'idempotency-key': body.idempotencyKey } : {}) } });
    let status, payload;
    await handler(req, { writeHead(value) { status = value; }, end(value) { payload = JSON.parse(String(value)); } });
    return { status, payload };
  }
  async function ticket() {
    const owner = `dev:${randomUUID()}`;
    await pool.query('INSERT INTO users (id,name,is_synthetic,created_at) VALUES ($1,$1,true,now())', [owner]);
    await store.wallet(owner);
    const quote = await call(owner, 'POST', '/api/quotes', { eventId: 'st-george-bunna', outcome: 'home' });
    assert.equal(quote.status, 201);
    const accepted = await call(owner, 'POST', '/api/bets', { eventId: quote.payload.quote.eventId, outcome: 'home', quoteId: quote.payload.quote.id, stake: 100, idempotencyKey: randomUUID() });
    assert.equal(accepted.status, 201, JSON.stringify(accepted));
    return { owner, bet: accepted.payload.bet };
  }
  async function check(owner, bet, status, available, held, settlements) {
    const [wallet, tickets, ledger] = await Promise.all([
      call(owner, 'GET', '/api/wallet'), call(owner, 'GET', '/api/bets'), call(owner, 'GET', '/api/wallet/ledger'),
    ]);
    assert.equal(wallet.status, 200);
    assert.equal(tickets.status, 200);
    assert.equal(ledger.status, 200);
    assert.equal(wallet.payload.wallet.availableMinor, available);
    assert.equal(wallet.payload.wallet.heldMinor, held);
    assert.equal(tickets.payload.bets.find(item => item.id === bet.id).status, status);
    const count = (await pool.query('SELECT count(*)::int AS n FROM settlements WHERE bet_id=$1', [bet.id])).rows[0].n;
    assert.equal(count, settlements);
    const rebuild = await store.rebuildWallet(owner);
    assert.equal(rebuild.ledger.availableMinor, available);
    assert.equal(rebuild.ledger.heldMinor, held);
    assert.equal((await store.verifyLedger()).ok, true);
    console.log(JSON.stringify({ database: name, status, availableMinor: available, heldMinor: held, settlements: count, verifier: true }));
    return ledger.payload;
  }
  return { pool, store, provider, makeHandler, call, ticket, check, close: () => pool.end() };
}

for (const [result, available] of [['won', 115000], ['lost', 90000], ['void', 100000], ['cancelled', 100000]]) {
  test(`S01-S03 full ${result} uses accepted return and reconciles account reads`, { skip, timeout: 60000 }, async () => {
    const f = await setup();
    try {
      const { owner, bet } = await f.ticket();
      assert.equal(bet.potentialReturnMinor, 25000);
      // Market display can move, but accepted terms must remain frozen.
      const originalEvent = f.provider.getEvent.bind(f.provider);
      f.provider.getEvent = async id => { const event = await originalEvent(id); return event && { ...event, odds: { ...event.odds, home: 9 } }; };
      const response = await f.call(owner, 'POST', `/api/bets/${bet.id}/settle`, { result, reason: 'Task 1.6 trusted fixture result' }, f.makeHandler(true));
      assert.equal(response.status, 200, JSON.stringify(response));
      assert.equal(response.payload.bet.odds, 2.5);
      await f.check(owner, bet, result, available, 0, 1);
      const stake = (await f.pool.query("SELECT state FROM financial_transactions WHERE bet_id=$1 AND kind='bet_stake'", [bet.id])).rows;
      assert.equal(stake.length, 1);
      assert.equal(stake[0].state, 'succeeded');
      const payouts = (await f.pool.query("SELECT count(*)::int AS n FROM financial_transactions WHERE bet_id=$1 AND kind='bet_settlement'", [bet.id])).rows[0].n;
      assert.equal(payouts, result === 'lost' ? 0 : 1);
    } finally { await f.close(); }
  });
}

test('settlement rejects anonymous, customer and cross-owner result attempts without money movement', { skip, timeout: 60000 }, async () => {
  const f = await setup();
  try {
    const { owner, bet } = await f.ticket();
    const path = `/api/bets/${bet.id}/settle`;
    assert.equal((await f.call(null, 'POST', path, { result: 'won' })).status, 401);
    assert.equal((await f.call(owner, 'POST', path, { result: 'won' })).status, 403);
    assert.equal((await f.call(`dev:${randomUUID()}`, 'POST', path, { result: 'won', userId: owner }, f.makeHandler(true))).status, 404);
    await f.check(owner, bet, 'accepted', 90000, 10000, 0);
  } finally { await f.close(); }
});

test('S04 identical result replay returns original success without a second credit', { skip, timeout: 60000 }, async () => {
  const f = await setup();
  try {
    const { owner, bet } = await f.ticket();
    const handler = f.makeHandler(true);
    const body = { result: 'won', sourceResultId: `task16:${randomUUID()}`, resultVersion: 1, reason: 'Original final fixture result' };
    const first = await f.call(owner, 'POST', `/api/bets/${bet.id}/settle`, body, handler);
    const replay = await f.call(owner, 'POST', `/api/bets/${bet.id}/settle`, body, handler);
    await f.check(owner, bet, 'won', 115000, 0, 1);
    assert.equal(first.status, 200);
    assert.equal(replay.status, 200, JSON.stringify({ status: replay.status, error: replay.payload.error }));
    assert.equal(replay.payload.settlement.id, first.payload.settlement.id);
  } finally { await f.close(); }
});

for (const boundary of ['audit', 'receipt']) {
test(`late settlement ${boundary} failure rolls back ticket, hold consumption and winnings`, { skip, timeout: 60000 }, async () => {
  const f = await setup();
  try {
    const { owner, bet } = await f.ticket();
    let injected = false;
    const wrappedPool = {
      query: (...args) => f.pool.query(...args),
      connect: async () => {
        const client = await f.pool.connect();
        return { release: () => client.release(), query: (sql, values) => {
          if ((boundary === 'audit' && /INSERT INTO audit_events/i.test(sql) && values?.[1] === 'bet.settled') || (boundary === 'receipt' && /INSERT INTO original_settlement_receipts/i.test(sql))) {
            injected = true;
            throw new Error('Task16 forced audit failure after settlement posting');
          }
          return client.query(sql, values);
        } };
      },
    };
    const repository = createPostgresStore({ pool: wrappedPool });
    const result = await f.call(owner, 'POST', `/api/bets/${bet.id}/settle`, { result: 'won' }, f.makeHandler(true, repository));
    assert.ok(injected);
    assert.ok(result.status >= 400);
    await f.check(owner, bet, 'accepted', 90000, 10000, 0);
    const payouts = (await f.pool.query("SELECT count(*)::int AS n FROM financial_transactions WHERE bet_id=$1 AND kind='bet_settlement'", [bet.id])).rows[0].n;
    assert.equal(payouts, 0);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM original_settlement_receipts WHERE bet_id=$1', [bet.id])).rows[0].n, 0);
  } finally { await f.close(); }
});
}

test('concurrent identical deliveries replay one immutable receipt; conflicts never pay again', { skip, timeout: 60000 }, async () => {
  const f = await setup();
  try {
    const { owner, bet } = await f.ticket();
    const body = { result: 'won', sourceResultId: `result:${randomUUID()}`, resultVersion: 1 };
    const responses = await Promise.all(Array.from({ length: 20 }, () => f.call(owner, 'POST', `/api/bets/${bet.id}/settle`, body, f.makeHandler(true))));
    assert.ok(responses.every(r => r.status === 200), JSON.stringify(responses.map(r => ({ status: r.status, error: r.payload.error }))));
    assert.equal(new Set(responses.map(r => r.payload.settlement.id)).size, 1);
    assert.equal(responses.filter(r => !r.payload.duplicate).length, 1);
    for (const changed of [{ ...body, result: 'lost' }, { ...body, sourceResultId: `different:${randomUUID()}` }]) {
      const conflict = await f.call(owner, 'POST', `/api/bets/${bet.id}/settle`, changed, f.makeHandler(true));
      assert.equal(conflict.status, 409);
      assert.equal(conflict.payload.code, 'settlement_conflict');
    }
    const originalReceipt = (await f.pool.query('SELECT * FROM original_settlement_receipts WHERE bet_id=$1', [bet.id])).rows;
    assert.equal(originalReceipt.length, 1);
    await assert.rejects(f.pool.query('UPDATE original_settlement_receipts SET fingerprint=$1 WHERE bet_id=$2', ['changed', bet.id]), /immutable/);
    await f.check(owner, bet, 'won', 115000, 0, 1);
  } finally { await f.close(); }
});

test('concurrent conflicting originals choose one outcome, preserving other holds', { skip, timeout: 60000 }, async () => {
  const f = await setup();
  try {
    const { owner, bet } = await f.ticket();
    const quote = await f.call(owner, 'POST', '/api/quotes', { eventId: 'st-george-bunna', outcome: 'home' });
    const second = await f.call(owner, 'POST', '/api/bets', { eventId: bet.eventId, outcome: 'home', quoteId: quote.payload.quote.id, stake: 40, idempotencyKey: randomUUID() });
    assert.equal(second.status, 201);
    const sourceResultId = `race:${randomUUID()}`;
    const responses = await Promise.all(['won', 'lost'].map(result => f.call(owner, 'POST', `/api/bets/${bet.id}/settle`, { result, sourceResultId }, f.makeHandler(true))));
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const outcome = responses.find(r => r.status === 200).payload.bet.status;
    await f.check(owner, bet, outcome, outcome === 'won' ? 111000 : 86000, 4000, 1);
  } finally { await f.close(); }
});

test('malformed, partial and unsupported-version results leave ticket and holds unchanged', { skip, timeout: 60000 }, async () => {
  const f = await setup();
  try {
    const { owner, bet } = await f.ticket();
    for (const body of [{ result: 'won', sourceResultId: '../bad' }, { result: 'won', resultVersion: 2 }, { result: 'won', voidFactor: 0.5 }, { result: 'pending' }, { result: 'won', finality: 'provisional' }]) {
      const response = await f.call(owner, 'POST', `/api/bets/${bet.id}/settle`, body, f.makeHandler(true));
      assert.ok(response.status >= 400 && response.status < 500);
    }
    await f.check(owner, bet, 'accepted', 90000, 10000, 0);
  } finally { await f.close(); }
});

test('lost settlement response survives actual SIGKILL and a fresh backend process', { skip, timeout: 60000 }, async () => {
  const f = await setup();
  let child;
  async function start(owner) {
    child = fork(new URL('./fixtures/task16SettlementServer.js', import.meta.url), [], {
      env: { ...process.env, NODE_ENV: 'test', DATABASE_URL: url, ROVVA_TASK16_DATABASE_URL: url, ROVVA_TASK16_OWNER: owner },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const port = await new Promise((resolve, reject) => {
      child.once('message', message => resolve(message.port));
      child.once('error', reject);
      child.once('exit', code => reject(new Error(`Fixture exited before readiness: ${code}`)));
    });
    return `http://127.0.0.1:${port}`;
  }
  async function kill() {
    if (!child || child.exitCode != null || child.signalCode != null) return;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  }
  try {
    const { owner, bet } = await f.ticket();
    const body = { result: 'won', sourceResultId: `restart:${randomUUID()}` };
    let base = await start(owner);
    // Observe commit but intentionally discard the first response body.
    const first = await fetch(`${base}/api/bets/${bet.id}/settle`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(first.status, 200);
    await first.body.cancel();
    await kill();
    base = await start(owner);
    const response = await fetch(`${base}/api/bets/${bet.id}/settle`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    const replay = await response.json();
    assert.equal(replay.duplicate, true);
    const receipt = (await f.pool.query('SELECT settlement_id FROM original_settlement_receipts WHERE bet_id=$1', [bet.id])).rows[0];
    assert.equal(replay.settlement.id, receipt.settlement_id);
    await f.check(owner, bet, 'won', 115000, 0, 1);
  } finally { await kill(); await f.close(); }
});
