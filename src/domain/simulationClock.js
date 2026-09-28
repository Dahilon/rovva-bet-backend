export function createSimulationClock(start = '2026-09-27T12:00:00.000Z') {
  let current = new Date(start);
  if (Number.isNaN(current.getTime())) throw new Error('Invalid simulation clock start.');
  return {
    now: () => current.toISOString(),
    advanceBy(milliseconds) {
      if (!Number.isFinite(milliseconds)) throw new Error('Clock advancement must be finite.');
      current = new Date(current.getTime() + milliseconds);
      return current.toISOString();
    },
    set(value) {
      const next = new Date(value);
      if (Number.isNaN(next.getTime())) throw new Error('Invalid simulation clock time.');
      current = next;
      return current.toISOString();
    },
  };
}
