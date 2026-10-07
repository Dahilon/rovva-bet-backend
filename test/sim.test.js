import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevelopmentStore } from '../server/store.js';
import { createMatchChat } from '../server/matchChat.js';
import { crowdFor, messagesPerMinute, staticImportance, timeFactor } from '../server/sim/importance.js';
import { ARCHETYPES, generatePopulation } from '../server/sim/personas.js';
import { KNOWN_SLOTS, PHRASES, SITUATIONS, slotsOf } from '../server/sim/phrases.js';
import { createSimulation, parseScore } from '../server/sim/engine.js';
import { startSimulation } from '../server/sim/start.js';

const NOW = Date.parse('2026-10-10T12:00:00Z');
const iso = (offsetHours) => new Date(NOW + offsetHours * 3_600_000).toISOString();
const match = (id, home, away, status, offsetHours, extra = {}) => ({ id, provider: 'test', competitionName: 'EPL', league: 'EPL', home, away, status, scheduledAt: iso(offsetHours), odds: { home: 2.1, draw: 3.4, away: 3.6 }, score: null, matchEvents: [], ...extra });

function harness(events, config = {}) {
  const store = createDevelopmentStore({ persist: false });
  let wall = 1_000_000; let counter = 0;
  const provider = { getEvents: async () => events, getEvent: async (id) => events.find((event) => event.id === id) || null };
  const handleMatchChat = createMatchChat({ store, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(NOW).toISOString(), provider, authRequired: () => false, clock: () => wall });
  const sim = createSimulation({ store, provider, handleMatchChat, now: () => new Date(NOW).toISOString(), clock: () => wall, config: { seed: 7, users: 300, ...config } });
  const run = async (seconds, onTick) => { const posted = []; for (let t = 0; t < seconds; t += 2) { wall += 2000; const batch = await sim.tick(2); batch.forEach((message) => posted.push({ ...message, at: wall })); if (onTick) await onTick(t); } return posted; };
  return { store, sim, run, advance: (ms) => { wall += ms; } };
}

test('importance: derbies and big leagues outrank small matches, and time to kickoff matters', () => {
  const derby = match('a', 'Manchester United', 'Manchester City', 'live', 0);
  const mid = match('b', 'Brentford', 'Fulham', 'live', 0);
  const local = match('c', 'Dire Dawa', 'Hawassa', 'live', 0, { competitionName: 'Some Regional Cup', league: 'Some Regional Cup' });
  assert.ok(staticImportance(derby) > staticImportance(mid));
  assert.ok(staticImportance(mid) > staticImportance(local));
  const base = { competitionName: 'EPL', home: 'Arsenal', away: 'Chelsea' };
  const factors = [0.5, 5, 20, 60, 120, 250, 500, 800].map((hours) => timeFactor({ ...base, status: 'scheduled', scheduledAt: iso(hours) }, NOW));
  assert.ok(factors.every((value, index) => index === 0 || value <= factors[index - 1]), 'closer matches never get a smaller factor');
  assert.ok(factors.at(-2) > 0, 'a match three weeks away still has a few early fans');
  assert.equal(factors.at(-1), 0, 'matches more than a month away are silent');
  assert.equal(timeFactor({ status: 'live' }, NOW), 1);
});

test('crowd size follows live status and real-world importance', () => {
  const size = (event) => crowdFor(event, NOW).present;
  const liveDerby = size(match('a', 'Manchester United', 'Manchester City', 'live', 0));
  const liveMid = size(match('b', 'Brentford', 'Fulham', 'live', 0));
  const nextWeekBig = size(match('c', 'Arsenal', 'Liverpool', 'scheduled', 150));
  const nextWeekSmall = size(match('d', 'Brentford', 'Fulham', 'scheduled', 150));
  const farAway = size(match('e', 'Arsenal', 'Liverpool', 'scheduled', 24 * 45));
  assert.ok(liveDerby > liveMid && liveMid > nextWeekBig && nextWeekBig > nextWeekSmall, `${liveDerby} ${liveMid} ${nextWeekBig} ${nextWeekSmall}`);
  assert.equal(liveDerby, 250);
  assert.equal(farAway, 0);
  assert.ok(messagesPerMinute(crowdFor(match('a', 'Manchester United', 'Manchester City', 'live', 0), NOW), 'live') > messagesPerMinute(crowdFor(match('d', 'Brentford', 'Fulham', 'scheduled', 150), NOW), 'scheduled') * 20);
});

test('population is deterministic, unique, and has a mix of fans and styles', () => {
  const a = generatePopulation({ count: 300, seed: 3 }); const b = generatePopulation({ count: 300, seed: 3 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.map((p) => p.name), generatePopulation({ count: 300, seed: 4 }).map((p) => p.name));
  assert.equal(new Set(a.map((person) => person.name)).size, 300);
  assert.equal(new Set(a.map((person) => person.id)).size, 300);
  assert.ok(a.every((person) => /^[a-z0-9_]+$/.test(person.name) && person.name.length <= 24));
  assert.equal(new Set(a.map((person) => person.persona.archetype)).size, Object.keys(ARCHETYPES).length);
  assert.ok(new Set(a.map((person) => person.persona.team)).size >= 8);
});

test('phrase library hygiene: slots are known, lines are short, no duplicates, every situation covers English and Amharic', () => {
  const geez = /[ሀ-፿]/;
  for (const situation of SITUATIONS) {
    const lines = PHRASES[situation];
    assert.ok(lines.length >= 3, `${situation} needs more lines`);
    assert.equal(new Set(lines.map(([text]) => text)).size, lines.length, `${situation} has a duplicate line`);
    for (const [text, language, personas] of lines) {
      assert.ok(text.length > 0 && text.length <= 120, `${situation}: "${text}" length`);
      assert.ok(['en', 'latin', 'geez'].includes(language), `${situation}: language`);
      assert.equal(geez.test(text), language === 'geez', `${situation}: "${text}" script does not match its language tag`);
      assert.ok(slotsOf(text).every((slot) => KNOWN_SLOTS.has(slot)), `${situation}: unknown slot in "${text}"`);
      for (const persona of personas || []) assert.ok(ARCHETYPES[persona], `${situation}: unknown persona ${persona}`);
    }
  }
  const languages = (situation) => new Set(PHRASES[situation].map(([, language]) => language));
  for (const situation of ['pre_far', 'goal_cheer', 'halftime', 'idle_live', 'fulltime_win', 'fulltime_loss']) {
    assert.ok(languages(situation).has('en') && (languages(situation).has('latin') || languages(situation).has('geez')), `${situation} lacks English or Amharic`);
  }
});

test('score parsing handles the replay format', () => {
  assert.deepEqual(parseScore('3–2'), [3, 2]);
  assert.deepEqual(parseScore('0-0'), [0, 0]);
  assert.equal(parseScore(null), null);
});

test('chat volume scales with the match: live derby > live ordinary > next week > far away', async () => {
  const events = [
    match('derby', 'Manchester United', 'Manchester City', 'live', 0, { score: '0–0', replayMinute: '20′' }),
    match('ordinary', 'Brentford', 'Fulham', 'live', 0, { score: '0–0', replayMinute: '20′' }),
    match('week-big', 'Arsenal', 'Liverpool', 'scheduled', 150),
    match('week-small', 'Brentford', 'Fulham', 'scheduled', 150),
    match('far', 'Arsenal', 'Liverpool', 'scheduled', 24 * 60),
  ];
  const { run, store } = harness(events);
  const posted = await run(1800);
  const count = (id) => posted.filter((message) => message.eventId === id).length;
  assert.ok(count('derby') > count('ordinary') * 1.3, `${count('derby')} vs ${count('ordinary')}`);
  assert.ok(count('ordinary') > count('week-big') * 1.5, `${count('ordinary')} vs ${count('week-big')}`);
  assert.ok(count('week-big') >= count('week-small'));
  assert.ok(count('week-small') >= 1);
  assert.equal(count('far'), 0);
  const chatting = (await store.listMatchChat('derby', { limit: 50 })).length;
  assert.ok(chatting > 0);
  assert.ok(posted.every((message) => message.body.length > 0 && message.body.length <= 240 && !/[{}]/.test(message.body)));
});

test('nobody talks twice within the minimum gap, and the same line is not posted back to back', async () => {
  const { run } = harness([match('derby', 'Manchester United', 'Manchester City', 'live', 0, { score: '0–0', replayMinute: '20′' })]);
  const posted = await run(900);
  const lastByUser = new Map();
  for (const message of posted) {
    assert.ok(!lastByUser.has(message.userId) || message.at - lastByUser.get(message.userId) >= 1_000, `${message.name} spoke twice in the same second`);
    lastByUser.set(message.userId, message.at);
  }
  const strip = (body) => body.replace(/ [\u{1F300}-\u{1FAFF}\u26BD]$/u, '');
  // With hundreds of people talking, the same short line can legitimately come from different people, but never twice in a row.
  posted.forEach((message, index) => { if (index) assert.notEqual(strip(message.body), strip(posted[index - 1].body)); });
  assert.ok(new Set(posted.map((message) => strip(message.body))).size >= 40, 'a quarter of an hour needs real variety');
});

test('the crowd talks in English, Latin-script Amharic and Ge\'ez Amharic', async () => {
  const { run } = harness([match('derby', 'Arsenal', 'Chelsea', 'live', 0, { score: '0–0', replayMinute: '20′' })]);
  const bodies = (await run(1800)).map((message) => message.body);
  assert.ok(bodies.some((body) => /[ሀ-፿]/.test(body)), 'some Ge\'ez-script lines');
  assert.ok(bodies.some((body) => /\b(betam|des yilal|gol gol|ayzoh|weyne|tiru chewata|lik neh|yihonal|ene .* lay negn)\b/i.test(body)), 'some Latin-script Amharic lines');
  assert.ok(bodies.some((body) => /^[\x00-\x7F]+$/.test(body)), 'some English lines');
});

test('a goal triggers a burst of reactions, with supporters cheering and groaning', async () => {
  const seen = new Set();
  for (const seed of [1, 2, 3, 4, 5]) {
    const event = match('goal', 'Arsenal', 'Chelsea', 'live', 0, { score: '0–0', replayMinute: '30′' });
    const { run } = harness([event], { seed });
    await run(60);
    event.score = '1–0'; event.matchEvents = [{ minute: 31, outcome: 'home', player: 'Bukayo Saka', time: '31′' }];
    const goalLines = (await run(40)).filter((message) => message.situation.startsWith('goal_'));
    assert.ok(goalLines.length >= 3, `seed ${seed}: only ${goalLines.length} goal reactions`);
    goalLines.forEach((message) => seen.add(message.situation));
  }
  assert.ok(seen.has('goal_cheer') && seen.has('goal_groan'), [...seen].join());
});

test('full time brings win, loss and neutral reactions', async () => {
  const event = match('ft', 'Arsenal', 'Chelsea', 'live', 0, { score: '2–1', replayMinute: '89′' });
  const { run } = harness([event]);
  await run(30);
  event.status = 'final'; event.finishedAt = new Date(NOW).toISOString();
  const after = await run(40);
  const kinds = new Set(after.filter((message) => message.situation.startsWith('fulltime_')).map((message) => message.situation));
  assert.ok(kinds.size >= 2, [...kinds].join());
  assert.ok(after.filter((message) => message.situation.startsWith('fulltime_')).length >= 4);
});

test('simulation refuses to start in production and can be stopped', () => {
  assert.throws(() => startSimulation({}, { env: { NODE_ENV: 'production' } }), /must not run in production/);
});

test('purging removes simulated users and their messages but leaves real people alone', async () => {
  const event = match('p', 'Arsenal', 'Chelsea', 'live', 0, { score: '0–0', replayMinute: '20′' });
  const { run, store, sim } = harness([event]);
  await sim.seed();
  store.upsertUser?.({ id: 'real-1', name: 'Real Person' });
  await store.createMatchChatMessage({ id: 'real-msg', eventId: 'p', userId: 'demo-user', body: 'a real message', createdAt: new Date(NOW).toISOString() });
  await run(120);
  const before = store.state.users.filter((user) => user.isSynthetic).length;
  assert.ok(before >= 300);
  const removed = await store.purgeSyntheticUsers();
  assert.equal(removed.users, before);
  assert.ok(removed.messages > 0);
  assert.equal(store.state.users.filter((user) => user.isSynthetic).length, 0);
  assert.deepEqual((await store.listMatchChat('p', { limit: 50 })).map((message) => message.body), ['a real message']);
});
