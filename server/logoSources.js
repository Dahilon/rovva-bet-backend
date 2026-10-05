import { normalize, leagueFor } from './teamAssets.js';

const allowedHosts = ['api.logo.dev', 'img.logo.dev', 'cdn.logo.dev', 'site.api.espn.com', 'a.espncdn.com', 'a1.espncdn.com', 'a2.espncdn.com', 'gamma-api.polymarket.com', 'polymarket-upload.s3.us-east-2.amazonaws.com', 'sleepercdn.com', 'www.thesportsdb.com', 'r2.thesportsdb.com'];
// Remote metadata never becomes an unrestricted server-side URL fetch.
export function allowedURL(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password && !u.port && allowedHosts.includes(u.hostname); } catch { return false; }
}
export async function remote(url, { fetchImpl = fetch, headers = {}, image = false } = {}) {
  if (!allowedURL(url)) throw new Error('Image/source host is not approved');
  const res = await fetchImpl(url, { headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
  if (res.status !== 200) throw new Error(`Source returned HTTP ${res.status}`);
  const limit = image ? 2_000_000 : 5_000_000;
  if (Number(res.headers.get('content-length')) > limit) { await res.body?.cancel(); throw new Error('Source response too large'); }
  const chunks = []; let size = 0;
  for await (const chunk of res.body) { size += chunk.length; if (size > limit) throw new Error('Source response too large'); chunks.push(Buffer.from(chunk)); }
  const bytes = Buffer.concat(chunks);
  return image ? { bytes, type: res.headers.get('content-type')?.split(';')[0] } : JSON.parse(bytes.toString('utf8'));
}
export function uniqueTeam(teams, names) {
  const wanted = names.map(normalize);
  const matches = teams.filter(t => t.names.some(n => wanted.includes(normalize(n))));
  return matches.length === 1 ? matches[0] : null;
}

export function createLogoSources({ secret = process.env.LOGO_DEV_SECRET_KEY, fetchImpl = fetch } = {}) {
  const cache = new Map();
  const json = (url, headers) => remote(url, { fetchImpl, headers });
  async function cached(url) {
    if (!cache.has(url)) cache.set(url, json(url));
    return cache.get(url);
  }
  return {
    async candidates(event, name, override = {}) {
      const results = []; const errors = [];
      const names = [name, ...(override.aliases || [])];
      const league = leagueFor(event);
      // Domains are reviewed mappings, never guessed from a search result.
      if (secret && override.domain) {
        try {
          const value = await json(`https://api.logo.dev/v2/brands/logo?domain=${encodeURIComponent(override.domain)}`, { Authorization: `Bearer ${secret}` });
          if (value.data?.url) results.push({ source: 'Logo.dev', sourceId: override.domain, url: value.data.url, etag: value.data.etag, sourcePage: `https://${override.domain}` });
        } catch (error) { errors.push({ source: 'Logo.dev', error: error.message }); }
      }
      if (league) {
        try {
          const payload = await cached(`https://site.api.espn.com/apis/site/v2/sports/${league[0]}/${league[1]}/teams?limit=1000`);
          const teams = (payload.sports || []).flatMap(s => s.leagues || []).flatMap(l => l.teams || []).map(({ team: t }) => ({ names: [t.displayName, t.name, t.shortDisplayName], team: t }));
          const match = uniqueTeam(teams, names)?.team;
          if (match?.logos?.[0]?.href) results.push({ source: 'ESPN', sourceId: match.id, url: match.logos[0].href, sourcePage: match.links?.[0]?.href || 'https://www.espn.com' });
          if (league[1] === 'nfl' && /^[A-Z]{2,3}$/.test(match?.abbreviation || '')) results.push({ source: 'Sleeper', sourceId: match.abbreviation, url: `https://sleepercdn.com/images/team_logos/nfl/${match.abbreviation.toLowerCase()}.png`, sourcePage: 'https://docs.sleeper.com/' });
        } catch (error) { errors.push({ source: 'ESPN', error: error.message }); }
        try {
          const payload = await cached(`https://gamma-api.polymarket.com/teams?league=${league[2]}&limit=100`);
          const teams = (Array.isArray(payload) ? payload : []).filter(t => normalize(t.league) === normalize(league[2])).map(t => ({ names: [t.name, t.alias], team: t }));
          const match = uniqueTeam(teams, names)?.team;
          if (match?.logo) results.push({ source: 'Polymarket', sourceId: match.id, url: match.logo, sourcePage: 'https://docs.polymarket.com/api-reference/sports/list-teams' });
        } catch (error) { errors.push({ source: 'Polymarket', error: error.message }); }
      }
      return { results, errors };
    },
    download(url) { return remote(url, { fetchImpl, image: true }); },
  };
}
