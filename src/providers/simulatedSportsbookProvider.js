import { assertProviderContract } from './contracts.js';

const labels = { home: 'Home win', draw: 'Draw', away: 'Away win' };

function completeH2HOffer(event) {
  // A displayed 1X2 offer must come from one bookmaker, not the best
  // independently selected price for each outcome.
  return (event?.markets || []).filter((market) => {
    if (market.key !== 'h2h' || !market.bookmaker) return false;
    const outcomes = new Map(market.outcomes?.map((outcome) => [outcome.key, Number(outcome.price)]));
    return ['home', 'draw', 'away'].every((key) => Number.isFinite(outcomes.get(key)) && outcomes.get(key) > 1);
  }).sort((a, b) => String(a.bookmaker).localeCompare(String(b.bookmaker)))[0] || null;
}

function offerOdds(market) {
  return Object.fromEntries((market?.outcomes || []).map((outcome) => [outcome.key, Number(outcome.price)]));
}

function freshnessFor(event, { nowMs, receivedAtMs, refreshFailedAt, refreshFailureCode, lastRefreshAttemptAt, lastRefreshSuccessAt, liveMaxAgeMs, preMatchMaxAgeMs }) {
  const kickoffMs = Date.parse(event.scheduledAt || '');
  const startedOrNearKickoff = !Number.isFinite(kickoffMs) || kickoffMs <= nowMs + 2 * 60 * 60 * 1000;
  const eventReceivedAt = Date.parse(event.fetchedAt || '');
  const receivedMs = Number.isFinite(eventReceivedAt) ? eventReceivedAt : receivedAtMs;
  const marketUpdatedMs = Date.parse(event.markets?.find((market) => market.key === 'h2h')?.updatedAt || '');
  const feedAgeMs = Number.isFinite(receivedMs) ? Math.max(0, nowMs - receivedMs) : Infinity;
  const quoteAgeMs = Number.isFinite(marketUpdatedMs) ? Math.max(0, nowMs - marketUpdatedMs) : Infinity;
  const maxAgeMs = startedOrNearKickoff ? liveMaxAgeMs : preMatchMaxAgeMs;
  const failedSinceLastSuccess = refreshFailedAt > receivedMs;
  const pausedForOutage = failedSinceLastSuccess && startedOrNearKickoff;
  return { feedAgeMs, quoteAgeMs, receivedMs, marketUpdatedMs, stale: quoteAgeMs > maxAgeMs || pausedForOutage, pausedForOutage, refreshFailureCode, lastRefreshAttemptAt, lastRefreshSuccessAt };
}

function toRovvaEvent(event, probabilityHistory = [], freshnessOptions) {
  const offer = completeH2HOffer(event);
  const odds = offerOdds(offer);
  const freshness = freshnessFor(event, freshnessOptions);
  // The Odds API's commence-time inference is not an authoritative live clock or
  // match-state feed. Keep in-play prices visible, but do not accept a wager on
  // them until a verified match-state provider is connected.
  const liveStateUnverified = event.status === 'live_or_started';
  const marketAvailable = Boolean(offer) && !freshness.stale && !liveStateUnverified;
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
    matchStateVerified: liveStateUnverified ? false : null,
    matchStateSource: liveStateUnverified ? 'kickoff-time inference' : null,
    markets: event.markets?.length || 0,
    odds: { home: odds.home || null, draw: odds.draw || null, away: odds.away || null },
    oddsSource: offer ? `The Odds API · ${offer.bookmakerName || offer.bookmaker}` : 'The Odds API · no complete 1X2 offer',
    oddsBookmakers: offer ? [offer.bookmakerName || offer.bookmaker] : [],
    marketAvailable,
    marketStatus: !offer ? 'unavailable' : liveStateUnverified ? 'unverified-live' : freshness.stale ? 'stale' : 'open',
    marketUnavailableReason: !offer ? 'incomplete-1x2' : liveStateUnverified ? 'match-state-unverified' : freshness.stale ? freshness.refreshFailureCode || (freshness.pausedForOutage ? 'feed-outage' : 'feed-stale') : null,
    feedFetchedAt: Number.isFinite(freshness.receivedMs) ? new Date(freshness.receivedMs).toISOString() : null,
    feedAgeMs: Number.isFinite(freshness.feedAgeMs) ? freshness.feedAgeMs : null,
    quoteAgeMs: Number.isFinite(freshness.quoteAgeMs) ? freshness.quoteAgeMs : null,
    feedLastRefreshAttemptAt: freshness.lastRefreshAttemptAt || null,
    feedLastRefreshSuccessAt: freshness.lastRefreshSuccessAt || null,
    marketUpdatedAt: offer?.updatedAt || null,
    probabilityHistory,
    historyKind: probabilityHistory.length ? 'observed' : null,
    historySource: probabilityHistory.length ? `Observed ${offer?.bookmakerName || offer?.bookmaker || 'bookmaker'} odds snapshots` : null,
  };
}

function observedHistory(rows, event, offer) {
  if (!offer) return [];
  const latestOfferTime = Date.parse(offer.updatedAt || event.fetchedAt);
  const observations = new Map();
  for (const row of rows) {
    if (row.providerEventId !== event.providerEventId || row.marketKey !== 'h2h' || row.bookmakerKey !== offer.bookmaker || !['home', 'draw', 'away'].includes(row.outcomeKey)) continue;
    const millis = typeof row.observedAt === 'number' ? row.observedAt * 1000 : Date.parse(row.observedAt);
    if (!Number.isFinite(millis) || Number.isFinite(latestOfferTime) && millis > latestOfferTime) continue;
    const time = Math.floor(millis / 1000);
    const point = observations.get(time) || { time };
    point[row.outcomeKey] = Number(row.decimalOdds);
    observations.set(time, point);
  }
  return [...observations.values()].sort((a, b) => a.time - b.time).filter((point) => ['home', 'draw', 'away'].every((key) => Number.isFinite(point[key]) && point[key] > 1)).map((point) => {
    const total = 1 / point.home + 1 / point.draw + 1 / point.away;
    return { time: point.time, home: Number((100 / point.home / total).toFixed(2)), draw: Number((100 / point.draw / total).toFixed(2)), away: Number((100 / point.away / total).toFixed(2)) };
  }).slice(-1000);
}

export function createSimulatedSportsbookProvider({ feed, fallback, store, sport = process.env.ROVVA_SPORT_KEY || 'soccer_epl', regions = process.env.ROVVA_ODDS_REGIONS || 'uk,eu', markets = process.env.ROVVA_ODDS_MARKETS || 'h2h', refreshIntervalMs = Number(process.env.ROVVA_ODDS_REFRESH_INTERVAL_MS) || 60_000, quotaRetryMs = Number(process.env.ROVVA_ODDS_QUOTA_RETRY_MS) || 15 * 60_000, liveMaxAgeMs = Math.max((Number(process.env.ROVVA_ODDS_REFRESH_INTERVAL_MS) || 60_000) * 2, 30_000), preMatchMaxAgeMs = Number(process.env.ROVVA_PREMATCH_ODDS_MAX_AGE_MS) || 10 * 60_000, wallNow = Date.now } = {}) {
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
  let eventRefreshFailureCode = null;
  let eventRefreshRetryAt = 0;
  let eventRefreshAttemptAt = null;
  let eventRefreshSuccessAt = null;

  function freshnessOptions(event) {
    const parsedAt = Date.parse(event.fetchedAt || '');
    return { nowMs: wallNow(), receivedAtMs: Number.isFinite(parsedAt) ? parsedAt : eventCacheUpdatedAt, refreshFailedAt: eventRefreshFailedAt, refreshFailureCode: eventRefreshFailureCode, lastRefreshAttemptAt: eventRefreshAttemptAt, lastRefreshSuccessAt: eventRefreshSuccessAt, liveMaxAgeMs, preMatchMaxAgeMs };
  }

  function eventView(event) {
    return toRovvaEvent(event, eventHistory.get(event.id) || [], freshnessOptions(event));
  }

  function toTimestamp(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value * 1000).toISOString();
    const parsed = Date.parse(value || '');
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
  }

  async function restoreCachedEvents() {
    if (eventCache.length || !store?.sportsbookSnapshots) return;
    try {
      const rows = await store.sportsbookSnapshots({ provider: 'the-odds-api', limit: 20_000 });
      const grouped = new Map();
      for (const row of rows) {
        const providerEventId = row.providerEventId || row.eventId;
        if (!providerEventId || !row.marketKey || !row.bookmakerKey || !row.outcomeKey || !Number.isFinite(Number(row.decimalOdds))) continue;
        const event = grouped.get(providerEventId) || {
          id: `the-odds-api:${providerEventId}`, provider: 'the-odds-api', providerEventId,
          sportKey: row.sportKey || null, league: row.league || null, home: row.home || null, away: row.away || null,
          scheduledAt: row.scheduledAt || null, markets: [], fetchedAt: null, _markets: new Map(), _fetchedAtMs: 0,
        };
        const fetchAt = toTimestamp(row.fetchedAt);
        if (fetchAt && Date.parse(fetchAt) > event._fetchedAtMs) {
          event._fetchedAtMs = Date.parse(fetchAt);
          event.fetchedAt = fetchAt;
        }
        const marketKey = `${row.marketKey}:${row.bookmakerKey}`;
        const market = event._markets.get(marketKey) || {
          key: row.marketKey, bookmaker: row.bookmakerKey, bookmakerName: row.bookmakerName || row.bookmakerKey,
          updatedAt: null, outcomes: [], _outcomes: new Map(), _oldestQuoteMs: Infinity,
        };
        if (!market._outcomes.has(row.outcomeKey)) {
          market._outcomes.set(row.outcomeKey, true);
          market.outcomes.push({ key: row.outcomeKey, name: row.outcomeName || row.outcomeKey, price: Number(row.decimalOdds), point: row.point ?? null });
          const observedAt = toTimestamp(row.observedAt);
          if (observedAt && Date.parse(observedAt) < market._oldestQuoteMs) {
            market._oldestQuoteMs = Date.parse(observedAt);
            market.updatedAt = observedAt;
          }
        }
        event._markets.set(marketKey, market);
        grouped.set(providerEventId, event);
      }

      const restored = [];
      for (const event of grouped.values()) {
        event.markets = [...event._markets.values()].map(({ _outcomes, _oldestQuoteMs, ...market }) => market);
        delete event._markets;
        delete event._fetchedAtMs;
        event.status = event.scheduledAt && Date.parse(event.scheduledAt) <= wallNow() ? 'live_or_started' : 'scheduled';
        if (!completeH2HOffer(event)) continue;
        restored.push(event);
        externalEvents.set(event.id, event);
        const offer = completeH2HOffer(event);
        eventHistory.set(event.id, observedHistory(rows, event, offer));
      }
      eventCache = restored;
      if (restored.length) {
        const latestReceipt = Math.max(...restored.map((event) => Date.parse(event.fetchedAt || '')).filter(Number.isFinite));
        if (Number.isFinite(latestReceipt)) eventRefreshSuccessAt = new Date(latestReceipt).toISOString();
      }
    } catch (error) {
      console.error('[odds-feed] could not restore saved odds snapshot');
    }
  }

  const provider = {
    name: externalEnabled ? 'The Odds API sportsbook feed (simulated execution)' : 'MockSportsbookProvider',
    mode: externalEnabled ? 'external-odds-fake-money' : 'mock',
    live: externalEnabled,
    async getEvents() {
      if (!externalEnabled) return fallback.getEvents();
      if (eventCacheUpdatedAt && wallNow() - eventCacheUpdatedAt < refreshIntervalMs) return eventCache.map(eventView);
      if (eventRefreshRetryAt && wallNow() < eventRefreshRetryAt) {
        if (eventCache.length) return eventCache.map(eventView);
        throw Object.assign(new Error('The sportsbook feed is temporarily unavailable.'), { statusCode: 503 });
      }
      if (!eventRefresh) {
        eventRefresh = (async () => {
          eventRefreshAttemptAt = new Date(wallNow()).toISOString();
          try {
            const fetched = await feed.getEvents({ sport, regions, markets });
            const selected = fetched.map((event) => {
              const offer = completeH2HOffer(event);
              return { ...event, markets: offer ? [offer] : [] };
            });
            if (store && selected.length) await store.saveSportsbookSnapshots(selected);
            const rows = store ? await store.sportsbookSnapshots({ provider: 'the-odds-api', limit: 20000 }) : [];
            externalEvents.clear();
            eventHistory.clear();
            for (const event of fetched) {
              externalEvents.set(event.id, event);
              const offer = completeH2HOffer(event);
              eventHistory.set(event.id, observedHistory(rows, event, offer));
            }
            eventCache = fetched;
            eventCacheUpdatedAt = wallNow();
            eventRefreshFailedAt = 0;
            eventRefreshFailureCode = null;
            eventRefreshRetryAt = 0;
            eventRefreshSuccessAt = new Date(eventCacheUpdatedAt).toISOString();
            return eventCache.map(eventView);
          } catch (error) {
            eventRefreshFailedAt = wallNow();
            eventRefreshFailureCode = error?.providerFailureCode || (error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'provider-timeout' : error?.statusCode === 429 ? 'provider-rate-limit' : 'provider-error');
            eventRefreshRetryAt = eventRefreshFailedAt + (eventRefreshFailureCode === 'provider-quota' ? quotaRetryMs : refreshIntervalMs);
            console.error(`[odds-feed] refresh failed (${eventRefreshFailureCode})`);
            await restoreCachedEvents();
            throw error;
          }
        })();
      }
      try { return await eventRefresh; }
      catch (error) {
        if (eventCache.length) return eventCache.map(eventView);
        throw error;
      }
      finally { eventRefresh = null; }
    },
    async getEvent(eventId) {
      await this.getEvents();
      const event = externalEvents.get(eventId);
      if (event) return eventView(event);
      return fallback.getEvent(eventId);
    },
    async getMarkets(eventId) {
      await this.getEvents();
      const event = externalEvents.get(eventId);
      if (!event) return fallback.getMarkets(eventId);
      const offer = completeH2HOffer(event);
      if (!offer || !eventView(event).marketAvailable) return [];
      const odds = offerOdds(offer);
      return ['home', 'draw', 'away'].map((outcome) => ({
        id: `market-${event.id}-result`, providerMarketId: `${event.id}:h2h`, type: 'match_result', selectionId: `${event.id}:${outcome}`, providerSelectionId: `${event.id}:${outcome}`, outcome, label: labels[outcome], odds: odds[outcome], eventId: event.id, bookmaker: offer.bookmakerName || offer.bookmaker,
      }));
    },
    async getQuote(selectionIds = []) {
      await this.getEvents();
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
      const offer = completeH2HOffer(event);
      const odds = offerOdds(offer)[outcome];
      const viewed = eventView(event);
      if (!odds || !viewed.marketAvailable) {
        const message = viewed.marketUnavailableReason === 'incomplete-1x2'
          ? 'Complete 1X2 odds are unavailable.'
          : viewed.marketUnavailableReason === 'match-state-unverified'
            ? 'Live match status is not verified. Betting is paused.'
            : 'Odds are stale or the feed is disconnected. Betting is paused.';
        throw Object.assign(new Error(message), { statusCode: 409 });
      }
      const quote = { id: `QUOTE-${eventId}-${outcome}-${wallNow().toString(36)}`, version: 1, eventId, outcome, odds, bookmakerKey: offer.bookmaker, sourceFetchedAt: viewed.feedFetchedAt, marketUpdatedAt: offer.updatedAt || null, quotedAt: clock(), expiresAt: new Date(wallNow() + 60_000).toISOString(), source: 'the-odds-api', execution: 'simulated' };
      quotes.set(quote.id, quote);
      return quote;
    },
    async validateBetQuote(request) {
      await this.getEvents();
      const quote = quotes.get(request.quoteId);
      if (!quote) throw new Error('Quote expired.');
      if (quote.source === 'the-odds-api') {
        const event = externalEvents.get(quote.eventId);
        const offer = completeH2HOffer(event);
        const currentOdds = offerOdds(offer)[quote.outcome];
        const viewed = event ? eventView(event) : null;
        if (!viewed?.marketAvailable) {
          const message = viewed?.marketUnavailableReason === 'match-state-unverified'
            ? 'Live match status is not verified. Betting is paused.'
            : 'Odds are stale or the feed is disconnected. Betting is paused.';
          throw Object.assign(new Error(message), { statusCode: 409 });
        }
        if (Date.parse(quote.expiresAt) <= wallNow() || offer?.bookmaker !== quote.bookmakerKey || !Number.isFinite(currentOdds) || currentOdds !== Number(quote.odds)) {
          throw Object.assign(new Error('Odds changed or the quote expired. Refresh the market and review the new price.'), { statusCode: 409 });
        }
      }
      return { valid: true, quote };
    },
    async placeBet(request) {
      const { quote } = await this.validateBetQuote(request);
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
