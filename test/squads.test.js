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

test('squad reports, personal controls, staff review and spam limit stay account scoped', async () => {
  const previousRoles = process.env.ROVVA_PAYMENT_STAFF_ROLES;
  process.env.ROVVA_PAYMENT_STAFF_ROLES = JSON.stringify({ 'squad-staff-test': 'support' });
  try {
    const store = createDevelopmentStore({ persist: false });
    const owner = createRovvaRequestHandler({ store, authenticate: authAs('squad-owner-safety') });
    const member = createRovvaRequestHandler({ store, authenticate: authAs('squad-member-safety') });
    const stranger = createRovvaRequestHandler({ store, authenticate: authAs('squad-stranger-safety') });
    const staff = createRovvaRequestHandler({ store, authenticate: authAs('squad-staff-test') });
    const h = { authorization: 'Bearer test' };
    const created = await request(owner, 'POST', '/api/squads', { name: 'Safety', visibility: 'private' }, h);
    const id = created.body.squad.id;
    const invite = await request(owner, 'POST', `/api/squads/${id}/invites`, {}, h);
    assert.equal((await request(member, 'POST', '/api/squads/join', { code: invite.body.invite.code }, h)).statusCode, 200);
    const posted = await request(owner, 'POST', `/api/squads/${id}/chat`, { body: 'Unsafe sample' }, h);
    const postId = posted.body.message.id;
    assert.equal((await request(stranger, 'POST', `/api/squads/${id}/chat/${postId}/reports`, { reason: 'abuse' }, h)).statusCode, 404);
    assert.equal((await request(owner, 'POST', `/api/squads/${id}/chat/${postId}/reports`, { reason: 'abuse' }, h)).statusCode, 400);
    assert.equal((await request(member, 'POST', `/api/squads/${id}/chat/${postId}/reports`, { reason: 'abuse' }, h)).statusCode, 201);
    assert.equal((await request(member, 'GET', '/api/operator/squads/reports', undefined, h)).statusCode, 403);
    const queue = await request(staff, 'GET', '/api/operator/squads/reports', undefined, h);
    assert.equal(queue.statusCode, 200);
    assert.equal(queue.body.reports.length, 1);
    assert.equal((await request(member, 'POST', `/api/squads/${id}/controls/squad-owner-safety/mute`, undefined, h)).statusCode, 200);
    const muted = await request(member, 'GET', `/api/squads/${id}/chat`, undefined, h);
    assert.equal(muted.body.messages[0].body, 'Message hidden');
    assert.equal(muted.body.messages[0].seq, posted.body.message.seq);
    assert.equal((await request(member, 'DELETE', `/api/squads/${id}/controls/squad-owner-safety/mute`, undefined, h)).statusCode, 200);
    assert.equal((await request(member, 'GET', `/api/squads/${id}/chat`, undefined, h)).body.messages[0].body, 'Unsafe sample');
    assert.equal((await request(staff, 'POST', `/api/operator/squads/reports/${queue.body.reports[0].id}/review`, { decision: 'hide' }, h)).statusCode, 200);
    assert.equal((await request(owner, 'GET', `/api/squads/${id}/chat`, undefined, h)).body.messages[0].body, 'Message hidden');
    assert.equal((await request(staff, 'GET', '/api/operator/squads/reports?status=reviewed', undefined, h)).body.reports.length, 1);
    for (let i = 0; i < 19; i++) assert.equal((await request(owner, 'POST', `/api/squads/${id}/chat`, { body: `line ${i}` }, h)).statusCode, 201);
    assert.equal((await request(owner, 'POST', `/api/squads/${id}/chat`, { body: 'extra' }, h)).statusCode, 429);
  } finally {
    if (previousRoles === undefined) delete process.env.ROVVA_PAYMENT_STAFF_ROLES;
    else process.env.ROVVA_PAYMENT_STAFF_ROLES = previousRoles;
  }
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
  assert.equal((await request(memberHandler, 'POST', '/api/squads/join', { code: invite.body.invite.code }, { authorization: 'Bearer token' })).statusCode, 200, 'the same member can revisit their accepted invite');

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
  assert.equal((await request(memberHandler, 'POST', '/api/squads/join', { code: invite.body.invite.code }, { authorization: 'Bearer token' })).statusCode, 409, 'leaving cannot reactivate a spent code');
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

test('owner can revoke an invite and expired invites cannot be accepted', async () => {
  const store = createDevelopmentStore({ persist: false });
  const ownerHandler = createRovvaRequestHandler({ store, authenticate: authAs('owner-safety') });
  const memberHandler = createRovvaRequestHandler({ store, authenticate: authAs('member-safety') });
  const created = await request(ownerHandler, 'POST', '/api/squads', { name: 'Safety Crew', visibility: 'private' }, { authorization: 'Bearer token' });
  const squadId = created.body.squad.id;
  const invite = await request(ownerHandler, 'POST', `/api/squads/${squadId}/invites`, {}, { authorization: 'Bearer token' });
  const revoked = await request(ownerHandler, 'DELETE', `/api/squads/${squadId}/invites/${invite.body.invite.id}`, undefined, { authorization: 'Bearer token' });
  assert.equal(revoked.statusCode, 200);
  const rejected = await request(memberHandler, 'POST', '/api/squads/join', { code: invite.body.invite.code }, { authorization: 'Bearer token' });
  assert.equal(rejected.statusCode, 409);

  const expired = store.createSquadInvite({ id: 'expired-invite', squadId, code: 'EXPIRED1', createdBy: 'owner-safety', createdAt: new Date(0).toISOString(), expiresAt: new Date(1).toISOString() });
  assert.equal(expired.status, 'pending');
  const expiredResponse = await request(memberHandler, 'POST', '/api/squads/join', { code: 'EXPIRED1' }, { authorization: 'Bearer token' });
  assert.equal(expiredResponse.statusCode, 409);
});

test('invite records and squad changes are account scoped and durable in the store', async () => {
  const store = createDevelopmentStore({ persist: false });
  const owner = createRovvaRequestHandler({ store, authenticate: authAs('owner-state') });
  const member = createRovvaRequestHandler({ store, authenticate: authAs('member-state') });
  const stranger = createRovvaRequestHandler({ store, authenticate: authAs('stranger-state') });
  const headers = { authorization: 'Bearer token' };
  const created = await request(owner, 'POST', '/api/squads', { name: 'Backend Squad', visibility: 'private', positionSharingMode: 'manual' }, headers);
  const id = created.body.squad.id;
  const issued = await request(owner, 'POST', `/api/squads/${id}/invites`, {}, headers);
  const inviteId = issued.body.invite.id;
  const listed = await request(owner, 'GET', `/api/squads/${id}/invites`, undefined, headers);
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.body.invites[0].code, issued.body.invite.code);
  assert.equal((await request(stranger, 'GET', `/api/squads/${id}/invites`, undefined, headers)).statusCode, 404);

  await request(member, 'POST', '/api/squads/join', { code: issued.body.invite.code }, headers);
  assert.equal((await request(member, 'GET', `/api/squads/${id}/invites`, undefined, headers)).statusCode, 403);
  const changed = await request(owner, 'PATCH', `/api/squads/${id}`, { name: 'Updated Squad', positionSharingMode: 'all' }, headers);
  assert.equal(changed.body.squad.name, 'Updated Squad');
  const ownerRead = await request(owner, 'GET', '/api/squads', undefined, headers);
  const memberRead = await request(member, 'GET', '/api/squads', undefined, headers);
  const strangerRead = await request(stranger, 'GET', '/api/squads', undefined, headers);
  assert.equal(ownerRead.body.squads.find((squad) => squad.id === id).name, 'Updated Squad');
  assert.equal(memberRead.body.squads.find((squad) => squad.id === id).positionSharingMode, 'all');
  assert.equal(strangerRead.body.squads.some((squad) => squad.id === id), false);

  const second = await request(owner, 'POST', `/api/squads/${id}/invites`, {}, headers);
  assert.equal((await request(owner, 'DELETE', `/api/squads/${id}/invites/${second.body.invite.id}`, undefined, headers)).statusCode, 200);
  const reloaded = await request(owner, 'GET', `/api/squads/${id}/invites`, undefined, headers);
  assert.equal(reloaded.body.invites.find((invite) => invite.id === second.body.invite.id).status, 'revoked');
  assert.equal(reloaded.body.invites.some((invite) => invite.id === inviteId), true);
});
