import { digest } from './archive.js';

const keys = { '1': 'home', 'x': 'draw', '2': 'away' };
// Market semantics must be explicit. Unknown periods/types stay archive-only.
export function matchResultDefinition(definitions, sportId) {
  const supported = { 10: 101, 11: 111, 12: 121 }; // football FT; basketball including OT; tennis match winner
  return definitions.find(m => Number(m.marketId) === supported[sportId] && Number(m.sportId) === Number(sportId) && !m.playerProp &&
    Number(m.handicap || 0) === 0 && ['fulltime', 'result'].includes(m.period) &&
    ['1x2', 'moneyline', 'winner', '12'].includes(String(m.marketType).toLowerCase()) &&
    m.outcomes?.length >= 2 && m.outcomes.length <= 3 &&
    m.outcomes.every(o => keys[String(o.outcomeName).toLowerCase()]));
}

export function normalizeHistory({ fixture, history, scores, settlements, definitions, archive, provider = 'oddspapi', bookmakers }) {
  const identity = (kind, id, details) => archive.identity(kind, provider, id, details);
  const sportId = identity('sport', fixture.sportId, { name: fixture.sportName });
  const competitionId = identity('competition', fixture.tournamentId, { name: fixture.tournamentName, country: fixture.categoryName, sportId });
  const participants = [1, 2].map(n => {
    const id = identity('participant', fixture[`participant${n}Id`], { name: fixture[`participant${n}Name`], abbreviation: fixture[`participant${n}Abbr`], sportId, competitionId });
    return { id, name: fixture[`participant${n}Name`], side: n === 1 ? 'home' : 'away' };
  });
  const id = identity('fixture', fixture.fixtureId, { competitionId, sportId });
  const definition = matchResultDefinition(definitions, fixture.sportId);
  const markets = [];
  for (const [bookmaker, book] of Object.entries(history.bookmakers || {})) {
    for (const [sourceMarketId, market] of Object.entries(book.markets || {})) {
      const sourceDefinition = definitions.find(m => String(m.marketId) === sourceMarketId);
      const marketId = identity('market', `${fixture.fixtureId}:${bookmaker}:${sourceMarketId}`, { fixtureId: id });
      const outcomes = [];
      for (const [sourceOutcomeId, outcome] of Object.entries(market.outcomes || {})) {
        for (const [playerId, prices] of Object.entries(outcome.players || {})) {
          const outcomeId = identity('outcome', `${fixture.fixtureId}:${bookmaker}:${sourceMarketId}:${sourceOutcomeId}:${playerId}`, { marketId });
          const name = sourceDefinition?.outcomes?.find(o => String(o.outcomeId) === sourceOutcomeId)?.outcomeName || sourceOutcomeId;
          const observations = [...new Map((Array.isArray(prices) ? prices : []).map(p => {
            const point = { timeMs: Date.parse(p.createdAt), decimalOdds: Number(p.price), active: p.active === true && Number(p.price) > 1, limit: p.limit ?? null };
            return [digest(point), point];
          })).values()].filter(p => Number.isFinite(p.timeMs) && Number.isFinite(p.decimalOdds)).sort((a, b) => a.timeMs - b.timeMs);
          outcomes.push({ id: outcomeId, providerOutcomeId: sourceOutcomeId, playerId, key: keys[String(name).toLowerCase()] || null, name, observations,
            result: settlements.markets?.[sourceMarketId]?.outcomes?.[sourceOutcomeId]?.players?.[playerId]?.result || 'UNDECIDED' });
        }
      }
      markets.push({ id: marketId, bookmaker, providerMarketId: sourceMarketId, name: sourceDefinition?.marketName || sourceMarketId, period: sourceDefinition?.period, type: sourceDefinition?.marketType, outcomes });
    }
  }
  const selected = bookmakers.map(book => markets.find(m => m.bookmaker === book && m.providerMarketId === String(definition?.marketId) && m.outcomes.length === definition?.outcomes.length && m.outcomes.every(o => o.playerId === '0' && o.key && o.observations.length))).find(Boolean);
  const start = Date.parse(fixture.trueStartTime || fixture.startTime);
  const end = Date.parse(fixture.trueEndTime);
  const finalScore = scores.scores?.periods?.[definition?.period] || null;
  return { version: 1, id, provider, providerFixtureId: fixture.fixtureId, sportId, competitionId, sport: fixture.sportName, league: fixture.tournamentName, country: fixture.categoryName,
    participants, scheduledAt: fixture.startTime, startMs: start, endMs: Number.isFinite(end) ? end : null, sourceStatus: fixture.statusId,
    score: finalScore ? `${finalScore.participant1Score}–${finalScore.participant2Score}` : null,
    markets, selectedMarketId: selected?.id || null, replayable: Boolean(selected && Number.isFinite(start) && Number.isFinite(end) && end > start),
    resultVersion: digest(settlements), importedAt: new Date().toISOString() };
}

// Batch simultaneous ticks before calculating complete books. No future lookup.
export function marketAt(bundle, timeMs, forcedSuspended = false) {
  const market = bundle.markets.find(m => m.id === bundle.selectedMarketId);
  if (!market) return { odds: {}, points: [], active: false, status: 'unavailable', outcomes: [] };
  const ticks = market.outcomes.flatMap(o => o.observations.map(p => ({ ...p, key: o.key }))).filter(p => p.timeMs <= Math.min(timeMs, bundle.endMs)).sort((a, b) => a.timeMs - b.timeMs);
  const latest = {};
  const points = new Map();
  for (let i = 0; i < ticks.length;) {
    const at = ticks[i].timeMs;
    while (i < ticks.length && ticks[i].timeMs === at) { latest[ticks[i].key] = ticks[i]; i++; }
    const complete = market.outcomes.every(o => latest[o.key]?.active);
    const point = { time: Math.floor(at / 1000) };
    const total = complete ? market.outcomes.reduce((sum, o) => sum + 1 / latest[o.key].decimalOdds, 0) : 0;
    for (const o of market.outcomes) point[o.key] = complete ? 100 / latest[o.key].decimalOdds / total : null;
    points.set(point.time, point);
  }
  const status = timeMs >= bundle.endMs ? 'settled'
    : forcedSuspended ? 'suspended'
      : market.outcomes.every(o => latest[o.key]?.active) ? 'active' : 'unavailable';
  // Retain the last recorded prices for display while unavailable, but callers
  // must gate quote creation on `active` (not on whether a price is present).
  const odds = Object.fromEntries(market.outcomes.map(o => [o.key,
    Number.isFinite(latest[o.key]?.decimalOdds) && latest[o.key].decimalOdds > 1 ? latest[o.key].decimalOdds : null]));
  return { bookmaker: market.bookmaker, outcomes: market.outcomes, active: status === 'active', status, odds, points: [...points.values()] };
}
