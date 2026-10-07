// The development store (used by tests and the local replay) and the PostgreSQL store (used for real) must offer the
// same methods. A method missing from one of them only shows up when that store is used, which is how a missing
// PostgreSQL method once slipped through, so this test compares the two without needing a database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevelopmentStore } from '../server/store.js';
import { createPostgresStore } from '../server/postgresStore.js';

const methods = (store) => Object.keys(store).filter((key) => typeof store[key] === 'function').sort();

// Methods that exist on only one side by design. The replay audit trail (addAuditEvent) only runs in replay mode, which always
// uses the development store; the others are low-level helpers used by tests, not by the server.
const DEV_ONLY = new Set(['save', 'addAuditEvent', 'addBet', 'addLedgerEntry', 'addSettlement', 'updateBet']);
const POSTGRES_ONLY = new Set(['close', 'poolStats']);

test('both stores offer the same methods', async () => {
  const dev = createDevelopmentStore({ persist: false });
  const postgres = createPostgresStore({ pool: { query() {}, connect() {}, end() {} } });
  const missingFromPostgres = methods(dev).filter((name) => !DEV_ONLY.has(name) && !methods(postgres).includes(name));
  const missingFromDev = methods(postgres).filter((name) => !POSTGRES_ONLY.has(name) && !methods(dev).includes(name));
  assert.deepEqual(missingFromPostgres, [], `the PostgreSQL store is missing: ${missingFromPostgres.join(', ')}`);
  assert.deepEqual(missingFromDev, [], `the development store is missing: ${missingFromDev.join(', ')}`);
  await postgres.close?.();
});

test('the chat, simulation and squad methods the app relies on exist in both', () => {
  const required = ['listMatchChat', 'createMatchChatMessage', 'matchChatActiveCount', 'ensureSyntheticUser', 'purgeSyntheticUsers', 'listSquadPosts', 'createSquadPost', 'addSquadMember', 'squadMembership', 'acceptBetTransaction', 'addQuote'];
  const dev = methods(createDevelopmentStore({ persist: false }));
  const postgres = methods(createPostgresStore({ pool: { query() {}, connect() {}, end() {} } }));
  for (const name of required) { assert.ok(dev.includes(name), `development store lacks ${name}`); assert.ok(postgres.includes(name), `PostgreSQL store lacks ${name}`); }
});
