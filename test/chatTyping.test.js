import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevelopmentStore } from '../server/store.js';
import { createMatchChat } from '../server/matchChat.js';
import { createSimulation } from '../server/sim/engine.js';

const NOW = Date.parse('2026-10-10T12:00:00Z');
const live = { id: 'derby', provider: 'test', competitionName: 'EPL', league: 'EPL', home: 'Manchester United', away: 'Manchester City', status: 'live', scheduledAt: new Date(NOW).toISOString(), odds: { home: 2.1, draw: 3.4, away: 3.6 }, score: '0–0', replayMinute: '20′', matchEvents: [] };

function setup({ authRequired = false } = {}) {
  const store = createDevelopmentStore({ persist: false });
  let wall = 1_000_000; let counter = 0;
  const typing = new Map(); const presence = new Map();
  const provider = { getEvents: async () => [live], getEvent: async (id) => (id === 'derby' ? live : null) };
  const handleMatchChat = createMatchChat({ store, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(NOW).toISOString(), provider, authRequired: () => authRequired, clock: () => wall, presence, typing });
  const call = (method, path, { body, userId = 'demo-user', isAuthenticated = false } = {}) => {
    const url = new URL(`http://x${path}`);
    return handleMatchChat({ req: { method }, url, parts: url.pathname.split('/').filter(Boolean), userId, isAuthenticated, readBody: async () => body || {} });
  };
  const sim = createSimulation({ store, provider, handleMatchChat, presence, typing, now: () => new Date(NOW).toISOString(), clock: () => wall, config: { seed: 12, users: 800 } });
  return { store, call, sim, advance: (ms) => { wall += ms; }, tick: async () => { wall += 1000; return sim.tick(1); } };
}

test('simulated people show as typing for a moment before their message appears, then stop', async () => {
  const { sim, call, tick } = setup();
  await sim.seed();
  const typingSince = new Map(); // name -> second they started typing
  const waits = []; const everTyped = new Set();
  let sawTypingWhileOthersTalk = false;
  for (let second = 1; second <= 150; second += 1) {
    const posted = await tick();
    const room = (await call('GET', '/api/events/derby/chat?after=0&limit=1')).body.typing;
    for (const name of room.names) { if (!typingSince.has(name)) typingSince.set(name, second); everTyped.add(name); }
    for (const message of posted) if (typingSince.has(message.name)) { waits.push(second - typingSince.get(message.name)); typingSince.delete(message.name); }
    if (room.names.length >= 1 && posted.length) sawTypingWhileOthersTalk = true;
  }
  assert.ok(everTyped.size >= 20, `only ${everTyped.size} different people were ever shown typing`);
  assert.ok(sawTypingWhileOthersTalk, 'typing and posting overlap, like a busy room');
  assert.ok(waits.length >= 15, `${waits.length} typing spells ended in a message`);
  assert.ok(waits.every((wait) => wait >= 0 && wait <= 8), `typing lasted ${Math.min(...waits)}-${Math.max(...waits)}s`);
  assert.ok(waits.some((wait) => wait >= 1), 'people are visibly typing before they post, not posting instantly');
  // Once the room is quiet nobody is left typing forever.
  const { call: quietCall, advance } = setup();
  advance(60_000);
  assert.deepEqual((await quietCall('GET', '/api/events/derby/chat')).body.typing, { names: [], more: 0 });
});

test('a longer message takes longer to type than a short one', async () => {
  const { sim, call, tick } = setup();
  await sim.seed();
  const typedFor = new Map(); const firstSeen = new Map(); const lengths = new Map();
  for (let second = 1; second <= 200; second += 1) {
    const posted = await tick();
    for (const name of (await call('GET', '/api/events/derby/chat?after=0&limit=1')).body.typing.names) if (!firstSeen.has(name)) firstSeen.set(name, second);
    for (const message of posted) if (firstSeen.has(message.name) && !typedFor.has(message.name)) { typedFor.set(message.name, second - firstSeen.get(message.name)); lengths.set(message.name, message.body.length); }
  }
  const short = [...lengths].filter(([, length]) => length <= 25).map(([name]) => typedFor.get(name));
  const long = [...lengths].filter(([, length]) => length >= 55).map(([name]) => typedFor.get(name));
  assert.ok(short.length >= 5 && long.length >= 5, `${short.length} short and ${long.length} long messages`);
  const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length;
  assert.ok(mean(long) > mean(short), `short ${mean(short).toFixed(1)}s, long ${mean(long).toFixed(1)}s`);
});

test('a real person who starts typing is shown to everyone for a few seconds, and the ping is rate limited', async () => {
  const { call, advance } = setup();
  assert.equal((await call('POST', '/api/events/derby/chat/typing', { body: { displayName: 'Meron' } })).status, 204);
  assert.deepEqual((await call('GET', '/api/events/derby/chat')).body.typing.names, ['Meron']);
  advance(3_000);
  assert.deepEqual((await call('GET', '/api/events/derby/chat')).body.typing.names, ['Meron']);
  advance(2_000);
  assert.deepEqual((await call('GET', '/api/events/derby/chat')).body.typing.names, [], 'the indicator expires on its own');
  // Pinging every few milliseconds does not keep adding anything or error.
  for (let i = 0; i < 10; i += 1) assert.equal((await call('POST', '/api/events/derby/chat/typing', { body: { displayName: 'Meron' } })).status, 204);
  assert.ok((await call('GET', '/api/events/derby/chat')).body.typing.names.length <= 1);
  assert.equal((await call('GET', '/api/events/derby/chat/typing')) , null, 'only POST is a typing ping');
});

test('typing needs a signed-in user when sign-in is required, and more than three typers are summarised', async () => {
  const strict = setup({ authRequired: true });
  assert.equal((await strict.call('POST', '/api/events/derby/chat/typing', { body: {} })).status, 401);
  assert.equal((await strict.call('GET', '/api/events/derby/chat')).status, 200, 'reading stays public');
  const { call, store } = setup();
  for (const name of ['a1', 'b2', 'c3', 'd4', 'e5']) { store.upsertUser({ id: `u-${name}`, name }); await call('POST', '/api/events/derby/chat/typing', { userId: `u-${name}`, isAuthenticated: true, body: {} }); }
  const typing = (await call('GET', '/api/events/derby/chat')).body.typing;
  assert.equal(typing.names.length, 3);
  assert.equal(typing.more, 2);
});
