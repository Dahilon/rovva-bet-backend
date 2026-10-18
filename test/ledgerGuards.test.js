// Source-tree and unit guards for the Phase 2 ledger. These need no database.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { allowedTransitions, canTransition, isTerminal, ruleRows, TX_KIND, TX_STATE } from '../server/ledger/transitions.js';
import { systemAccountId } from '../server/ledger/accounts.js';
import { ledgerSelfCheck } from '../server/ledger/selfCheck.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === 'data' ? [] : sourceFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

test('only server/ledger may change balances or write ledger entries', () => {
  const forbidden = [/UPDATE\s+wallets\b/i, /INSERT\s+INTO\s+wallets\b/i, /INSERT\s+INTO\s+ledger_entries\b/i, /UPDATE\s+ledger_accounts\b/i, /INSERT\s+INTO\s+ledger_accounts\b/i];
  const offenders = [];
  for (const file of [...sourceFiles(path.join(root, 'server')), ...sourceFiles(path.join(root, 'src'))]) {
    const relative = path.relative(root, file);
    if (relative.startsWith(`server${path.sep}ledger${path.sep}`)) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const pattern of forbidden) if (pattern.test(text)) offenders.push(`${relative} matches ${pattern}`);
  }
  assert.deepEqual(offenders, [], 'money must move through server/ledger/ledgerService.js only');
});

test('the in-code state graph matches the rows migration 013 seeds', () => {
  const sql = fs.readFileSync(path.join(root, 'db/migrations/013_ledger_state_machine.sql'), 'utf8');
  const seedBlock = sql.slice(sql.indexOf('INSERT INTO financial_transition_rules'), sql.indexOf('ON CONFLICT DO NOTHING', sql.indexOf('INSERT INTO financial_transition_rules')));
  const seeded = new Set([...seedBlock.matchAll(/\('([a-z_]+)',\s*'([a-z_]+)',\s*'([a-z_]+)'\)/g)].map(([, kind, from, to]) => `${kind}:${from}:${to}`));
  assert.ok(seeded.size > 30, 'found the seed block');
  const inCode = new Set(ruleRows().map(({ kind, from, to }) => `${kind}:${from}:${to}`));
  assert.deepEqual([...inCode].filter((rule) => !seeded.has(rule)).sort(), [], 'rules in code but not in the migration');
  assert.deepEqual([...seeded].filter((rule) => !inCode.has(rule)).sort(), [], 'rules in the migration but not in code');
});

test('terminal states have no way out, except the documented reversals', () => {
  for (const kind of Object.values(TX_KIND)) {
    for (const state of [TX_STATE.FAILED, TX_STATE.CANCELLED, TX_STATE.EXPIRED, TX_STATE.REFUNDED, TX_STATE.REVERSED]) {
      assert.deepEqual(allowedTransitions(kind, state), [], `${kind} ${state} must be final`);
      assert.equal(isTerminal(state), true);
    }
  }
  assert.equal(canTransition(TX_KIND.DEPOSIT, TX_STATE.FAILED, TX_STATE.SUCCEEDED), false, 'a failed payment is never credited automatically');
  assert.equal(canTransition(TX_KIND.DEPOSIT, TX_STATE.CREATED, TX_STATE.SUCCEEDED), false, 'success needs a pending payment first');
  assert.equal(canTransition(TX_KIND.WITHDRAWAL, TX_STATE.SUCCEEDED, TX_STATE.FAILED), false);
  assert.equal(canTransition(TX_KIND.DEPOSIT, TX_STATE.SUCCEEDED, TX_STATE.REVERSED), true);
});

test('the fake-money account cannot be reached in production', async () => {
  const client = { query: async () => assert.fail('production must not even look up the fake funding account') };
  await assert.rejects(() => systemAccountId(client, 'fake_funding', { NODE_ENV: 'production' }), /disabled in production/);
});

test('production refuses to start if fake money ever entered the books or the ledger does not add up', async () => {
  const healthy = (fakeEntries) => ({
    query: async (sql) => {
      if (/system_fake_funding/.test(sql)) return { rows: [{ n: fakeEntries }] };
      return { rows: [] };
    },
  });
  await assert.rejects(() => ledgerSelfCheck(healthy(3), { env: { NODE_ENV: 'production' } }), /fake-money account/);
  const clean = await ledgerSelfCheck(healthy(0), { env: { NODE_ENV: 'production' } });
  assert.equal(clean.ok, true);
  // Development only reports.
  const warnings = [];
  const dev = await ledgerSelfCheck(healthy(3), { env: { NODE_ENV: 'development' }, log: { warn: (message) => warnings.push(message) } });
  assert.equal(dev.fakeEntries, 3);
  assert.deepEqual(warnings, []);
});
