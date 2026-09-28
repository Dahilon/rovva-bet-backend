export const BET_STATES = Object.freeze([
  'pending',
  'accepted',
  'live',
  'won',
  'lost',
  'void',
  'cancelled',
  'cashed_out',
  'under_review',
  'corrected',
]);

const transitions = {
  pending: ['accepted', 'cancelled'],
  accepted: ['live', 'won', 'lost', 'void', 'cancelled', 'cashed_out', 'under_review'],
  live: ['won', 'lost', 'void', 'cancelled', 'cashed_out', 'under_review'],
  under_review: ['won', 'lost', 'void', 'cancelled', 'corrected'],
  won: ['corrected'],
  lost: ['corrected'],
  void: ['corrected'],
  cancelled: ['corrected'],
  corrected: [],
};

export function canTransitionBet(from, to) {
  return Boolean(transitions[from]?.includes(to));
}

export function transitionBet(bet, to, { now = new Date().toISOString(), reason = '' } = {}) {
  if (!bet || !BET_STATES.includes(bet.status)) throw new Error('Bet has an invalid current state.');
  if (!BET_STATES.includes(to)) throw new Error(`Unknown bet state: ${to}`);
  if (!canTransitionBet(bet.status, to)) throw new Error(`Invalid bet transition: ${bet.status} → ${to}`);
  return { ...bet, status: to, updatedAt: now, transitionReason: reason || bet.transitionReason };
}

export function validBetTransitions(status) {
  return [...(transitions[status] || [])];
}
