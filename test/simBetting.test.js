import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createDevelopmentStore } from '../server/store.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createSimulation } from '../server/sim/engine.js';
import { createInvoker } from '../server/sim/invoke.js';
import { betsPerMinute, chooseOutcome, chooseStake } from '../server/sim/betting.js';
import { crowdFor } from '../server/sim/importance.js';
import { mulberry32 } from '../server/sim/personas.js';

const withSimulation = async (fn) => {
  const previous = process.env.ROVVA_SIMULATION;
  process.env.ROVVA_SIMULATION = '1';
  try { return await fn(); } finally { if (previous === undefined) delete process.env.ROVVA_SIMULATION; else process.env.ROVVA_SIMULATION = previous; }
};

test('outcome choice: supporters back their club, longshot lovers like long odds, newbies like favourites', () => {
  const rng = mulberry32(5);
  const event = { home: 'Arsenal', away: 'Chelsea', odds: { home: '1.60', draw: '4.00', away: '5.50' } };
  const share = (persona, key) => { let hits = 0; for (let i = 0; i < 4000; i += 1) if (chooseOutcome(event, persona, rng) === key) hits += 1; return hits / 4000; };
  assert.ok(share({ archetype: 'banter', team: 'Chelsea' }, 'away') > share({ archetype: 'banter', team: null }, 'away') * 2, 'a Chelsea fan backs Chelsea far more often');
  assert.ok(share({ archetype: 'degen', team: null }, 'away') > share({ archetype: 'newbie', team: null }, 'away'), 'degens back longshots more than newbies');
  assert.equal(chooseOutcome({ home: 'A', away: 'B', odds: {} }, { archetype: 'banter' }, rng), null);
});

test('stakes stay small relative to the balance, in multiples of five, and never exceed it', () => {
  const rng = mulberry32(9);
  for (const archetype of ['degen', 'sharp', 'newbie', 'banter']) {
    for (let i = 0; i < 200; i += 1) {
      const stake = chooseStake(1000, { archetype }, rng);
      assert.ok(stake >= 5 && stake <= 150 && stake % 5 === 0, `${archetype} staked ${stake}`);
    }
  }
  assert.equal(chooseStake(4, { archetype: 'degen' }, rng), 0);
  assert.ok(chooseStake(7, { archetype: 'degen' }, rng) <= 7);
});

test('bet volume follows the same crowd model as chat', () => {
  const NOW = Date.parse('2026-10-10T12:00:00Z');
  const rate = (event) => betsPerMinute(crowdFor(event, NOW), event.status);
  const live = { competitionName: 'EPL', home: 'Arsenal', away: 'Liverpool', status: 'live' };
  const week = { competitionName: 'EPL', home: 'Arsenal', away: 'Liverpool', status: 'scheduled', scheduledAt: new Date(NOW + 150 * 3_600_000).toISOString() };
  assert.ok(rate(live) > rate(week) * 8);
});

test('a network request cannot pretend to be a simulated user, even with the header and the flag on', async () => {
  await withSimulation(async () => {
    const store = createDevelopmentStore({ persist: false });
    await store.ensureSyntheticUser({ id: 'sim-0001', name: 'sim_one', persona: {} });
    const handler = createRovvaRequestHandler({ store });
    const req = Readable.from([]);
    Object.assign(req, { method: 'GET', url: '/api/wallet', headers: { 'x-rovva-sim-user': 'sim-0001' } });
    let status; let body = '';
    await handler(req, { writeHead(code) { status = code; }, end(value = '') { body = String(value); } });
    // Either the request is refused, or it is treated as the ordinary demo user; it must never become the simulated user.
    assert.ok(status === 401 || JSON.parse(body).wallet?.id === 'demo-wallet', `status ${status}: ${body.slice(0, 120)}`);
  });
});

test('simulated bets go through the real routes and every unit of fake money reconciles', async () => {
  await withSimulation(async () => {
    const store = createDevelopmentStore({ persist: false });
    const handler = createRovvaRequestHandler({ store });
    let wall = 5_000_000;
    const sim = createSimulation({ ...handler.context, invoke: createInvoker(handler), clock: () => wall, config: { seed: 11, users: 150, betLiveCap: 40, betPreCap: 20, betsPerTickCap: 3 } });
    await sim.seed();
    for (let t = 0; t < 900; t += 2) { wall += 2000; await sim.tick(2); }
    const { bets, messages } = sim.stats();
    assert.ok(bets.placed >= 30, `only ${bets.placed} bets placed`);
    assert.ok(messages > 0);

    const synthetic = store.state.users.filter((user) => user.isSynthetic);
    const stakedMinor = store.state.bets.reduce((sum, bet) => sum + bet.stakeMinor, 0);
    assert.equal(store.state.bets.length, bets.placed);
    assert.equal(stakedMinor, bets.staked * 100, 'stake recorded by the bettor matches the stake accepted by the ledger');
    for (const user of synthetic) {
      const wallet = store.state.wallets.find((item) => item.userId === user.id);
      const entries = store.state.ledger.filter((entry) => entry.walletId === wallet.id);
      const movement = entries.reduce((sum, entry) => sum + entry.amountMinor, 0);
      assert.equal(wallet.openingBalanceMinor + movement, wallet.balanceMinor, `${user.name} wallet does not reconcile`);
      assert.ok(wallet.balanceMinor >= 0, `${user.name} went negative`);
    }
    assert.ok(store.state.bets.every((bet) => bet.status === 'accepted' && synthetic.some((user) => user.id === bet.userId)));
    assert.equal(new Set(store.state.bets.map((bet) => bet.idempotencyKey)).size, store.state.bets.length, 'no duplicate tickets');
    assert.ok(store.state.wallets.find((wallet) => wallet.userId === 'demo-user').balanceMinor === 100000, 'the real demo user is untouched');

    const picks = store.state.matchChatMessages.filter((message) => message.kind === 'pick');
    assert.ok(picks.length > 0, 'some bets are announced in chat');
    assert.ok(picks.every((message) => store.state.bets.some((bet) => bet.id === message.betId && bet.userId === message.userId)), 'every pick links to the poster\'s own real bet');
    assert.ok(picks.every((message) => /\d/.test(message.body)), 'pick lines state the stake');

    const removed = await store.purgeSyntheticUsers();
    assert.equal(removed.bets, bets.placed);
    assert.equal(store.state.bets.length, 0);
    assert.equal(store.state.ledger.filter((entry) => entry.walletId !== 'demo-wallet').length, 0);
    assert.equal(store.state.users.filter((user) => user.isSynthetic).length, 0);
  });
});
