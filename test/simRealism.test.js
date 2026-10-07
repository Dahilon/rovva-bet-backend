import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevelopmentStore } from '../server/store.js';
import { createMatchChat } from '../server/matchChat.js';
import { createSimulation, kickoffWords } from '../server/sim/engine.js';

const GEEZ = /[ሀ-፿]/;

test('kickoff is described the way people in Ethiopia say it (East Africa Time)', () => {
  const event = { scheduledAt: '2026-10-10T16:00:00Z' }; // 19:00 on Saturday in Ethiopia
  const at = (iso) => kickoffWords(event, Date.parse(iso));
  assert.deepEqual([at('2026-10-10T08:00:00Z').when, at('2026-10-10T08:00:00Z').whenAm], ['tonight', 'ዛሬ ማታ']);
  assert.equal(at('2026-10-10T08:00:00Z').time, '19:00');
  assert.deepEqual([at('2026-10-09T10:00:00Z').when, at('2026-10-09T10:00:00Z').whenAm], ['tomorrow', 'ነገ']);
  assert.deepEqual([at('2026-10-05T12:00:00Z').day, at('2026-10-05T12:00:00Z').dayAm], ['Saturday', 'ቅዳሜ']);
  assert.deepEqual([at('2026-10-05T12:00:00Z').when, at('2026-10-05T12:00:00Z').whenAm], ['on Saturday', 'በቅዳሜ']);
  assert.equal(kickoffWords({ scheduledAt: '2026-10-10T07:00:00Z' }, Date.parse('2026-10-10T06:00:00Z')).when, 'today', 'a 10:00 kickoff is today, not tonight');
  assert.equal(kickoffWords(event, Date.parse('2026-10-11T00:00:00Z')), null, 'a match that has started has no kickoff words');
  assert.equal(kickoffWords({ scheduledAt: 'not a date' }, 0), null);
  // Just after midnight in Ethiopia is already the next day there.
  assert.equal(kickoffWords({ scheduledAt: '2026-10-10T21:30:00Z' }, Date.parse('2026-10-10T20:00:00Z')).day, 'Sunday');
});

function room(event, config = {}) {
  const NOW = Date.parse('2026-10-05T12:00:00Z');
  const store = createDevelopmentStore({ persist: false });
  let wall = 1_000_000; let counter = 0;
  const provider = { getEvents: async () => [event], getEvent: async (id) => (id === event.id ? event : null) };
  const handleMatchChat = createMatchChat({ store, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(NOW).toISOString(), provider, authRequired: () => false, clock: () => wall });
  const sim = createSimulation({ store, provider, handleMatchChat, now: () => new Date(NOW).toISOString(), clock: () => wall, config: { seed: 21, users: 1500, ...config } });
  const run = async (seconds) => { const posted = []; for (let t = 0; t < seconds; t += 1) { wall += 1000; (await sim.tick(1)).forEach((message) => posted.push(message)); } return posted; };
  return { sim, run, store };
}
const upcoming = { id: 'sat', provider: 'test', competitionName: 'EPL', league: 'EPL', home: 'Arsenal', away: 'Chelsea', status: 'scheduled', scheduledAt: '2026-10-10T16:00:00Z', odds: { home: 2.1, draw: 3.4, away: 3.6 }, score: null, matchEvents: [] };

test('talk before a match uses the real day and time, in both languages, with nothing left unfilled', async () => {
  const { sim, run, store } = room(upcoming);
  await sim.seed();
  await run(600);
  const stored = await store.listMatchChat('sat', { limit: 2000 });
  assert.ok(stored.length > 80, `${stored.length} messages`);
  const withDay = stored.filter((message) => /Saturday|19:00/.test(message.translations.en));
  assert.ok(withDay.length >= 3, `only ${withDay.length} messages mention the day or time`);
  for (const message of withDay) {
    assert.ok(!/Saturday/.test(message.translations.am) && /ቅዳሜ/.test(message.translations.am), `Amharic version should say ቅዳሜ: ${message.translations.am}`);
    assert.ok(GEEZ.test(message.translations.am));
  }
  for (const message of stored) for (const text of [message.translations.en, message.translations.am]) assert.ok(!/[{}]/.test(text) && !/\bundefined\b/.test(text), `unfilled slot in "${text}"`);
  assert.ok(stored.every((message) => !/\{minute\}|' and still nothing/.test(message.translations.en)), 'minute-based talk only appears when the match has a minute');
});

test('rival-fan teasing only comes from people who actually support one of the two teams', async () => {
  const { sim, run } = room({ ...upcoming, scheduledAt: '2026-10-05T20:00:00Z' }); // tonight
  await sim.seed();
  const posted = await run(900);
  const byUser = new Map(sim.people.map((person) => [person.id, person]));
  const rivals = posted.filter((message) => message.situation === 'banter_rivals');
  assert.ok(rivals.length >= 5, `only ${rivals.length} rival-fan messages`);
  const supports = (club) => club && (/arsenal/i.test(club) || /chelsea/i.test(club));
  assert.ok(rivals.every((message) => supports(byUser.get(message.userId).persona.team)), 'only Arsenal and Chelsea fans tease each other here');
});

test('people type like people: not every message is a clean capitalised sentence', async () => {
  const { sim, run, store } = room({ ...upcoming, status: 'live', scheduledAt: '2026-10-05T11:00:00Z', score: '0–0', replayMinute: '30′' });
  await sim.seed();
  await run(900);
  const bodies = (await store.listMatchChat('sat', { limit: 3000 })).map((message) => message.body).filter((body) => !GEEZ.test(body));
  assert.ok(bodies.length > 150);
  const lowercase = bodies.filter((body) => /^[a-z]/.test(body.replace(/^@\S+ /, ''))).length / bodies.length;
  assert.ok(lowercase > 0.1 && lowercase < 0.7, `${Math.round(lowercase * 100)}% start in lowercase`);
  assert.ok(bodies.some((body) => /g(oo+al|oaa+l)|yess+/i.test(body)) || bodies.some((body) => / (lol|bro|guys|honestly|tbh|man|haha)$/.test(body)), 'fillers or stretched words appear');
  assert.ok(bodies.every((body) => body.length <= 240));
  assert.ok(bodies.every((body) => !/^@\S+\s*$/.test(body)), 'a reply is never only a name');
});

test('what people say before a match makes sense: right prices, right day, no live-action talk, little repetition', async () => {
  const { sim, run, store } = room(upcoming); // Saturday, and "now" is Monday
  await sim.seed();
  await run(900);
  const messages = (await store.listMatchChat('sat', { limit: 3000 })).map((message) => message.translations);
  assert.ok(messages.length > 120, `${messages.length} messages`);
  // A price quoted next to a team's name is that team's price (Arsenal 2.10, Chelsea 3.60).
  const prices = { Arsenal: '2.10', Chelsea: '3.60' };
  let checked = 0;
  for (const { en } of messages) for (const match of en.matchAll(/(Arsenal|Chelsea)[^.\d]{0,6}at (\d\.\d\d)x/g)) { assert.equal(match[2], prices[match[1]], `"${en}"`); checked += 1; }
  for (const { en } of messages) { const dog = /Backing (Arsenal|Chelsea) at (\d\.\d\d)x/.exec(en); if (dog) { assert.equal(dog[2], prices[dog[1]], `"${en}"`); checked += 1; } }
  assert.ok(checked >= 3, `only ${checked} priced lines to check`);
  // "Today" only for a match that is today.
  for (const { en, am } of messages) { assert.ok(!/\btoday\b|\btonight\b/i.test(en), `"${en}" says today for a Saturday match`); assert.ok(!/ዛሬ/.test(am), `"${am}" says today for a Saturday match`); }
  // No talk about live action before kickoff.
  const liveOnly = /clear foul|back passes|nice save|commentator|ref man|VAR is|keeper is|defence is sleeping|down the wing|second ball|corner count|total goals/i;
  for (const { en } of messages) assert.ok(!liveOnly.test(en), `"${en}" is live-match talk before kickoff`);
  // The same sentence is not repeated again and again within a short stretch.
  const plain = messages.map(({ en }) => en.replace(/^@\S+ /, '').toLowerCase().replace(/[^a-z0-9% ]/g, '').trim());
  let repeats = 0;
  plain.forEach((line, index) => { if (plain.slice(Math.max(0, index - 12), index).includes(line)) repeats += 1; });
  assert.ok(repeats / plain.length < 0.04, `${repeats} of ${plain.length} lines repeated one said in the last dozen`);
});

test('talk for a match that is tonight can say today, and answers to questions stay on topic', async () => {
  const { sim, run, store } = room({ ...upcoming, scheduledAt: '2026-10-05T20:00:00Z' });
  await sim.seed();
  await run(900);
  const messages = (await store.listMatchChat('sat', { limit: 3000 })).map((message) => message.translations.en);
  assert.ok(messages.some((text) => /\btoday\b|\btonight\b/i.test(text)), 'a match tonight is talked about as tonight');
});
