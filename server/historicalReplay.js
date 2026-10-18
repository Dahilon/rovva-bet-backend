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
  // Small in-memory archives used by the request-handler tests only need to
  // provide bundles. Production archives expose rawFile() for market metadata.
  const marketDefinitions = typeof archive.rawFile === 'function'
    ? readJson(archive.rawFile('oddspapi', '/markets', {}), null)?.payload || []
    : [];
  for (const bundle of bundles) for (const market of bundle.markets) {
    const definition = marketDefinitions.find(item => String(item.marketId) === String(market.providerMarketId));
    if (market.line == null && Number.isFinite(Number(definition?.handicap))) market.line = Number(definition.handicap);
    if (!market.type && definition?.marketType) market.type = definition.marketType;
    if (!market.period && definition?.period) market.period = definition.period;
    // Minimal in-memory fixtures may omit the catalogue definition. Their
    // selected two/three-way market is still unambiguously a full-time result.
    if (market.id === bundle.selectedMarketId && !market.type && market.outcomes?.every(outcome => outcome.key)) market.type = '1x2';
    if (market.id === bundle.selectedMarketId && !market.period) market.period = 'fulltime';
  }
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
    // Preserve the full pre-match line history instead of jumping to the last
    // quote before kickoff. This lets users place a demo bet at historical prices.
    const opening = openTimes.find(timeMs => timeMs <= bundle.startMs) ?? openTimes.find(timeMs => timeMs > bundle.startMs);
    if (opening == null) fail('This fixture has no complete active price interval.');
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
    const continuousDemo = bundle.providerFixtureId === 'id1000001772221284';
    const market = marketAt(bundle, timeMs, override?.suspended, bundle.selectedMarketId, continuousDemo);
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
    const availableMarkets = replayMarkets(bundle, timeMs, override?.suspended, finished);
    return { id: bundle.id, provider: bundle.provider, replay: true, replayRunId: run?.id, replayTime: now(),
      sport: bundle.sport, sportName: bundle.sport, competitionName: bundle.league, league: bundle.league, country: bundle.country,
      home: participants[0].name, away: participants[1].name, participants, scheduledAt: bundle.scheduledAt, startsAt: matchClock ? `Live · ${matchClock}` : bundle.scheduledAt,
      // Match status and market status are independent: a live match can have
      // a suspended/unavailable betting market.
      status: cancelled ? 'void' : finished ? 'final' : timeMs >= bundle.startMs ? 'live' : 'scheduled',
      marketStatus: market.status,
      odds: market.odds, outcomeKeys: market.outcomes.map(o => o.key), markets: availableMarkets.length, resultOutcome: cancelled ? null : winner,
      finalScore: finished ? bundle.score : null, score: replayScore, finishedAt: finished ? new Date(bundle.endMs).toISOString() : null,
      historySource: market.continuous ? `Recorded ${market.bookmaker} odds · continuous demo execution` : `Recorded ${market.bookmaker} odds`, historyKind: 'recorded', probabilityHistory: market.points,
      availableMarkets,
      matchEvents: visibleMatchEvents.map(item => ({ ...item, time: `${item.minute}′` })),
      matchEventSource: timeline?.source || null, matchEventSourceUrl: timeline?.sourceUrl || null,
      replayMinute: matchClock,
      oddsSource: `Historical replay · ${market.bookmaker}`, cashoutPolicy: 'demo-implied-value-5-percent-haircut', marketAvailable: market.active,
    };
  }
  function replayMarkets(bundle, timeMs, suspended, finished) {
    const continuousDemo = bundle.providerFixtureId === 'id1000001772221284';
    const anchor = bundle.markets.find(m => m.id === bundle.selectedMarketId);
    const supported = new Map([
      ['1x2', ['MATCH_RESULT', 'Match result']],
      ['moneyline', ['MATCH_RESULT', 'Winner']],
      ['doublechance', ['DOUBLE_CHANCE', 'Double chance']],
      ['drawnobet', ['DRAW_NO_BET', 'Draw no bet']],
      ['totals', ['TOTAL_GOALS', 'Total goals']],
      ['teamtotals-team1', ['TEAM_TOTAL_GOALS_HOME', 'Home team goals']],
      ['teamtotals-team2', ['TEAM_TOTAL_GOALS_AWAY', 'Away team goals']],
      ['bothteamsscore', ['BOTH_TEAMS_TO_SCORE', 'Both teams to score']],
    ]);
    const score = String(bundle.score || '').split(/[–-]/).map(Number);
    const [homeGoals, awayGoals] = score;
    return bundle.markets.filter(m => m.bookmaker === anchor?.bookmaker && (m.period === 'fulltime' || m.type === 'moneyline' && m.period === 'result') && supported.has(m.type) &&
      m.outcomes.length >= 2 && m.outcomes.every(o => (o.playerId == null || o.playerId === '0') && o.observations.length) &&
      (!['totals', 'teamtotals-team1', 'teamtotals-team2'].includes(m.type) || Number.isFinite(m.line) && Math.abs(Math.abs(m.line % 1) - 0.5) < 1e-9))
      .map(m => {
        const [type, defaultLabel] = supported.get(m.type);
        const label = m.type === 'moneyline' ? m.name || defaultLabel : defaultLabel;
        const snapshot = marketAt(bundle, timeMs, suspended, m.id, continuousDemo);
        const selections = m.outcomes.map(outcome => {
          let name = outcome.name;
          const normalized = String(name).toLowerCase();
          if (m.type === '1x2') name = outcome.key === 'home' ? bundle.participants[0].name : outcome.key === 'away' ? bundle.participants[1].name : 'Draw';
          else if (m.type === 'doublechance') name = ({ '1x': `${bundle.participants[0].name} or Draw`, '12': `${bundle.participants[0].name} or ${bundle.participants[1].name}`, '2x': `${bundle.participants[1].name} or Draw` })[normalized] || name;
          else if (m.type === 'drawnobet') name = outcome.key === 'home' || normalized === '1' ? bundle.participants[0].name : bundle.participants[1].name;
          else if (m.type === 'totals') name = `${outcome.name} ${m.line}`;
          else if (m.type === 'teamtotals-team1') name = `${bundle.participants[0].name} ${outcome.name} ${m.line}`;
          else if (m.type === 'teamtotals-team2') name = `${bundle.participants[1].name} ${outcome.name} ${m.line}`;
          else if (m.type === 'bothteamsscore') name = `Both teams to score: ${outcome.name}`;
          let result = outcome.result;
          if (result === 'UNDECIDED' && m.type === 'bothteamsscore' && Number.isFinite(homeGoals) && Number.isFinite(awayGoals)) {
            result = (homeGoals > 0 && awayGoals > 0) === (normalized === 'yes') ? 'WIN' : 'LOSE';
          }
          const outcomeKey = outcome.key || normalized.replaceAll(' ', '_');
          return { id: outcome.id || `${m.id}:${outcomeKey}`, outcome: outcomeKey, label: name, odds: snapshot.odds[outcomeKey] || null, result };
        });
        const fullySettled = selections.every(s => ['WIN', 'LOSE', 'PUSH', 'CANCELLED'].includes(s.result));
        return { id: m.id, type, label: m.line == null ? label : `${label} · ${m.line}`, period: m.period, line: m.line,
          status: finished ? fullySettled ? 'settled' : 'unavailable' : snapshot.status, active: !finished && snapshot.active,
          bookmaker: m.bookmaker, selections: finished && !fullySettled ? [] : selections };
      }).filter(m => m.selections.length);
  }
  function settleRecorded() {
    if (!run) return;
    for (const bet of [...backing.state.bets]) {
      if (!open(bet)) continue;
      const bundle = bundles.find(b => b.id === bet.eventId);
      if (!bundle || run.timeMs < bundle.endMs) continue;
      const override = run.overrides[bundle.id]?.result;
      const market = bundle.markets.find(m => m.id === (bet.marketId || bundle.selectedMarketId));
      const selected = market?.outcomes.find(o => o.id === bet.selectionId || o.key === bet.outcome || String(o.name || '').toLowerCase() === String(bet.outcome).toLowerCase());
      const raw = override === 'CANCELLED' ? 'CANCELLED' : override && market?.id === bundle.selectedMarketId ? (override === bet.outcome ? 'WIN' : 'LOSE') : selected?.result;
      const result = finalResult(raw);
      // Markets without a source settlement remain open rather than being guessed.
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
      fixtures: bundles.map(b => {
        const market = b.markets.find(item => item.id === b.selectedMarketId);
        const quoteTimes = [...new Set((market?.outcomes || []).flatMap(outcome => (outcome.observations || []).map(point => point.timeMs)))].sort((a, c) => a - c);
        const openTimes = quoteTimes.filter(timeMs => marketAt(b, timeMs).active);
        const replayStartMs = openTimes.find(timeMs => timeMs <= b.startMs) ?? openTimes.find(timeMs => timeMs > b.startMs) ?? b.startMs;
        return { id: b.id, name: b.participants.map(p => p.name).join(' vs '), sport: b.sport, startMs: b.startMs, endMs: b.endMs, replayStartMs };
      }),
      coverage: { imported: bundles.length, participantAssets: Object.values(archive.registry.entities).filter(e => e.kind === 'participant' && e.asset?.verified).length },
      cashoutPolicy: 'Demo implied-value estimate less a 5% illustrative haircut; not operator pricing.' };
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
    } else if (body.action === 'seek') {
      const targetMs = Number(body.timeMs);
      const bundle = bundles.find(item => item.id === run.fixtureId);
      if (!bundle || !Number.isFinite(targetMs)) fail('Choose a valid time in this recorded match.');
      const fixtureInfo = info().fixtures.find(item => item.id === bundle.id);
      if (targetMs < fixtureInfo.replayStartMs || targetMs > bundle.endMs) fail('Choose a time inside the recorded odds window.');
      if (targetMs < run.timeMs && backing.state.bets.some(bet => bet.eventId === bundle.id)) fail('Replay cannot move backward after a demo bet; start a new run to review an earlier time.');
      run.timeMs = targetMs;
      run.playing = false;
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
    async getMarkets(id) { const e = await this.getEvent(id); return e.availableMarkets || []; },
    async getQuote(selectionIds) {
      const selection = String(selectionIds[0] || ''); let [eventId, marketId, selectionId] = selection.split(':');
      const event = await this.getEvent(eventId);
      if (!run) fail('No historical match replay is active.');
      // Older homepage cards submit eventId:home/draw/away. Resolve those to
      // the archived market IDs too, so every entry point shares quote rules.
      if (!selectionId && ['home', 'draw', 'away'].includes(marketId)) {
        const legacyOutcome = marketId;
        const resultMarket = event.availableMarkets.find(item => item.type === 'MATCH_RESULT');
        const resultSelection = resultMarket?.selections.find(item => item.outcome === legacyOutcome);
        marketId = resultMarket?.id;
        selectionId = resultSelection?.id;
      }
      const market = event.availableMarkets.find(item => item.id === marketId);
      const pick = market?.selections.find(item => item.id === selectionId);
      if (!market?.active || !(pick?.odds > 1)) fail(market?.status === 'suspended' ? 'Market is suspended. No bet was placed.' : 'Recorded market price is unavailable. No bet was placed.');
      return { id: idFactory('QUOTE'), eventId, marketId, selectionId, marketType: market.type, period: market.period, line: market.line,
        outcome: pick.outcome, selectionLabel: pick.label, odds: pick.odds, quotedAt: now(), expiresAt: new Date(run.timeMs + 60000).toISOString(), runId: run.id };
    },
    async validateBetQuote(request) {
      const quote = backing.quote(request.quoteId);
      const event = await this.getEvent(request.eventId);
      if (!run) fail('No historical match replay is active.');
      const market = event.availableMarkets.find(item => item.id === request.marketId);
      const pick = market?.selections.find(item => item.id === request.selectionId);
      if (!market?.active) fail(market?.status === 'suspended' ? 'Market is suspended. No bet was placed.' : 'Recorded market price is unavailable. No bet was placed.');
      if (!quote || quote.runId !== run.id || Date.parse(quote.expiresAt) <= run.timeMs || quote.odds !== pick?.odds) fail('Quote expired or price changed. Request a fresh quote.');
      return { valid: true, quote, event, market, selection: pick };
    },
    async placeBet(request) {
      await this.validateBetQuote(request);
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
