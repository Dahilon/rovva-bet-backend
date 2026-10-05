import { assertProviderContract } from './contracts.js';

const labels = { home: 'Home win', draw: 'Draw', away: 'Away win' };

function bestH2HOdds(event) {
  const best = {};
  for (const market of event.markets || []) {
    if (market.key !== 'h2h') continue;
    for (const outcome of market.outcomes || []) {
      if (outcome.key && (!best[outcome.key] || outcome.price > best[outcome.key].odds)) best[outcome.key] = { odds: Number(outcome.price), bookmaker: market.bookmakerName };
    }
  }
  return best;
}

function toRovvaEvent(event, probabilityHistory = []) {
  const best = bestH2HOdds(event);
  return {
    id: event.id,
    provider: event.provider,
    providerEventId: event.providerEventId,
    competitionName: event.league,
    league: event.league,
    country: null,
    home: event.home,
    away: event.away,
    scheduledAt: event.scheduledAt,
    startsAt: event.scheduledAt,
    status: event.status === 'live_or_started' ? 'live' : 'scheduled',
    markets: event.markets?.length || 0,
    odds: { home: best.home?.odds || null, draw: best.draw?.odds || null, away: best.away?.odds || null },
    oddsSource: 'The Odds API · best available h2h line',
    oddsBookmakers: Object.values(best).map((item) => item.bookmaker).filter(Boolean),
    probabilityHistory,
    historyKind: probabilityHistory.length ? 'observed' : null,
    historySource: probabilityHistory.length ? 'Observed Odds API snapshots since backend start' : null,
  };
}

export function createSimulatedSportsbookProvider({ feed, fallback, sport = process.env.ROVVA_SPORT_KEY || 'soccer_epl', regions = process.env.ROVVA_ODDS_REGIONS || 'uk,eu', markets = process.env.ROVVA_ODDS_MARKETS || 'h2h', refreshIntervalMs = Number(process.env.ROVVA_ODDS_REFRESH_INTERVAL_MS) || 60_000 } = {}) {
  const externalEvents = new Map();
  const eventHistory = new Map();
  const quotes = new Map();
  const bets = new Map();
  const clock = () => new Date().toISOString();
  const externalEnabled = Boolean(feed);
  let eventCache = [];
  let eventCacheUpdatedAt = 0;
  let eventRefresh = null;
  let eventRefreshFailedAt = 0;

  function currentProbabilitySnapshot(event) {
    const best = bestH2HOdds(event);
    const available = Object.entries(best).filter(([, item]) => Number.isFinite(item.odds) && item.odds > 1);
    const impliedTotal = available.reduce((sum, [, item]) => sum + 1 / item.odds, 0);
    if (!impliedTotal) return null;
    const snapshot = { time: Math.floor(Date.parse(event.fetchedAt || clock()) / 1000), home: null, draw: null, away: null };
    for (const [outcome, item] of available) snapshot[outcome] = Number(((1 / item.odds / impliedTotal) * 100).toFixed(2));
    return snapshot;
  }

  function recordObservedHistory(event) {
    const next = currentProbabilitySnapshot(event);
    if (!next || !Number.isFinite(next.time)) return eventHistory.get(event.id) || [];
    const history = eventHistory.get(event.id) || [];
    const previous = history.at(-1);
    const changed = !previous || ['home', 'draw', 'away'].some((key) => previous[key] !== (next[key] ?? null));
    if (changed) {
      history.push(next);
      if (history.length > 1000) history.splice(0, history.length - 1000);
      eventHistory.set(event.id, history);
    }
    return history;
  }

  const provider = {
    name: externalEnabled ? 'The Odds API sportsbook feed (simulated execution)' : 'MockSportsbookProvider',
    mode: externalEnabled ? 'external-odds-fake-money' : 'mock',
    live: externalEnabled,
    async getEvents() {
      if (!externalEnabled) return fallback.getEvents();
      if (eventCacheUpdatedAt && Date.now() - eventCacheUpdatedAt < refreshIntervalMs) return eventCache;
      if (eventRefreshFailedAt && Date.now() - eventRefreshFailedAt < refreshIntervalMs) {
        if (eventCache.length) return eventCache;
        throw Object.assign(new Error('The sportsbook feed is temporarily unavailable.'), { statusCode: 503 });
      }
      if (!eventRefresh) {
        eventRefresh = (async () => {
          const fetched = await feed.getEvents({ sport, regions, markets });
          for (const event of fetched) externalEvents.set(event.id, event);
          eventCache = fetched.map((event) => toRovvaEvent(event, recordObservedHistory(event)));
          eventCacheUpdatedAt = Date.now();
          eventRefreshFailedAt = 0;
          return eventCache;
        })();
      }
      try { return await eventRefresh; }
      catch (error) {
        eventRefreshFailedAt = Date.now();
        if (eventCache.length) return eventCache;
        throw error;
      }
      finally { eventRefresh = null; }
    },
    async getEvent(eventId) {
      const event = externalEvents.get(eventId);
      if (event) return toRovvaEvent(event);
      return fallback.getEvent(eventId);
    },
    async getMarkets(eventId) {
      const event = externalEvents.get(eventId);
      if (!event) return fallback.getMarkets(eventId);
      const best = bestH2HOdds(event);
      return ['home', 'draw', 'away'].filter((outcome) => best[outcome]).map((outcome) => ({
        id: `market-${event.id}-result`, providerMarketId: `${event.id}:h2h`, type: 'match_result', selectionId: `${event.id}:${outcome}`, providerSelectionId: `${event.id}:${outcome}`, outcome, label: labels[outcome], odds: best[outcome].odds, eventId: event.id, bookmaker: best[outcome].bookmaker,
      }));
    },
    async getQuote(selectionIds = []) {
      const selection = String(selectionIds[0] || '');
      const separator = selection.lastIndexOf(':');
      const eventId = separator < 0 ? '' : selection.slice(0, separator);
      const outcome = separator < 0 ? '' : selection.slice(separator + 1);
      const event = externalEvents.get(eventId);
      if (!event) {
        // Keep fallback/demo quotes in this provider's registry too. The
        // request handler uses this wrapper for both external odds and the
        // local simulator, so a quote created by the fallback must still be
        // accepted by placeBet below.
        const quote = await fallback.getQuote(selectionIds);
        quotes.set(quote.id, quote);
        return quote;
      }
      const best = bestH2HOdds(event);
      const odds = best[outcome]?.odds;
      if (!odds) throw new Error('Selection is not available.');
      const quote = { id: `QUOTE-${eventId}-${outcome}-${Date.now().toString(36)}`, version: 1, eventId, outcome, odds, quotedAt: clock(), expiresAt: new Date(Date.now() + 60_000).toISOString(), source: 'the-odds-api', execution: 'simulated' };
      quotes.set(quote.id, quote);
      return quote;
    },
    async placeBet(request) {
      const quote = quotes.get(request.quoteId);
      if (!quote) throw new Error('Quote expired.');
      if (quote.source === 'the-odds-api') {
        const event = externalEvents.get(quote.eventId);
        const currentOdds = bestH2HOdds(event || {})[quote.outcome]?.odds;
        if (Date.parse(quote.expiresAt) <= Date.now() || !Number.isFinite(currentOdds) || currentOdds !== Number(quote.odds)) {
          throw Object.assign(new Error('Odds changed or the quote expired. Refresh the market and review the new price.'), { statusCode: 409 });
        }
      }
      const providerBetId = `SIM-BET-${Date.now().toString(36).toUpperCase()}`;
      bets.set(providerBetId, { providerBetId, request, status: 'accepted', acceptedAt: clock() });
      return { providerBetId, status: 'accepted', acceptedAt: clock(), quote };
    },
    async getBetStatus(providerBetId) { return bets.get(providerBetId) || null; },
    async getResults(eventId) {
      const event = externalEvents.get(eventId);
      if (!event) return fallback.getResults(eventId);
      return { eventId, status: event.status === 'live_or_started' ? 'live' : 'scheduled', homeScore: null, awayScore: null, fetchedAt: clock(), provider: 'the-odds-api', simulationOnly: true };
    },
  };
  return assertProviderContract(provider);
}
