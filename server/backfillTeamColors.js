import path from 'node:path';
import { readJson } from '../src/history/archive.js';
import { createTeamAssets } from './teamAssets.js';

const assets = createTeamAssets();
const registry = readJson(path.join(assets.root, 'registry.json'), { teams: {} });
const overrides = readJson(process.env.ROVVA_COLOR_OVERRIDES || new URL('../config/team-colors.json', import.meta.url), {});
let saved = 0;
let missing = 0;
for (const key of Object.keys(registry.teams)) {
  if (await assets.ensureColors(key, overrides[key])) saved += 1;
  else missing += 1;
}
console.log(JSON.stringify({ saved, missing }));
