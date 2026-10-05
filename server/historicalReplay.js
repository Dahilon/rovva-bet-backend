import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createArchive, readJson, writeJson } from '../src/history/archive.js';
import { marketAt } from '../src/history/normalize.js';
import { createDevelopmentStore } from './store.js';
import { settleBetApplication } from '../src/application/settleBet.js';

const open = bet => ['accepted', 'live', 'under_review'].includes(bet.status);
const fail = message => { throw Object.assign(new Error(message), { statusCode: 409 }); };
const idFactory = prefix => `${prefix}-${randomUUID()}`;
const finalResult = value => ({ WIN: 'won', LOSE: 'lost', PUSH: 'void', CANCELLED: 'cancelled' })[value];
const marketUnavailableError = event => event.marketStatus === 'unavailable'
  ? 'Recorded market price is unavailable. No bet was placed.'
  : event.marketStatus === 'suspended'
    ? 'Market is suspended. No bet was placed.'
    : 'Market is closed. No bet was placed.';

// Goal times are sourced from Manchester City's official match report. This
// supplements the OddsPapi archive, whose score payload contains final/period
// totals rather than a goal-by-goal timeline.
const replayTimelines = {
  'id1000001772221284': {
    source: 'Manchester City official match report',
    sourceUrl: 'https://live.mancity.com/news/mens/city-v-sunderland-match-report-20-september-63925504',
    events: [
      { minute: 9, outcome: 'home', player: 'Enzo Fernández' },
      { minute: 12, outcome: 'away', player: 'Brian Brobbey' },
      { minute: 29, outcome: 'home', player: 'Rayan Cherki' },
      { minute: 33, outcome: 'away', player: 'Brian Brobbey' },
      { minute: 43, outcome: 'home', player: 'Antoine Semenyo' },
      { minute: 57, outcome: 'home', player: 'Antoine Semenyo' },
      { minute: 59, outcome: 'away', player: 'Brian Brobbey' },
      { minute: 81, outcome: 'home', player: 'Erling Haaland' },
    ],
  },
};

export function createHistoricalReplay({ archive = createArchive(process.env.ROVVA_HISTORY_DIR), directory = process.env.ROVVA_REPLAY_DIR || 'server/data/replay', wallNow = Date.now } = {}) {
  const bundles = archive.bundles().filter(b => b.replayable);
  const root = path.resolve(directory);
  let run = readJson(path.join(root, 'current.json'), null);
  let backing;
  let anchoredAt = wallNow();
  const checkpoint = () => { writeJson(path.join(root, `${run.id}.json`), backing.state); writeJson(path.join(root, 'current.json'), run); };
  function loadStore() {
    backing = createDevelopmentStore({ persist: false });
    const saved = readJson(path.join(root, `${run.id}.json`), null);
    if (saved) Object.assign(backing.state, saved);
    else { backing.state.squads = []; backing.state.squadMembers = []; }
    // Existing operations call this closure only when persist=true; the facade
    // below checkpoints complete operations through an atomic file replacement.
  }
  function restart(fixtureId) {
    const bundle = bundles.find(b => b.id === fixtureId) || (!fixtureId ? bundles[0] : null);
    if (!bundle) fail('Import a supported historical fixture before starting replay.');
    const market = bundle.markets.find(m => m.id === bundle.selectedMarketId);
    if (!market) fail('This fixture has no selected playable market.');
    const quoteTimes = [...new Set(market.outcomes.flatMap(outcome => outcome.observations
      .filter(point => point.active && point.decimalOdds > 1).map(point => point.timeMs)))].sort((a, b) => a - b);
    const openTimes = quoteTimes.filter(timeMs => marketAt(bundle, timeMs).active);
    const opening = openTimes.filter(timeMs => timeMs <= bundle.startMs).at(-1) ?? openTimes.find(timeMs => timeMs > bundle.startMs);
    if (opening == null) fail('This fixture has no complete active price interval.');
    // Start at the last real, complete pre-match offer when one exists. Some
    // archived books suspend at kickoff and never reopen in-play; starting at
    // kickoff in those cases strands the replay on a closed market.
    run = { id: `run-${randomUUID()}`, fixtureId: bundle.id, timeMs: opening, playing: false, speed: 60, overrides: {}, createdAt: new Date(wallNow()).toISOString() };
    anchoredAt = wallNow(); loadStore(); checkpoint();
  }
  if (run) { run.playing = false; loadStore(); checkpoint(); }
  else if (bundles.length) restart();
  else backing = createDevelopmentStore({ persist: false });

  const now = () => new Date(run?.timeMs || wallNow()).toISOString();
  const store = new Proxy({}, { get(_, key) {
    if (typeof backing[key] !== 'function') return backing[key];
    return (...args) => {
      const result = backing[key](...args);
      const finish = value => { if (run && /^(upsert|add|update|accept|settle|create|delete|remove|save)/.test(key)) checkpoint(); return value; };
      return result instanceof Promise ? result.then(finish) : finish(result);
    };
  } });

  function eventFor(bundle) {
    const override = run?.overrides[bundle.id];
    const timeMs = run?.timeMs ?? 0;
    const finished = timeMs >= bundle.endMs;
    const market = marketAt(bundle, timeMs, override?.suspended);
    const cancelled = finished && (override?.result ? override.result === 'CANCELLED' : market.outcomes.every(o => ['CANCELLED', 'PUSH'].includes(o.result)));
    const winner = finished ? override?.result && ['home', 'draw', 'away'].includes(override.result) ? override.result : market.outcomes.find(o => o.result === 'WIN')?.key : null;
    const participants = bundle.participants.map(p => ({ ...p, asset: archive.registry.entities[p.id]?.asset || null }));
    const timeline = replayTimelines[bundle.providerFixtureId];
    const progress = bundle.endMs > bundle.startMs
      ? Math.max(0, Math.min(1, (timeMs - bundle.startMs) / (bundle.endMs - bundle.startMs)))
      : 0;
    const matchMinute = Math.floor(progress * 90);
    const visibleMatchEvents = timeline?.events.filter(item => finished || item.minute <= matchMinute) || [];
    const currentScore = timeline && !finished
      ? visibleMatchEvents.reduce((score, item) => ({ ...score, [item.outcome]: score[item.outcome] + 1 }), { home: 0, away: 0 })
      : null;
    const replayScore = finished ? bundle.score : timeMs >= bundle.startMs && currentScore ? `${currentScore.home}–${currentScore.away}` : null;
    const matchClock = !finished && timeMs >= bundle.startMs ? `${Math.min(90, matchMinute)}′` : null;
    return { id: bundle.id, provider: bundle.provider, replay: true, replayRunId: run?.id, replayTime: now(),
      sport: bundle.sport, sportName: bundle.sport, competitionName: bundle.league, league: bundle.league, country: bundle.country,
      home: participants[0].name, away: participants[1].name, participants, scheduledAt: bundle.scheduledAt, startsAt: matchClock ? `Live · ${matchClock}` : bundle.scheduledAt,
      // Match status and market status are independent: a live match can have
      // a suspended/unavailable betting market.
      status: cancelled ? 'void' : finished ? 'final' : timeMs >= bundle.startMs ? 'live' : 'scheduled',
      marketStatus: market.status,
      odds: market.odds, outcomeKeys: market.outcomes.map(o => o.key), markets: 1, resultOutcome: cancelled ? null : winner,
      finalScore: finished ? bundle.score : null, score: replayScore, finishedAt: finished ? new Date(bundle.endMs).toISOString() : null,
      historySource: `Recorded ${market.bookmaker} odds`, historyKind: 'recorded', probabilityHistory: market.points,
      matchEvents: visibleMatchEvents.map(item => ({ ...item, time: `${item.minute}′` })),
      matchEventSource: timeline?.source || null, matchEventSourceUrl: timeline?.sourceUrl || null,
      replayMinute: matchClock,
      oddsSource: `Historical replay · ${market.bookmaker}`, cashoutPolicy: 'stake-90-percent-v1', marketAvailable: market.active,
    };
  }
  function settleRecorded() {
    if (!run) return;
    for (const bet of [...backing.state.bets]) {
      if (!open(bet)) continue;
      const bundle = bundles.find(b => b.id === bet.eventId);
      if (!bundle || run.timeMs < bundle.endMs) continue;
      const override = run.overrides[bundle.id]?.result;
      const market = bundle.markets.find(m => m.id === bundle.selectedMarketId);
      const raw = override === 'CANCELLED' ? 'CANCELLED' : override ? (override === bet.outcome ? 'WIN' : 'LOSE') : market.outcomes.find(o => o.key === bet.outcome)?.result;
      const result = finalResult(raw);
      // Unknown and half settlements stay pending: not supported by this 1X2 slice.
      if (!result) continue;
      const outcome = settleBetApplication({ bet, result, balance: backing.wallet(bet.userId).balanceMinor / 100, existingLedger: backing.ledger(bet.userId), idFactory, now: now(), reason: override ? 'Explicit replay scenario override' : `Imported result ${bundle.resultVersion}` });
      backing.settleBetTransaction({ ...outcome, auditEvent: { id: idFactory('AUDIT'), action: 'replay.settlement', entityId: bet.id, runId: run.id, createdAt: now() } });
      checkpoint();
    }
  }
  function tick() {
    if (!run) return;
    const elapsed = Math.max(0, wallNow() - anchoredAt); anchoredAt = wallNow();
    if (run.playing) {
      const bundle = bundles.find(item => item.id === run.fixtureId);
      run.timeMs = Math.min(bundle?.endMs ?? run.timeMs, run.timeMs + elapsed * run.speed);
      if (bundle && run.timeMs >= bundle.endMs) run.playing = false;
      checkpoint();
    }
    settleRecorded();
  }
  function info() {
    return { enabled: true, run: run ? { ...run, overrides: undefined, timestamp: now() } : null,
      fixtures: bundles.map(b => ({ id: b.id, name: b.participants.map(p => p.name).join(' vs '), sport: b.sport, startMs: b.startMs, endMs: b.endMs })),
      coverage: { imported: bundles.length, participantAssets: Object.values(archive.registry.entities).filter(e => e.kind === 'participant' && e.asset?.verified).length },
      cashoutPolicy: 'Simulated sale returns 90% of original stake while the market is open.' };
  }
  function control(body) {
    tick();
    if (body.action === 'restart') { restart(body.fixtureId); return info(); }
    if (!run) fail('No replay is loaded. Import historical data first.');
    if (body.action === 'play') {
      const bundle = bundles.find(item => item.id === run.fixtureId);
      if (bundle && run.timeMs >= bundle.endMs) fail('This recorded match has finished. Start a new run to replay it again.');
      const speed = Number(body.speed ?? run.speed);
      if (!Number.isFinite(speed) || speed < 1 || speed > 3600) fail('Speed must be between 1 and 3600.');
      run.speed = speed; run.playing = true;
    } else if (body.action === 'pause') run.playing = false;
    else if (body.action === 'advance') {
      const seconds = Number(body.seconds);
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 60 * 86400) fail('Advance must be positive and at most 60 days.');
      const bundle = bundles.find(item => item.id === run.fixtureId);
      run.timeMs = Math.min(bundle?.endMs ?? run.timeMs + seconds * 1000, run.timeMs + seconds * 1000);
      if (bundle && run.timeMs >= bundle.endMs) run.playing = false;
    } else if (body.action === 'finish') {
      const bundle = bundles.find(b => b.id === run.fixtureId);
      run.timeMs = bundle.endMs; run.playing = false;
    } else if (body.action === 'suspend' || body.action === 'resume-market') {
      run.overrides[run.fixtureId] = { ...run.overrides[run.fixtureId], suspended: body.action === 'suspend' };
    } else if (body.action === 'result') {
      if (!['home', 'draw', 'away', 'CANCELLED'].includes(body.result)) fail('Invalid scenario result.');
      const bundle = bundles.find(b => b.id === run.fixtureId);
      const market = bundle.markets.find(m => m.id === bundle.selectedMarketId);
      if (body.result !== 'CANCELLED' && !market.outcomes.some(o => o.key === body.result)) fail('Outcome does not exist for this market.');
      if (backing.state.bets.some(b => b.eventId === run.fixtureId && !open(b))) fail('Use explicit bet correction for an already settled run.');
      run.overrides[run.fixtureId] = { ...run.overrides[run.fixtureId], result: body.result };
    } else if (body.action === 'correct') {
      const bet = backing.state.bets.find(b => b.id === body.betId);
      if (!bet || open(bet) || bet.status === 'cashed_out') fail('Choose a settled outcome bet.');
      if (!['won', 'lost', 'void', 'cancelled'].includes(body.result) || !String(body.reason || '').trim()) fail('Correction requires a supported result and reason.');
      const previous = backing.state.settlements.filter(s => s.betId === bet.id).reduce((sum, s) => sum + s.creditMinor, 0);
      const target = body.result === 'won' ? bet.potentialReturnMinor : ['void', 'cancelled'].includes(body.result) ? bet.stakeMinor : 0;
      const delta = target - previous;
      if ((bet.correctedResult || bet.status) === body.result) return info();
      const wallet = backing.wallet(bet.userId);
      if (wallet.balanceMinor + delta < 0) fail('Correction exceeds this replay wallet balance; review required.');
      wallet.balanceMinor += delta;
      backing.state.settlements.push({ id: idFactory('SET'), betId: bet.id, result: 'corrected', correctedResult: body.result, creditMinor: delta, reason: body.reason, createdAt: now() });
      backing.state.ledger.unshift({ id: idFactory('TX'), walletId: wallet.id, betId: bet.id, type: 'correction', amountMinor: delta, balanceAfterMinor: wallet.balanceMinor, createdAt: now(), description: body.reason });
      bet.status = 'corrected'; bet.correctedResult = body.result; bet.correctedAt = now();
    } else fail('Unknown replay action.');
    backing.state.auditEvents.push({ id: idFactory('AUDIT'), action: `replay.${body.action}`, createdAt: now(), runId: run.id });
    checkpoint(); settleRecorded(); return info();
  }
  const provider = {
    name: 'Historical sportsbook replay', mode: 'historical-replay',
    async getEvents() {
      const selected = bundles.find(bundle => bundle.id === run?.fixtureId);
      return selected ? [eventFor(selected)] : [];
    },
    async getEvent(id) { const bundle = bundles.find(b => b.id === id); if (!bundle) fail('Fixture not found in the local archive.'); return eventFor(bundle); },
    async getMarkets(id) { const e = await this.getEvent(id); return e.outcomeKeys.map(outcome => ({ id: `${id}-result`, eventId: id, outcome, odds: e.odds[outcome], type: 'match_result', selectionId: `${id}:${outcome}` })); },
    async getQuote(selectionIds) {
      const selection = String(selectionIds[0] || ''); const split = selection.lastIndexOf(':');
      const eventId = selection.slice(0, split); const outcome = selection.slice(split + 1);
      const event = await this.getEvent(eventId);
      if (!run) fail('No historical match replay is active.');
      if (!event.marketAvailable) fail(marketUnavailableError(event));
      if (!(event.odds[outcome] > 1)) fail('No valid recorded price is available for this outcome.');
      return { id: idFactory('QUOTE'), eventId, outcome, odds: event.odds[outcome], quotedAt: now(), expiresAt: new Date(run.timeMs + 60000).toISOString(), runId: run.id };
    },
    async placeBet(request) {
      const quote = backing.quote(request.quoteId);
      const event = await this.getEvent(request.eventId);
      if (!run) fail('No historical match replay is active.');
      if (!event.marketAvailable) fail(marketUnavailableError(event));
      if (!quote || quote.runId !== run.id || Date.parse(quote.expiresAt) <= run.timeMs || quote.odds !== event.odds[request.outcome]) fail('Quote expired or price changed. Request a fresh quote.');
      return { providerBetId: idFactory('REPLAY-BET'), status: 'accepted', acceptedAt: now() };
    },
    async getBetStatus(id) { return backing.state.bets.find(b => b.providerBetId === id) || null; },
    async getResults(id) { const e = await this.getEvent(id); return { eventId: id, status: e.status, resultOutcome: e.resultOutcome, score: e.score }; },
  };
  async function validateSettlement(bet, result) {
    if (result !== 'cashed_out') fail('Historical outcomes are settled automatically. Use replay controls for scenarios.');
    const event = await provider.getEvent(bet.eventId);
    if (!open(bet) || !event.marketAvailable) fail('Sale unavailable for this market or position.');
  }
  return { store, provider, now, tick, info, control, validateSettlement };
}
