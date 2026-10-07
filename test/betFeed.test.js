import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevelopmentStore } from '../server/store.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createSimulation } from '../server/sim/engine.js';
import { createInvoker } from '../server/sim/invoke.js';

const withSimulation = async (fn) => {
  const previous = process.env.ROVVA_SIMULATION;
  process.env.ROVVA_SIMULATION = '1';
  try { return await fn(); } finally { if (previous === undefined) delete process.env.ROVVA_SIMULATION; else process.env.ROVVA_SIMULATION = previous; }
};

test('recent bets feed is public and anonymous, and bots are topped up through the ledger', async () => {
  await withSimulation(async () => {
    const store = createDevelopmentStore({ persist: false });
    let wall = Date.now();
    const handler = createRovvaRequestHandler({ store, now: () => new Date(wall).toISOString() });
    const invoke = createInvoker(handler);
    const sim = createSimulation({ ...handler.context, invoke, clock: () => wall, config: { seed: 31, users: 40, betLiveCap: 200, betPreCap: 200, betsPerTickCap: 6, maxBetsPerUserPerEvent: 30 } });
    await sim.seed();
    for (let t = 0; t < 1200; t += 2) { wall += 2000; await sim.tick(2); }
    const placed = sim.stats().bets.placed;
    assert.ok(placed > 100, `only ${placed} bets`);
    const eventId = store.state.bets[0].eventId;
    const response = await invoke('GET', `/api/events/${eventId}/bets/recent?limit=20`, {});
    assert.equal(response.status, 200);
    const { bets, cursor } = response.body;
    assert.ok(bets.length > 0 && bets.length <= 20);
    assert.deepEqual(Object.keys(bets[0]).sort(), ['at', 'id', 'outcome', 'stake']);
    assert.ok(bets.every((bet) => ['home', 'draw', 'away'].includes(bet.outcome) && bet.stake > 0));
    assert.ok(bets.every((bet, index) => index === 0 || bets[index - 1].at <= bet.at), 'oldest first');
    assert.equal(cursor, bets.at(-1).at);
    const after = await invoke('GET', `/api/events/${eventId}/bets/recent?since=${encodeURIComponent(cursor)}`, {});
    assert.equal(after.body.bets.length, 0, 'nothing newer than the cursor');
    assert.ok(store.state.ledger.some((entry) => entry.type === 'adjustment_credit' && entry.description === 'Simulation top-up'), 'low bots were topped up');
    for (const user of store.state.users.filter((item) => item.isSynthetic)) {
      const wallet = store.state.wallets.find((item) => item.userId === user.id);
      const movement = store.state.ledger.filter((entry) => entry.walletId === wallet.id).reduce((sum, entry) => sum + entry.amountMinor, 0);
      assert.equal(wallet.openingBalanceMinor + movement, wallet.balanceMinor, `${user.name} wallet does not reconcile`);
    }
  });
});
