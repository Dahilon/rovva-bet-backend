# Rovva Bet database foundation

`schema.sql` is the PostgreSQL schema reference for the backend domain.
`migrations/001_initial.sql` is the first executable migration. The current
development API uses `server/postgresStore.js` and explicit SQL transactions
by default. `server/store.js` remains only as a temporary fallback for tests
or environments without PostgreSQL.

Start PostgreSQL with `docker compose up -d`, then run `npm run db:migrate`.
