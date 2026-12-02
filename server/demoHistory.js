// Visual-only history for mock fixtures. Never use these points to quote or settle bets.
export function demoProbabilityHistory(event, nowMs = Date.now()) {
  const keys = ['home', 'draw', 'away'];
  const prices = keys.map(key => Number(event.odds?.[key]));
  if (!event.id || prices.some(price => !Number.isFinite(price) || price <= 1)) return [];
  const inverses = prices.map(price => 1 / price);
  const inverseTotal = inverses.reduce((sum, value) => sum + value, 0);
  const current = inverses.map(value => value / inverseTotal * 100);
  const seed = [...event.id].reduce((sum, character, index) => sum + character.charCodeAt(0) * (index + 7), 0);
  const final = ['final', 'settled', 'void', 'cancelled'].includes(event.status) || Boolean(event.resultOutcome);
  const phase = final ? 'settled' : event.status === 'live' ? 'live' : 'pre-match';
  const now = Math.floor(nowMs / 3_600_000) * 3600;
  const scheduledMs = Date.parse(event.scheduledAt || '');
  const resolvedMs = Date.parse(event.resolvedAt || event.settledAt || event.finishedAt || event.closedAt || '');
  const endTime = phase === 'pre-match' && Number.isFinite(scheduledMs)
    ? Math.min(now, Math.floor(scheduledMs / 3_600_000) * 3600)
    : phase === 'settled' && Number.isFinite(resolvedMs)
      ? Math.min(now, Math.floor(resolvedMs / 3_600_000) * 3600)
      : now;
  const random = (index, salt = 0) => {
    const value = Math.sin((seed + index * 977 + salt * 131) * 12.9898) * 43758.5453;
    return value - Math.floor(value);
  };
  const normalize = values => {
    const bounded = values.map(value => Math.max(3, value));
    const total = bounded.reduce((sum, value) => sum + value, 0);
    return bounded.map(value => value / total * 100);
  };
  const pointCount = 721;
  let probabilities = normalize(current.map((value, series) => value + (random(0, series) - .5) * 17));
  const history = [];
  for (let index = 0; index < pointCount; index += 1) {
    const progress = index / (pointCount - 1);
    const updateRate = phase === 'live' ? .56 : .29;
    if (index === 0 || index === pointCount - 1 || random(index, 8) < updateRate) {
      const jump = random(index, 9) > .93 ? 8.5 : 2.8;
      const pullToCurrent = .045 + progress * .17;
      probabilities = normalize(probabilities.map((value, series) => value + (random(index, series + 1) - .5) * jump + (current[series] - value) * pullToCurrent));
    }
    if (index === pointCount - 1) probabilities = phase === 'settled' && event.resultOutcome
      ? keys.map(key => key === event.resultOutcome ? 100 : 0)
      : [...current];
    history.push({
      time: endTime - (pointCount - 1 - index) * 3600,
      home: Number(probabilities[0].toFixed(2)),
      draw: Number(probabilities[1].toFixed(2)),
      away: Number(probabilities[2].toFixed(2)),
    });
  }
  return history;
}
