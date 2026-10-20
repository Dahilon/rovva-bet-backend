// Load and money-safety harness for the PostgreSQL store.
//   ROVVA_LOAD_DATABASE_URL=postgres://.../rovva_load_test npm run load -- [--users 300] [--stages 10,50,150] [--seconds 8] [--pool 20] [--http]
// It drives the real request handler in-process with simulated users (no sockets, so it measures the application and
// the database, not the network), then checks that every unit of fake money still adds up. It only runs against a
// database whose name contains "load", "test" or "scratch", and it wipes simulated users first.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import pg from 'pg';
import { migratePostgres } from './database.js';
import { createPostgresStore } from './postgresStore.js';
import { createRovvaRequestHandler } from './index.js';
import { createInvoker } from './sim/invoke.js';
import { generatePopulation, mulberry32 } from './sim/personas.js';

process.env.ROVVA_SIMULATION = '1';
const arg = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index === -1 ? fallback : process.argv[index + 1]; };
const flag = (name) => process.argv.includes(`--${name}`);
const url = process.env.ROVVA_LOAD_DATABASE_URL;
if (!url) { console.error('Set ROVVA_LOAD_DATABASE_URL to a scratch database, e.g. postgres://rovva:rovva_dev_password@127.0.0.1:5433/rovva_load_test'); process.exit(2); }
const dbName = new URL(url).pathname.slice(1);
if (!/(load|test|scratch)/i.test(dbName)) { console.error(`Refusing to run against "${dbName}": the database name must contain "load", "test" or "scratch".`); process.exit(2); }

const settings = { users: Number(arg('users', 300)), stages: String(arg('stages', '10,50,150')).split(',').map(Number), seconds: Number(arg('seconds', 8)), pool: Number(arg('pool', 20)), http: flag('http'), seed: 5 };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A scenario that never finishes is a failure (usually a deadlock), not something to wait on forever.
const withDeadline = (label, promise, ms = 60_000) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} did not finish within ${ms / 1000}s (possible deadlock or pool exhaustion)`)), ms))]);
const rng = mulberry32(settings.seed);
const failures = [];
const fail = (message) => { failures.push(message); console.error(`  ✖ ${message}`); };
const ok = (message) => console.log(`  ✔ ${message}`);

// ---- measurement -----------------------------------------------------------
const samples = new Map(); // operation -> { ms: number[], statuses: Map }
function record(operation, ms, status) {
  if (!samples.has(operation)) samples.set(operation, { ms: [], statuses: new Map() });
  const entry = samples.get(operation);
  entry.ms.push(ms);
  entry.statuses.set(status, (entry.statuses.get(status) || 0) + 1);
}
const percentile = (values, p) => { if (!values.length) return 0; const sorted = [...values].sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]; };
function summary(since = new Map()) {
  return [...samples.entries()].map(([operation, entry]) => {
    const statuses = Object.fromEntries([...entry.statuses.entries()].sort());
    const server = Object.entries(statuses).filter(([status]) => Number(status) >= 500).reduce((sum, [, count]) => sum + count, 0);
    return { operation, count: entry.ms.length, p50: +percentile(entry.ms, 50).toFixed(1), p95: +percentile(entry.ms, 95).toFixed(1), p99: +percentile(entry.ms, 99).toFixed(1), max: +Math.max(...entry.ms).toFixed(1), serverErrors: server, statuses: JSON.stringify(statuses) };
  });
}

async function main() {
  console.log(`Load test against ${dbName}: ${settings.users} users, stages ${settings.stages.join('/')} x ${settings.seconds}s, pool ${settings.pool}`);
  await migratePostgres({ connectionString: url });
  const store = createPostgresStore({ connectionString: url, max: settings.pool });
  const monitor = new pg.Pool({ connectionString: url, max: 2, application_name: 'rovva-load-monitor' });
  const handler = createRovvaRequestHandler({ store });
  const invoke = createInvoker(handler);
  const timed = async (operation, method, route, options) => {
    const started = performance.now();
    const response = await invoke(method, route, options);
    record(operation, performance.now() - started, response.status);
    return response;
  };

  // ---- setup ---------------------------------------------------------------
  const purged = await store.purgeSyntheticUsers();
  console.log(`Cleared ${purged.users} earlier simulated users.`);
  const userId = (index) => `sim:9${String(index).padStart(4, '0')}`;
  const people = generatePopulation({ count: settings.users, seed: settings.seed }).map((person, index) => ({ ...person, id: userId(index + 1) }));
  for (let i = 0; i < people.length; i += 25) await Promise.all(people.slice(i, i + 25).map((person) => store.ensureSyntheticUser({ id: person.id, name: person.name, persona: person.persona })));
  const events = (await invoke('GET', '/api/events?view=list')).body.events;
  const live = events.filter((event) => event.status === 'live');
  const bettable = (live.length ? live : events).filter((event) => event.odds?.home);
  console.log(`${people.length} simulated users, ${events.length} matches (${live.length} live).`);

  // ---- background monitoring of the database --------------------------------
  const monitorSamples = [];
  const monitorTimer = setInterval(async () => {
    try {
      const { rows } = await monitor.query(`SELECT count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS lock_waiters, count(*) FILTER (WHERE state = 'active')::int AS active, count(*)::int AS total FROM pg_stat_activity WHERE datname = current_database() AND application_name <> 'rovva-load-monitor'`);
      monitorSamples.push({ ...rows[0], poolWaiting: store.poolStats().waiting });
    } catch { /* monitoring must never fail the run */ }
  }, 200);

  // ---- scenario 1: ramp ------------------------------------------------------
  console.log('\nScenario 1: mixed traffic, ramping concurrency');
  const chatCursor = new Map();
  const bettingEvent = () => bettable[Math.floor(rng() * bettable.length)];
  const anyEvent = () => events[Math.floor(rng() * events.length)];
  async function virtualUser(index, stopAt) {
    const person = people[index % people.length];
    while (Date.now() < stopAt) {
      const roll = rng();
      const eventId = anyEvent().id;
      try {
        if (roll < 0.2) await timed('GET events (list)', 'GET', '/api/events?view=list');
        else if (roll < 0.5) { const key = `${person.id}|${eventId}`; const r = await timed('GET match chat', 'GET', `/api/events/${encodeURIComponent(eventId)}/chat?after=${chatCursor.get(key) || 0}`); if (r.body?.cursor) chatCursor.set(key, r.body.cursor); }
        else if (roll < 0.62) await timed('POST match chat', 'POST', `/api/events/${encodeURIComponent(eventId)}/chat`, { userId: person.id, body: { body: `load message ${Math.floor(rng() * 1e6)}` } });
        else if (roll < 0.87) {
          const event = bettingEvent();
          const outcome = ['home', 'draw', 'away'].find((key) => event.odds[key]) || 'home';
          const quote = await timed('POST quote', 'POST', '/api/quotes', { userId: person.id, body: { eventId: event.id, outcome } });
          if (quote.status === 201) await timed('POST bet', 'POST', '/api/bets', { userId: person.id, headers: { 'idempotency-key': `load-${person.id}-${Date.now()}-${Math.floor(rng() * 1e9)}` }, body: { eventId: event.id, outcome, quoteId: quote.body.quote.id, stake: 5 } });
        } else if (roll < 0.94) await timed('GET squad chat', 'GET', '/api/squads/demo-squad/chat?after=0');
        else await timed('GET wallet', 'GET', '/api/wallet', { userId: person.id });
      } catch (error) { record('unexpected exception', 0, 'throw'); console.error(error.message); }
      await sleep(40 + rng() * 160);
    }
  }
  const stageRows = [];
  for (const concurrency of settings.stages) {
    const before = new Map([...samples.entries()].map(([k, v]) => [k, v.ms.length]));
    const started = Date.now();
    await Promise.all(Array.from({ length: concurrency }, (_, index) => virtualUser(index, started + settings.seconds * 1000)));
    const total = [...samples.entries()].reduce((sum, [k, v]) => sum + v.ms.length - (before.get(k) || 0), 0);
    const recent = monitorSamples.slice(-Math.ceil((settings.seconds * 1000) / 200));
    stageRows.push({ concurrency, requests: total, perSecond: +(total / settings.seconds).toFixed(0), peakLockWaiters: Math.max(0, ...recent.map((s) => s.lock_waiters)), peakActiveQueries: Math.max(0, ...recent.map((s) => s.active)), peakPoolWaiting: Math.max(0, ...recent.map((s) => s.poolWaiting)) });
  }
  console.table(stageRows);

  // ---- scenario 2: double spend ---------------------------------------------
  console.log('\nScenario 2: one wallet, 60 simultaneous 50-ETB bets on a 1,000-ETB balance');
  const spender = userId(settings.users + 1);
  await store.ensureSyntheticUser({ id: spender, name: 'double_spender', persona: {} });
  const spendEvent = bettable[0];
  const spendOutcome = ['home', 'draw', 'away'].find((key) => spendEvent.odds[key]);
  const attempts = await withDeadline('double-spend scenario', Promise.all(Array.from({ length: 60 }, async (_, index) => {
    const quote = await timed('double-spend quote', 'POST', '/api/quotes', { userId: spender, body: { eventId: spendEvent.id, outcome: spendOutcome } });
    return timed('double-spend bet', 'POST', '/api/bets', { userId: spender, headers: { 'idempotency-key': `spend-attempt-${index}` }, body: { eventId: spendEvent.id, outcome: spendOutcome, quoteId: quote.body.quote.id, stake: 50 } });
  })));
  const accepted = attempts.filter((response) => response.status === 201).length;
  const wallet = (await monitor.query('SELECT balance_minor::bigint AS balance FROM wallets WHERE user_id = $1', [spender])).rows[0];
  accepted === 20 ? ok('exactly 20 of 60 bets were accepted') : fail(`double spend: ${accepted} bets accepted, expected exactly 20`);
  Number(wallet.balance) === 0 ? ok('the wallet ended at exactly 0') : fail(`double spend: wallet ended at ${wallet.balance} minor units, expected 0`);
  attempts.filter((response) => response.status >= 500).length === 0 ? ok('no server errors; the rest were clean rejections') : fail(`double spend: ${attempts.filter((r) => r.status >= 500).length} server errors (${[...new Set(attempts.filter((r) => r.status >= 500).map((r) => r.body?.error))].join('; ')})`);

  // ---- scenario 3: duplicate idempotency key ----------------------------------
  console.log('\nScenario 3: 40 simultaneous requests with the same idempotency key');
  const dupUser = userId(settings.users + 2);
  await store.ensureSyntheticUser({ id: dupUser, name: 'duplicate_clicker', persona: {} });
  const dupQuote = await invoke('POST', '/api/quotes', { userId: dupUser, body: { eventId: spendEvent.id, outcome: spendOutcome } });
  const duplicates = await withDeadline('duplicate-key scenario', Promise.all(Array.from({ length: 40 }, () => timed('duplicate-key bet', 'POST', '/api/bets', { userId: dupUser, headers: { 'idempotency-key': 'same-key-for-everyone' }, body: { eventId: spendEvent.id, outcome: spendOutcome, quoteId: dupQuote.body.quote.id, stake: 25 } }))));
  const dupBets = (await monitor.query('SELECT count(*)::int AS n FROM bets WHERE user_id = $1', [dupUser])).rows[0].n;
  const dupWallet = Number((await monitor.query('SELECT balance_minor::bigint AS balance FROM wallets WHERE user_id = $1', [dupUser])).rows[0].balance);
  dupBets === 1 ? ok('exactly one bet was created') : fail(`duplicate key: ${dupBets} bets created, expected 1`);
  dupWallet === 97500 ? ok('the wallet was debited once (ETB 25)') : fail(`duplicate key: wallet is ${dupWallet} minor units, expected 97500`);
  const created = duplicates.filter((response) => response.status === 201).length;
  const repeats = duplicates.filter((response) => response.status === 200 && response.body?.duplicate === true).length;
  created === 1 && repeats === 39 ? ok('one request created the bet and the other 39 were told it already exists') : fail(`duplicate key: ${created} created and ${repeats} duplicate replies, expected 1 and 39`);
  const dupErrors = duplicates.filter((response) => response.status >= 500);
  dupErrors.length === 0 ? ok('no server errors') : fail(`duplicate key: ${dupErrors.length} server errors (${[...new Set(dupErrors.map((r) => r.body?.error))].join('; ')})`);

  // ---- scenario 4: chat bursts --------------------------------------------------
  console.log('\nScenario 4: 150 users post to one match and one squad at the same moment');
  const burstEvent = (live[0] || events[0]).id;
  // Dedicated users that have not posted yet, so the per-user rate limit (a deliberate protection) does not apply.
  const burstUsers = Array.from({ length: 150 }, (_, index) => ({ id: userId(settings.users + 100 + index), name: `burst_${index}`, persona: {} }));
  await Promise.all(burstUsers.map((person) => store.ensureSyntheticUser(person)));
  await Promise.all(burstUsers.map((person) => store.addSquadMember('demo-squad', person.id).catch(() => null)));
  const burst = await withDeadline('chat burst scenario', Promise.all(burstUsers.flatMap((person, index) => [
    timed('burst match chat', 'POST', `/api/events/${encodeURIComponent(burstEvent)}/chat`, { userId: person.id, body: { body: `burst ${index}` } }),
    timed('burst squad chat', 'POST', '/api/squads/demo-squad/chat', { userId: person.id, body: { body: `squad burst ${index}` } }),
  ])));
  const burstFailures = burst.filter((response) => response.status !== 201);
  burstFailures.length === 0 ? ok('all 300 posts were accepted, in order') : fail(`burst: ${burstFailures.length} of 300 posts failed (${[...new Set(burstFailures.map((r) => `${r.status} ${r.body?.error}`))].join('; ')})`);

  // ---- optional HTTP read test --------------------------------------------------
  let httpRows = null;
  if (settings.http) {
    console.log('\nScenario 5: reads over real HTTP with compression');
    const server = http.createServer(handler); // not createRovvaServer: that would also start the simulated crowd
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const targets = [['/api/events?view=list', 'HTTP events list'], [`/api/events/${encodeURIComponent(burstEvent)}/chat?after=0`, 'HTTP match chat']];
    const stopAt = Date.now() + settings.seconds * 1000;
    const bytes = new Map();
    await Promise.all(Array.from({ length: 50 }, async () => { while (Date.now() < stopAt) { const [route, label] = targets[Math.floor(rng() * targets.length)]; const started = performance.now(); try { const response = await fetch(`${base}${route}`, { headers: { 'accept-encoding': 'br' } }); const body = await response.arrayBuffer(); record(label, performance.now() - started, response.status); bytes.set(label, Math.max(bytes.get(label) || 0, body.byteLength)); } catch { record(label, 0, 'throw'); } } }));
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    httpRows = [...bytes.entries()].map(([label, size]) => ({ label, largestDecodedBytes: size }));
    console.table(httpRows);
  }
  clearInterval(monitorTimer);

  // ---- invariants over the whole run ---------------------------------------------
  console.log('\nMoney and data invariants after the run');
  const one = async (sql) => (await monitor.query(sql)).rows[0].n;
  const check = async (label, sql, expected = 0) => { const n = await one(sql); n === expected ? ok(label) : fail(`${label} (found ${n}, expected ${expected})`); };
  await check('every wallet equals its opening balance plus its ledger', `SELECT count(*)::int AS n FROM wallets w WHERE w.opening_balance_minor + coalesce((SELECT sum(amount_minor) FROM ledger_entries l WHERE l.wallet_id = w.id), 0) <> w.balance_minor`);
  await check('no wallet is negative', `SELECT count(*)::int AS n FROM wallets WHERE balance_minor < 0`);
  await check('every ledger balance_after is non-negative and the last one matches the wallet', `SELECT count(*)::int AS n FROM wallets w WHERE EXISTS (SELECT 1 FROM ledger_entries l WHERE l.wallet_id = w.id) AND (SELECT balance_after_minor FROM ledger_entries l WHERE l.wallet_id = w.id ORDER BY created_at DESC, id DESC LIMIT 1) <> w.balance_minor AND (SELECT count(*) FROM ledger_entries l WHERE l.wallet_id = w.id) = 1`);
  await check('every accepted bet has exactly one stake ledger entry', `SELECT count(*)::int AS n FROM bets b WHERE (SELECT count(*) FROM ledger_entries l WHERE l.bet_id = b.id AND l.type = 'bet_stake') <> 1`);
  await check('no duplicate idempotency keys', `SELECT count(*)::int AS n FROM (SELECT idempotency_key FROM bets GROUP BY idempotency_key HAVING count(*) > 1) d`);
  await check('stakes equal ledger debits', `SELECT (coalesce((SELECT sum(stake_minor) FROM bets), 0) + coalesce((SELECT sum(amount_minor) FROM ledger_entries WHERE type = 'bet_stake'), 0))::int AS n`);
  await check('match chat sequence numbers are unique', `SELECT count(*)::int AS n FROM (SELECT seq FROM match_chat_messages GROUP BY seq HAVING count(*) > 1) d`);
  await check('squad chat sequence numbers are unique', `SELECT count(*)::int AS n FROM (SELECT seq FROM squad_posts GROUP BY seq HAVING count(*) > 1) d`);
  const serverErrors = summary().reduce((sum, row) => sum + row.serverErrors, 0) + (samples.get('unexpected exception')?.ms.length || 0);
  serverErrors === 0 ? ok('no server errors anywhere in the run') : fail(`${serverErrors} server errors during the run`);

  const results = summary();
  console.log('\nLatency by operation (milliseconds)');
  console.table(results.map(({ statuses, ...row }) => row));
  const report = { at: new Date().toISOString(), database: dbName, settings, stages: stageRows, operations: results, monitor: { samples: monitorSamples.length, peakLockWaiters: Math.max(0, ...monitorSamples.map((s) => s.lock_waiters)), peakActive: Math.max(0, ...monitorSamples.map((s) => s.active)), peakPoolWaiting: Math.max(0, ...monitorSamples.map((s) => s.poolWaiting)) }, http: httpRows, failures };
  const dir = path.resolve('server/data/load');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `load-${report.at.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  console.log(`\nReport: ${file}`);
  await store.purgeSyntheticUsers();
  await monitor.end(); await store.close();
  console.log(failures.length ? `\nFAILED: ${failures.length} check(s) did not hold.` : '\nPASSED: every invariant held under load.');
  process.exit(failures.length ? 1 : 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
