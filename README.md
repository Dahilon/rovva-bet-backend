# Rovva Bet Backend

The backend API and authoritative development domain for Rovva Bet. The web app is maintained separately in `RovvaBetApp`.

This service is fake-money-only. `REAL_MONEY_ENABLED` must remain `false` until licensing, payments, KYC, and compliance controls are separately approved.

## Run locally

For the simple website and Android preview, run `npm run dev` here. It starts only the isolated fake-money JSON demo API at `http://127.0.0.1:8790/health`. Run `npm run dev` separately in `../RovvaBetApp` and `../RovvaNative`.

The PostgreSQL-backed server is still available through the `server` and migration commands below.

For the new **recorded sports replay**, use `npm run replay` instead of the normal
server command. It uses isolated fake-money files and requires no database.
The sibling frontend can start both with `npm run dev:replay`.
See [historical replay implementation](docs/HISTORICAL_REPLAY_IMPLEMENTATION.md)
for imports, environment variables, verified results and limitations. OddsPapi is
a temporary acquisition adapter, not Rovva's permanent pricing/risk provider.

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

Create `rovva-bet-backend/.env` from `.env.example` for backend configuration. The `server`, `db:migrate`, and `football:sync` scripts load it automatically when present. Keep sportsbook and Supabase credentials in this backend file; do not put them in the frontend `.env`.

Run the backend tests with:

```bash
npm test
```

The database migrations live in `db/migrations/`. Financial writes use explicit PostgreSQL transactions and row locks.

Authentication is Supabase-backed: set `SUPABASE_URL` and `SUPABASE_ANON_KEY` to enable `GET /api/auth/me`. Verified Supabase identities are mapped to PostgreSQL users, wallets, bets, and squads.

## Current boundary

The frontend is connected to the backend for events, quotes, bet placement, wallet/ledger reads, settlements, and the squad directory. Squad membership, invites, chat, and position feeds are API-backed; the remaining local demo state is retained only for prototype-only screens and fixtures.

`GET /api/events` is the frontend's provider-neutral event route. With `THE_ODDS_API_KEY` configured, it returns the current The Odds API soccer feed; without the key it falls back to deterministic demo fixtures. In both cases, odds are used for fake-money simulation only. Historical ingestion/replay remains available under `/api/sportsbook-feed/*` and is not silently mixed into the live event list.

The browser refreshes visible markets every 10 seconds. The Odds API adapter caches its upstream response for 60 seconds by default (`ROVVA_ODDS_REFRESH_INTERVAL_MS`), so frequent browser refreshes do not each consume provider calls. In Odds API mode the ordinary event path saves observations for one complete bookmaker's 1X2 market to the development/PostgreSQL store; the graph can reload those observations after restart. They begin when Rovva collected the feed and are not the bookmaker's full historical archive. Quotes are checked against the latest cached odds from the same bookmaker before fake-money acceptance. This is not a production trading decision or live-feed freshness guarantee.

## External market data (read-only)

Kalshi and Polymarket market data adapters are available independently of the mock sportsbook. They do not place orders or settle Rovva bets. Market discovery and chart history are fetched on demand and cached in PostgreSQL; no external API key is required for the public reads currently used.

- `GET /api/market-data/providers` lists supported sources and history parameters.
- `GET /api/market-data/markets?provider=polymarket&limit=100&q=...` fetches active Polymarket markets.
- `GET /api/market-data/markets?provider=kalshi&status=open&limit=100&q=...` fetches Kalshi markets.
- `GET /api/market-data/markets` returns cached markets across both providers.
- `GET /api/market-data/{provider}/markets/{marketId}/history` fetches and caches price history.
- Add `format=csv` to the history URL to download normalized rows as CSV.

The real sportsbook feed is separate from the fake-money betting provider:

- Set `THE_ODDS_API_KEY` in the backend environment.
- `GET /api/sportsbook-feed/sports` lists available sport keys.
- `GET /api/sportsbook-feed/events?sport=soccer_epl&regions=uk,eu&markets=h2h` fetches live/upcoming sportsbook odds, normalizes them by bookmaker and outcome, and stores an odds snapshot.
- `GET /api/sportsbook-feed/events/:eventId?sport=soccer_epl` refreshes one event.
- `GET /api/sportsbook-feed/snapshots?eventId=...` reads stored snapshots for replay/audit.

This feed is read-only and `simulationOnly: true`; it never places a real wager. The existing mock sportsbook remains responsible for fake-money quotes, bet acceptance, wallet changes, and demo settlement until a licensed execution provider and compliance review exist.

### SportsDataIO local provider probe

SportsDataIO is configured separately with `SPORTSDATAIO_API_KEY` in this backend's ignored `.env`. Requests use the `Ocp-Apim-Subscription-Key` header. The opt-in routes under `/api/dev/sportsdataio/*` are read-only, local-development probes; enable them with `ROVVA_ENABLE_SPORTSDATAIO_DEV=1`. They return provider data for inspection only and do not populate `/api/events`, write odds snapshots, create quotes, or replace The Odds API. The free-trial feed may be scrambled and account coverage is endpoint/league-specific; do not label its responses as production/live data.

Probe examples after starting the backend:

```text
http://127.0.0.1:8787/api/dev/sportsdataio/soccer/games?competition=3&date=2025-11-04
http://127.0.0.1:8787/api/dev/sportsdataio/soccer/odds/events?competition=3&date=2025-11-04
http://127.0.0.1:8787/api/dev/sportsdataio/soccer/odds/markets?competition=3&eventId=EVENT_ID
http://127.0.0.1:8787/api/dev/sportsdataio/nfl/schedule?season=2026REG
```

The current key was verified against sport-specific soccer and NFL endpoints, but its Global Sports API request was denied. The Odds API remains the app's ordinary odds source. Its quota warning is an upstream credit limit, not evidence that the Rovva server crashed; restore credits or change the region/market selection before expecting those EPL prices to refresh.

Polymarket history requires a CLOB outcome token ID as `marketId`. Optional query parameters are `interval` (default `max`), `start`, `end`, and `bucketSeconds`. Kalshi history requires `seriesTicker`, `start`, and `end`; `periodInterval` accepts 1, 60, or 1440 minutes. Timestamps are Unix seconds. Providers normalize prices into decimal probability values between 0 and 1; Kalshi values represent its YES contract, while Polymarket values represent the selected outcome token.

Kalshi's active-market feed may return multivariate markets without a `seriesTicker`. These rows include `historyAvailable: false` and cannot be used with the candle endpoint; choose a standard series-backed market for Kalshi chart history.

Example:

```text
http://127.0.0.1:8787/api/market-data/polymarket/markets/TOKEN_ID/history?interval=1w&bucketSeconds=300
http://127.0.0.1:8787/api/market-data/kalshi/markets/MARKET_TICKER/history?seriesTicker=SERIES&start=1780272000&end=1780876800&periodInterval=60&format=csv
```

Market IDs from these venues are not automatically linked to Rovva fixtures. `external_market_links.rovva_event_id` is reserved for an explicit event-mapping workflow; do not infer a match from similar team names alone. The current JSON development store can cache these reads for local prototyping, while PostgreSQL is the persistent path.

## Squad API boundary

- `GET /api/squads/:id/chat` and `POST /api/squads/:id/chat` provide member-authorized conversation.
- `GET /api/squads/:id/positions` returns active and settled member positions according to `position_sharing_mode` (`all` or `manual`).
- `POST /api/squads/:id/positions/:betId` explicitly shares one of the current user's bets into squad chat.
# Team logo import

Run `npm run logos:import` to save verified team images for mock, historical and currently loaded fixtures. Images and mappings persist under `server/data/team-assets/` and are reused across requests and restarts. Add an optional `LOGO_DEV_SECRET_KEY` to backend `.env` to enable Logo.dev downloads. See [team logo setup and coverage](docs/TEAM_LOGOS.md).
