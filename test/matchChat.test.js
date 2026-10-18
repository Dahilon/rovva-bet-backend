import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createDevelopmentStore } from '../server/store.js';
import { createMatchChat, cleanChatBody, MATCH_CHAT_LIMITS } from '../server/matchChat.js';
import { createRovvaRequestHandler } from '../server/index.js';

function setup({ authRequired = false } = {}) {
  const store = createDevelopmentStore({ persist: false });
  let tick = 1_000_000;
  let counter = 0;
  const handler = createMatchChat({ store, idFactory: (prefix) => `${prefix}-${++counter}`, now: () => new Date(1_790_000_000_000 + tick).toISOString(), provider: { getEvent: async (id) => (id === 'match-1' ? { id } : null) }, authRequired: () => authRequired, clock: () => tick });
  const call = (method, eventId, { query = '', body, userId = 'demo-user', isAuthenticated = false } = {}) => {
    const url = new URL(`http://x/api/events/${eventId}/chat${query}`);
    return handler({ req: { method }, url, parts: url.pathname.split('/').filter(Boolean), userId, isAuthenticated, readBody: async () => body || {} });
  };
  return { store, call, handler, advance: (ms) => { tick += ms; } };
}

test('messages are cleaned: control characters, whitespace and length', () => {
  assert.equal(cleanChatBody('  hi\u0000   there\n\nworld ‮'), 'hi there world');
  assert.equal(cleanChatBody('x'.repeat(500)).length, MATCH_CHAT_LIMITS.maxLength);
  assert.equal(cleanChatBody(null), '');
});

test('post then fetch; the cursor returns only newer messages', async () => {
  const { call, advance } = setup();
  assert.deepEqual((await call('GET', 'match-1')).body.messages, []);
  const first = await call('POST', 'match-1', { body: { body: 'Come on City', displayName: 'Dawit' } });
  assert.equal(first.status, 201);
  assert.equal(first.body.message.name, 'Dawit');
  advance(2000);
  await call('POST', 'match-1', { body: { body: 'What a goal' } });
  const all = (await call('GET', 'match-1')).body;
  assert.deepEqual(all.messages.map((message) => message.body), ['Come on City', 'What a goal']);
  assert.equal(all.cursor, all.messages[1].seq);
  const next = (await call('GET', 'match-1', { query: `?after=${all.messages[0].seq}` })).body;
  assert.deepEqual(next.messages.map((message) => message.body), ['What a goal']);
  assert.deepEqual((await call('GET', 'match-1', { query: `?after=${all.cursor}` })).body.messages, []);
  assert.equal(all.chatting, 1);
});

test('chat is per match', async () => {
  const { call } = setup();
  await call('POST', 'match-1', { body: { body: 'hello' } });
  assert.deepEqual((await call('GET', 'other-match')).body.messages, []);
});

test('empty messages, unknown matches and strangers\' bets are refused', async () => {
  const { call } = setup();
  assert.equal((await call('POST', 'match-1', { body: { body: '   ' } })).status, 400);
  assert.equal((await call('POST', 'nope', { body: { body: 'hi' } })).status, 404);
  assert.equal((await call('POST', 'match-1', { body: { body: 'my pick', betId: 'bet-that-is-not-mine' } })).status, 404);
});

test('fast posting is rate limited, then allowed again', async () => {
  const { call, advance } = setup();
  assert.equal((await call('POST', 'match-1', { body: { body: 'one' } })).status, 201);
  assert.equal((await call('POST', 'match-1', { body: { body: 'two' } })).status, 429);
  advance(MATCH_CHAT_LIMITS.minGapMs + 1);
  assert.equal((await call('POST', 'match-1', { body: { body: 'two' } })).status, 201);
  for (let index = 0; index < MATCH_CHAT_LIMITS.perMinute; index += 1) { advance(MATCH_CHAT_LIMITS.minGapMs + 1); await call('POST', 'match-1', { body: { body: `m${index}` } }); }
  assert.equal((await call('POST', 'match-1', { body: { body: 'too many' } })).status, 429);
});

test('signed-in users cannot choose a display name; required auth blocks anonymous posting', async () => {
  const { store, call } = setup();
  store.upsertUser({ id: 'u-1', name: 'Real Name' });
  const posted = await call('POST', 'match-1', { userId: 'u-1', isAuthenticated: true, body: { body: 'hi', displayName: 'Spoof' } });
  assert.equal(posted.body.message.name, 'Real Name');
  const strict = setup({ authRequired: true });
  assert.equal((await strict.call('POST', 'match-1', { body: { body: 'hi' } })).status, 401);
  assert.equal((await strict.call('GET', 'match-1')).status, 200, 'reading stays public');
});

test('the HTTP handler serves chat before the generic event routes', async () => {
  const handler = createRovvaRequestHandler({ store: createDevelopmentStore({ persist: false }), authenticate: async () => ({ id: 'demo-user' }) });
  const call = async (method, url, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    Object.assign(req, { method, url, headers: {} });
    let status; let payload = '';
    await handler(req, { writeHead(code) { status = code; }, end(value = '') { payload = value; } });
    return { status, body: JSON.parse(payload || '{}') };
  };
  assert.equal((await call('POST', '/api/events/st-george-bunna/chat', { body: 'Selam from the test' })).status, 201);
  const fetched = await call('GET', '/api/events/st-george-bunna/chat');
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.messages[0].body, 'Selam from the test');
  assert.equal(fetched.body.chatting, 1);
});

test('previews return the latest messages for several matches in one request, capped', async () => {
  const { call, advance, handler: previewHandler } = setup();
  await call('POST', 'match-1', { body: { body: 'first' } });
  advance(2000);
  await call('POST', 'match-1', { body: { body: 'second' } });
  const preview = (query) => {
    const url = new URL(`http://x/api/chat/previews${query}`);
    return handlerFor(url);
  };
  function handlerFor(url) { return previewHandler({ req: { method: 'GET' }, url, parts: url.pathname.split('/').filter(Boolean), userId: 'demo-user', isAuthenticated: false, readBody: async () => ({}) }); }
  const response = await preview('?eventIds=match-1,quiet-match&limit=1');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.previews['match-1'].messages.map((message) => message.body), ['second']);
  assert.equal(response.body.previews['match-1'].chatting, 1);
  assert.deepEqual(response.body.previews['quiet-match'], { messages: [], chatting: 0 });
  const many = (await preview(`?eventIds=${Array.from({ length: 30 }, (_, index) => `m${index}`).join(',')}`)).body.previews;
  assert.equal(Object.keys(many).length, MATCH_CHAT_LIMITS.maxPreviewEvents);
  assert.deepEqual((await preview('')).body.previews, {});
});
