import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createRovvaRequestHandler } from '../server/index.js';
import { createDevelopmentStore } from '../server/store.js';

async function request(handler, method, url, body, headers = {}) {
  const requestBody = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(requestBody ? [requestBody] : []);
  req.method = method;
  req.url = url;
  req.headers = headers;
  let statusCode;
  let responseBody = '';
  const res = {
    writeHead(status) { statusCode = status; },
    end(value = '') { responseBody = value; },
  };
  await handler(req, res);
  return { statusCode, body: JSON.parse(responseBody || '{}') };
}

function authAs(userId) {
  return async () => ({ id: userId, email: `${userId}@example.com`, user_metadata: {}, app_metadata: {} });
}

test('demo user can see and manage the seeded demo squad', async () => {
  const handler = createRovvaRequestHandler({ store: createDevelopmentStore({ persist: false }), authenticate: async () => ({ id: 'demo-user' }) });
  const list = await request(handler, 'GET', '/api/squads');
  assert.ok(list.body.squads.some((squad) => squad.id === 'demo-squad'));

  const members = await request(handler, 'GET', '/api/squads/demo-squad/members');
  assert.equal(members.statusCode, 200);
  assert.ok(members.body.members.some((member) => member.userId === 'demo-user' && member.role === 'owner'));
});

test('a user can create a private squad and only members can read it', async () => {
  const store = createDevelopmentStore({ persist: false });
  const ownerHandler = createRovvaRequestHandler({ store, authenticate: authAs('owner-1') });
  const strangerHandler = createRovvaRequestHandler({ store, authenticate: authAs('stranger-1') });

  const created = await request(ownerHandler, 'POST', '/api/squads', { name: 'Private Crew', visibility: 'private' }, { authorization: 'Bearer token' });
  assert.equal(created.statusCode, 201);
  const squadId = created.body.squad.id;

  const strangerRead = await request(strangerHandler, 'GET', `/api/squads/${squadId}`, undefined, { authorization: 'Bearer token' });
  assert.equal(strangerRead.statusCode, 404);

  const strangerMembers = await request(strangerHandler, 'GET', `/api/squads/${squadId}/members`, undefined, { authorization: 'Bearer token' });
  assert.equal(strangerMembers.statusCode, 404);

  const strangerEdit = await request(strangerHandler, 'PATCH', `/api/squads/${squadId}`, { name: 'Hijacked' }, { authorization: 'Bearer token' });
  assert.equal(strangerEdit.statusCode, 404);

  const ownerRead = await request(ownerHandler, 'GET', `/api/squads/${squadId}`, undefined, { authorization: 'Bearer token' });
  assert.equal(ownerRead.statusCode, 200);
});

test('invite flow adds a member, and only the owner or an admin can manage roles', async () => {
  const store = createDevelopmentStore({ persist: false });
  const ownerHandler = createRovvaRequestHandler({ store, authenticate: authAs('owner-2') });
  const memberHandler = createRovvaRequestHandler({ store, authenticate: authAs('member-2') });

  const created = await request(ownerHandler, 'POST', '/api/squads', { name: 'Invite Test', visibility: 'private' }, { authorization: 'Bearer token' });
  const squadId = created.body.squad.id;

  const invite = await request(ownerHandler, 'POST', `/api/squads/${squadId}/invites`, {}, { authorization: 'Bearer token' });
  assert.equal(invite.statusCode, 201);

  const joined = await request(memberHandler, 'POST', '/api/squads/join', { code: invite.body.invite.code }, { authorization: 'Bearer token' });
  assert.equal(joined.statusCode, 200);
  assert.equal(joined.body.squad.id, squadId);

  const memberCantEditSettings = await request(memberHandler, 'PATCH', `/api/squads/${squadId}`, { name: 'Renamed' }, { authorization: 'Bearer token' });
  assert.equal(memberCantEditSettings.statusCode, 403);

  const memberCantPromoteSelf = await request(memberHandler, 'PATCH', `/api/squads/${squadId}/members/member-2`, { role: 'admin' }, { authorization: 'Bearer token' });
  assert.equal(memberCantPromoteSelf.statusCode, 403);

  const ownerPromotes = await request(ownerHandler, 'PATCH', `/api/squads/${squadId}/members/member-2`, { role: 'admin' }, { authorization: 'Bearer token' });
  assert.equal(ownerPromotes.statusCode, 200);
  assert.equal(ownerPromotes.body.member.role, 'admin');

  const ownerCannotBeRemoved = await request(memberHandler, 'DELETE', `/api/squads/${squadId}/members/owner-2`, undefined, { authorization: 'Bearer token' });
  assert.equal(ownerCannotBeRemoved.statusCode, 403);

  const selfLeave = await request(memberHandler, 'DELETE', `/api/squads/${squadId}/members/member-2`, undefined, { authorization: 'Bearer token' });
  assert.equal(selfLeave.statusCode, 200);
});

test('members can use squad chat and positions follow the sharing mode', async () => {
  const store = createDevelopmentStore({ persist: false });
  const ownerHandler = createRovvaRequestHandler({ store, authenticate: authAs('owner-3') });
  const memberHandler = createRovvaRequestHandler({ store, authenticate: authAs('member-3') });
  const created = await request(ownerHandler, 'POST', '/api/squads', { name: 'Workspace', visibility: 'private', positionSharingMode: 'manual' }, { authorization: 'Bearer token' });
  const squadId = created.body.squad.id;
  const invite = await request(ownerHandler, 'POST', `/api/squads/${squadId}/invites`, {}, { authorization: 'Bearer token' });
  await request(memberHandler, 'POST', '/api/squads/join', { code: invite.body.invite.code }, { authorization: 'Bearer token' });

  const chat = await request(memberHandler, 'POST', `/api/squads/${squadId}/chat`, { body: 'Hello squad' }, { authorization: 'Bearer token' });
  assert.equal(chat.statusCode, 201);
  const messages = await request(ownerHandler, 'GET', `/api/squads/${squadId}/chat`, undefined, { authorization: 'Bearer token' });
  assert.equal(messages.body.messages[0].body, 'Hello squad');
  const positions = await request(ownerHandler, 'GET', `/api/squads/${squadId}/positions`, undefined, { authorization: 'Bearer token' });
  assert.deepEqual(positions.body.positions, []);
});
