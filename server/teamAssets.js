import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJson, writeJson } from '../src/history/archive.js';
import { eventTeamColors, extractTeamColors, validColor } from './teamColors.js';

export const normalize = value => String(value || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
// Explicit competition mapping keeps identical team names in different sports apart.
export const leagues = {
  premierleague: ['soccer', 'eng.1', 'epl'], englishpremierleague: ['soccer', 'eng.1', 'epl'], epl: ['soccer', 'eng.1', 'epl'],
  laliga: ['soccer', 'esp.1', 'lal'], seriea: ['soccer', 'ita.1', 'sea'], bundesliga: ['soccer', 'ger.1', 'bun'],
  ligue1: ['soccer', 'fra.1', 'fl1'], eredivisie: ['soccer', 'ned.1', 'ere'], primeiraliga: ['soccer', 'por.1', 'por'],
  brasileiroseriea: ['soccer', 'bra.1', 'bra'], uslleagueone: ['soccer', 'usa.usl.1', 'usl1'],
  ligaproprimeraa: ['soccer', 'ecu.1', 'ecu'],
  nba: ['basketball', 'nba', 'nba'], wnba: ['basketball', 'wnba', 'wnba'],
  nfl: ['football', 'nfl', 'nfl'], nhl: ['hockey', 'nhl', 'nhl'], mlb: ['baseball', 'mlb', 'mlb'],
  cafchampionsleague: ['soccer', 'caf.champions', 'caf'],
};
export function leagueFor(event) {
  const league = normalize(event.league || event.competitionName);
  if (league === 'primeradivision' && normalize(event.country) === 'venezuela') return ['soccer', 'ven.1', 'ven'];
  return leagues[league];
}
export function teamKey(event, name) {
  const league = normalize(event.league || event.competitionName);
  const mapped = leagueFor(event);
  return [mapped?.[0] || normalize(event.sport || event.sportName || 'soccer'), mapped?.[1] || `${league}.${normalize(event.country)}`, normalize(name)].join(':');
}
export const THUMBNAIL_WIDTHS = [64, 128];

export function createTeamAssets(directory = process.env.ROVVA_ASSET_DIR || 'server/data/team-assets') {
  const root = path.resolve(directory);
  const file = path.join(root, 'registry.json');
  const eventsFile = path.join(root, 'events.json');
  let registry = readJson(file, { teams: {} });
  let modified = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
  const snapshots = readJson(eventsFile, {});
  function reload() {
    const stamp = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
    if (stamp !== modified) { registry = readJson(file, { teams: {} }); modified = stamp; }
  }
  function enrich(event) {
    if (!event) return event;
    reload();
    const keys = ['home', 'away'].map(side => teamKey(event, event[side]));
    const colors = eventTeamColors(registry.teams[keys[0]]?.colors, registry.teams[keys[1]]?.colors);
    return { ...event, participants: ['home', 'away'].map(side => {
      const existing = event.participants?.find(p => p.side === side);
      const key = teamKey(event, event[side]);
      return { ...existing, id: existing?.id || key, side, name: event[side], asset: registry.teams[key]?.asset || existing?.asset || null,
        color: colors[side], colors: registry.teams[key]?.colors || null };
    }) };
  }
  return {
    root, enrich,
    get(key) { reload(); return registry.teams[key]; },
    save(key, record) {
      reload(); registry.teams[key] = record; writeJson(file, registry); modified = fs.statSync(file).mtimeMs;
    },
    async ensureColors(key, override = null) {
      reload();
      const record = registry.teams[key];
      if (!record) return null;
      if (validColor(override?.primary)) {
        const colors = { primary: override.primary.toUpperCase(), secondary: validColor(override.secondary) ? override.secondary.toUpperCase() : null, method: 'curated' };
        if (JSON.stringify(record.colors) !== JSON.stringify(colors)) this.save(key, { ...record, colors });
        return colors;
      }
      if (record.colors?.method === 'curated' && validColor(record.colors.primary)) return record.colors;
      const url = record?.asset?.verified && record.asset.url;
      if (!url?.startsWith('/api/team-assets/')) return null;
      if (record.colors?.assetUrl === url && validColor(record.colors.primary)) return record.colors;
      const reused = Object.values(registry.teams).find(team => team.asset?.url === url && team.colors?.assetUrl === url && validColor(team.colors.primary))?.colors;
      if (reused) { this.save(key, { ...record, colors: reused }); return reused; }
      const filename = url.split('/').at(-1);
      const filePath = this.image(filename);
      if (!filePath) return null;
      const palette = await extractTeamColors(fs.readFileSync(filePath));
      if (!palette) return null;
      const colors = { ...palette, assetUrl: url };
      this.save(key, { ...record, colors });
      return colors;
    },
    remember(events) {
      let changed = false;
      for (const event of events.filter(Boolean)) {
        const { id, home, away, league, competitionName, country, sport, sportName, participants } = enrich(event);
        const snapshot = { id, home, away, league, competitionName, country, sport, sportName, participants };
        if (JSON.stringify(snapshots[id]) !== JSON.stringify(snapshot)) { snapshots[id] = snapshot; changed = true; }
      }
      if (changed) writeJson(eventsFile, snapshots);
    },
    event(id) { return snapshots[id] ? enrich(snapshots[id]) : null; },
    image(filename) {
      if (!/^[a-f0-9]{64}\.(png|jpg|webp)$/.test(filename)) return null;
      const target = path.join(root, 'images', filename);
      return fs.existsSync(target) ? target : null;
    },
    // Crests are stored at full size but shown at tens of pixels, so clients ask for a small cached WebP.
    async thumbnail(filename, width) {
      const original = this.image(filename);
      if (!original || !THUMBNAIL_WIDTHS.includes(width)) return null;
      const target = path.join(root, 'images', 'thumbs', `${filename.replace(/\.[a-z]+$/, '')}-${width}.webp`);
      if (fs.existsSync(target)) return target;
      try {
        const { default: sharp } = await import('sharp');
        const bytes = await sharp(original).resize(width, width, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toBuffer();
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes);
        return target;
      } catch { return null; }
    },
    storeImage(bytes, type) {
      const extension = imageExtension(bytes, type);
      if (!extension) throw new Error('Unsupported or invalid image bytes');
      const filename = `${createHash('sha256').update(bytes).digest('hex')}.${extension}`;
      fs.mkdirSync(path.join(root, 'images'), { recursive: true });
      const target = path.join(root, 'images', filename);
      if (!fs.existsSync(target)) fs.writeFileSync(target, bytes, { flag: 'wx' });
      return `/api/team-assets/${filename}`;
    },
  };
}
export function imageExtension(bytes, type) {
  if (!bytes || bytes.length < 16 || bytes.length > 2_000_000) return null;
  if (type === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'png';
  if (type === 'image/jpeg' && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg';
  if (type === 'image/webp' && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}
