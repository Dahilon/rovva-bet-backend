import { readJson, writeJson } from '../history/archive.js';

// Acquisition-only adapter. It has no wallet, bet acceptance or risk authority.
export function createOddsPapiHistoryProvider({ archive, apiKey = process.env.ODDSPAPI_API_KEY, fetchImpl = fetch, budget = 60, reserve = 20, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (!Number.isFinite(budget) || budget < 0 || !Number.isFinite(reserve) || reserve < 0) throw new Error('Import budget and reserve must be finite nonnegative numbers.');
  let used = 0;
  let allowance = null;
  const lastCalls = new Map();
  async function request(endpoint, params = {}, { fresh = false } = {}) {
    const file = archive.rawFile('oddspapi', endpoint, params);
    if (!fresh) {
      const cached = readJson(file, null);
      if (cached) return cached.payload;
    }
    if (!apiKey) throw new Error('ODDSPAPI_API_KEY is missing in the backend .env');
    const metered = !['/account', '/historical-odds'].includes(endpoint);
    if (endpoint !== '/account' && allowance === null) await request('/account', {}, { fresh: true });
    if (metered && (used >= budget || allowance <= reserve)) throw new Error('Import request budget reached; cached work is preserved.');
    // OddsPapi documents a 2s fixture cooldown. Keep the slower historical
    // and settlement intervals explicit as well so multi-window imports do
    // not burn the account on avoidable 429 responses.
    const cooldown = endpoint === '/fixtures' ? 2100 : endpoint === '/historical-odds' ? 5100 : endpoint === '/settlements' ? 2100 : 1100;
    await sleep(Math.max(0, cooldown - (Date.now() - (lastCalls.get(endpoint) || 0))));
    const url = new URL(`https://api.oddspapi.io/v4${endpoint}`);
    url.searchParams.set('apiKey', apiKey);
    for (const [key, value] of Object.entries(params)) if (value != null) url.searchParams.set(key, String(value));
    lastCalls.set(endpoint, Date.now());
    if (metered) { used++; allowance--; }
    let response;
    try { response = await fetchImpl(url, { signal: AbortSignal.timeout(45000) }); }
    catch { throw new Error(`OddsPapi ${endpoint}: network request failed (credentials redacted).`); }
    // The provider can return a short retry window even when our local
    // endpoint cooldown has elapsed (especially after a resumed import).
    // Retry once without charging another logical request.
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('retry-after'));
      await sleep(Math.max(2100, Number.isFinite(retryAfter) ? retryAfter * 1000 : 2500));
      try { response = await fetchImpl(url, { signal: AbortSignal.timeout(45000) }); }
      catch { throw new Error(`OddsPapi ${endpoint}: network request failed (credentials redacted).`); }
    }
    if (!response.ok) throw new Error(`OddsPapi ${endpoint}: HTTP ${response.status}. Import can be resumed.`);
    const payload = await response.json();
    if (endpoint === '/account') {
      const subscription = payload.subscriptions?.find(x => x.is_active);
      if (!subscription) throw new Error('No active OddsPapi subscription.');
      allowance = Number(subscription.request_limit) - Number(subscription.request_count);
      if (!Number.isFinite(allowance)) throw new Error('Provider quota could not be verified.');
      // Account payloads contain credentials; never cache or return them.
      return { remaining: allowance, limit: subscription.request_limit, sports: subscription.sport_ids };
    }
    writeJson(file, { provider: 'oddspapi', endpoint, params, receivedAt: new Date().toISOString(), payload });
    return payload;
  }
  return {
    id: 'oddspapi',
    usage: () => ({ meteredRequestsThisRun: used, remainingEstimate: allowance, reserve }),
    getCatalogue: kind => request(`/${kind}`),
    getFixtures: query => request('/fixtures', query),
    getHistory: (fixtureId, bookmakers) => {
      if (!bookmakers.length || bookmakers.length > 3) throw new Error('Use one to three bookmakers per history request.');
      return request('/historical-odds', { fixtureId, bookmakers: bookmakers.join(',') });
    },
    getScores: fixtureId => request('/scores', { fixtureId }),
    getSettlements: fixtureId => request('/settlements', { fixtureId }),
  };
}
