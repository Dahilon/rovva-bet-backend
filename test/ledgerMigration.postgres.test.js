// Migration 013 must convert data written by the pre-ledger code (this is what a developer's existing database looks like).
// Needs ROVVA_TEST_DATABASE_URL and a role that may CREATE DATABASE; it works in a throwaway database it creates and drops.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';

const url = process.env.ROVVA_TEST_DATABASE_URL;
const skip = !url && 'set ROVVA_TEST_DATABASE_URL to run';
const here = path.dirname(new URL(import.meta.url).pathname);

test('migration 013 converts a legacy wallet, open bet and in-flight payments without changing any balance', { skip }, async () => {
  const name = `rovva_mig_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: url, max: 1 });
  const scratch = new URL(url); scratch.pathname = `/${name}`;
  const scratchUrl = scratch.toString();
  const before = fs.mkdtempSync(path.join(os.tmpdir(), 'rovva-mig-'));
  let store;
  try {
    await admin.query(`CREATE DATABASE ${name}`);
    for (const file of fs.readdirSync(path.join(here, '../db/migrations')).filter((f) => f < '013')) fs.copyFileSync(path.join(here, '../db/migrations', file), path.join(before, file));
    await migratePostgres({ connectionString: scratchUrl, migrationsDirectory: before });
    const legacy = new pg.Pool({ connectionString: scratchUrl, max: 1 });
    await legacy.query(fs.readFileSync(path.join(here, 'fixtures/legacy-ledger-seed.sql'), 'utf8'));
    await legacy.end();

    await migratePostgres({ connectionString: scratchUrl }); // applies 013 on top of the legacy data
    store = createPostgresStore({ connectionString: scratchUrl });

    const wallet = await store.wallet('u1');
    assert.equal(wallet.availableMinor, 101500, 'spendable balance is untouched');
    assert.equal(wallet.heldMinor, 4000, 'open-bet stake (1,000) and the pending withdrawal (3,000) are now held');
    assert.equal(wallet.pendingInMinor, 700);
    assert.equal(wallet.pendingOutMinor, 3000);
    assert.equal((await store.wallet('u2')).availableMinor, 100000);
    const report = await store.verifyLedger();
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.deepEqual((await store.ledger('u1')).map((entry) => entry.type).sort(), ['bet_stake', 'bet_stake', 'deposit', 'winnings', 'withdrawal_pending', 'withdrawal_pending'], 'the statement keeps its old entries and hides the internal opening balance');

    // The new code can finish the old in-flight work.
    const now = new Date().toISOString();
    const bet = await store.bet('b-open', 'u1');
    await store.settleBetTransaction({ bet: { ...bet, status: 'won', updatedAt: now, settledAt: now, settlementReason: 'legacy' }, settlement: { id: 'set-legacy', result: 'won', creditMinor: 2000, reason: 'legacy', createdAt: now },
      ledgerEntry: { id: 'TX-legacy-win', type: 'winnings', amountMinor: 2000, description: 'win' }, auditEvent: { id: 'AUD-legacy', action: 'bet.settled', entityId: 'b-open', createdAt: now } });
    assert.deepEqual([(await store.wallet('u1')).availableMinor, (await store.wallet('u1')).heldMinor], [103500, 3000]);
    const refund = await store.completeChapaIntent({ txRef: 'ref2', userId: 'u1', status: 'failed', ledgerId: 'TX-legacy-refund', description: 'withdrawal', createdAt: now });
    assert.equal(refund.status, 'failed');
    const deposit = await store.completeChapaIntent({ txRef: 'ref4', userId: 'u1', status: 'success', providerReference: 'p', ledgerId: 'TX-legacy-deposit', description: 'deposit', createdAt: now });
    assert.equal(deposit.status, 'success');
    const done = await store.wallet('u1');
    assert.deepEqual([done.availableMinor, done.heldMinor, done.pendingInMinor, done.pendingOutMinor], [107200, 0, 0, 0]);
    assert.equal((await store.verifyLedger()).ok, true);
  } finally {
    if (store) await store.close();
    fs.rmSync(before, { recursive: true, force: true });
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
  }
});
