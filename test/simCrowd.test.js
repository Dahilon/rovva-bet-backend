import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevelopmentStore } from '../server/store.js';
import { createMatchChat } from '../server/matchChat.js';
import { createSimulation } from '../server/sim/engine.js';

const NOW = Date.parse('2026-10-10T12:00:00Z');
const iso = (hours) => new Date(NOW + hours * 3_600_000).toISOString();
const live = (id, home, away, extra = {}) => ({ id, provider: 'test', competitionName: 'EPL', league: 'EPL', home, away, status: 'live', scheduledAt: iso(0), odds: { home: 2.1, draw: 3.4, away: 3.6 }, score: '0–0', replayMinute: '20′', matchEvents: [], ...extra });

function harness(events, config = {}) {
  const store = createDevelopmentStore({ persist: false });
  let wall = 1_000_000; let counter = 0;
  const provider = { getEvents: async () => events, getEvent: async (id) => events.find((event) => event.id === id) || null };
  const handleMatchChat = createMatchChat({ store, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(NOW).toISOString(), provider, authRequired: () => false, clock: () => wall });
  const sim = createSimulation({ store, provider, handleMatchChat, now: () => new Date(NOW).toISOString(), clock: () => wall, config: { seed: 3, ...config } });
  const run = async (seconds) => { const posted = []; for (let t = 0; t < seconds; t += 2) { wall += 2000; (await sim.tick(2)).forEach((message) => posted.push({ ...message, at: wall })); } return posted; };
  return { store, sim, run, clockNow: () => wall };
}

test('a big live match has hundreds of people present, and hundreds of different people chat within ten minutes', async () => {
  const { sim, run, store } = harness([live('derby', 'Manchester United', 'Manchester City')], { users: 1500 });
  await sim.seed();
  const posted = await run(600);
  assert.ok(sim.stats().activeBots >= 450, `${sim.stats().activeBots} bots present`);
  const chatters = new Set(posted.map((message) => message.userId));
  assert.ok(chatters.size >= 200, `only ${chatters.size} different people chatted`);
  const perMinute = posted.length / 10;
  assert.ok(perMinute >= 20 && perMinute <= 120, `${perMinute} messages a minute`);
  assert.ok((await store.listMatchChat('derby', { limit: 50 })).length > 0);
});

test('every bot is on their own random timer: their gaps vary a lot and nothing happens in lockstep', async () => {
  const { sim, run } = harness([live('derby', 'Manchester United', 'Manchester City')], { users: 1500, minGapMs: 4000 });
  await sim.seed();
  const posted = await run(1800);
  const byUser = new Map();
  for (const message of posted) byUser.set(message.userId, [...(byUser.get(message.userId) || []), message.at]);
  const gaps = [];
  for (const times of byUser.values()) for (let i = 1; i < times.length; i += 1) gaps.push(times[i] - times[i - 1]);
  assert.ok(gaps.length > 200, `${gaps.length} repeat gaps`);
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const sd = Math.sqrt(gaps.reduce((sum, gap) => sum + (gap - mean) ** 2, 0) / gaps.length);
  assert.ok(sd / mean > 0.6, `gaps are too regular (spread ${(sd / mean).toFixed(2)})`);
  assert.ok(Math.min(...gaps) >= 4000, 'nobody talks faster than the minimum gap');
  // Messages are spread across the whole period rather than arriving in a few synchronized bursts.
  const slots = new Set(posted.map((message) => message.at));
  assert.ok(slots.size > 0.6 * (1800 / 2), `messages arrive in only ${slots.size} of ${1800 / 2} time slots`);
});

test('crowds grow as kickoff approaches and shrink for matches far away', async () => {
  const match = { ...live('growing', 'Arsenal', 'Chelsea'), status: 'scheduled', scheduledAt: iso(24 * 10), score: null, replayMinute: null };
  const { sim, run } = harness([match], { users: 1500 });
  await sim.seed();
  await run(120);
  const far = sim.stats().activeBots;
  match.scheduledAt = iso(1);
  await run(120);
  const near = sim.stats().activeBots;
  assert.ok(far > 0 && near > far * 2, `${far} bots ten days out, ${near} an hour before kickoff`);
});

test('a goal pushed through the real-feed hook sets off a wave of reactions from a large share of the room', async () => {
  const baseline = harness([live('big', 'Arsenal', 'Chelsea')], { users: 1500, seed: 5 });
  await baseline.sim.seed(); await baseline.run(60);
  const quiet = (await baseline.run(40)).length;

  const { sim, run } = harness([live('big', 'Arsenal', 'Chelsea')], { users: 1500, seed: 5 });
  await sim.seed(); await run(60);
  assert.equal(sim.pushMatchEvent('big', { type: 'goal', side: 'home', player: 'Bukayo Saka', score: '1–0', minute: 23 }), true);
  const after = await run(40);
  const reactions = after.filter((message) => message.situation.startsWith('goal_'));
  assert.ok(reactions.length >= 30, `only ${reactions.length} goal reactions`);
  assert.ok(reactions.some((message) => message.situation === 'goal_cheer') && reactions.some((message) => message.situation === 'goal_groan'), 'supporters of both sides react differently');
  assert.ok(new Set(reactions.map((message) => message.at)).size >= 8, 'reactions trickle in over many moments, not all at once');
  assert.ok(new Set(reactions.map((message) => message.userId)).size === reactions.length, 'each person reacts once');
  assert.ok(after.length > quiet * 1.4, `${after.length} messages after the goal vs ${quiet} in a quiet period`);
  assert.ok(reactions.filter((message) => message.at - 0 > 0).length === reactions.length);
});

test('other match events from a real feed also move the room, and unknown ones do nothing', async () => {
  const { sim, run } = harness([live('big', 'Arsenal', 'Chelsea')], { users: 1500, seed: 8 });
  await sim.seed(); await run(60);
  assert.equal(sim.pushMatchEvent('big', { type: 'yellow_card', side: 'home' }), false);
  sim.pushMatchEvent('big', { type: 'red_card', side: 'away', minute: 40 });
  const after = await run(40);
  assert.ok(after.filter((message) => message.situation === 'red_card').length >= 10);
  sim.pushMatchEvent('big', { type: 'fulltime', winnerSide: 'home' });
  const end = await run(40);
  const kinds = new Set(end.filter((message) => message.situation.startsWith('fulltime_')).map((message) => message.situation));
  assert.ok(kinds.has('fulltime_win') && kinds.has('fulltime_loss'));
});

test('"chatting" counts everyone in the room straight away, not just people who have already spoken', async () => {
  const store = createDevelopmentStore({ persist: false });
  let wall = 1_000_000; let counter = 0;
  const events = [live('derby', 'Manchester United', 'Manchester City')];
  const provider = { getEvents: async () => events, getEvent: async (id) => events.find((event) => event.id === id) || null };
  const presence = new Map();
  const handleMatchChat = createMatchChat({ store, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(NOW).toISOString(), provider, authRequired: () => false, clock: () => wall, presence });
  const sim = createSimulation({ store, provider, handleMatchChat, presence, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(NOW).toISOString(), clock: () => wall, config: { seed: 4, users: 1500 } });
  await sim.seed();
  wall += 2000; await sim.tick(2);
  const url = new URL('http://x/api/events/derby/chat');
  const reply = await handleMatchChat({ req: { method: 'GET' }, url, parts: ['api', 'events', 'derby', 'chat'], userId: 'demo-user', isAuthenticated: false, readBody: async () => ({}) });
  assert.ok(reply.body.chatting >= 400, `heading would say ${reply.body.chatting}`);
  assert.ok(presence.get('derby') >= 400);
});

test('a chat opened for the first time already has a backlog of conversation, once, spread over the last few minutes', async () => {
  const store = createDevelopmentStore({ persist: false });
  let wall = 1_000_000; let counter = 0;
  const events = [live('derby', 'Manchester United', 'Manchester City')];
  const provider = { getEvents: async () => events, getEvent: async (id) => events.find((event) => event.id === id) || null };
  const handleMatchChat = createMatchChat({ store, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(NOW).toISOString(), provider, authRequired: () => false, clock: () => wall });
  const make = () => createSimulation({ store, provider, handleMatchChat, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(NOW).toISOString(), clock: () => wall, config: { seed: 4, users: 1500 } });
  const sim = make();
  await sim.seed();
  wall += 2000; await sim.tick(2);
  const backlog = await store.listMatchChat('derby', { limit: 100 });
  assert.ok(backlog.length >= 50, `only ${backlog.length} messages in the latest page`);
  const all = await store.listMatchChat('derby', { limit: 400 });
  assert.ok(all.length >= 200, `only ${all.length} messages in the backlog`);
  const times = all.map((message) => Date.parse(message.createdAt));
  assert.ok(Math.max(...times) - Math.min(...times) > 60 * 60_000, 'the backlog spans the last couple of hours, not a single moment');
  assert.ok(new Set(all.map((message) => message.userId)).size >= 80, 'many different people'); 
  assert.ok(all.every((message) => message.translations?.en && message.translations?.am));
  const before = (await store.listMatchChat('derby', { limit: 200 })).length;
  for (let i = 0; i < 5; i += 1) { wall += 2000; await sim.tick(2); }
  const second = make();
  wall += 2000; await second.tick(2); // a restart on a store that already has history adds no second backlog
  const after = (await store.listMatchChat('derby', { limit: 400 })).length;
  assert.ok(after - before < 60, `${after - before} messages appeared instead of a few`);
});
