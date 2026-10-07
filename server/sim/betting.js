// Fake-money bets placed by simulated users through the real quote and bet routes.
import { pickOne, weightedPick } from './personas.js';

const SUPPORTS = (club, team) => Boolean(club) && (String(team).toLowerCase().includes(String(club).toLowerCase()) || String(club).toLowerCase().includes(String(team).toLowerCase()));

// How eager each personality is to bet, relative to chatting.
export const BET_WEIGHT = { arada_fan: 1, analyst: 1, sharp: 2, degen: 2.5, lurker: 0.3, newbie: 0.6, banter: 0.8 };
// Share of the current balance risked per bet: [min, max].
const STAKE_SHARE = { degen: [0.06, 0.15], sharp: [0.02, 0.05], newbie: [0.01, 0.03], lurker: [0.01, 0.03] };
const DEFAULT_SHARE = [0.02, 0.06];

export function betsPerMinute(crowd, status, { liveCap = 6, preCap = 1.2 } = {}) {
  return (status === 'live' ? liveCap : preCap) * crowd.fraction ** 1.3;
}

export function chooseOutcome(event, persona, rng) {
  const odds = event.odds || {};
  const keys = ['home', 'draw', 'away'].filter((key) => odds[key] > 1);
  if (!keys.length) return null;
  const total = keys.reduce((sum, key) => sum + 1 / odds[key], 0);
  const weights = keys.map((key) => {
    const probability = 1 / odds[key] / total;
    let weight = probability * (0.7 + rng() * 0.6);
    if (persona.archetype === 'degen') weight = probability * odds[key] ** 0.7 * (0.7 + rng() * 0.6); // longshot lovers
    if (persona.archetype === 'sharp') weight = Math.sqrt(probability) * (0.7 + rng() * 0.6); // closer to even money
    if (persona.archetype === 'newbie') weight = probability ** 1.5 * (0.7 + rng() * 0.6); // favourites
    if (key === 'home' && SUPPORTS(persona.team, event.home)) weight *= 4;
    if (key === 'away' && SUPPORTS(persona.team, event.away)) weight *= 4;
    if (key === 'draw' && (SUPPORTS(persona.team, event.home) || SUPPORTS(persona.team, event.away))) weight *= 0.4;
    return [key, weight];
  });
  return weightedPick(rng, weights);
}

export function chooseStake(balance, persona, rng) {
  if (!(balance >= 5)) return 0;
  const [low, high] = STAKE_SHARE[persona.archetype] || DEFAULT_SHARE;
  const raw = balance * (low + rng() * (high - low));
  return Math.min(Math.floor(balance), 500, Math.max(5, Math.round(raw / 5) * 5));
}

export function createBettor({ invoke, rng, startingBalance = 1000, staleShare = 0.08, topUp = null }) {
  const stats = { placed: 0, rejected: 0, failed: 0, staked: 0, reasons: {} };
  const balances = new Map();
  const lastBets = new Map(); // userId -> their latest accepted bet, so they can share it with a squad
  let attempts = 0;
  const reasonOf = (response) => String(response.body?.error || `HTTP ${response.status}`).slice(0, 70);
  const note = (kind, reason) => { stats[kind] += 1; if (reason) stats.reasons[reason] = (stats.reasons[reason] || 0) + 1; };

  async function syncBalance(userId) {
    const response = await invoke('GET', '/api/wallet', { userId });
    const balance = Number(response.body?.wallet?.balance);
    if (Number.isFinite(balance)) balances.set(userId, balance);
    return balances.get(userId);
  }

  // Returns the placed bet (with what was chosen) or null; every failure is counted by reason.
  async function place(event, person) {
    const outcome = chooseOutcome(event, person.persona, rng);
    if (!outcome) return null;
    let balance = balances.get(person.id) ?? startingBalance;
    // A bot that has run low is given more fake money (a normal ledger credit), so a busy demo does not go quiet.
    if (balance < 200 && topUp) {
      const funded = await topUp(person.id);
      if (Number.isFinite(funded)) { balance = funded; balances.set(person.id, funded); }
    }
    const stake = chooseStake(balance, person.persona, rng);
    if (!stake) return null;
    const seen = Number(event.odds[outcome]);
    // Like a real slip, bets use the freshly quoted price; a few act on a stale view so the changed-price path is exercised too.
    const staleView = rng() < staleShare;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      attempts += 1;
      const quote = await invoke('POST', '/api/quotes', { userId: person.id, body: { eventId: event.id, outcome, clientAttemptId: `sim-${person.id}-${attempts}` } });
      if (quote.status !== 201) { note('rejected', `quote: ${reasonOf(quote)}`); return null; }
      const bet = await invoke('POST', '/api/bets', { userId: person.id, headers: { 'idempotency-key': `sim-${person.id}-${event.id}-${attempts}` }, body: { eventId: event.id, outcome, quoteId: quote.body.quote.id, stake, displayedOdds: staleView && attempt === 1 ? seen : Number(quote.body.quote.odds) } });
      if (bet.status === 201) {
        const wallet = Number(bet.body.wallet?.balance);
        if (Number.isFinite(wallet)) balances.set(person.id, wallet);
        note('placed'); stats.staked += stake;
        const placed = { betId: bet.body.bet.id, eventId: event.id, outcome, stake, odds: Number(quote.body.quote.odds) || seen };
        lastBets.set(person.id, placed);
        return placed;
      }
      const reason = reasonOf(bet);
      // The price moved: a person taps "update price" and tries again once.
      if (attempt === 1 && bet.status === 409) { note('rejected', `bet (retrying): ${reason}`); continue; }
      note(bet.status === 409 || bet.status === 422 ? 'rejected' : 'failed', `bet: ${reason}`);
      if (/balance|insufficient|funds/i.test(reason)) await syncBalance(person.id);
      return null;
    }
    return null;
  }

  return { place, stats, balances, syncBalance, lastBet: (userId) => lastBets.get(userId) };
}
