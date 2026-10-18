import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevelopmentStore } from '../server/store.js';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';
import { createSimulatedSportsbookProvider } from '../src/providers/simulatedSportsbookProvider.js';
import { createTheOddsApiProvider, normalizeTheOddsApiEvent } from '../src/providers/theOddsApiProvider.js';

function event(markets, updatedAt = '2026-10-06T12:00:00.000Z') {
  return {
    id: 'the-odds-api:match-1', provider: 'the-odds-api', providerEventId: 'match-1',
    sportKey: 'soccer_epl', league: 'Premier League', home: 'Home', away: 'Away',
    scheduledAt: '2026-10-07T12:00:00.000Z', status: 'scheduled', fetchedAt: updatedAt,
    markets: markets.map(([bookmaker, prices]) => ({
      key: 'h2h', bookmaker, bookmakerName: bookmaker.toUpperCase(), updatedAt,
      outcomes: ['home', 'draw', 'away'].filter((key) => prices[key]).map((key) => ({ key, name: key, price: prices[key] })),
    })),
  };
}

function provider(feed, store) {
  return createSimulatedSportsbookProvider({ feed, store, fallback: createMockSportsbookProvider(), refreshIntervalMs: 1, liveMaxAgeMs: Infinity, preMatchMaxAgeMs: Infinity });
}

test('missing upstream quote timestamp remains unknown instead of inheriting the fetch time', () => {
  const fetchedAt = '2026-10-06T12:00:00.000Z';
  const normalized = normalizeTheOddsApiEvent({
    id: 'event-1', home_team: 'Home', away_team: 'Away', bookmakers: [{ key: 'a-book', markets: [{ key: 'h2h', outcomes: [{ name: 'Home', price: 2 }] }] }],
  }, fetchedAt);
  assert.equal(normalized.fetchedAt, fetchedAt);
  assert.equal(normalized.markets[0].updatedAt, null);
});

test('The Odds API failures are classified without exposing credentials or response bodies', async () => {
  for (const [status, code] of [[401, 'provider-auth'], [403, 'provider-access'], [429, 'provider-rate-limit'], [503, 'provider-upstream']]) {
    const provider = createTheOddsApiProvider({ apiKey: 'test-only-key', baseUrl: 'https://odds.invalid/v4', fetchImpl: async () => new Response('sensitive upstream body', { status }) });
    await assert.rejects(provider.getEvents(), (error) => error.providerFailureCode === code && !error.message.includes('sensitive') && !error.message.includes('test-only-key'));
  }
  const exhausted = createTheOddsApiProvider({ apiKey: 'test-only-key', baseUrl: 'https://odds.invalid/v4', fetchImpl: async () => new Response(JSON.stringify({ error_code: 'OUT_OF_USAGE_CREDITS', message: 'private provider text' }), { status: 401 }) });
  await assert.rejects(exhausted.getEvents(), (error) => error.providerFailureCode === 'provider-quota' && error.statusCode === 503 && !error.message.includes('private provider text'));
  const offline = createTheOddsApiProvider({ apiKey: 'test-only-key', fetchImpl: async () => { throw new TypeError('network details'); } });
  await assert.rejects(offline.getEvents(), (error) => error.providerFailureCode === 'provider-network' && !error.message.includes('network details'));
  const missing = createTheOddsApiProvider({ apiKey: '', fetchImpl: async () => { throw new Error('should not fetch'); } });
  await assert.rejects(missing.getEvents(), (error) => error.providerFailureCode === 'provider-configuration');
});

test('event, chart, markets and quote use one complete bookmaker; history survives restart', async () => {
  const store = createDevelopmentStore({ persist: false });
  let current = event([
    ['z-book', { home: 9, draw: 9, away: 9 }],
    ['a-book', { home: 2, draw: 3, away: 4 }],
  ]);
  const feed = { getEvents: async () => [current] };
  let sportsbook = provider(feed, store);
  let [match] = await sportsbook.getEvents();
  assert.deepEqual(match.odds, { home: 2, draw: 3, away: 4 });
  assert.deepEqual(match.oddsBookmakers, ['A-BOOK']);
  assert.equal(match.probabilityHistory.length, 1);
  assert.equal(match.probabilityHistory[0].home, 46.15);
  assert.deepEqual((await sportsbook.getMarkets(match.id)).map((market) => market.odds), [2, 3, 4]);
  assert.equal((await sportsbook.getQuote([`${match.id}:home`])).bookmakerKey, 'a-book');

  current = event([['a-book', { home: 2.2, draw: 3.1, away: 3.8 }]], '2026-10-06T12:01:00.000Z');
  sportsbook = provider(feed, store);
  [match] = await sportsbook.getEvents();
  assert.equal(match.probabilityHistory.length, 2);
  assert.equal((await sportsbook.getEvent(match.id)).probabilityHistory.length, 2);
  assert.match(match.historySource, /A-BOOK/);
});

test('incomplete 1X2 has no offer and changing bookmaker invalidates an outstanding quote', async () => {
  const store = createDevelopmentStore({ persist: false });
  let current = event([['a-book', { home: 2, draw: 3, away: 4 }]]);
  const sportsbook = provider({ getEvents: async () => [current] }, store);
  await sportsbook.getEvents();
  const quote = await sportsbook.getQuote(['the-odds-api:match-1:home']);

  current = event([['b-book', { home: 2, draw: 3, away: 4 }]], '2026-10-06T12:01:00.000Z');
  await new Promise((resolve) => setTimeout(resolve, 3));
  await sportsbook.getEvents();
  await assert.rejects(sportsbook.placeBet({ quoteId: quote.id, stake: 5 }), /Odds changed/);

  current = event([['b-book', { home: 2, draw: 3 }]], '2026-10-06T12:02:00.000Z');
  await new Promise((resolve) => setTimeout(resolve, 3));
  const [match] = await sportsbook.getEvents();
  assert.equal(match.marketAvailable, false);
  assert.deepEqual(match.odds, { home: null, draw: null, away: null });
  assert.deepEqual(await sportsbook.getMarkets(match.id), []);
  await assert.rejects(sportsbook.getQuote([`${match.id}:home`]), /unavailable/);
});

test('in-play odds inferred only from kickoff are visible but cannot be quoted as verified live markets', async () => {
  const store = createDevelopmentStore({ persist: false });
  const live = event([['a-book', { home: 2, draw: 3, away: 4 }]]);
  live.status = 'live_or_started';
  const sportsbook = provider({ getEvents: async () => [live] }, store);
  const [match] = await sportsbook.getEvents();
  assert.equal(match.status, 'live');
  assert.equal(match.matchStateVerified, false);
  assert.equal(match.matchStateSource, 'kickoff-time inference');
  assert.equal(match.marketAvailable, false);
  assert.equal(match.marketStatus, 'unverified-live');
  assert.equal(match.marketUnavailableReason, 'match-state-unverified');
  assert.deepEqual(match.odds, { home: 2, draw: 3, away: 4 });
  assert.deepEqual(await sportsbook.getMarkets(match.id), []);
  await assert.rejects(sportsbook.getQuote([`${match.id}:home`]), /Live match status is not verified/i);
});

test('a pre-match quote is rejected if the event transitions to unverified in-play before acceptance', async () => {
  const store = createDevelopmentStore({ persist: false });
  let current = event([['a-book', { home: 2, draw: 3, away: 4 }]]);
  const sportsbook = provider({ getEvents: async () => [current] }, store);
  const [prematch] = await sportsbook.getEvents();
  const quote = await sportsbook.getQuote([`${prematch.id}:home`]);
  current = event([['a-book', { home: 2, draw: 3, away: 4 }]], '2026-10-06T12:01:00.000Z');
  current.status = 'live_or_started';
  await new Promise((resolve) => setTimeout(resolve, 3));
  await sportsbook.getEvents();
  await assert.rejects(sportsbook.placeBet({ quoteId: quote.id, stake: 5 }), /Live match status is not verified/i);
});

test('live feed outage pauses immediately while far pre-match odds get a bounded recovery window', async () => {
  const base = Date.parse('2026-10-06T12:00:00.000Z');
  let nowMs = base;
  const store = createDevelopmentStore({ persist: false });
  const liveEvent = event([['a-book', { home: 2, draw: 3, away: 4 }]], new Date(base).toISOString());
  liveEvent.scheduledAt = new Date(base + 60 * 60_000).toISOString();
  let failRefresh = false;
  const feed = { getEvents: async () => {
    if (failRefresh) throw new Error('upstream disconnected');
    return [liveEvent];
  } };
  const sportsbook = createSimulatedSportsbookProvider({
    feed, store, fallback: createMockSportsbookProvider(), refreshIntervalMs: 1_000,
    liveMaxAgeMs: 5_000, preMatchMaxAgeMs: 10_000, wallNow: () => nowMs,
  });
  let [match] = await sportsbook.getEvents();
  assert.equal(match.marketAvailable, true);
  const liveQuote = await sportsbook.getQuote([`${match.id}:home`]);
  failRefresh = true;
  nowMs += 1_001;
  [match] = await sportsbook.getEvents();
  assert.equal(match.marketAvailable, false);
  assert.equal(match.marketStatus, 'stale');
  await assert.rejects(sportsbook.getQuote([`${match.id}:home`]), /feed is disconnected|stale/i);
  await assert.rejects(sportsbook.placeBet({ quoteId: liveQuote.id, stake: 5 }), /unavailable|stale/i);

  nowMs = base;
  failRefresh = false;
  const prematch = event([['a-book', { home: 2, draw: 3, away: 4 }]], new Date(base).toISOString());
  prematch.scheduledAt = new Date(base + 4 * 60 * 60_000).toISOString();
  const prematchStore = createDevelopmentStore({ persist: false });
  const prematchProvider = createSimulatedSportsbookProvider({
    feed: { getEvents: async () => {
      if (failRefresh) throw new Error('upstream disconnected');
      return [prematch];
    } },
    store: prematchStore, fallback: createMockSportsbookProvider(), refreshIntervalMs: 1_000,
    liveMaxAgeMs: 5_000, preMatchMaxAgeMs: 10_000, wallNow: () => nowMs,
  });
  await prematchProvider.getEvents();
  failRefresh = true;
  nowMs = base + 1_001;
  [match] = await prematchProvider.getEvents();
  assert.equal(match.marketAvailable, true);
  nowMs = base + 10_001;
  [match] = await prematchProvider.getEvents();
  assert.equal(match.marketAvailable, false);
  assert.equal(match.marketStatus, 'stale');
});

test('stale cached prices report the upstream refresh failure and attempt/success timestamps', async () => {
  const base = Date.parse('2026-10-06T12:00:00.000Z');
  let nowMs = base;
  const cached = event([['a-book', { home: 2, draw: 3, away: 4 }]], new Date(base).toISOString());
  cached.scheduledAt = new Date(base + 4 * 60 * 60_000).toISOString();
  let fail = false;
  const sportsbook = createSimulatedSportsbookProvider({
    feed: { getEvents: async () => {
      if (fail) throw Object.assign(new Error('private provider response'), { statusCode: 502, providerFailureCode: 'provider-auth' });
      return [cached];
    } },
    store: createDevelopmentStore({ persist: false }), fallback: createMockSportsbookProvider(),
    refreshIntervalMs: 1_000, preMatchMaxAgeMs: 10_000, liveMaxAgeMs: 5_000, wallNow: () => nowMs,
  });
  await sportsbook.getEvents();
  fail = true;
  nowMs += 11_000;
  const [match] = await sportsbook.getEvents();
  assert.equal(match.marketAvailable, false);
  assert.equal(match.marketUnavailableReason, 'provider-auth');
  assert.equal(match.feedLastRefreshAttemptAt, new Date(nowMs).toISOString());
  assert.equal(match.feedLastRefreshSuccessAt, new Date(base).toISOString());
  assert.equal(match.marketUpdatedAt, new Date(base).toISOString());
});

test('a cold provider restores saved odds after restart when the upstream feed is unavailable', async () => {
  const base = Date.parse('2026-10-06T12:00:00.000Z');
  let nowMs = base;
  const store = createDevelopmentStore({ persist: false });
  const saved = event([['a-book', { home: 2, draw: 3, away: 4 }]], new Date(base).toISOString());
  saved.scheduledAt = new Date(base + 4 * 60 * 60_000).toISOString();
  await store.saveSportsbookSnapshots([saved]);
  const readSnapshots = store.sportsbookSnapshots.bind(store);
  store.sportsbookSnapshots = async (options) => (await readSnapshots(options)).map(({ providerEventId, ...row }) => ({ ...row, eventId: providerEventId }));
  nowMs += 11_000;
  const restartedProvider = createSimulatedSportsbookProvider({
    feed: { getEvents: async () => { throw Object.assign(new Error('upstream unauthorized'), { statusCode: 502, providerFailureCode: 'provider-auth' }); } },
    store, fallback: createMockSportsbookProvider(), refreshIntervalMs: 1_000,
    liveMaxAgeMs: 5_000, preMatchMaxAgeMs: 10_000, wallNow: () => nowMs,
  });
  const [match] = await restartedProvider.getEvents();
  assert.equal(match.id, saved.id);
  assert.deepEqual(match.odds, { home: 2, draw: 3, away: 4 });
  assert.equal(match.marketAvailable, false);
  assert.equal(match.marketUnavailableReason, 'provider-auth');
  assert.equal(match.feedLastRefreshSuccessAt, new Date(base).toISOString());
});

test('a fresh feed receipt does not make an old bookmaker quote fresh', async () => {
  const now = Date.parse('2026-10-06T12:05:00.000Z');
  const oldQuote = event([['a-book', { home: 2, draw: 3, away: 4 }]], '2026-10-06T12:00:00.000Z');
  oldQuote.scheduledAt = '2026-10-20T12:00:00.000Z';
  let feedFetch = 0;
  const sportsbook = createSimulatedSportsbookProvider({
    feed: { getEvents: async () => { feedFetch += 1; return [{ ...oldQuote, fetchedAt: new Date(now).toISOString() }]; } },
    store: createDevelopmentStore({ persist: false }), fallback: createMockSportsbookProvider(),
    refreshIntervalMs: 1, preMatchMaxAgeMs: 60_000, wallNow: () => now,
  });
  const [match] = await sportsbook.getEvents();
  assert.equal(feedFetch, 1);
  assert.equal(match.feedAgeMs, 0);
  assert.equal(match.quoteAgeMs, 5 * 60_000);
  assert.equal(match.marketAvailable, false);
  assert.equal(match.marketStatus, 'stale');
  await assert.rejects(sportsbook.getQuote([`${match.id}:home`]), /stale/i);
});
