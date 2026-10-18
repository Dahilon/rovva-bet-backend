import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createDevelopmentStore } from '../server/store.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createSimulation } from '../server/sim/engine.js';
import { createInvoker } from '../server/sim/invoke.js';

const withSimulation = async (fn) => {
  const previous = process.env.ROVVA_SIMULATION;
  process.env.ROVVA_SIMULATION = '1';
  try { return await fn(); } finally { if (previous === undefined) delete process.env.ROVVA_SIMULATION; else process.env.ROVVA_SIMULATION = previous; }
};

test('squad chat is cursor based: latest page first, then only newer posts', async () => {
  const store = createDevelopmentStore({ persist: false });
  for (let i = 1; i <= 5; i += 1) store.createSquadPost({ id: `p${i}`, squadId: 'demo-squad', userId: 'demo-user', body: `message ${i}`, createdAt: new Date(1_790_000_000_000 + i * 1000).toISOString() });
  store.createSquadPost({ id: 'other', squadId: 'some-other-squad', userId: 'demo-user', body: 'elsewhere', createdAt: new Date().toISOString() });
  assert.deepEqual((await store.listSquadPosts('demo-squad', { limit: 3 })).map((post) => post.body), ['message 3', 'message 4', 'message 5']);
  const all = await store.listSquadPosts('demo-squad');
  assert.deepEqual(all.map((post) => post.seq), [...all.map((post) => post.seq)].sort((a, b) => a - b));
  assert.deepEqual((await store.listSquadPosts('demo-squad', { after: all[2].seq })).map((post) => post.body), ['message 4', 'message 5']);
  assert.deepEqual(await store.listSquadPosts('demo-squad', { after: all.at(-1).seq }), []);
});

test('the squad chat route returns a cursor and honours it', async () => {
  const handler = createRovvaRequestHandler({ store: createDevelopmentStore({ persist: false }), authenticate: async () => ({ id: 'demo-user' }) });
  const invoke = async (method, url, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    Object.assign(req, { method, url, headers: {} });
    let status, payload = '';
    await handler(req, { writeHead(code) { status = code; }, end(value = '') { payload = String(value); } });
    return { status, body: JSON.parse(payload || '{}') };
  };
  for (const text of ['one', 'two', 'three']) assert.equal((await invoke('POST', '/api/squads/demo-squad/chat', { body: text })).status, 201);
  const first = await invoke('GET', '/api/squads/demo-squad/chat?limit=2');
  assert.deepEqual(first.body.messages.map((message) => message.body), ['two', 'three']);
  assert.equal(first.body.cursor, first.body.messages[1].seq);
  const none = await invoke('GET', `/api/squads/demo-squad/chat?after=${first.body.cursor}`);
  assert.deepEqual(none.body.messages, []);
  await invoke('POST', '/api/squads/demo-squad/chat', { body: 'four' });
  assert.deepEqual((await invoke('GET', `/api/squads/demo-squad/chat?after=${first.body.cursor}`)).body.messages.map((message) => message.body), ['four']);
});

test('simulated users join a public squad, chat through the real route, and share their own real bets', async () => {
  await withSimulation(async () => {
    const store = createDevelopmentStore({ persist: false });
    const handler = createRovvaRequestHandler({ store });
    let wall = 7_000_000;
    const sim = createSimulation({ ...handler.context, invoke: createInvoker(handler), clock: () => wall, config: { seed: 13, users: 150, betLiveCap: 40, betPreCap: 20, betsPerTickCap: 3, perTickCap: 12 } });
    await sim.seed();
    for (let t = 0; t < 3600; t += 2) { wall += 2000; await sim.tick(2); }
    const { squadMessages } = sim.stats();
    assert.ok(squadMessages >= 15, `only ${squadMessages} squad messages in an hour`);

    const posts = store.state.squadPosts.filter((post) => post.squadId === 'demo-squad');
    const synthetic = new Set(store.state.users.filter((user) => user.isSynthetic).map((user) => user.id));
    const simPosts = posts.filter((post) => synthetic.has(post.userId));
    assert.equal(simPosts.length, squadMessages);
    assert.ok(simPosts.every((post) => store.state.squadMembers.some((member) => member.squadId === 'demo-squad' && member.userId === post.userId)), 'only members post');
    const shares = simPosts.filter((post) => post.betId);
    assert.ok(shares.length > 0, 'some squad posts share a bet');
    assert.ok(shares.every((post) => store.state.bets.some((bet) => bet.id === post.betId && bet.userId === post.userId)), 'a share always links to the poster\'s own real bet');
    assert.equal(new Set(shares.map((post) => post.betId)).size, shares.length, 'a bet is shared once');
    const bodies = simPosts.map((post) => post.body);
    assert.ok(bodies.some((body) => /[ሀ-፿]/.test(body)) && bodies.some((body) => /^[\x00-\x7F]+$/.test(body)), 'English and Amharic');
    assert.ok(simPosts.every((post) => post.body.length > 0 && post.body.length <= 240 && !/[{}]/.test(post.body)));
    assert.equal(posts.filter((post) => post.userId === 'demo-user').length, 0, 'the real demo user never speaks for the simulation');

    const removed = await store.purgeSyntheticUsers();
    assert.ok(removed.users > 0);
    assert.equal(store.state.squadPosts.filter((post) => synthetic.has(post.userId)).length, 0);
  });
});
