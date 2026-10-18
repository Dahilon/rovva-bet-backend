// Runs only with ROVVA_TEST_DATABASE_URL pointing at a scratch database (never the development one):
//   createdb rovva_chat_test && ROVVA_TEST_DATABASE_URL=postgres://... npm run test:postgres   (the files share one database, so they run one after another)
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { migratePostgres } from '../server/database.js';
import { verifyLedger } from '../server/ledger/index.js';
import { createPostgresStore } from '../server/postgresStore.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createSimulation } from '../server/sim/engine.js';
import { createInvoker } from '../server/sim/invoke.js';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';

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

test('PostgreSQL end to end: simulated bets reconcile in the database and purge cleanly', { skip: !url && 'set ROVVA_TEST_DATABASE_URL to run' }, async () => {
  await migratePostgres({ connectionString: url });
  const previous = process.env.ROVVA_SIMULATION;
  process.env.ROVVA_SIMULATION = '1';
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const store = createPostgresStore({ connectionString: url });
    const handler = createRovvaRequestHandler({ store, provider: createMockSportsbookProvider() });
    let wall = 9_000_000;
    const sim = createSimulation({ ...handler.context, invoke: createInvoker(handler), clock: () => wall, config: { seed: 21, users: 60, betLiveCap: 30, betPreCap: 12, betsPerTickCap: 3 } });
    await sim.seed();
    for (let t = 0; t < 1800; t += 2) { wall += 2000; await sim.tick(2); }
    const { bets } = sim.stats();
    assert.ok(bets.placed >= 10, `only ${bets.placed} bets placed`);
    assert.equal(bets.failed, 0, JSON.stringify(bets.reasons));
    const total = (await pool.query(`SELECT count(*)::int AS n, coalesce(sum(b.stake_minor),0)::bigint AS staked FROM bets b JOIN users u ON u.id = b.user_id WHERE u.is_synthetic`)).rows[0];
    assert.equal(total.n, bets.placed);
    assert.equal(Number(total.staked), bets.staked * 100);
    // Every wallet must equal the sum of its ledger entries, per bucket, and every transaction must balance.
    const report = await verifyLedger(pool);
    assert.equal(report.ok, true, `every simulated wallet reconciles with its ledger: ${JSON.stringify(report)}`);
    const heldVsOpenBets = (await pool.query(`SELECT count(*)::int AS n FROM wallets w JOIN users u ON u.id = w.user_id WHERE u.is_synthetic
      AND w.held_minor <> coalesce((SELECT sum(stake_minor) FROM bets b WHERE b.user_id = w.user_id AND b.status IN ('pending','accepted','live','under_review')), 0)`)).rows[0].n;
    assert.equal(heldVsOpenBets, 0, 'held money equals the stakes of open bets');
    // Squad chat through the real route: members only, linked bets are the poster's own, and the cursor works on PostgreSQL.
    const squadPosts = (await pool.query(`SELECT p.id, p.seq, p.bet_id, p.user_id FROM squad_posts p JOIN users u ON u.id = p.user_id WHERE u.is_synthetic AND p.squad_id = 'demo-squad' ORDER BY p.seq`)).rows;
    assert.ok(squadPosts.length > 0, 'simulated squad chat reached PostgreSQL');
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM squad_posts p WHERE p.squad_id = 'demo-squad' AND p.user_id LIKE 'sim-%' AND NOT EXISTS (SELECT 1 FROM squad_members m WHERE m.squad_id = p.squad_id AND m.user_id = p.user_id)`)).rows[0].n, 0, 'only members post');
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM squad_posts p WHERE p.bet_id IS NOT NULL AND p.user_id LIKE 'sim-%' AND NOT EXISTS (SELECT 1 FROM bets b WHERE b.id = p.bet_id AND b.user_id = p.user_id)`)).rows[0].n, 0, 'shares link to the poster\'s own bets');
    const newer = await store.listSquadPosts('demo-squad', { after: squadPosts[0].seq });
    assert.ok(newer.every((post) => post.seq > squadPosts[0].seq) && newer.length >= squadPosts.length - 1);
    // Public reel feed: anonymous, oldest first, cursor-limited; and a wallet top-up is an ordinary ledger credit.
    const eventId = (await pool.query('SELECT event_id FROM bets b JOIN users u ON u.id = b.user_id WHERE u.is_synthetic LIMIT 1')).rows[0].event_id;
    const feed = (await createInvoker(handler)('GET', `/api/events/${eventId}/bets/recent?limit=5`, {})).body;
    assert.ok(feed.bets.length > 0 && feed.bets.length <= 5, 'feed returns recent bets');
    assert.deepEqual(Object.keys(feed.bets[0]).sort(), ['at', 'id', 'outcome', 'stake']);
    assert.ok(feed.bets.every((bet, index) => index === 0 || feed.bets[index - 1].at <= bet.at));
    assert.equal((await store.recentEventBets(eventId, new Date(Date.now() + 60_000).toISOString(), 5)).length, 0);
    const richer = (await pool.query(`SELECT w.user_id, w.balance_minor FROM wallets w JOIN users u ON u.id = w.user_id WHERE u.is_synthetic LIMIT 1`)).rows[0];
    assert.equal(await store.creditSyntheticWallet(richer.user_id, 50_000, { id: `topup-${richer.user_id}-${Date.now()}` }), Number(richer.balance_minor) + 50_000);
    assert.equal(await store.creditSyntheticWallet('demo-user', 50_000), null, 'only simulated wallets can be topped up');
    assert.equal((await verifyLedger(pool)).ok, true, 'still reconciles after a top-up');
    const removed = await store.purgeSyntheticUsers();
    assert.equal(removed.bets, bets.placed);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM users WHERE is_synthetic')).rows[0].n, 0);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM bets WHERE user_id LIKE 'sim-%'`)).rows[0].n, 0);
  } finally {
    if (previous === undefined) delete process.env.ROVVA_SIMULATION; else process.env.ROVVA_SIMULATION = previous;
    await pool.end();
  }
});

test('PostgreSQL stores both language versions of simulated messages, for match chat and squad chat', { skip: !url && 'set ROVVA_TEST_DATABASE_URL to run' }, async () => {
  await migratePostgres({ connectionString: url });
  const store = createPostgresStore({ connectionString: url });
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  const stamp = Date.now();
  const translations = { en: 'Goal goal goal!!', am: 'ጎል ጎል ጎል!!' };
  try {
    await store.ensureSyntheticUser({ id: `sim-7${String(stamp).slice(-6)}`, name: `lang_${stamp}`, persona: {} });
    const userId = `sim-7${String(stamp).slice(-6)}`;
    const posted = await store.createMatchChatMessage({ id: `lm-${stamp}`, eventId: `lang-test-${stamp}`, userId, body: 'Gol gol gol!!', translations, createdAt: new Date().toISOString() });
    assert.deepEqual(posted.translations, translations);
    assert.deepEqual((await store.listMatchChat(`lang-test-${stamp}`, { limit: 5 }))[0].translations, translations);
    await store.addSquadMember('demo-squad', userId);
    const squad = await store.createSquadPost({ id: `ls-${stamp}`, squadId: 'demo-squad', userId, body: 'Gol gol gol!!', translations, createdAt: new Date().toISOString() });
    assert.deepEqual(squad.translations, translations);
    assert.deepEqual((await store.listSquadPosts('demo-squad', { limit: 50 })).find((post) => post.id === `ls-${stamp}`).translations, translations);
    const plain = await store.createMatchChatMessage({ id: `pm-${stamp}`, eventId: `lang-test-${stamp}`, userId, body: 'typed by a person', createdAt: new Date().toISOString() });
    assert.equal(plain.translations, null);
  } finally {
    await store.purgeSyntheticUsers();
    await pool.end();
  }
});
