import { multiplyMoney, toMinorUnits } from './money.js';
import { transitionBet } from './betStateMachine.js';

export const MIN_STAKE_MINOR = 10 * 100;
export const MAX_STAKE_MINOR = 500 * 100;

export function validateSelection(selection) {
  if (!selection?.eventId || typeof selection.outcome !== 'string' || !selection.outcome.trim()) {
    throw new Error('Choose a valid event and selection.');
  }
  if (selection.marketId && !selection.selectionId) throw new Error('A market selection ID is required.');
  const odds = Number(selection.odds);
  if (!Number.isFinite(odds) || odds <= 1) throw new Error('Selection odds are invalid.');
  return { ...selection, odds };
}

export function validateStake(stake, availableBalance, { minimumMinor = MIN_STAKE_MINOR, maximumMinor = MAX_STAKE_MINOR } = {}) {
  const stakeMinor = toMinorUnits(stake);
  const balanceMinor = toMinorUnits(availableBalance);
  if (stakeMinor < minimumMinor) throw new Error('Stake is below the minimum allowed amount.');
  if (stakeMinor > maximumMinor) throw new Error('Stake is above the maximum allowed amount.');
  if (stakeMinor > balanceMinor) throw new Error('Insufficient demo balance.');
  return { stakeMinor, balanceMinor };
}

export function calculatePotentialReturn(stakeMinor, odds) {
  return multiplyMoney(stakeMinor, odds);
}

export function createBet({ selection, stake, availableBalance, id, idempotencyKey, providerBetId = null, quoteId = null, now = new Date().toISOString() }) {
  const validSelection = validateSelection(selection);
  const { stakeMinor } = validateStake(stake, availableBalance);
  if (!id || !idempotencyKey) throw new Error('Bet ID and idempotency key are required.');
  const potentialReturnMinor = calculatePotentialReturn(stakeMinor, validSelection.odds);
  return {
    id,
    idempotencyKey,
    providerBetId,
    quoteId,
    eventId: validSelection.eventId,
    outcome: validSelection.outcome,
    marketId: validSelection.marketId || null,
    selectionId: validSelection.selectionId || null,
    marketType: validSelection.marketType || 'MATCH_RESULT',
    period: validSelection.period || 'FULL_MATCH',
    line: validSelection.line ?? null,
    selectionLabel: validSelection.selectionLabel || validSelection.outcome,
    odds: validSelection.odds,
    stakeMinor,
    potentialReturnMinor,
    status: 'accepted',
    acceptedAt: now,
    updatedAt: now,
  };
}

export function moveBetLive(bet, now = new Date().toISOString()) {
  return transitionBet(bet, 'live', { now, reason: 'Demo event moved live.' });
}
