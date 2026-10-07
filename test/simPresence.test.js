import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevelopmentStore } from '../server/store.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createSimulation } from '../server/sim/engine.js';

test('the number of people in a match chat drifts up and down slowly instead of sitting at one number', async () => {
  const previous = process.env.ROVVA_SIMULATION;
  process.env.ROVVA_SIMULATION = '1';
  try {
    const handler = createRovvaRequestHandler({ store: createDevelopmentStore({ persist: false }) });
    let wall = Date.now();
    const sim = createSimulation({ ...handler.context, clock: () => wall, now: () => new Date(wall).toISOString(), config: { seed: 5, users: 600, maxCrowd: 400 } });
    await sim.seed();
    const counts = new Map();
    for (let t = 0; t < 40 * 60; t += 5) {
      wall += 5000; await sim.tick(5);
      for (const [id, n] of handler.context.presence) { if (!counts.has(id)) counts.set(id, []); counts.get(id).push(n); }
    }
    const series = [...counts.values()].filter((list) => Math.max(...list) >= 40).sort((a, b) => Math.max(...b) - Math.max(...a))[0];
    assert.ok(series, 'some match has a real crowd');
    assert.ok(Math.max(...series) - Math.min(...series) >= Math.round(Math.max(...series) * 0.2), `crowd barely moved: ${Math.min(...series)}-${Math.max(...series)}`);
    const steps = series.slice(1).map((n, i) => Math.abs(n - series[i]));
    assert.ok(Math.max(...steps) <= Math.ceil(Math.max(...series) * 0.06), `crowd jumped by ${Math.max(...steps)} in 5 s`);
  } finally { if (previous === undefined) delete process.env.ROVVA_SIMULATION; else process.env.ROVVA_SIMULATION = previous; }
});
