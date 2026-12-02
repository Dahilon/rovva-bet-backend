import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { migratePostgres } from '../server/database.js';
import { createPostgresStore } from '../server/postgresStore.js';
import { createRovvaRequestHandler } from '../server/index.js';

const url = process.env.ROVVA_TEST_DATABASE_URL;
const isScratch = url && new URL(url).pathname.endsWith('_test');

async function request(handler, method, path, body) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  req.method = method;
  req.url = path;
  req.headers = { authorization: 'Bearer test' };
  let status;
  let value = '';
  await handler(req, { writeHead(code) { status = code; }, end(bodyText = '') { value = bodyText; } });
  return { status, body: JSON.parse(value || '{}') };
}

const handlerFor = (store, id) => createRovvaRequestHandler({ store, authenticate: async () => ({ id, email: `${id}@example.test`, user_metadata: {}, app_metadata: {} }) });

test('PostgreSQL squads retain account-scoped invites, membership, chat and settings across store restart', { skip: !isScratch && 'set ROVVA_TEST_DATABASE_URL to a dedicated _test database' }, async () => {
  await migratePostgres({ connectionString: url });
  const suffix = randomUUID();
  const ownerId = `squad-owner-${suffix}`;
  const memberId = `squad-member-${suffix}`;
  const strangerId = `squad-stranger-${suffix}`;
  let store = createPostgresStore({ connectionString: url });
  try {
    let owner = handlerFor(store, ownerId);
    let member = handlerFor(store, memberId);
    let stranger = handlerFor(store, strangerId);
    const created = await request(owner, 'POST', '/api/squads', { name: 'PG Squad', visibility: 'private', positionSharingMode: 'manual' });
    assert.equal(created.status, 201);
    const squadId = created.body.squad.id;
    assert.equal((await request(stranger, 'GET', `/api/squads/${squadId}`)).status, 404);
    const issued = await request(owner, 'POST', `/api/squads/${squadId}/invites`, {});
    assert.equal(issued.status, 201);
    assert.equal((await request(owner, 'GET', `/api/squads/${squadId}/invites`)).body.invites[0].code, issued.body.invite.code);
    assert.equal((await request(stranger, 'GET', `/api/squads/${squadId}/invites`)).status, 404);
    assert.equal((await request(member, 'POST', '/api/squads/join', { code: issued.body.invite.code })).status, 200);
    assert.equal((await request(member, 'POST', '/api/squads/join', { code: issued.body.invite.code })).status, 200);
    assert.equal((await request(member, 'GET', `/api/squads/${squadId}/invites`)).status, 403);
    assert.equal((await request(member, 'POST', `/api/squads/${squadId}/chat`, { body: 'Postgres chat' })).status, 201);
    const ownerPost = await request(owner, 'POST', `/api/squads/${squadId}/chat`, { body: 'Report sample' });
    assert.equal(ownerPost.status, 201);
    const report = await request(member, 'POST', `/api/squads/${squadId}/chat/${ownerPost.body.message.id}/reports`, { reason: 'Harassment' });
    assert.equal(report.status, 201);
    assert.equal((await request(member, 'POST', `/api/squads/${squadId}/controls/${ownerId}/block`, {})).status, 200);
    assert.equal((await request(owner, 'PATCH', `/api/squads/${squadId}`, { name: 'Persisted Squad', positionSharingMode: 'all' })).status, 200);
    await store.close();
    store = createPostgresStore({ connectionString: url });
    owner = handlerFor(store, ownerId);
    member = handlerFor(store, memberId);
    stranger = handlerFor(store, strangerId);
    const list = await request(member, 'GET', '/api/squads');
    assert.equal(list.body.squads.find((squad) => squad.id === squadId)?.name, 'Persisted Squad');
    assert.equal(list.body.squads.find((squad) => squad.id === squadId)?.positionSharingMode, 'all');
    assert.equal((await request(owner, 'GET', `/api/squads/${squadId}/chat`)).body.messages[0].body, 'Postgres chat');
    assert.equal((await request(member, 'GET', `/api/squads/${squadId}/controls`)).body.controls[0].targetUserId, ownerId);
    assert.equal((await request(member, 'GET', `/api/squads/${squadId}/chat`)).body.messages[1].body, 'Message hidden');
    assert.equal((await store.squadReports()).some((row) => row.id === report.body.report.id), true);
    assert.equal((await store.reviewSquadReport(report.body.report.id, ownerId, 'hide', new Date().toISOString())).status, 'reviewed');
    assert.equal((await request(owner, 'GET', `/api/squads/${squadId}/chat`)).body.messages[1].body, 'Message hidden');
    assert.equal((await request(owner, 'GET', `/api/squads/${squadId}/members`)).body.members.length, 2);
    assert.equal((await request(stranger, 'GET', '/api/squads')).body.squads.some((squad) => squad.id === squadId), false);
    const second = await request(owner, 'POST', `/api/squads/${squadId}/invites`, {});
    assert.equal((await request(owner, 'DELETE', `/api/squads/${squadId}/invites/${second.body.invite.id}`)).status, 200);
    assert.equal((await request(stranger, 'POST', '/api/squads/join', { code: second.body.invite.code })).status, 409);
  } finally { await store.close(); }
});
