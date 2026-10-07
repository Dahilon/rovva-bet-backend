// Starts the simulated crowd inside the backend process. Simulation is a development and load-testing tool:
// it only runs when ROVVA_SIMULATION=1 and refuses to start in production.
import { createSimulation } from './engine.js';
import { createInvoker } from './invoke.js';

export function simulationConfig(env = process.env) {
  const number = (key, fallback) => { const value = Number(env[key]); return Number.isFinite(value) && value > 0 ? value : fallback; };
  return { users: number('ROVVA_SIM_USERS', 2000), maxCrowd: number('ROVVA_SIM_MAX_CROWD', 600), density: number('ROVVA_SIM_DENSITY', 1), seed: number('ROVVA_SIM_SEED', 1), liveCap: number('ROVVA_SIM_LIVE_MSGS_PER_MIN', 60), preCap: number('ROVVA_SIM_PRE_MSGS_PER_MIN', 40), intervalMs: number('ROVVA_SIM_INTERVAL_MS', 1000), squadRateBoost: number('ROVVA_SIM_SQUAD_BOOST', 1), warmBacklog: number('ROVVA_SIM_BACKLOG', 220) };
}

export function startSimulation(context, { env = process.env, logger = console } = {}) {
  if (env.NODE_ENV === 'production') throw new Error('The chat simulation must not run in production (NODE_ENV=production).');
  const config = simulationConfig(env);
  const engine = createSimulation({ ...context, invoke: context.handler ? createInvoker(context.handler) : null, config });
  let stopped = false; let busy = false;
  engine.seed().then((count) => logger.log(`Simulation: ${count} synthetic users ready (up to ${config.maxCrowd} present per match, ${config.liveCap} msgs/min at the busiest live match).`)).catch((error) => logger.error(`Simulation seed failed: ${error.message}`));
  const timer = setInterval(async () => {
    if (stopped || busy) return;
    busy = true;
    try { await engine.tick(config.intervalMs / 1000); } catch (error) { logger.error(`Simulation tick failed: ${error.message}`); } finally { busy = false; }
  }, config.intervalMs);
  const report = setInterval(() => { const { messages, squadMessages, activeBots, bets } = engine.stats(); const top = bets ? Object.entries(bets.reasons).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([reason, count]) => `${count}× ${reason}`).join('; ') : ''; logger.log(`Simulation: ${activeBots} bots present, ${messages} match messages${squadMessages ? `, ${squadMessages} squad messages` : ''}${bets ? `, ${bets.placed} bets placed (ETB ${bets.staked} staked), ${bets.rejected} rejected, ${bets.failed} failed${top ? ` [${top}]` : ''}` : ''}`); }, Number(env.ROVVA_SIM_REPORT_MS) || 60_000);
  timer.unref?.(); report.unref?.();
  return { engine, stop() { stopped = true; clearInterval(timer); clearInterval(report); } };
}
