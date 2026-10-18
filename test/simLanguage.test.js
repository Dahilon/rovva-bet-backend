import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createDevelopmentStore } from '../server/store.js';
import { createRovvaRequestHandler } from '../server/index.js';
import { createSimulation } from '../server/sim/engine.js';
import { createInvoker } from '../server/sim/invoke.js';
import { PHRASES, slotsOf } from '../server/sim/phrases.js';
import { AMHARIC, ENGLISH } from '../server/sim/translations.js';
import { localize, trustedTranslations } from '../server/localize.js';

const GEEZ = /[ሀ-፿]/;
const withSimulation = async (fn) => {
  const previous = process.env.ROVVA_SIMULATION;
  process.env.ROVVA_SIMULATION = '1';
  try { return await fn(); } finally { if (previous === undefined) delete process.env.ROVVA_SIMULATION; else process.env.ROVVA_SIMULATION = previous; }
};

test('every phrase has a counterpart in the other language, with the same slots, and no stray entries', () => {
  const originals = new Set();
  for (const [situation, lines] of Object.entries(PHRASES)) {
    for (const [text, language] of lines) {
      originals.add(text);
      const counterpart = language === 'geez' ? ENGLISH[text] : AMHARIC[text];
      assert.ok(counterpart, `${situation}: no counterpart for "${text}"`);
      assert.deepEqual(slotsOf(counterpart).sort(), slotsOf(text).sort(), `${situation}: slots differ for "${text}"`);
      if (language === 'geez') assert.ok(!GEEZ.test(counterpart), `English version of "${text}" contains Ge'ez`);
      else assert.ok(GEEZ.test(counterpart), `Amharic version of "${text}" is not in Ge'ez script`);
      assert.ok(counterpart.length <= 140, `${situation}: counterpart too long`);
    }
  }
  for (const key of [...Object.keys(AMHARIC), ...Object.keys(ENGLISH)]) assert.ok(originals.has(key), `translation for a phrase that no longer exists: "${key}"`);
});

test('localize swaps the body only when a translation for that language exists, and never leaks translations', () => {
  const message = { id: 'm', body: 'Gol gol gol!!', translations: { en: 'Goal goal goal!!', am: 'ጎል ጎል ጎል!!' } };
  assert.equal(localize(message, 'am').body, 'ጎል ጎል ጎል!!');
  assert.equal(localize(message, 'en').body, 'Goal goal goal!!');
  assert.equal(localize(message, null).body, 'Gol gol gol!!');
  assert.equal(localize(message, 'fr').body, 'Gol gol gol!!');
  assert.ok(!('translations' in localize(message, 'am')) && !('translations' in localize(message, null)));
  assert.equal(localize({ id: 'r', body: 'typed by a person' }, 'am').body, 'typed by a person');
  assert.deepEqual(trustedTranslations({ en: ' a  b ', am: 'x', fr: 'no' }, true), { en: 'a b', am: 'x' });
  assert.equal(trustedTranslations({ en: 'a' }, false), null);
});

test('chat is returned in the viewer\'s language; people\'s own messages are untouched; clients cannot inject translations', async () => {
  await withSimulation(async () => {
    const store = createDevelopmentStore({ persist: false });
    const handler = createRovvaRequestHandler({ store, authenticate: async () => ({ id: 'demo-user' }) });
    const invoke = createInvoker(handler); // in-process, so it is trusted to supply translations
    const eventId = 'st-george-bunna';
    const sim = { id: 'sim-0001' };
    await store.ensureSyntheticUser({ id: sim.id, name: 'sim_one', persona: {} });
    const body = { body: 'Gol gol gol!!', translations: { en: 'Goal goal goal!!', am: 'ጎል ጎል ጎል!!' } };
    assert.equal((await invoke('POST', `/api/events/${eventId}/chat`, { userId: sim.id, body })).status, 201);
    // A request over the network carrying translations: they must be ignored.
    const req = Readable.from([JSON.stringify({ body: 'hello there', translations: { en: 'spoofed', am: 'ተበላሸ' } })]);
    Object.assign(req, { method: 'POST', url: `/api/events/${eventId}/chat`, headers: { 'content-type': 'application/json' } });
    let status; await handler(req, { writeHead(code) { status = code; }, end() {} });
    assert.equal(status, 201);

    const read = async (lang) => (await invoke('GET', `/api/events/${eventId}/chat${lang ? `?lang=${lang}` : ''}`)).body.messages.map((message) => message.body);
    assert.deepEqual(await read('am'), ['ጎል ጎል ጎል!!', 'hello there']);
    assert.deepEqual(await read('en'), ['Goal goal goal!!', 'hello there']);
    assert.deepEqual(await read(null), ['Gol gol gol!!', 'hello there']);
    const preview = (await invoke('GET', `/api/chat/previews?eventIds=${eventId}&lang=am`)).body.previews[eventId].messages.map((message) => message.body);
    assert.deepEqual(preview, ['ጎል ጎል ጎል!!', 'hello there']);
    assert.ok((await invoke('GET', `/api/events/${eventId}/chat?lang=am`)).body.messages.every((message) => !('translations' in message)));
  });
});

test('squad chat honours the language too', async () => {
  await withSimulation(async () => {
    const store = createDevelopmentStore({ persist: false });
    const handler = createRovvaRequestHandler({ store, authenticate: async () => ({ id: 'demo-user' }) });
    const invoke = createInvoker(handler);
    await store.ensureSyntheticUser({ id: 'sim-0001', name: 'sim_one', persona: {} });
    await store.addSquadMember('demo-squad', 'sim-0001');
    await invoke('POST', '/api/squads/demo-squad/chat', { userId: 'sim-0001', body: { body: 'Betam des yilal, squad!', translations: { en: 'Betam des yilal, squad!', am: 'በጣም ደስ ይላል ቡድን!' } } });
    await invoke('POST', '/api/squads/demo-squad/chat', { userId: 'sim-0001', body: { body: 'my own words' } });
    assert.deepEqual((await invoke('GET', '/api/squads/demo-squad/chat?lang=am')).body.messages.map((message) => message.body), ['በጣም ደስ ይላል ቡድን!', 'my own words']);
    assert.deepEqual((await invoke('GET', '/api/squads/demo-squad/chat')).body.messages.map((message) => message.body), ['Betam des yilal, squad!', 'my own words']);
  });
});

test('every simulated message is stored in both languages, and draw bets read naturally in Amharic', async () => {
  await withSimulation(async () => {
    const store = createDevelopmentStore({ persist: false });
    const handler = createRovvaRequestHandler({ store });
    let wall = 3_000_000;
    const sim = createSimulation({ ...handler.context, invoke: createInvoker(handler), clock: () => wall, config: { seed: 17, users: 150, betLiveCap: 40, betPreCap: 20, betsPerTickCap: 3, perTickCap: 12, squadRateBoost: 6, pickShare: 1 } });
    await sim.seed();
    for (let t = 0; t < 2400; t += 2) { wall += 2000; await sim.tick(2); }
    const simUsers = new Set(store.state.users.filter((user) => user.isSynthetic).map((user) => user.id));
    const chat = store.state.matchChatMessages.filter((message) => simUsers.has(message.userId));
    const squad = store.state.squadPosts.filter((post) => simUsers.has(post.userId));
    assert.ok(chat.length > 100 && squad.length > 5);
    for (const message of [...chat, ...squad]) {
      assert.ok(message.translations?.en && message.translations?.am, `missing translation for "${message.body}"`);
      assert.ok(GEEZ.test(message.translations.am), `Amharic version has no Ge'ez: "${message.translations.am}"`);
      assert.ok(!GEEZ.test(message.translations.en), `English version has Ge'ez: "${message.translations.en}"`);
      assert.ok(message.translations.en.length <= 240 && message.translations.am.length <= 240);
      assert.ok(!/[{}]/.test(message.translations.en + message.translations.am), 'unfilled slot');
      assert.ok([message.translations.en, message.translations.am].includes(message.body), 'the stored body is one of the two versions');
    }
    const draw = chat.filter((message) => /the draw/i.test(message.translations.en) && message.kind === 'pick');
    assert.ok(draw.every((message) => message.translations.am.includes('አቻ') && !/the draw/i.test(message.translations.am)));
  });
});
