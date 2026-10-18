import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTeamAssets, teamKey, imageExtension } from '../server/teamAssets.js';
import { allowedURL, uniqueTeam, createLogoSources } from '../server/logoSources.js';
import { createRovvaRequestHandler } from '../server/index.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6cKsAAAAASUVORK5CYII=', 'base64');
test('saved logos survive restart, refresh across instances, and preserve expired event identities', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rovva-logos-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const assets = createTeamAssets(root), reader = createTeamAssets(root);
  const event = { id: 'old-match', league: 'Premier League', home: 'Arsenal', away: 'Chelsea' };
  const url = assets.storeImage(png, 'image/png');
  assets.save(teamKey(event, 'Arsenal'), { asset: { verified: true, url } });
  assert.equal(reader.enrich(event).participants[0].asset.url, url);
  assert.equal(assets.storeImage(png, 'image/png'), url);
  assets.remember([event]);
  const restarted = createTeamAssets(root);
  assert.equal(restarted.event('old-match').home, 'Arsenal');
  assert.equal(restarted.event('old-match').participants[0].asset.url, url);
  assert.ok(restarted.image(url.split('/').at(-1)));
  assert.equal(restarted.image('../../.env'), null);
  assert.equal(restarted.enrich(event).participants[1].asset, null);
  assert.notEqual(teamKey(event, 'Arsenal'), teamKey({ league: 'NBA' }, 'Arsenal'));
  assert.notEqual(teamKey({ league: 'Division One', country: 'A' }, 'United'), teamKey({ league: 'Division One', country: 'B' }, 'United'));
});
test('remote assets reject active content, invalid signatures, ambiguous matches and unapproved destinations', () => {
  assert.equal(imageExtension(png, 'image/png'), 'png');
  assert.equal(imageExtension(Buffer.from('<svg onload="alert(1)"></svg>'), 'image/svg+xml'), null);
  assert.equal(imageExtension(Buffer.alloc(32), 'image/png'), null);
  assert.equal(allowedURL('https://a.espncdn.com/i/logo.png'), true);
  for (const url of ['http://a.espncdn.com/a', 'https://localhost/a', 'https://a.espncdn.com.evil.test/a', 'https://a.espncdn.com:444/a']) assert.equal(allowedURL(url), false);
  assert.equal(uniqueTeam([{ names: ['United'] }, { names: ['United'] }], ['United']), null);
});
test('Logo.dev uses the secret download API and provider metadata is reused across team lookups', async () => {
  const calls = [];
  const sources = createLogoSources({ secret: 'test-secret', fetchImpl: async (url, options) => {
    calls.push({ url: String(url), options });
    if (String(url).includes('api.logo.dev')) return Response.json({ data: { url: 'https://img.logo.dev/example.com?signed=temporary', etag: 'version1' } });
    if (String(url).includes('espn')) return Response.json({ sports: [{ leagues: [{ teams: [{ team: { id: '1', displayName: 'Arsenal', logos: [{ href: 'https://a.espncdn.com/a.png' }] } }] }] }] });
    return Response.json([]);
  } });
  const result = await sources.candidates({ league: 'Premier League' }, 'Arsenal', { domain: 'arsenal.com' });
  assert.deepEqual(result.results.map(c => c.source), ['Logo.dev', 'ESPN']);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-secret');
  await sources.candidates({ league: 'Premier League' }, 'Chelsea');
  assert.equal(calls.filter(c => c.url.includes('espn')).length, 1);
});
test('HTTP events and old bets expose saved logos and image endpoint serves the cached bytes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rovva-logo-http-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const teamAssets = createTeamAssets(root);
  const event = { id: 'expired', home: 'Arsenal', away: 'Chelsea', league: 'Premier League' };
  const url = teamAssets.storeImage(png, 'image/png');
  teamAssets.save(teamKey(event, 'Arsenal'), { asset: { verified: true, url } });
  let events = [event];
  const handler = createRovvaRequestHandler({ teamAssets, provider: { getEvents: async () => events }, authenticate: async () => ({ id: 'demo-user' }), store: { upsertUser: async () => {}, bets: async () => [{ eventId: event.id, stakeMinor: 100, potentialReturnMinor: 200 }] } });
  async function get(url) {
    let code, headers, body;
    await handler({ url, method: 'GET', headers: {} }, { writeHead(c, h) { code = c; headers = h; }, end(b) { body = b; } });
    return { code, headers, body };
  }
  assert.equal(JSON.parse((await get('/api/events')).body).events[0].participants[0].asset.url, url);
  events = [];
  assert.equal(JSON.parse((await get('/api/bets')).body).bets[0].eventSnapshot.participants[0].asset.url, url);
  const image = await get(url);
  assert.equal(image.code, 200); assert.deepEqual(image.body, png);
  assert.match(image.headers['Cache-Control'], /immutable/);
  assert.equal((await get('/api/team-assets/not-a-file.png')).code, 404);
});
