import { addMoney, toMinorUnits } from './money.js';

export function createLedgerEntry({ id, walletId = 'demo-wallet', betId = null, type, amountMinor, balanceAfterMinor, createdAt, description }) {
  if (!id || !type || !Number.isInteger(amountMinor) || !Number.isInteger(balanceAfterMinor)) {
    throw new Error('Ledger entries require IDs, type, integer amount, and integer balance.');
  }
  return { id, walletId, betId, type, amountMinor, balanceAfterMinor, createdAt, description: description || '' };
}

export function reconcileLedger({ openingBalance = 0, entries = [], expectedBalance }) {
  const openingBalanceMinor = Number.isInteger(openingBalance) ? openingBalance : toMinorUnits(openingBalance);
  const calculatedBalanceMinor = entries.reduce((balance, entry) => addMoney(balance, entry.amountMinor), openingBalanceMinor);
  const expectedBalanceMinor = expectedBalance === undefined
    ? calculatedBalanceMinor
    : Number.isInteger(expectedBalance) ? expectedBalance : toMinorUnits(expectedBalance);
  return {
    openingBalanceMinor,
    calculatedBalanceMinor,
    expectedBalanceMinor,
    isReconciled: calculatedBalanceMinor === expectedBalanceMinor,
  };
}

export function assertLedgerReconciled(input) {
  const result = reconcileLedger(input);
  if (!result.isReconciled) throw new Error(`Wallet ledger is out of balance: ${result.calculatedBalanceMinor} !== ${result.expectedBalanceMinor}`);
  return result;
}
