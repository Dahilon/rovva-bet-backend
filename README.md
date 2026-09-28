# Rovva Bet Backend

The backend API and authoritative development domain for Rovva Bet. The web app is maintained separately in `RovvaBetApp`.

This service is fake-money-only. `REAL_MONEY_ENABLED` must remain `false` until licensing, payments, KYC, and compliance controls are separately approved.

## Run locally

```bash
npm install
docker compose up -d
npm run db:migrate
npm run server
```

The API listens on `http://127.0.0.1:8787`. PostgreSQL is the default repository. The JSON repository is an explicit temporary fallback for isolated tests:

```bash
ROVVA_DB_MODE=json npm run server
```

Run the backend tests with:

```bash
npm test
```

The database migration source is `db/migrations/001_initial.sql`. Financial writes use explicit PostgreSQL transactions and row locks.

Authentication foundation: set `SUPABASE_URL` and `SUPABASE_ANON_KEY` to enable `GET /api/auth/me`, which validates a bearer token through Supabase Auth. The next step is mapping the verified Supabase user ID to Rovva's PostgreSQL `users` row and applying that identity to wallet, bet, and squad queries.

## Current boundary

The frontend has not yet been switched to this API. That is the next integration phase: events and quotes first, then bet placement, wallet/ledger reads, settlements, and finally squad data.
