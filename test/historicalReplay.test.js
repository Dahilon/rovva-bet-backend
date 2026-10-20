import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createHistoricalReplay } from '../server/historicalReplay.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { marketAt } from '../src/history/normalize.js';
import { createArchive } from '../src/history/archive.js';
import { createOddsPapiHistoryProvider } from '../src/providers/oddsPapiHistoryProvider.js';

// Synthetic unit-test inputs only; production replay loads supplier archives.
function fixture() {
  return { id: 'test-match', replayable: true, provider: 'test', sport: 'Tennis', league: 'Test', participants: [{ id: 'a', name: 'A', side: 'home' }, { id: 'b', name: 'B', side: 'away' }], scheduledAt: new Date(200000).toISOString(), startMs: 200000, endMs: 400000, score: '2–0', resultVersion: 'v1', selectedMarketId: 'm', markets: [{ id: 'm', bookmaker: 'test-book', outcomes: ['home', 'away'].map((key, i) => ({ key, result: i ? 'LOSE' : 'WIN', observations: [{ timeMs: 100000, decimalOdds: 2, active: true }, { timeMs: 250000, decimalOdds: i ? 3 : 1.5, active: true }, { timeMs: 300000, decimalOdds: 2, active: false }, { timeMs: 350000, decimalOdds: 2, active: true }] })) }] };
}
function setup(t, bundle = fixture()) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'rovva-replay-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const archive = { bundles: () => [bundle], registry: { entities: {} } };
  let wall = 1000000;
  const replay = createHistoricalReplay({ archive, directory, wallNow: () => wall });
  const handler = createRovvaRequestHandler({ replay, authenticate: async () => ({ id: 'demo-user' }) });
  const request = async (url, body, headers = {}) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    Object.assign(req, { url, method: body ? 'POST' : 'GET', headers });
    let status, payload;
    await handler(req, { writeHead(code) { status = code; }, end(value) { payload = JSON.parse(value); } });
    return { status, ...payload };
  };
  return { replay, request, directory, archive, setWall(value) { wall = value; } };
}
test('replay starts at the earliest complete pre-match quote and supports safe historical seeking', async t => {
  const bundle = fixture();
  bundle.markets[0].outcomes.forEach((outcome, index) => outcome.observations.push({ timeMs: 150000, decimalOdds: index ? 3 : 1.5, active: true }));
  const { replay, request } = setup(t, bundle);
  assert.equal(replay.info().run.timeMs, 100000);
  assert.equal(replay.info().fixtures[0].replayStartMs, 100000);
  assert.equal((await request('/api/replay/control', { action: 'seek', timeMs: 90000 })).status, 409);
  const event = (await request('/api/events')).events[0];
  assert.deepEqual(event.odds, { home: 2, away: 2 });
  const { quote } = await request('/api/quotes', { eventId: event.id, outcome: 'home' });
  const placed = await request('/api/bets', { eventId: event.id, outcome: 'home', quoteId: quote.id, stake: 10, idempotencyKey: 'historic-pregame' });
  assert.equal(placed.status, 201);
  const moved = await request('/api/replay/control', { action: 'seek', timeMs: 260000 });
  assert.equal(moved.status, 200);
  assert.equal(moved.run.timeMs, 260000);
  assert.deepEqual((await request('/api/events')).events[0].odds, { home: 1.5, away: 3 });
  const backwards = await request('/api/replay/control', { action: 'seek', timeMs: 150000 });
  assert.equal(backwards.status, 409);
  assert.match(backwards.error, /cannot move backward/i);
  assert.equal(replay.info().run.timeMs, 260000);
});
test('complete books, timestamp batching, suspension gaps and no future observations', () => {
  const b = fixture();
  assert.equal(marketAt(b, 99999).active, false);
  assert.deepEqual(marketAt(b, 100000).points, [{ time: 100, home: 50, away: 50 }]);
  assert.equal(marketAt(b, 250000).points.length, 2);
  assert.equal(marketAt(b, 300000).points.at(-1).home, null);
  assert.equal(marketAt(b, 300000).status, 'unavailable');
  assert.equal(marketAt(b, 300000).odds.home, 2);
  const continuousDemo = marketAt(b, 300000, false, 'm', true);
  assert.equal(continuousDemo.active, true);
  assert.equal(continuousDemo.continuous, true);
  assert.equal(marketAt(b, 350000).active, true);
  assert.equal(marketAt(b, 350000).status, 'active');
  assert.equal(marketAt(b, 400000).active, false);
  assert.equal(marketAt(b, 400000).status, 'settled');
});
test('HTTP handler quote → bet → settlement, duplicate requests and isolated restart', async t => {
  const { replay, request, directory, archive } = setup(t);
  const event = (await request('/api/events')).events[0];
  assert.equal(event.resultOutcome, null); assert.equal(event.score, null);
  assert.deepEqual(event.outcomeKeys, ['home', 'away']);
  const { quote } = await request('/api/quotes', { eventId: event.id, outcome: 'home' });
  assert.equal(replay.store.state.auditEvents[0].action, 'quote.issued');
  const body = { eventId: event.id, outcome: 'home', quoteId: quote.id, stake: 10, idempotencyKey: 'replay-key-one', clientAttemptId: 'attempt-one', displayedSelection: 'A', displayedOdds: 2 };
  const [first, duplicate] = await Promise.all([request('/api/bets', body), request('/api/bets', body)]);
  assert.equal(first.status, 201); assert.equal(duplicate.duplicate, true);
  assert.equal(first.wallet.balance, 990);
  assert.equal(replay.store.state.auditEvents.find(item => item.action === 'bet.accepted').outcome, 'home');
  assert.equal(replay.store.state.auditEvents.find(item => item.action === 'bet.accepted').canonicalSelection, 'A');
  await request('/api/replay/control', { action: 'finish' });
  assert.equal((await request('/api/bets')).bets[0].status, 'won');
  assert.equal((await request('/api/wallet')).wallet.balance, 1010);
  assert.equal((await request('/api/wallet')).wallet.balance, 1010);
  assert.equal(replay.store.state.settlements.length, 1);
  await request('/api/replay/control', { action: 'correct', betId: first.bet.id, result: 'lost', reason: 'Test correction' });
  assert.equal((await request('/api/wallet')).wallet.balance, 990);
  await request('/api/replay/control', { action: 'correct', betId: first.bet.id, result: 'lost', reason: 'Retry' });
  assert.equal(replay.store.state.settlements.length, 2);
  const oldRun = replay.info().run.id;
  await request('/api/replay/control', { action: 'restart' });
  assert.notEqual(replay.info().run.id, oldRun);
  assert.equal((await request('/api/wallet')).wallet.balance, 1000);
  assert.equal(existsSync(path.join(directory, `${oldRun}.json`)), true);
  assert.equal(createHistoricalReplay({ archive, directory }).info().run.id, replay.info().run.id);
});
test('expired quotes, suspension, unknown outcomes and cross-origin writes fail closed', async t => {
  const { request } = setup(t);
  const { quote } = await request('/api/quotes', { eventId: 'test-match', outcome: 'home' });
  await request('/api/replay/control', { action: 'advance', seconds: 61 });
  assert.equal((await request('/api/bets', { eventId: 'test-match', outcome: 'home', quoteId: quote.id, stake: 10, idempotencyKey: 'replay-expired' })).status, 409);
  await request('/api/replay/control', { action: 'suspend' });
  assert.equal((await request('/api/quotes', { eventId: 'test-match', outcome: 'away' })).status, 409);
  assert.equal((await request('/api/replay/control', { action: 'result', result: 'draw' })).status, 409);
  assert.equal((await request('/api/replay/control', { action: 'finish' }, { origin: 'https://untrusted.example' })).status, 403);
});
test('rejected replay quotes are audited with the attempted outcome and reason', async t => {
  const { replay, request } = setup(t);
  const event = (await request('/api/events')).events[0];
  await request('/api/replay/control', { action: 'advance', seconds: 200 });
  const rejected = await request('/api/quotes', { eventId: event.id, outcome: 'home', clientAttemptId: 'attempt-7', displayedSelection: 'A', displayedOdds: 2 });
  assert.equal(rejected.status, 409);
  const audit = replay.store.state.auditEvents[0];
  assert.equal(audit.action, 'quote.rejected');
  assert.equal(audit.requestId, 'attempt-7');
  assert.equal(audit.outcome, 'home');
  assert.match(audit.reason, /unavailable/i);
});
test('selection and displayed-price mismatches are rejected and audited before bet acceptance', async t => {
  const { replay, request } = setup(t);
  const event = (await request('/api/events')).events[0];
  const { quote } = await request('/api/quotes', { eventId: event.id, outcome: 'home', clientAttemptId: 'attempt-mismatch', displayedSelection: 'A', displayedOdds: 2 });
  const mismatch = await request('/api/bets', { eventId: event.id, outcome: 'home', quoteId: quote.id, stake: 10, idempotencyKey: 'replay-mismatch', clientAttemptId: 'attempt-mismatch', displayedSelection: 'B', displayedOdds: 2 });
  assert.equal(mismatch.status, 409);
  assert.match(mismatch.error, /displayed selection/i);
  assert.equal(replay.store.state.bets.length, 0);
  assert.equal(replay.store.state.auditEvents[0].action, 'bet.rejected');
  assert.equal(replay.store.state.auditEvents[0].canonicalSelection, 'A');
});
test('a quote that becomes unavailable before placement is rejected and logged', async t => {
  const { replay, request } = setup(t);
  const event = (await request('/api/events')).events[0];
  const { quote } = await request('/api/quotes', { eventId: event.id, outcome: 'home', clientAttemptId: 'attempt-suspend', displayedSelection: 'A', displayedOdds: 2 });
  await request('/api/replay/control', { action: 'advance', seconds: 200 });
  const rejected = await request('/api/bets', { eventId: event.id, outcome: 'home', quoteId: quote.id, stake: 10, idempotencyKey: 'replay-suspended', clientAttemptId: 'attempt-suspend', displayedSelection: 'A', displayedOdds: 2 });
  assert.equal(rejected.status, 409);
  assert.match(rejected.error, /unavailable/i);
  assert.equal(replay.store.state.bets.length, 0);
  assert.equal(replay.store.state.auditEvents[0].action, 'bet.rejected');
  assert.match(replay.store.state.auditEvents[0].reason, /unavailable/i);
});
test('playing and manual advancement stop exactly at full time', async t => {
  const { replay, request, setWall } = setup(t);
  await request('/api/replay/control', { action: 'play', speed: 60 });
  setWall(1100000);
  const info = await request('/api/replay');
  assert.equal(info.run.timeMs, 400000);
  assert.equal(info.run.playing, false);
  const event = (await request('/api/events')).events[0];
  assert.equal(event.status, 'final');
  assert.equal(event.marketStatus, 'settled');
  assert.equal((await request('/api/replay/control', { action: 'play' })).status, 409);
  await request('/api/replay/control', { action: 'restart' });
  const advanced = await request('/api/replay/control', { action: 'advance', seconds: 1000 });
  assert.equal(advanced.run.timeMs, 400000);
  assert.equal(advanced.run.playing, false);
  assert.equal(replay.info().run.timeMs, 400000);
});
test('loss, cancelled refund and expiring demo cash-out each reconcile without double payment', async t => {
  const { request, replay } = setup(t);
  for (const [outcome, action, expected] of [['away', 'finish', 990], ['home', 'cancel', 1000], ['home', 'sell', null]]) {
    await request('/api/replay/control', { action: 'restart' });
    const { quote } = await request('/api/quotes', { eventId: 'test-match', outcome });
    const placed = await request('/api/bets', { eventId: 'test-match', outcome, quoteId: quote.id, stake: 10, idempotencyKey: `replay-${action}` });
    let expectedBalance = expected;
    if (action === 'sell') {
      const { offer } = await request(`/api/bets/${placed.bet.id}/cashout/quote`, {});
      const sold = await request(`/api/bets/${placed.bet.id}/cashout`, { quoteId: offer.id });
      assert.equal(sold.status, 200);
      expectedBalance = 990 + offer.amount;
    }
    else {
      if (action === 'cancel') await request('/api/replay/control', { action: 'result', result: 'CANCELLED' });
      await request('/api/replay/control', { action: 'finish' });
    }
    assert.equal((await request('/api/wallet')).wallet.balance, expectedBalance);
    assert.equal(replay.store.state.settlements.length, 1);
    assert.equal(100000 + replay.store.state.ledger.reduce((sum, row) => sum + row.amountMinor, 0), expectedBalance * 100);
  }
});
test('import cache is reusable without a key and quota reserve blocks requests', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'rovva-import-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archive = createArchive(root);
  let calls = 0;
  const fetchImpl = async url => { calls++; return { ok: true, json: async () => url.pathname.endsWith('/account') ? { subscriptions: [{ is_active: true, request_limit: 50, request_count: 0 }] } : [{ marketId: 101 }] }; };
  const provider = createOddsPapiHistoryProvider({ archive, apiKey: 'test-not-real', fetchImpl, sleep: async () => {}, budget: 1 });
  await provider.getCatalogue('markets'); assert.equal(calls, 2);
  await provider.getCatalogue('markets'); assert.equal(calls, 2);
  await assert.rejects(provider.getCatalogue('sports'), /budget/);
  const offline = createOddsPapiHistoryProvider({ archive, apiKey: '', fetchImpl: () => { throw new Error('Must not fetch'); } });
  assert.deepEqual(await offline.getCatalogue('markets'), [{ marketId: 101 }]);
});
