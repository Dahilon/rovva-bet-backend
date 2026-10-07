// npm run sim:purge  removes simulated users together with their chat messages, bets, ledger entries and wallets.
import { createDevelopmentStore } from '../store.js';
import { createPostgresStore } from '../postgresStore.js';

const store = process.env.ROVVA_DB_MODE === 'json' ? createDevelopmentStore() : createPostgresStore({ connectionString: process.env.DATABASE_URL || 'postgres://rovva:rovva_dev_password@127.0.0.1:5433/rovva_dev' });
if (process.argv[2] !== 'purge') { console.error('Usage: node server/sim/cli.js purge'); process.exit(2); }
const removed = await store.purgeSyntheticUsers();
console.log(`Removed ${removed.users} simulated users, ${removed.messages} chat messages and ${removed.bets} bets.`);
process.exit(0);
