import { createLedgerEntry } from '../domain/ledger.js';
import { fromMinorUnits, toMinorUnits } from '../domain/money.js';
import { settleBet } from '../domain/settlements.js';

export function settleBetApplication({ bet, result, balance, existingLedger = [], idFactory, now = new Date().toISOString(), reason }) {
  const outcome = settleBet({ bet, result, settlementId: idFactory('SET'), now, reason });
  const balanceAfterMinor = toMinorUnits(balance) + outcome.settlement.creditMinor;
  const ledgerEntry = outcome.settlement.creditMinor === 0 ? null : createLedgerEntry({
    id: idFactory('TX'), betId: bet.id,
    type: result === 'won' ? 'winnings' : 'refund', amountMinor: outcome.settlement.creditMinor,
    balanceAfterMinor, createdAt: now, description: result === 'won' ? 'Winnings credited after demo settlement.' : 'Stake returned after a demo void or cancellation.',
  });
  if (ledgerEntry && existingLedger.some((entry) => entry.betId === bet.id && entry.type === ledgerEntry.type && entry.amountMinor === ledgerEntry.amountMinor)) {
    throw new Error('Settlement ledger movement already exists.');
  }
  return { ...outcome, ledgerEntry, balance: fromMinorUnits(balanceAfterMinor) };
}
