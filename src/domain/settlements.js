import { addMoney } from './money.js';
import { transitionBet } from './betStateMachine.js';

const FINAL_RESULTS = new Set(['won', 'lost', 'void', 'cancelled', 'cashed_out']);

export function settlementCreditMinor(bet, result) {
  if (result === 'won') return bet.potentialReturnMinor;
  if (result === 'void' || result === 'cancelled') return bet.stakeMinor;
  if (result === 'cashed_out') return Math.round(bet.stakeMinor * 0.9);
  return 0;
}

export function settleBet({ bet, result, settlementId, now = new Date().toISOString(), reason = 'Official demo result recorded.' }) {
  if (!FINAL_RESULTS.has(result)) throw new Error(`Invalid settlement result: ${result}`);
  if (!settlementId) throw new Error('Settlement ID is required.');
  if (['won', 'lost', 'void', 'cancelled', 'corrected'].includes(bet.status)) {
    throw new Error('Bet has already been settled. Use correction for an explicit correction.');
  }
  const nextBet = transitionBet(bet, result, { now, reason });
  return {
    bet: { ...nextBet, settlementId, settledAt: now, settlementReason: reason },
    settlement: { id: settlementId, betId: bet.id, result, creditMinor: settlementCreditMinor(bet, result), createdAt: now, reason },
  };
}

export function correctSettlement({ bet, settlementId, correctedResult, previousCreditMinor, now = new Date().toISOString(), reason = 'Demo settlement correction.' }) {
  if (!['won', 'lost', 'void', 'cancelled', 'cashed_out'].includes(bet.status)) throw new Error('Only a final settlement can be corrected.');
  if (!FINAL_RESULTS.has(correctedResult)) throw new Error(`Invalid corrected result: ${correctedResult}`);
  if (!Number.isInteger(previousCreditMinor)) throw new Error('Previous settlement credit must be minor units.');
  const correctedBet = transitionBet({ ...bet, status: bet.status }, 'corrected', { now, reason });
  const newCreditMinor = settlementCreditMinor(bet, correctedResult);
  return {
    bet: { ...correctedBet, correctedResult, correctedAt: now },
    settlement: {
      id: settlementId,
      betId: bet.id,
      result: 'corrected',
      correctedResult,
      creditMinor: addMoney(newCreditMinor, -previousCreditMinor),
      createdAt: now,
      reason,
    },
  };
}
