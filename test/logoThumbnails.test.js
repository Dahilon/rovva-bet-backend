import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createTeamAssets } from '../server/teamAssets.js';


test('thumbnails are WebP, cached on disk, and only for approved widths', async () => {
  const png = await sharp({ create: { width: 300, height: 300, channels: 4, background: '#cc2233' } }).png().toBuffer();
  const assets = createTeamAssets(fs.mkdtempSync(path.join(os.tmpdir(), 'rovva-thumbs-')));
  const filename = assets.storeImage(png, 'image/png').split('/').pop();
  assert.equal(await assets.thumbnail(filename, 999), null, 'arbitrary widths must be refused');
  assert.equal(await assets.thumbnail('0'.repeat(64) + '.png', 64), null, 'unknown logos have no thumbnail');
  const first = await assets.thumbnail(filename, 64);
  assert.ok(first?.endsWith('.webp'));
  assert.equal(fs.readFileSync(first).subarray(8, 12).toString(), 'WEBP');
  assert.equal(await assets.thumbnail(filename, 64), first, 'second request reuses the cached file');
});
