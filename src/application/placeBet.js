import { createBet } from '../domain/bets.js';
import { createLedgerEntry } from '../domain/ledger.js';
import { fromMinorUnits, toMinorUnits } from '../domain/money.js';

export function placeBet({ selection, stake, availableBalance, existingBets = [], existingLedger = [], idFactory, idempotencyKey, now = new Date().toISOString(), providerBetId = null, quoteId = null }) {
  const duplicate = existingBets.find((bet) => bet.idempotencyKey === idempotencyKey);
  if (duplicate) return { duplicate: true, bet: duplicate, ledgerEntry: existingLedger.find((entry) => entry.betId === duplicate.id) || null, balance: availableBalance };
  const betId = idFactory('RV');
  const bet = createBet({ selection, stake, availableBalance, id: betId, idempotencyKey, providerBetId, quoteId, now });
  const balanceAfterMinor = toMinorUnits(availableBalance) - bet.stakeMinor;
  const ledgerEntry = createLedgerEntry({
    id: idFactory('TX'), betId: bet.id, type: 'bet_stake', amountMinor: -bet.stakeMinor,
    balanceAfterMinor, createdAt: now, description: 'Stake reserved for an accepted demo bet.',
  });
  return { duplicate: false, bet, ledgerEntry, balance: fromMinorUnits(balanceAfterMinor) };
}
