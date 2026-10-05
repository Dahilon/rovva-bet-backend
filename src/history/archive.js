import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(value));
  fs.renameSync(temporary, file);
}

// Canonical IDs are allocated once. Adding another supplier means adding a link,
// not rewriting participant IDs, fixture IDs or customer receipts.
export function createArchive(directory = 'server/data/history') {
  const root = path.resolve(directory);
  const registryFile = path.join(root, 'identities.json');
  const registry = readJson(registryFile, { entities: {}, links: {} });
  return {
    root, registry,
    identity(kind, provider, externalId, details = {}) {
      if (externalId == null) throw new Error(`Missing ${kind} provider ID`);
      const link = `${provider}:${kind}:${externalId}`;
      const id = registry.links[link] || `${kind}-${randomUUID()}`;
      registry.links[link] = id;
      registry.entities[id] = { ...registry.entities[id], ...details, id, kind };
      return id;
    },
    saveRegistry() { writeJson(registryFile, registry); },
    rawFile(provider, endpoint, params) { return path.join(root, 'raw', provider, `${digest([endpoint, params])}.json`); },
    saveBundle(bundle) {
      writeJson(path.join(root, 'fixtures', `${bundle.id}.json`), bundle);
      this.saveRegistry();
    },
    bundles() {
      const dir = path.join(root, 'fixtures');
      return fs.existsSync(dir) ? fs.readdirSync(dir).filter(x => x.endsWith('.json')).map(x => readJson(path.join(dir, x))) : [];
    },
  };
}
