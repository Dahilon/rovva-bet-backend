// Starts the simulated crowd inside the backend process. Simulation is a development and load-testing tool:
// it only runs when ROVVA_SIMULATION=1 and refuses to start in production.
import { createSimulation } from './engine.js';

export function simulationConfig(env = process.env) {
  const number = (key, fallback) => { const value = Number(env[key]); return Number.isFinite(value) && value > 0 ? value : fallback; };
  return { users: number('ROVVA_SIM_USERS', 400), maxCrowd: number('ROVVA_SIM_MAX_CROWD', 250), seed: number('ROVVA_SIM_SEED', 1), liveCap: number('ROVVA_SIM_LIVE_MSGS_PER_MIN', 24), intervalMs: number('ROVVA_SIM_INTERVAL_MS', 2000) };
}

export function startSimulation(context, { env = process.env, logger = console } = {}) {
  if (env.NODE_ENV === 'production') throw new Error('The chat simulation must not run in production (NODE_ENV=production).');
  const config = simulationConfig(env);
  const engine = createSimulation({ ...context, config });
  let stopped = false; let busy = false;
  engine.seed().then((count) => logger.log(`Simulation: ${count} synthetic users ready (${config.maxCrowd} max crowd, ${config.liveCap} msgs/min at peak).`)).catch((error) => logger.error(`Simulation seed failed: ${error.message}`));
  const timer = setInterval(async () => {
    if (stopped || busy) return;
    busy = true;
    try { await engine.tick(config.intervalMs / 1000); } catch (error) { logger.error(`Simulation tick failed: ${error.message}`); } finally { busy = false; }
  }, config.intervalMs);
  timer.unref?.();
  return { engine, stop() { stopped = true; clearInterval(timer); } };
}
