import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockSportsbookProvider } from './src/providers/mockSportsbookProvider.js';
import { createSimulationClock } from './src/domain/simulationClock.js';
import { normalizeFootballDataFixture } from './src/providers/footballDataProvider.js';

test('mock sportsbook provides deterministic markets and expiring quotes', async () => {
  const clock = createSimulationClock('2026-09-27T12:00:00.000Z');
  const provider = createMockSportsbookProvider({ clock });
  const markets = await provider.getMarkets('st-george-bunna');
  assert.equal(markets.length, 3);
  const quote = await provider.getQuote(['st-george-bunna:home']);
  assert.equal(quote.odds, 2.1);
  clock.advanceBy(61_000);
  await assert.rejects(() => provider.placeBet({ quoteId: quote.id }), /expired/);
});

test('football-data fixtures normalize to provider-neutral events', () => {
  const event = normalizeFootballDataFixture({ id: 42, competition: { id: 2001, name: 'Demo League' }, teams: { home: { name: 'Home FC' }, away: { name: 'Away FC' } }, utcDate: '2026-09-27T18:00:00Z', status: 'FINISHED', score: { fullTime: { home: 2, away: 1 } } }, { fetchedAt: '2026-09-27T19:00:00Z' });
  assert.deepEqual(event, { id: 'football-data:42', provider: 'football-data', providerEventId: '42', competitionId: '2001', competitionName: 'Demo League', homeTeam: 'Home FC', awayTeam: 'Away FC', scheduledAt: '2026-09-27T18:00:00Z', status: 'FINISHED', homeScore: 2, awayScore: 1, lastUpdatedAt: '2026-09-27T19:00:00Z', fetchedAt: '2026-09-27T19:00:00Z' });
});
