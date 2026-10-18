const CASH_OUT_HAIRCUT = 0.05;
const CASH_OUT_TTL_MS = 20_000;

function currentOddsFor(event, bet) {
  if (bet.marketType && bet.marketType !== 'MATCH_RESULT') return null;
  if (!['home', 'draw', 'away'].includes(bet.outcome)) return null;
  const odds = Number(event?.odds?.[bet.outcome]);
  return Number.isFinite(odds) && odds > 1 ? odds : null;
}

export function cashOutAvailability(event, bet) {
  if (!['accepted', 'live'].includes(bet?.status)) return 'This bet is not open for a demo cash-out.';
  if (!event) return 'Current match data is unavailable.';
  if (event.marketAvailable === false || ['suspended', 'stale', 'unavailable', 'closed', 'unverified-live'].includes(event.marketStatus)) {
    return 'Cash-out is unavailable while the market is suspended or its feed is not verified.';
  }
  if (event.status === 'live' && event.marketStateVerified !== true) return 'Live match state is not verified, so cash-out is paused.';
  if (currentOddsFor(event, bet) === null) return 'A current quote is not available for this market.';
  return null;
}

export function createCashOutOffer({ event, bet, quoteId, now = Date.now(), haircut = CASH_OUT_HAIRCUT, ttlMs = CASH_OUT_TTL_MS }) {
  const unavailable = cashOutAvailability(event, bet);
  if (unavailable) throw Object.assign(new Error(unavailable), { statusCode: 409 });
  const currentOdds = currentOddsFor(event, bet);
  const amountMinor = Math.max(0, Math.min(bet.potentialReturnMinor,
    Math.round((bet.potentialReturnMinor / currentOdds) * (1 - haircut))));
  if (!Number.isInteger(amountMinor) || amountMinor <= 0) throw Object.assign(new Error('No demo cash-out value is available for this selection.'), { statusCode: 409 });
  return {
    id: quoteId,
    betId: bet.id,
    eventId: bet.eventId,
    amountMinor,
    amount: amountMinor / 100,
    currentOdds,
    bookmaker: event.oddsSource || event.provider || 'demo market',
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    pricingModel: 'demo-implied-value-5-percent-haircut',
    simulationOnly: true,
  };
}

export function cashOutOfferIsCurrent(offer, event, bet, now = Date.now()) {
  if (!offer || offer.betId !== bet?.id || Date.parse(offer.expiresAt) <= now) return false;
  if (cashOutAvailability(event, bet)) return false;
  return currentOddsFor(event, bet) === offer.currentOdds;
}
