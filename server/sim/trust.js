// How a simulated user is recognised by the normal request handler. The marker is a JavaScript symbol set by the
// in-process invoker, so it cannot arrive over the network, and it is ignored unless simulation is switched on and
// the process is not in production.
export const SIM_INTERNAL = Symbol('rovva.simulation.internal');

export function simulatedUserFrom(req, env = process.env) {
  if (env.ROVVA_SIMULATION !== '1' || env.NODE_ENV === 'production' || req?.[SIM_INTERNAL] !== true) return null;
  const id = req.headers?.['x-rovva-sim-user'];
  // Accept legacy IDs only for existing local test fixtures; all generated actors use `sim:`.
  return typeof id === 'string' && (/^sim:[A-Za-z0-9:_-]{4,120}$/.test(id) || /^sim-\d{4,}$/.test(id)) ? id : null;
}
