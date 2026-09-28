import { migratePostgres } from './database.js';

await migratePostgres();
console.log('Rovva Bet PostgreSQL migrations are up to date.');
