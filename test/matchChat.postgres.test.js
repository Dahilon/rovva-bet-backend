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
