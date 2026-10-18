// The allowed state graph for money. db/migrations/013 seeds the same rows into financial_transition_rules
// and a trigger enforces them; this copy lets the service fail fast with a clear error before touching the database.

export const TX_KIND = Object.freeze({
  DEPOSIT: 'deposit',
  WITHDRAWAL: 'withdrawal',
  BET_STAKE: 'bet_stake',
  BET_SETTLEMENT: 'bet_settlement',
  CASH_OUT: 'cash_out',
  FEE: 'fee',
  ADJUSTMENT: 'adjustment',
  DEV_FUNDING: 'dev_funding',
  LEGACY: 'legacy',
});

export const TX_STATE = Object.freeze({
  CREATED: 'created',
  PENDING: 'pending',
  SUBMITTED: 'submitted',
  HELD: 'held',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
  REVERSED: 'reversed',
  REFUNDED: 'refunded',
  RECONCILIATION_REQUIRED: 'reconciliation_required',
});

export const TX_ACTOR = Object.freeze({ USER: 'user', SYSTEM: 'system', PROVIDER: 'provider', OPERATOR: 'operator' });

const S = TX_STATE;
const edges = (kind, pairs) => pairs.map(([from, to]) => `${kind}:${from}:${to}`);

const RULES = new Set([
  ...edges(TX_KIND.DEPOSIT, [
    [S.CREATED, S.PENDING], [S.CREATED, S.FAILED], [S.CREATED, S.CANCELLED],
    [S.PENDING, S.SUCCEEDED], [S.PENDING, S.FAILED], [S.PENDING, S.CANCELLED], [S.PENDING, S.EXPIRED],
    [S.SUCCEEDED, S.REVERSED], [S.SUCCEEDED, S.REFUNDED],
    [S.CREATED, S.RECONCILIATION_REQUIRED], [S.PENDING, S.RECONCILIATION_REQUIRED], [S.SUCCEEDED, S.RECONCILIATION_REQUIRED],
    [S.RECONCILIATION_REQUIRED, S.SUCCEEDED], [S.RECONCILIATION_REQUIRED, S.FAILED],
  ]),
  ...edges(TX_KIND.WITHDRAWAL, [
    [S.CREATED, S.HELD], [S.CREATED, S.FAILED], [S.CREATED, S.CANCELLED],
    [S.HELD, S.SUBMITTED], [S.HELD, S.SUCCEEDED], [S.HELD, S.FAILED], [S.HELD, S.CANCELLED],
    [S.SUBMITTED, S.SUCCEEDED], [S.SUBMITTED, S.FAILED],
    [S.SUCCEEDED, S.REVERSED],
    [S.HELD, S.RECONCILIATION_REQUIRED], [S.SUBMITTED, S.RECONCILIATION_REQUIRED], [S.SUCCEEDED, S.RECONCILIATION_REQUIRED],
    [S.RECONCILIATION_REQUIRED, S.SUCCEEDED], [S.RECONCILIATION_REQUIRED, S.FAILED],
  ]),
  ...edges(TX_KIND.BET_STAKE, [[S.CREATED, S.HELD], [S.HELD, S.SUCCEEDED], [S.HELD, S.CANCELLED]]),
  ...edges(TX_KIND.BET_SETTLEMENT, [[S.CREATED, S.SUCCEEDED], [S.SUCCEEDED, S.REVERSED]]),
  ...edges(TX_KIND.CASH_OUT, [[S.CREATED, S.SUCCEEDED]]),
  ...edges(TX_KIND.FEE, [[S.CREATED, S.SUCCEEDED]]),
  ...edges(TX_KIND.ADJUSTMENT, [[S.CREATED, S.SUCCEEDED]]),
  ...edges(TX_KIND.DEV_FUNDING, [[S.CREATED, S.SUCCEEDED]]),
  ...edges(TX_KIND.LEGACY, [[S.CREATED, S.SUCCEEDED]]),
]);

export function canTransition(kind, from, to) {
  return RULES.has(`${kind}:${from}:${to}`);
}

export function allowedTransitions(kind, from) {
  return [...RULES].map((rule) => rule.split(':')).filter(([k, f]) => k === kind && f === from).map(([, , to]) => to);
}

export const TERMINAL_STATES = Object.freeze([S.FAILED, S.CANCELLED, S.EXPIRED, S.REFUNDED, S.REVERSED]);
export const isTerminal = (state) => TERMINAL_STATES.includes(state);
export const ruleRows = () => [...RULES].map((rule) => { const [kind, from, to] = rule.split(':'); return { kind, from, to }; });
