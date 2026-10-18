import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createArchive } from '../src/history/archive.js';
import { marketAt } from '../src/history/normalize.js';
import { createHistoricalReplay } from './historicalReplay.js';
import { createRovvaRequestHandler } from './index.js';

const archive = createArchive(process.env.ROVVA_HISTORY_DIR);
const directory = mkdtempSync(path.join(os.tmpdir(), 'rovva-archive-verification-'));
let fixtures = 0, bets = 0, pending = 0, suspendedRejections = 0;
try {
  const replay = createHistoricalReplay({ archive, directory });
  const handler = createRovvaRequestHandler({ replay, authenticate: async () => null });
  async function request(url, body, expectedStatus = null) {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), { url, method: body ? 'POST' : 'GET', headers: {} });
    let status, payload;
    await handler(req, { writeHead(code) { status = code; }, end(value) { payload = JSON.parse(value); } });
    if (expectedStatus != null) {
      assert.equal(status, expectedStatus, `${url}: expected HTTP ${expectedStatus}, got ${status}: ${payload.error || 'no error'}`);
      return payload;
    }
    assert.ok(status < 300, `${url}: ${payload.error}`);
    return payload;
  }
  for (const fixture of replay.info().fixtures) {
    console.log(`Verifying ${fixture.name} (${fixture.id})`);
    await request('/api/replay/control', { action: 'restart', fixtureId: fixture.id });
    let { event } = await request(`/api/events/${fixture.id}`);
    assert.equal(event.resultOutcome, null, `${event.home} vs ${event.away}: result must stay hidden before finish`);
    assert.equal(event.finalScore, null, `${event.home} vs ${event.away}: final score must stay hidden before finish`);

    // Every fixture may start in a real suspended interval. Verify that the
    // market rejects there, then move to the first complete, active recorded
    // book before exercising successful quote and bet requests.
    const bundle = archive.bundles().find(item => item.id === fixture.id);
    let runTime = replay.info().run.timeMs;
    if (!marketAt(bundle, runTime).active) {
      for (const outcome of event.outcomeKeys) {
        const rejected = await request('/api/quotes', { eventId: fixture.id, outcome }, 409);
        assert.match(rejected.error || '', /suspended|finished|unavailable|valid quote/i);
        suspendedRejections++;
      }
      const observations = bundle.markets.find(m => m.id === bundle.selectedMarketId).outcomes
        .flatMap(outcome => outcome.observations.map(point => point.timeMs))
        .filter(timeMs => timeMs >= runTime)
        .sort((a, b) => a - b);
      const opening = observations.find(timeMs => marketAt(bundle, timeMs).active);
      assert.ok(opening != null, `${event.home} vs ${event.away}: no complete open interval after replay start`);
      await request('/api/replay/control', { action: 'advance', seconds: (opening - runTime) / 1000 });
      runTime = replay.info().run.timeMs;
      event = (await request(`/api/events/${fixture.id}`)).event;
      assert.equal(event.marketAvailable, true, `${event.home} vs ${event.away}: recorded opening interval did not become available`);
    }

    // Also verify the explicit operator suspension guard when the archived
    // market happens to be open at the initial replay timestamp.
    await request('/api/replay/control', { action: 'suspend' });
    for (const outcome of event.outcomeKeys) {
      const rejected = await request('/api/quotes', { eventId: fixture.id, outcome }, 409);
      assert.match(rejected.error || '', /suspended|finished|unavailable|valid quote/i);
      suspendedRejections++;
    }
    await request('/api/replay/control', { action: 'resume-market' });
    event = (await request(`/api/events/${fixture.id}`)).event;
    assert.equal(event.marketAvailable, true, `${event.home} vs ${event.away}: market did not resume`);
    for (const outcome of event.outcomeKeys) {
      const { quote } = await request('/api/quotes', { eventId: fixture.id, outcome });
      await request('/api/bets', { eventId: fixture.id, outcome, quoteId: quote.id, stake: 10, idempotencyKey: `${fixture.id}:${outcome}` });
      bets++;
    }
    await request('/api/replay/control', { action: 'finish' });
    const state = replay.store.state;
    const balance = state.wallets[0].balanceMinor;
    assert.equal(balance, 100000 + state.ledger.reduce((sum, row) => sum + row.amountMinor, 0));
    const count = state.settlements.length;
    assert.equal(count, event.outcomeKeys.length, `${event.home} vs ${event.away}: each accepted result bet must settle once`);
    assert.equal(state.bets.filter(b => b.status === 'accepted').length, 0, `${event.home} vs ${event.away}: accepted bets remain unresolved`);
    await request('/api/events');
    assert.equal(state.wallets[0].balanceMinor, balance);
    assert.equal(state.settlements.length, count);
    pending += state.bets.filter(b => b.status === 'accepted').length;
    fixtures++;
  }
  assert.equal(pending, 0, 'Supported archive bets must not remain unresolved after fixture finish.');
  console.log(JSON.stringify({ verifiedFixtures: fixtures, acceptedBets: bets, rejectedQuotesDuringSuspension: suspendedRejections, unresolvedBets: pending, ledgerReconciled: true, userReplayUnchanged: true }));
} finally {
  rmSync(directory, { recursive: true, force: true });
}
