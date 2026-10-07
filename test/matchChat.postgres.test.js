// Runs only with ROVVA_TEST_DATABASE_URL pointing at a scratch database (never the development one):
//   createdb rovva_chat_test && ROVVA_TEST_DATABASE_URL=postgres://... node --test test/matchChat.postgres.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';

const url = process.env.ROVVA_TEST_DATABASE_URL;
test('PostgreSQL match chat store: ordering, cursor, names, synthetic flag, active count', { skip: !url && 'set ROVVA_TEST_DATABASE_URL to run' }, async () => {
  await migratePostgres({ connectionString: url });
  const store = createPostgresStore({ connectionString: url });
  const stamp = Date.now();
  const event = `chat-test-${stamp}`;
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  await pool.query(`INSERT INTO users (id, name, created_at, is_synthetic) VALUES ($1, 'Real Fan', now(), false), ($2, 'Bot Fan', now(), true)`, [`real-${stamp}`, `bot-${stamp}`]);
  await pool.end();
  const at = (offset) => new Date(Date.now() + offset).toISOString();
  const a = await store.createMatchChatMessage({ id: `a-${stamp}`, eventId: event, userId: `real-${stamp}`, body: 'first', createdAt: at(0) });
  const b = await store.createMatchChatMessage({ id: `b-${stamp}`, eventId: event, userId: `bot-${stamp}`, body: 'second', createdAt: at(1) });
  await store.createMatchChatMessage({ id: `c-${stamp}`, eventId: event, userId: `demo-user`, authorName: 'Dawit', body: 'third', createdAt: at(2) });
  assert.ok(b.seq > a.seq);
  const all = await store.listMatchChat(event, { limit: 30 });
  assert.deepEqual(all.map((message) => message.body), ['first', 'second', 'third']);
  assert.deepEqual(all.map((message) => message.name), ['Real Fan', 'Bot Fan', 'Dawit']);
  assert.deepEqual(all.map((message) => Boolean(message.synthetic)), [false, true, false]);
  assert.deepEqual((await store.listMatchChat(event, { limit: 2 })).map((message) => message.body), ['second', 'third'], 'first page is the latest messages, oldest first');
  assert.deepEqual((await store.listMatchChat(event, { after: a.seq })).map((message) => message.body), ['second', 'third']);
  assert.equal(await store.matchChatActiveCount(event, at(-60_000)), 3);
  assert.equal(await store.matchChatActiveCount(event, at(60_000)), 0);
});

test('PostgreSQL simulated users: created once with a funded wallet, flagged, and purged without touching real users', { skip: !url && 'set ROVVA_TEST_DATABASE_URL to run' }, async () => {
  await migratePostgres({ connectionString: url });
  const store = createPostgresStore({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const stamp = Date.now();
  const event = `sim-test-${stamp}`;
  try {
    await store.ensureSyntheticUser({ id: `sim-a-${stamp}`, name: `sim_a_${stamp}`, persona: { archetype: 'arada_fan' } });
    await store.ensureSyntheticUser({ id: `sim-a-${stamp}`, name: `sim_a_${stamp}`, persona: { archetype: 'arada_fan' } });
    const users = (await pool.query('SELECT is_synthetic, persona FROM users WHERE id = $1', [`sim-a-${stamp}`])).rows;
    assert.equal(users.length, 1);
    assert.equal(users[0].is_synthetic, true);
    assert.equal(users[0].persona.archetype, 'arada_fan');
    assert.equal((await pool.query('SELECT balance_minor FROM wallets WHERE user_id = $1', [`sim-a-${stamp}`])).rows[0].balance_minor, '100000');
    // The wallet index from migration 008 makes the existing upsertUser work on a fresh database.
    await store.upsertUser({ id: `real-${stamp}`, name: 'Real Person', email: null, phone: null, authProvider: 'test', authSubject: `s-${stamp}` });
    await store.createMatchChatMessage({ id: `s-${stamp}`, eventId: event, userId: `sim-a-${stamp}`, body: 'simulated hello', createdAt: new Date().toISOString() });
    await store.createMatchChatMessage({ id: `r-${stamp}`, eventId: event, userId: `real-${stamp}`, body: 'real hello', createdAt: new Date().toISOString() });
    const removed = await store.purgeSyntheticUsers();
    assert.ok(removed.users >= 1 && removed.messages >= 1);
    assert.equal((await pool.query('SELECT 1 FROM users WHERE id = $1', [`sim-a-${stamp}`])).rowCount, 0);
    assert.equal((await pool.query('SELECT 1 FROM users WHERE id = $1', [`real-${stamp}`])).rowCount, 1);
    assert.deepEqual((await store.listMatchChat(event, { limit: 10 })).map((message) => message.body), ['real hello']);
  } finally { await pool.end(); }
});
