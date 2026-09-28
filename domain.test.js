import test from 'node:test';
import assert from 'node:assert/strict';
import { addMoney, fromMinorUnits, toMinorUnits } from './src/domain/money.js';
import { canTransitionBet, transitionBet } from './src/domain/betStateMachine.js';
import { calculatePotentialReturn, createBet, validateStake } from './src/domain/bets.js';
import { reconcileLedger } from './src/domain/ledger.js';
import { createSimulationClock } from './src/domain/simulationClock.js';
import { correctSettlement, settleBet } from './src/domain/settlements.js';
import { placeBet } from './src/application/placeBet.js';
import { settleBetApplication } from './src/application/settleBet.js';

const selection = { eventId: 'demo-event', outcome: 'home', odds: 2.1, home: 'Home', away: 'Away' };
const idFactory = (() => { let count = 0; return (prefix) => `${prefix}-${++count}`; })();

test('money uses integer minor units', () => {
  assert.equal(toMinorUnits(10.25), 1025);
  assert.equal(fromMinorUnits(1025), 10.25);
  assert.equal(addMoney(100, -25, 5), 80);
});

test('stake and potential return validation is deterministic', () => {
  assert.deepEqual(validateStake(10, 100), { stakeMinor: 1000, balanceMinor: 10000 });
  assert.equal(calculatePotentialReturn(1000, 2.1), 2100);
  assert.throws(() => validateStake(501, 100), /maximum/);
  assert.throws(() => validateStake(10, 5), /Insufficient/);
});

test('bet state machine rejects invalid transitions', () => {
  assert.equal(canTransitionBet('accepted', 'live'), true);
  assert.equal(canTransitionBet('won', 'live'), false);
  const bet = createBet({ selection, stake: 20, availableBalance: 100, id: 'RV-1', idempotencyKey: 'key-1' });
  assert.equal(transitionBet(bet, 'live').status, 'live');
  assert.throws(() => transitionBet({ ...bet, status: 'won' }, 'live'), /Invalid bet transition/);
});

test('placement is idempotent and deducts one stake', () => {
  const first = placeBet({ selection, stake: 20, availableBalance: 100, existingBets: [], existingLedger: [], idFactory, idempotencyKey: 'same-key' });
  const second = placeBet({ selection, stake: 20, availableBalance: first.balance, existingBets: [first.bet], existingLedger: [first.ledgerEntry], idFactory, idempotencyKey: 'same-key' });
  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.bet.id, first.bet.id);
  assert.equal(first.balance, 80);
});

test('settlement credits winning return and reconciles the ledger', () => {
  const placed = placeBet({ selection, stake: 20, availableBalance: 100, existingBets: [], existingLedger: [], idFactory, idempotencyKey: 'settle-key' });
  const settled = settleBetApplication({ bet: placed.bet, result: 'won', balance: placed.balance, existingLedger: [placed.ledgerEntry], idFactory });
  assert.equal(settled.bet.status, 'won');
  assert.equal(settled.balance, 122);
  assert.equal(reconcileLedger({ openingBalance: 10000, entries: [placed.ledgerEntry, settled.ledgerEntry], expectedBalance: 12200 }).isReconciled, true);
});

test('void returns stake, correction produces a delta, and double settlement is rejected', () => {
  const bet = createBet({ selection, stake: 20, availableBalance: 100, id: 'RV-void', idempotencyKey: 'void-key' });
  const voided = settleBet({ bet, result: 'void', settlementId: 'SET-void' });
  assert.equal(voided.settlement.creditMinor, 2000);
  assert.throws(() => settleBet({ bet: voided.bet, result: 'won', settlementId: 'SET-again' }), /already been settled/);
  const corrected = correctSettlement({ bet: voided.bet, settlementId: 'SET-corrected', correctedResult: 'lost', previousCreditMinor: 2000 });
  assert.equal(corrected.bet.status, 'corrected');
  assert.equal(corrected.settlement.creditMinor, -2000);
  const cancelled = settleBet({ bet: createBet({ selection, stake: 20, availableBalance: 100, id: 'RV-cancel', idempotencyKey: 'cancel-key' }), result: 'cancelled', settlementId: 'SET-cancelled' });
  assert.equal(cancelled.settlement.creditMinor, 2000);
});

test('simulation clock is controllable', () => {
  const clock = createSimulationClock('2026-09-27T00:00:00.000Z');
  assert.equal(clock.now(), '2026-09-27T00:00:00.000Z');
  clock.advanceBy(60 * 60 * 1000);
  assert.equal(clock.now(), '2026-09-27T01:00:00.000Z');
});
