// Shared definitions for durable bet-operation decisions (LAUNCH-1 task 1.4).
// An operation is one deliberate placement attempt. Its decision is terminal and immutable:
//   accepted  - a ticket exists and its stake is held
//   rejected  - definitive refusal; no ticket, no money moved
//   cancelled - the customer abandoned an unresolved *placement attempt* (this is never cancellation of a ticket)
// "not_seen" is not stored: it means no decision exists yet and is never proof of rejection.

export const OPERATION_KEY_PATTERN = /^[A-Za-z0-9:_-]{8,120}$/;
export const FINGERPRINT_VERSION = 1;
export const DEFAULT_BET_SCOPE = Object.freeze({ environment: 'local', executionSource: 'rovva_fake_money_demo' });

// Stable machine-readable codes a client may branch on. Anything not listed here is never persisted as a decision.
export const REJECTION_CODES = Object.freeze({
  quoteMismatch: 'quote_mismatch',
  quoteExpired: 'quote_expired',
  priceChanged: 'price_changed',
  selectionChanged: 'selection_changed',
  marketUnavailable: 'market_unavailable',
  insufficientFunds: 'insufficient_funds',
  stakeOutOfRange: 'stake_out_of_range',
});
export const CANCELLED_CODE = 'cancelled_by_customer';
export const CONFLICT_CODE = 'idempotency_conflict';

export function normalizeBetScope(scope = {}) {
  const environment = String(scope.environment || DEFAULT_BET_SCOPE.environment);
  const executionSource = String(scope.executionSource || DEFAULT_BET_SCOPE.executionSource);
  return { environment, executionSource };
}

export function assertOperationKey(key) {
  if (typeof key !== 'string' || !OPERATION_KEY_PATTERN.test(key)) {
    throw Object.assign(new Error('Idempotency key must be 8-120 letters, digits, hyphen, underscore or colon.'), { statusCode: 400, code: 'invalid_operation_key' });
  }
  return key;
}

// The only shape clients see. The fingerprint stays server-side.
export function publicOperation(decision, publicBet) {
  if (!decision) return null;
  const base = {
    operationKey: decision.operationKey,
    state: decision.state,
    terminal: true,
    reasonCode: decision.reasonCode || null,
    betId: decision.betId || null,
    createdAt: decision.createdAt,
    resolvedAt: decision.resolvedAt,
  };
  if (decision.state === 'accepted') {
    const bet = decision.bet;
    return {
      ...base,
      bet: bet && publicBet ? publicBet(bet) : undefined,
      accepted: bet ? { stakeMinor: bet.stakeMinor, currency: 'ETB', oddsDecimal: Number(bet.odds).toFixed(4) } : undefined,
    };
  }
  return { ...base, message: decision.message || null, httpStatus: decision.httpStatus || null };
}
