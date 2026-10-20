// Starts the internal fake payment lab on the pre-created isolated scratch DB.
// Deliberately derives credentials from the local .env DB URL without printing them.
import pg from 'pg';
import { createRovvaServer } from './index.js';

const databaseUrl = new URL(process.env.DATABASE_URL || '');
databaseUrl.pathname = '/rovva_internal_20261018_test';
if (!databaseUrl.pathname.slice(1).endsWith('_test')) throw new Error('Payment simulator requires a database ending in _test.');
const check = new pg.Client({ connectionString: databaseUrl.toString() });
await check.connect();
try {
  const name = (await check.query('SELECT current_database() AS name')).rows[0].name;
  if (name !== 'rovva_internal_20261018_test') throw new Error('Connected database does not match the simulator scratch database.');
  const migration = await check.query("SELECT 1 FROM schema_migrations WHERE version='013_ledger_state_machine.sql'");
  if (!migration.rowCount) throw new Error('Ledger migration 013 is missing; refusing to launch simulator.');
} finally { await check.end(); }

process.env.DATABASE_URL = databaseUrl.toString();
process.env.ROVVA_PAYMENT_SIMULATOR = '1';
process.env.ROVVA_DEV_AUTH = '1';
process.env.ROVVA_DB_MODE = 'postgres';
process.env.ROVVA_DATA_MODE = 'current';
process.env.ROVVA_SIMULATION = '0';
const server = createRovvaServer();
try { await server.ledgerSelfCheck(); } catch (error) { console.warn(`[ledger] simulator startup check: ${error.message}`); }
const port = Number(process.env.ROVVA_SERVER_PORT || 8787);
server.listen(port, '127.0.0.1', () => console.log(`Internal fake payment simulator listening at http://127.0.0.1:${port} (isolated _test database)`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => process.exit(0)));
