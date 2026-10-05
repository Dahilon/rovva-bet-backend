import path from 'node:path';
import { createArchive, readJson, writeJson } from '../src/history/archive.js';

const archive = createArchive(process.env.ROVVA_HISTORY_DIR);
// Explicit aliases are scoped by sport and competition below, never global fuzzy
// matches. The free API can return a demo/default team: verify every response.
const aliases = { 'AFC Bournemouth': 'Bournemouth', 'Liverpool FC': 'Liverpool', 'Leeds United': 'Leeds', 'Sunderland AFC': 'Sunderland' };
const leagueAliases = { 'Premier League': 'English Premier League' };
const normalize = value => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
const report = { matched: [], missing: [], errors: [] };
for (const participant of Object.values(archive.registry.entities).filter(e => e.kind === 'participant')) {
  if (participant.asset?.verified) { report.matched.push({ id: participant.id, name: participant.name, cached: true }); continue; }
  const sport = archive.registry.entities[participant.sportId]?.name;
  const competition = archive.registry.entities[participant.competitionId]?.name;
  if (!['Soccer', 'Basketball'].includes(sport)) { report.missing.push({ id: participant.id, name: participant.name, reason: 'No team badge lookup for individual sports.' }); continue; }
  const name = aliases[participant.name] || participant.name;
  const params = { t: name };
  const file = archive.rawFile('thesportsdb', '/searchteams.php', params);
  try {
    let payload = readJson(file, null);
    if (!payload) {
      const url = new URL('https://www.thesportsdb.com/api/v1/json/123/searchteams.php');
      url.searchParams.set('t', name);
      const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      payload = await response.json(); writeJson(file, payload);
      await new Promise(resolve => setTimeout(resolve, 1100));
    }
    const candidates = (payload.teams || []).filter(team =>
      normalize(team.strSport) === normalize(sport) &&
      normalize(team.strLeague) === normalize(leagueAliases[competition] || competition) &&
      [team.strTeam, ...(team.strAlternate || '').split(';')].some(alias => [name, participant.name].some(n => normalize(alias) === normalize(n))));
    const team = candidates.length === 1 ? candidates[0] : null;
    if (!team?.strBadge || !/^https:\/\/(www|r2)\.thesportsdb\.com\//.test(team.strBadge)) {
      report.missing.push({ id: participant.id, name: participant.name, reason: 'No unique verified name + sport + competition match.' }); continue;
    }
    const image = await fetch(team.strBadge, { signal: AbortSignal.timeout(15000) });
    const bytes = await image.arrayBuffer();
    if (!image.ok || !image.headers.get('content-type')?.startsWith('image/') || bytes.byteLength < 100) throw new Error('Badge did not return a valid image response.');
    participant.asset = { url: team.strBadge, source: 'TheSportsDB', sourceId: team.idTeam, verified: true, checkedAt: new Date().toISOString(), usage: 'Local prototype; rights belong to respective owners', sourcePage: `https://www.thesportsdb.com/team/${team.idTeam}` };
    archive.registry.links[`thesportsdb:participant:${team.idTeam}`] = participant.id;
    archive.saveRegistry();
    report.matched.push({ id: participant.id, name: participant.name, sourceId: team.idTeam });
  } catch (error) { report.errors.push({ name: participant.name, error: error.message }); }
}
writeJson(path.join(archive.root, 'asset-report.json'), report);
console.log(JSON.stringify(report, null, 2));
