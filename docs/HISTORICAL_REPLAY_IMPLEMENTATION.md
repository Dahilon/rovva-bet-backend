# Historical sports replay implementation

Date: 2026-10-02. Scope: local, fake-money product development for worldwide sports.

## Permanent architecture, temporary supplier

OddsPapi is a replaceable historical acquisition adapter. Rovva owns fixture,
participant, competition, market, quote and settlement identifiers. Provider IDs
and raw responses are retained separately. No browser holds supplier credentials.
Future sports data and outsourced execution/risk providers remain separate contracts.

## Implementation sequence and acceptance criteria

1. Cache catalogues and raw fixture/history/score/settlement responses on disk.
   Budget metered requests, preserve a quota reserve, pace calls and resume imports.
   Upserting the same fixture must not duplicate it or its price observations.
2. Normalize source identities into stable Rovva IDs with explicit provider links.
   Preserve unsupported markets in the archive; enable betting only on explicitly
   mapped match-result markets. No name-only automatic cross-provider merging.
3. Use an isolated persisted replay wallet/store per run. Pause, play, accelerate,
   advance and restart without modifying the existing database or demo wallet.
   Restart creates a new run and preserves the previous ledger.
4. Reveal only observations at or before replay time. Atomic timestamp batches,
   suspension gaps, complete outcome sets and decimal prices > 1 are required.
   Finished results/scores stay hidden until the supplied event end time.
5. Feed existing event/quote/bet/wallet routes from the replay provider. Validate
   quote expiry and availability again at acceptance; settle once after event end.
   Local controls may explicitly correct results with signed ledger adjustments.
6. Use one asset registry keyed by participant ID across frontend views. Store
   provenance and verified mappings, use existing initials when unavailable, and
   never fabricate badges. Free HTTP access alone does not establish asset rights.
7. Replace synthetic graph fallback for imported data, expose local developer
   replay controls and test the actual HTTP quote → bet → finish → payout path.

## Storage

Local development archive lives under ignored `server/data/history/`: raw cached
JSON, normalized fixture bundles, identity registry and import report. Replay runs
live under ignored `server/data/replay/`. This deliberately avoids changing existing
PostgreSQL accounts. A future production archive/storage adapter is a separate task.

## Initial limits

Start with 10 fixtures across football, basketball and tennis where accessible.
Do not substitute made-up records if a supplier has no coverage. The importer
reports empty, unsupported and incomplete fixtures. Scores expose final/period
snapshots, not a guaranteed chronological scoring feed. Historical replay is not
a live entitlement. Only supported settlement rules may debit/credit fake balances.
Synthetic fault scenarios must be identified as explicit developer overrides.

## Verification record

Implemented and checked on 2026-10-02:

- Imported 13 real supplier fixtures: football, basketball and tennis; 12 expose
  a supported replay market. The incomplete basketball fixture remains archived.
- Initial 10-fixture import used 26 metered requests; the additional Premier
  League import used 7. Reprocessing the original cached ten used zero requests.
  These are observed run counts, not a promise about future free-plan allowances.
- `npm test`: 21 backend tests passed, including replay request-handler tests.
- `npm run history:verify`: all 12 playable archived fixtures, 31 accepted bets,
  zero unresolved bets, wallet/ledger reconciliation and duplicate-payment checks.
  This command uses a temporary directory, not the user's replay wallet.
- Frontend: 15 tests passed and Vite production build passed. Vite still reports
  the existing >500 kB bundle warning. No mouse/browser visual tests were run,
  as requested; visual review belongs to the user.
- Badge lookup metadata was fetched. The image-host allowlist was corrected to
  accept TheSportsDB's `r2.thesportsdb.com` host. The follow-up network verification
  was blocked by the tool approval service usage limit. No verified badge coverage
  is claimed yet: rerun `npm run assets:import` locally. Missing images use initials.

## Start and exercise the implementation

With the repositories beside one another, stop any previous servers on ports 8787
and 5173 in their own terminals. From the frontend directory:

```bash
npm run dev:replay
```

To keep the ordinary app running beside replay, use alternate ports instead:

```bash
ROVVA_REPLAY_FRONTEND_PORT=5174 ROVVA_REPLAY_API_PORT=8788 npm run dev:replay
```

Open `http://127.0.0.1:5174/demo/states`. The launcher defaults to ports
5173/8787 when these overrides are omitted.

This starts both processes, uses the existing local archive, disables Supabase
for this isolated session, and needs neither Docker nor PostgreSQL. It does not
edit either `.env`. Open `http://127.0.0.1:5173/demo/states`, select a fixture and
click **Start new run**, then **Open selected match**. Use Skip Login for the
fake-money demo account. Place a bet, advance time or play at 60×, and finish the
match to see settlement in My Bets. New runs start at the latest active recorded
pre-match price at or before kickoff, when available, so a fixture that suspends
at kickoff remains bettable before play begins. Otherwise they start at the first
later complete active price. Earlier observations are still included in the graph.
A graph may be empty until a second timestamp is reached; no points are fabricated.

Separate terminals also work: `npm run replay` in the backend and
`npm run dev:frontend` in the frontend. Existing frontend Supabase settings still
apply in this separate-terminal variant; the combined replay launcher avoids them.
Regular `npm run dev` retains the existing database/Supabase workflow.

Backend-only acquisition commands (supplier key in backend `.env`):

```bash
npm run history:import -- --from=2026-09-20 --to=2026-09-27 --sports=10,11,12 --limit=10 --budget=60
npm run assets:import
npm run history:verify
npm test
```

`ODDSPAPI_API_KEY` is server-only. Frontend `.env` uses `VITE_API_BASE_URL`;
never put supplier keys or service-role secrets in `VITE_*` variables. Archive and
run files are ignored by Git and are not shipped in the frontend bundle. Back them
up separately if needed. Cached imports can run without a key; new data cannot.

## What the graph and money mean

Each chart point derives from one selected bookmaker's recorded decimal odds:
`100 × (1 / outcomeOdds) / sum(1 / oddsForAllOutcomes)`. This removes the summed
bookmaker margin for display; it is an implied estimate, not a measured true
probability or an exchange trade. Exact-timestamp updates are batched; the last
available update in a second is retained for chart compatibility. Suspensions
produce gaps. Results and final scores are hidden until the recorded finish.

The UI refreshes replay data every ten seconds while visible and outside dialogs
or text entry. The virtual clock advances on API requests; no background service
is needed, but settlement is processed on the next request. Final scores are
snapshots, not a play-by-play feed. Restarts pause the persisted clock.

Bet acceptance uses recorded fixed odds, integer ETB minor units, quote expiry,
market availability and current-price checks. Positions show estimated valuation
from odds, **not a guaranteed cash-out offer**. Sell deliberately retains the
existing simulation policy: 90% of original stake, only while available. This is
not bookmaker cash-out data, trading execution or outsourced risk intelligence.

## Controls and audit boundary

`GET /api/replay` returns clock, selected fixture and coverage. Local-only
`POST /api/replay/control` accepts `restart` (optional `fixtureId`), `play` (speed),
`pause`, `advance` (seconds), `finish`, `suspend`, and `resume-market`.
`result` accepts a supported outcome key or `CANCELLED` before settlement;
`correct` requires `betId`, `result` (`won`, `lost`, `void`, `cancelled`) and a reason.
These last two are explicit test overrides, not supplier records. Corrections add
signed ledger entries; they do not erase prior settlement history. An adjustment
that would make the wallet negative is rejected for review.

Replay HTTP operations are serialized within one process. Do not run multiple
replay servers against one directory. This file-backed prototype is not a
production multi-process transactional store. Existing PostgreSQL accounts remain
untouched. Repeated idempotency keys are scoped to their user in the JSON store.

## Deliberate exclusions and next supplier boundary

- Only football full-time 1X2, basketball winner including overtime, and tennis
  match winner are enabled. Other imported markets remain archive-only; half wins,
  handicaps, props, accumulators and detailed retirement rules are not implemented.
- Raw cached data is not automatically refreshed for later supplier corrections.
  There is no polling of paid/live services, purchase or entitlement upgrade.
- No universal logo coverage. Team identity is checked by name/explicit alias,
  sport and competition, and image response verified before marking an asset usable.
  Individual-sport portraits/flags are not inferred. Image URLs are remote; metadata
  is cached, not image binaries. Rights must be reviewed before public distribution.
- Canonical IDs persist independently of OddsPapi IDs, with explicit provider links.
  A replacement supplier needs a new adapter and reviewed mapping, not UI rewrites.
- Existing squad APIs use the isolated store; replay creates no synthetic community.
  Campaigns and other prototype social views are not thereby production-ready.
- Production storage, licensed live data, professional cash-out/risk, regulatory
  authorization and load/security testing remain separate work.

Source contracts: [OddsPapi market definitions](https://oddspapi.io/en/docs/get-markets)
and [TheSportsDB documentation](https://www.thesportsdb.com/documentation).
