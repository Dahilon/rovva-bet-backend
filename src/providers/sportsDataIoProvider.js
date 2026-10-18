const DEFAULT_BASE_URL = 'https://api.sportsdata.io';

function pathSegment(value, name, pattern = /^[A-Za-z0-9_-]{1,40}$/) {
  const text = String(value ?? '').trim();
  if (!pattern.test(text)) throw Object.assign(new Error(`Invalid ${name}.`), { statusCode: 400 });
  return encodeURIComponent(text);
}

function isoDate(value) {
  const text = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
    throw Object.assign(new Error('Date must use YYYY-MM-DD.'), { statusCode: 400 });
  }
  return text;
}

export function createSportsDataIoProvider({
  apiKey = process.env.SPORTSDATAIO_API_KEY,
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = globalThis.fetch,
  requestTimeoutMs = Number(process.env.SPORTSDATAIO_REQUEST_TIMEOUT_MS) || 8_000,
} = {}) {
  const configured = Boolean(String(apiKey || '').trim());

  async function request(path) {
    if (!configured) throw Object.assign(new Error('SportsDataIO API key is not configured.'), { statusCode: 503, providerFailureCode: 'provider-configuration' });
    if (typeof fetchImpl !== 'function') throw Object.assign(new Error('Fetch is unavailable.'), { statusCode: 503 });
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, {
        headers: { Accept: 'application/json', 'Ocp-Apim-Subscription-Key': apiKey },
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      const timeout = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw Object.assign(new Error(timeout ? 'SportsDataIO request timed out.' : 'Could not connect to SportsDataIO.'), {
        statusCode: 502,
        providerFailureCode: timeout ? 'provider-timeout' : 'provider-network',
      });
    }

    if (!response.ok) {
      const code = response.status === 401 ? 'provider-auth' : response.status === 403 ? 'provider-access' : response.status === 429 ? 'provider-rate-limit' : 'provider-error';
      throw Object.assign(new Error(`SportsDataIO request failed (${response.status}).`), { statusCode: response.status === 429 ? 429 : 502, providerFailureCode: code });
    }
    let payload;
    try { payload = await response.json(); } catch {
      throw Object.assign(new Error('SportsDataIO returned invalid JSON.'), { statusCode: 502, providerFailureCode: 'provider-invalid-response' });
    }
    return payload;
  }

  return {
    id: 'sportsdataio',
    isConfigured: () => configured,
    getSoccerGamesByDate: ({ competition = '3', date }) => request(`/v4/soccer/scores/json/GamesByDate/${pathSegment(competition, 'competition')}/${isoDate(date)}`),
    getSoccerBettingEventsByDate: ({ competition = '3', date }) => request(`/v4/soccer/odds/json/BettingEventsByDate/${pathSegment(competition, 'competition')}/${isoDate(date)}`),
    getSoccerBettingMarkets: ({ competition = '3', eventId }) => request(`/v4/soccer/odds/json/BettingMarkets/${pathSegment(competition, 'competition')}/${pathSegment(eventId, 'event ID', /^\d{1,20}$/)}`),
    getNflSchedule: ({ season }) => request(`/v3/nfl/scores/json/Schedules/${pathSegment(season, 'season', /^20\d{2}(REG|PRE|POST|STAR)$/)}`),
    getNbaCurrentSeason: () => request('/v3/nba/scores/json/CurrentSeason'),
  };
}
