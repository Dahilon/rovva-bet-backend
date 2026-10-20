// Process-restart fixture only. Never used by an application launch script.
import http from 'node:http';
import pg from 'pg';
import { createPostgresStore } from '../../server/postgresStore.js';
import { createRovvaRequestHandler } from '../../server/index.js';
import { createMockSportsbookProvider } from '../../src/providers/mockSportsbookProvider.js';

if (process.send) {
  const url = process.env.ROVVA_TASK16_DATABASE_URL;
  const owner = process.env.ROVVA_TASK16_OWNER;
  if (process.env.NODE_ENV !== 'test' || !/^dev:[0-9a-f-]{36}$/.test(owner || '') || !/\/rovva_task16_[a-z0-9_]+_test$/.test(new URL(url).pathname)) throw new Error('Dedicated task16 test environment required.');
  const check = new pg.Client({ connectionString: url });
  await check.connect();
  try { if ((await check.query('SELECT current_database() AS name')).rows[0].name !== new URL(url).pathname.slice(1)) throw new Error('Wrong fixture database'); }
  finally { await check.end(); }
  const store = createPostgresStore({ connectionString: url });
  const server = http.createServer(createRovvaRequestHandler({ store, provider: createMockSportsbookProvider(), authenticate: async () => ({ id: owner }), isSettlementOperator: async () => true }));
  server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
}
