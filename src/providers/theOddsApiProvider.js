async function providerError(response) {
  if (response.status === 401) {
    let providerCode = '';
    try {
      const body = await response.clone().json();
      providerCode = String(body.error_code || body.error || '');
    } catch {}
    if (providerCode === 'OUT_OF_USAGE_CREDITS') throw Object.assign(new Error('The Odds API subscription has no usage credits remaining.'), { statusCode: 503, providerFailureCode: 'provider-quota' });
    throw Object.assign(new Error('The Odds API rejected the API key.'), { statusCode: 502, providerFailureCode: 'provider-auth' });
  }
  if (response.status === 403) throw Object.assign(new Error('The Odds API denied access to this request.'), { statusCode: 502, providerFailureCode: 'provider-access' });
  if (response.status === 429) throw Object.assign(new Error('The Odds API quota or rate limit was reached.'), { statusCode: 429, providerFailureCode: 'provider-rate-limit' });
  if (!response.ok) throw Object.assign(new Error(`The Odds API returned HTTP ${response.status}.`), { statusCode: response.status >= 500 ? 502 : 400, providerFailureCode: response.status >= 500 ? 'provider-upstream' : 'provider-request' });
}

function decimalPrice(value) {
  const price = Number(value);
  return Number.isFinite(price) && price > 1 ? price : null;
}

function outcomeKey(name, home, away) {
  const normalized = String(name || '').trim().toLowerCase();
  if (normalized === String(home || '').trim().toLowerCase()) return 'home';
  if (normalized === String(away || '').trim().toLowerCase()) return 'away';
  if (['draw', 'tie', 'x'].includes(normalized)) return 'draw';
  return null;
}

function normalizeEvent(event, fetchedAt) {
  const markets = [];
  for (const bookmaker of event.bookmakers || []) {
    for (const market of bookmaker.markets || []) {
      const outcomes = (market.outcomes || []).map((outcome) => ({
        id: `${event.id}:${bookmaker.key}:${market.key}:${outcome.name}:${outcome.point ?? ''}`,
        key: outcomeKey(outcome.name, event.home_team, event.away_team),
        name: outcome.name,
        price: decimalPrice(outcome.price),
        point: outcome.point ?? null,
        description: outcome.description || null,
      })).filter((outcome) => outcome.price !== null);
      if (outcomes.length) markets.push({
        key: market.key,
        bookmaker: bookmaker.key,
        bookmakerName: bookmaker.title || bookmaker.key,
        // Keep the provider's quote timestamp distinct from our receipt time.
        // Falling back to fetchedAt would make an old quote look newly priced.
        updatedAt: market.last_update || bookmaker.last_update || null,
        outcomes,
      });
    }
  }
  return {
    id: `the-odds-api:${event.id}`,
    provider: 'the-odds-api',
    providerEventId: String(event.id),
    sportKey: event.sport_key || null,
    sportTitle: event.sport_title || null,
    league: event.sport_title || null,
    home: event.home_team || null,
    away: event.away_team || null,
    scheduledAt: event.commence_time || null,
    status: event.commence_time && new Date(event.commence_time) <= new Date() ? 'live_or_started' : 'scheduled',
    markets,
    fetchedAt,
  };
}

export function createTheOddsApiProvider({ apiKey = process.env.THE_ODDS_API_KEY, baseUrl = 'https://api.the-odds-api.com/v4', fetchImpl = globalThis.fetch, requestTimeoutMs = Number(process.env.ROVVA_ODDS_REQUEST_TIMEOUT_MS) || 8_000 } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('A server-side fetch implementation is required.');
  const request = async (path, params = {}) => {
    if (!apiKey) throw Object.assign(new Error('THE_ODDS_API_KEY is not configured.'), { statusCode: 503, providerFailureCode: 'provider-configuration' });
    const url = new URL(`${baseUrl.replace(/\/$/, '')}${path}`);
    url.searchParams.set('apiKey', apiKey);
    for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    let response;
    try {
      response = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(requestTimeoutMs) });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw Object.assign(new Error(timedOut ? 'The Odds API request timed out.' : 'The Odds API request could not connect.'), { statusCode: 502, providerFailureCode: timedOut ? 'provider-timeout' : 'provider-network' });
    }
    await providerError(response);
    return response.json();
  };
  return {
    id: 'the-odds-api',
    name: 'The Odds API',
    mode: 'read-only-sportsbook-feed',
    async getSports() { return request('/sports/'); },
    async getEvents({ sport = 'soccer_epl', regions = 'uk,eu', markets = 'h2h', bookmakers, commenceTimeFrom, commenceTimeTo } = {}) {
      const fetchedAt = new Date().toISOString();
      const payload = await request(`/sports/${encodeURIComponent(sport)}/odds/`, { regions, markets, bookmakers, commenceTimeFrom, commenceTimeTo, oddsFormat: 'decimal', dateFormat: 'iso' });
      if (!Array.isArray(payload)) throw new Error('The Odds API returned an invalid odds response.');
      return payload.map((event) => normalizeEvent(event, fetchedAt));
    },
    async getEventOdds({ sport = 'soccer_epl', eventId, regions = 'uk,eu', markets = 'h2h', bookmakers } = {}) {
      if (!eventId) throw Object.assign(new Error('eventId is required.'), { statusCode: 400 });
      const fetchedAt = new Date().toISOString();
      const event = await request(`/sports/${encodeURIComponent(sport)}/events/${encodeURIComponent(eventId)}/odds`, { regions, markets, bookmakers, oddsFormat: 'decimal', dateFormat: 'iso' });
      return normalizeEvent(event, fetchedAt);
    },
  };
}

export { normalizeEvent as normalizeTheOddsApiEvent };
