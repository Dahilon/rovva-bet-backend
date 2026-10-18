import path from 'node:path';
import { createArchive, writeJson } from '../src/history/archive.js';
import { createOddsPapiHistoryProvider } from '../src/providers/oddsPapiHistoryProvider.js';
import { normalizeHistory } from '../src/history/normalize.js';

const args = Object.fromEntries(process.argv.slice(2).map(arg => arg.replace(/^--/, '').split('=')));
const archive = createArchive(process.env.ROVVA_HISTORY_DIR);
const provider = createOddsPapiHistoryProvider({ archive, budget: Number(args.budget || 60) });
const bookmakers = (args.bookmakers || 'pinnacle,bet365,draftkings').split(',');
const sports = (args.sports || '10,11,12').split(',').map(Number);
const count = Number(args.limit || 10);
if (!Number.isSafeInteger(count) || count < 1 || count > 100) throw new Error('limit must be between 1 and 100');
const maxFixtureWindowMs = 47 * 60 * 60 * 1000;

function fixtureWindows(from, to) {
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) throw new Error('from/to must be valid ISO timestamps with to after from');
  const windows = [];
  for (let cursor = start; cursor < end; cursor += maxFixtureWindowMs) {
    const windowEnd = Math.min(end, cursor + maxFixtureWindowMs);
    windows.push({ from: new Date(cursor).toISOString(), to: new Date(windowEnd).toISOString() });
  }
  return windows;
}
const report = { startedAt: new Date().toISOString(), provider: provider.id, fixtures: [], errors: [] };
try {
  const definitions = await provider.getCatalogue('markets');
  await provider.getCatalogue('sports');
  await provider.getCatalogue('bookmakers');
  const to = args.to || new Date(Date.now() - 86400000).toISOString().slice(0, 19) + 'Z';
  const from = args.from || new Date(Date.parse(to) - 7 * 86400000).toISOString().slice(0, 19) + 'Z';
  const windows = fixtureWindows(from, to);
  for (const sportId of sports) {
    const fixturesById = new Map();
    for (const window of windows) {
      // Do not filter finished fixtures by hasOdds here. OddsPapi can report
      // hasOdds=false after a match finishes even when historical-odds still
      // contains a complete archive. The bookmaker filter belongs on the
      // historical-odds request below, where it actually selects the quotes.
      const fixtures = await provider.getFixtures({ sportId, ...window, statusId: 2, ...(args.tournament ? { tournamentId: Number(args.tournament) } : {}) });
      if (!Array.isArray(fixtures)) throw new Error('Invalid fixture response');
      for (const fixture of fixtures) fixturesById.set(String(fixture.fixtureId), fixture);
    }
    const fixtures = [...fixturesById.values()];
    const target = Math.ceil(count / sports.length);
    let imported = 0;
    // Prefer fixtures with explicit end times. No hasOdds filter: finished
    // fixtures often have hasOdds=false despite extensive historical coverage.
    for (const fixture of fixtures.filter(f => f.trueEndTime).slice(0, target * 3)) {
      if (imported >= target || report.fixtures.length >= count) break;
      try {
        const history = await provider.getHistory(fixture.fixtureId, bookmakers);
        const scores = await provider.getScores(fixture.fixtureId);
        const settlements = await provider.getSettlements(fixture.fixtureId);
        const bundle = normalizeHistory({ fixture, history, scores, settlements, definitions, archive, bookmakers });
        archive.saveBundle(bundle);
        const record = { id: bundle.id, sourceId: fixture.fixtureId, sport: bundle.sport, match: bundle.participants.map(p => p.name).join(' vs '), markets: bundle.markets.length, replayable: bundle.replayable };
        report.fixtures.push(record); imported++;
        console.log(JSON.stringify(record));
      } catch (error) {
        report.errors.push({ fixtureId: fixture.fixtureId, error: error.message });
        console.error(error.message);
        if (/budget|HTTP 429|HTTP 401|HTTP 403/.test(error.message)) throw error;
      }
    }
    if (!fixtures.length) report.errors.push({ sportId, error: 'No fixtures returned for this date range.' });
  }
} catch (error) {
  report.errors.push({ error: error.message }); process.exitCode = 1;
} finally {
  report.usage = provider.usage(); report.finishedAt = new Date().toISOString();
  writeJson(path.join(archive.root, 'import-report.json'), report);
  console.log(JSON.stringify({ imported: report.fixtures.length, replayable: report.fixtures.filter(f => f.replayable).length, errors: report.errors, usage: report.usage }));
}
