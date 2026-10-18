import test from 'node:test';
import assert from 'node:assert/strict';
import { createSportsDataIoProvider } from '../src/providers/sportsDataIoProvider.js';

test('SportsDataIO requests use the server-side subscription header and documented soccer paths', async () => {
  const calls = [];
  const provider = createSportsDataIoProvider({
    apiKey: 'test-secret',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify([{ GameId: 42 }]), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  assert.deepEqual(await provider.getSoccerGamesByDate({ competition: '3', date: '2025-11-04' }), [{ GameId: 42 }]);
  assert.equal(calls[0].url, 'https://api.sportsdata.io/v4/soccer/scores/json/GamesByDate/3/2025-11-04');
  assert.equal(calls[0].options.headers['Ocp-Apim-Subscription-Key'], 'test-secret');
  assert.equal(new URL(calls[0].url).search, '', 'the credential is never added to the URL');
});

test('SportsDataIO provider supports odds and sport-specific schedules without claiming Global API access', async () => {
  const paths = [];
  const provider = createSportsDataIoProvider({ apiKey: 'test-secret', fetchImpl: async (url) => {
    paths.push(new URL(url).pathname);
    return new Response('[]', { status: 200 });
  } });
  await provider.getSoccerBettingEventsByDate({ date: '2025-11-04' });
  await provider.getSoccerBettingMarkets({ competition: '3', eventId: '12345' });
  await provider.getNflSchedule({ season: '2026REG' });
  assert.deepEqual(paths, [
    '/v4/soccer/odds/json/BettingEventsByDate/3/2025-11-04',
    '/v4/soccer/odds/json/BettingMarkets/3/12345',
    '/v3/nfl/scores/json/Schedules/2026REG',
  ]);
});

test('SportsDataIO provider fails closed when unconfigured and validates path parameters', async () => {
  const unconfigured = createSportsDataIoProvider({ apiKey: '', fetchImpl: async () => { throw new Error('must not fetch'); } });
  await assert.rejects(unconfigured.getNbaCurrentSeason(), { statusCode: 503, providerFailureCode: 'provider-configuration' });

  const provider = createSportsDataIoProvider({ apiKey: 'test-secret', fetchImpl: async () => new Response('[]', { status: 200 }) });
  assert.throws(() => provider.getSoccerGamesByDate({ competition: '../bad', date: '2025-11-04' }), { statusCode: 400 });
  assert.throws(() => provider.getSoccerGamesByDate({ competition: '3', date: '2025-99-99' }), { statusCode: 400 });
  assert.throws(() => provider.getNflSchedule({ season: 'latest' }), { statusCode: 400 });
});

test('SportsDataIO provider does not relay upstream error bodies or credentials', async () => {
  const provider = createSportsDataIoProvider({ apiKey: 'test-secret', fetchImpl: async () => new Response('sensitive upstream detail', { status: 403 }) });
  await assert.rejects(provider.getNbaCurrentSeason(), error => {
    assert.equal(error.statusCode, 502);
    assert.equal(error.providerFailureCode, 'provider-access');
    assert.doesNotMatch(error.message, /sensitive|test-secret/);
    return true;
  });
});
