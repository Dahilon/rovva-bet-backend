import { FootballDataProvider } from '../src/providers/footballDataProvider.js';

const provider = new FootballDataProvider({
  apiKey: process.env.FOOTBALL_DATA_API_KEY,
  baseUrl: process.env.FOOTBALL_DATA_BASE_URL || 'https://api.football-data.org/v4',
});

const fixtures = await provider.getFixtures({
  dateFrom: process.env.FOOTBALL_DATA_DATE_FROM,
  dateTo: process.env.FOOTBALL_DATA_DATE_TO,
  competitions: process.env.FOOTBALL_DATA_COMPETITIONS ? process.env.FOOTBALL_DATA_COMPETITIONS.split(',').map((value) => value.trim()).filter(Boolean) : [],
});

console.log(JSON.stringify({ provider: provider.name, fetchedAt: new Date().toISOString(), fixtures }, null, 2));
