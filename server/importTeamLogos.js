import path from 'node:path';
import { createArchive, readJson, writeJson } from '../src/history/archive.js';
import { events as mocks } from '../src/data/fixtures.js';
import { createTeamAssets, teamKey } from './teamAssets.js';
import { createLogoSources } from './logoSources.js';

const assets = createTeamAssets();
const archive = createArchive(process.env.ROVVA_HISTORY_DIR);
const overrides = readJson(process.env.ROVVA_LOGO_OVERRIDES || new URL('../config/team-logos.json', import.meta.url), {});
const colorOverrides = readJson(process.env.ROVVA_COLOR_OVERRIDES || new URL('../config/team-colors.json', import.meta.url), {});
const sources = createLogoSources();
const report = { createdAt: new Date().toISOString(), logoDevConfigured: Boolean(process.env.LOGO_DEV_SECRET_KEY), saved: [], cached: [], missing: [], errors: [] };
const historical = archive.bundles().map(b => ({ id: b.id, home: b.participants[0].name, away: b.participants[1].name, league: b.league, country: b.country, sport: b.sport, participants: b.participants.map(p => ({ ...p, asset: archive.registry.entities[p.id]?.asset })) }));
let live = [];
try {
  const response = await fetch(`http://127.0.0.1:${process.env.ROVVA_SERVER_PORT || 8787}/api/events`, { signal: AbortSignal.timeout(2000) });
  if (response.ok) live = (await response.json()).events || [];
} catch { /* Offline import still covers archive and mock fixtures. */ }
const events = [...mocks, ...historical, ...live];
const seen = new Set();
for (const event of events) for (const side of ['home', 'away']) {
  const name = event[side]; if (!name) continue;
  const key = teamKey(event, name); if (seen.has(key)) continue; seen.add(key);
  const existing = assets.get(key);
  if (existing?.asset?.verified && existing.asset.url?.startsWith('/api/team-assets/') && assets.image(existing.asset.url.split('/').at(-1))) { await assets.ensureColors(key, colorOverrides[key]); report.cached.push({ key, name }); continue; }
  // Missing teams are retried on an explicit import, never during page renders.
  const { results, errors } = await sources.candidates(event, name, overrides[key]);
  report.errors.push(...errors.map(e => ({ key, ...e })));
  const oldAsset = event.participants?.find(p => p.side === side)?.asset;
  if (oldAsset?.verified && oldAsset.url?.startsWith('https:')) results.push(oldAsset);
  let saved = false;
  for (const candidate of results) {
    try {
      const { bytes, type } = await sources.download(candidate.url);
      const url = assets.storeImage(bytes, type);
      // Do not persist temporary signed URLs or tokens in provenance.
      const asset = { url, source: candidate.source, sourceId: candidate.sourceId, sourcePage: candidate.sourcePage, etag: candidate.etag, verified: true, checkedAt: new Date().toISOString() };
      assets.save(key, { ...existing, name, league: event.league, sport: event.sport, asset });
      await assets.ensureColors(key, colorOverrides[key]);
      report.saved.push({ key, name, source: candidate.source }); saved = true; break;
    } catch (error) { report.errors.push({ key, source: candidate.source, error: error.message }); }
  }
  if (!saved) report.missing.push({ key, name, reason: 'No unique matching team with a downloadable raster logo; add a verified domain/alias to config/team-logos.json.' });
}
assets.remember(events);
writeJson(path.join(assets.root, 'import-report.json'), report);
console.log(JSON.stringify({ saved: report.saved.length, cached: report.cached.length, missing: report.missing.length, sourceErrors: report.errors.length, logoDevConfigured: report.logoDevConfigured, report: path.join(assets.root, 'import-report.json') }, null, 2));
