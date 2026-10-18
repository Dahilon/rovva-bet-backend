import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createDevelopmentStore } from '../server/store.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createSimulation, shortName } from '../server/sim/engine.js';
import { createInvoker } from '../server/sim/invoke.js';
import { classifyMessage } from '../server/sim/replies.js';

const event = { home: 'Manchester City', away: 'Sunderland AFC' };
const withSimulation = async (fn) => {
  const previous = process.env.ROVVA_SIMULATION;
  process.env.ROVVA_SIMULATION = '1';
  try { return await fn(); } finally { if (previous === undefined) delete process.env.ROVVA_SIMULATION; else process.env.ROVVA_SIMULATION = previous; }
};

test('messages are classified in English and Amharic', () => {
  const kind = (text) => classifyMessage(text, event, shortName).kind;
  for (const text of ['hi', 'Hello everyone', 'selam', 'ሰላም', 'hey!']) assert.equal(kind(text), 'greeting', text);
  for (const text of ['who wins today?', 'ማን ያሸንፋል?', 'Man yashenfal zare', 'what are the odds', 'City or Sunderland?', 'selam everyone, who wins today?', 'hey who is winning']) assert.equal(kind(text), 'question', text);
  for (const text of ['GOAL!!', 'gol gol', 'ጎል!']) assert.equal(kind(text), 'goal', text);
  for (const text of ['City look strong', 'this game is boring']) assert.equal(kind(text), 'generic', text);
  assert.equal(classifyMessage('City look strong', event, shortName).team, 'home');
  assert.equal(classifyMessage('Sunderland will lose', event, shortName).team, 'away');
  assert.equal(classifyMessage('City or Sunderland?', event, shortName).team, null, 'both teams mentioned means no side');
});

function setup(userName = 'Test Person') {
  const store = createDevelopmentStore({ persist: false });
  let wall = 2_000_000;
  // The chat rate limiter follows the same virtual clock as the simulation, so fast-forwarding behaves like real waiting.
  const handler = createRovvaRequestHandler({ store, chatClock: () => wall, authenticate: async () => ({ id: 'demo-user', user_metadata: { full_name: userName } }) });
  const invoke = createInvoker(handler);
  const humanPost = async (url, body) => {
    const req = Readable.from([JSON.stringify(body)]);
    Object.assign(req, { method: 'POST', url, headers: { 'content-type': 'application/json' } });
    let status, payload = '';
    await handler(req, { writeHead(code) { status = code; }, end(value = '') { payload = String(value); } });
    return { status, body: JSON.parse(payload || '{}') };
  };
  const sim = createSimulation({ ...handler.context, invoke, clock: () => wall, config: { seed: 9, users: 150, liveCap: 12, preCap: 10, betLiveCap: 0.0001, betPreCap: 0.0001, squadRateBoost: 0.0001, perTickCap: 12 } });
  const run = async (seconds) => { for (let t = 0; t < seconds; t += 2) { wall += 2000; await sim.tick(2); } };
  return { store, invoke, humanPost, sim, run, advance: (ms) => { wall += ms; } };
}
const LIVE = 'al-ahly-esperance'; // a live match in the default provider, so there is a crowd

test('a real person who says hello is greeted by name, and old history is not answered', async () => {
  await withSimulation(async () => {
    const { store, humanPost, sim, run } = setup('Meron');
    await sim.seed();
    // Old history that existed before the simulation started watching.
    await store.createMatchChatMessage({ id: 'old', eventId: LIVE, userId: 'demo-user', authorName: 'Earlier Person', body: 'selam this was here before', createdAt: new Date().toISOString() });
    await run(30);
    const quiet = (await store.listMatchChat(LIVE, { limit: 50 })).filter((message) => message.body.startsWith('@Earlier'));
    assert.equal(quiet.length, 0, 'nobody answers messages that were there before');

    await humanPost(`/api/events/${LIVE}/chat`, { body: 'selam everyone', displayName: 'Meron' });
    await run(40);
    const replies = (await store.listMatchChat(LIVE, { limit: 100 })).filter((message) => message.body.startsWith('@Meron '));
    assert.ok(replies.length >= 1 && replies.length <= 2, `${replies.length} replies`);
    assert.ok(replies.every((message) => /^sim:/.test(message.userId) && message.synthetic), 'replies come from simulated users');
    assert.ok(replies.every((message) => message.translations?.en?.startsWith('@Meron ') && message.translations?.am?.startsWith('@Meron ')), 'the name is in both language versions');
    assert.ok(replies.every((message) => /[ሀ-፿]/.test(message.translations.am)), 'the Amharic version is in Ge\'ez');
  });
});

test('a question gets an on-topic answer, and replying is rate limited per person', async () => {
  await withSimulation(async () => {
    const { store, humanPost, sim, run } = setup('Dawit');
    await sim.seed();
    await run(10);
    await humanPost(`/api/events/${LIVE}/chat`, { body: 'who do you think wins today?', displayName: 'Dawit' });
    await run(40);
    const answers = (await store.listMatchChat(LIVE, { limit: 100 })).filter((message) => message.body.startsWith('@Dawit '));
    assert.ok(answers.length >= 1, 'a question is answered');
    assert.ok(answers.some((message) => /\d\.\d\d|\?|%|ማን|ያሸንፋል|ዛሬ|ደስ|ልክ/.test(message.translations.en + message.translations.am) || message.body.length > 10));
    // Spamming does not get a bot reply for every line.
    const before = (await store.listMatchChat(LIVE, { limit: 200 })).filter((message) => message.body.startsWith('@Dawit ')).length;
    for (let i = 0; i < 3; i += 1) { await humanPost(`/api/events/${LIVE}/chat`, { body: `spam ${i}`, displayName: 'Dawit' }); await run(2); }
    await run(20);
    const after = (await store.listMatchChat(LIVE, { limit: 200 })).filter((message) => message.body.startsWith('@Dawit ')).length;
    assert.ok(after - before <= 2, `${after - before} more replies to three quick messages`);
  });
});

test('viewers see the reply in their own language', async () => {
  await withSimulation(async () => {
    const { invoke, humanPost, sim, run } = setup('Hana');
    await sim.seed();
    await run(10);
    await humanPost(`/api/events/${LIVE}/chat`, { body: 'selam', displayName: 'Hana' });
    await run(40);
    const read = async (lang) => (await invoke('GET', `/api/events/${LIVE}/chat?lang=${lang}&limit=100`)).body.messages.filter((message) => message.body.startsWith('@Hana '));
    const am = await read('am'); const en = await read('en');
    assert.ok(am.length >= 1 && am.length === en.length);
    assert.ok(am.every((message) => /[ሀ-፿]/.test(message.body)));
    assert.ok(en.every((message) => !/[ሀ-፿]/.test(message.body.replace('@Hana ', ''))));
  });
});
