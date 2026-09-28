export function normalizeFootballDataFixture(fixture, { fetchedAt = new Date().toISOString() } = {}) {
  return {
    id: `football-data:${fixture.id}`,
    provider: 'football-data',
    providerEventId: String(fixture.id),
    competitionId: fixture.competition?.id ? String(fixture.competition.id) : null,
    competitionName: fixture.competition?.name || null,
    homeTeam: fixture.teams?.home?.name || null,
    awayTeam: fixture.teams?.away?.name || null,
    scheduledAt: fixture.utcDate || null,
    status: fixture.status || 'SCHEDULED',
    homeScore: fixture.score?.fullTime?.home ?? null,
    awayScore: fixture.score?.fullTime?.away ?? null,
    lastUpdatedAt: fixture.lastUpdated || fetchedAt,
    fetchedAt,
  };
}

export class FootballDataProvider {
  constructor({ apiKey, baseUrl = 'https://api.football-data.org/v4', fetchImpl = globalThis.fetch } = {}) {
    this.name = 'FootballDataProvider';
    this.mode = 'external-fixtures-only';
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetchImpl = fetchImpl;
    if (!apiKey) throw new Error('FOOTBALL_DATA_API_KEY is required for the football-data adapter.');
    if (typeof fetchImpl !== 'function') throw new Error('A server-side fetch implementation is required.');
  }

  async request(path) {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, { headers: { 'X-Auth-Token': this.apiKey, Accept: 'application/json' } });
    if (response.status === 429) throw new Error('Football data provider rate limit reached.');
    if (!response.ok) throw new Error(`Football data provider returned HTTP ${response.status}.`);
    return response.json();
  }

  async getCompetitions() { return this.request('/competitions'); }
  async getTeams(competitionId) { return this.request(`/competitions/${encodeURIComponent(competitionId)}/teams`); }
  async getFixtures({ dateFrom, dateTo, competitions = [] } = {}) {
    const params = new URLSearchParams();
    if (dateFrom) params.set('dateFrom', dateFrom);
    if (dateTo) params.set('dateTo', dateTo);
    if (competitions.length) params.set('competitions', competitions.join(','));
    const payload = await this.request(`/fixtures${params.toString() ? `?${params}` : ''}`);
    const fetchedAt = new Date().toISOString();
    return (payload.matches || []).map((fixture) => normalizeFootballDataFixture(fixture, { fetchedAt }));
  }
  async getEvents(options) { return this.getFixtures(options); }
  async getResults(eventId) { return this.request(`/matches/${encodeURIComponent(String(eventId).replace('football-data:', ''))}`); }
}
