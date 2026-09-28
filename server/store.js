import fs from 'node:fs';
import path from 'node:path';
import { fromMinorUnits } from '../src/domain/money.js';

export function createDevelopmentStore({ filePath = process.env.ROVVA_DEV_STORE || 'server/data/rovva-dev.json', persist = true } = {}) {
  const resolvedPath = path.resolve(filePath);
  const initial = {
    users: [{ id: 'demo-user', name: 'Demo Player', createdAt: '2026-09-27T12:00:00.000Z' }],
    wallets: [{ id: 'demo-wallet', userId: 'demo-user', currency: 'ETB', balanceMinor: 100000, openingBalanceMinor: 100000 }],
    quotes: [], bets: [], ledger: [], settlements: [], squads: [], auditEvents: [],
  };
  let state = structuredClone(initial);
  if (persist && fs.existsSync(resolvedPath)) {
    try { state = { ...state, ...JSON.parse(fs.readFileSync(resolvedPath, 'utf8')) }; } catch { /* start with a clean demo store */ }
  }
  const save = () => {
    if (!persist) return;
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.writeFileSync(resolvedPath, JSON.stringify(state, null, 2));
  };
  const wallet = (userId = 'demo-user') => state.wallets.find((item) => item.userId === userId) || null;
  return {
    state,
    save,
    user(userId = 'demo-user') { return state.users.find((item) => item.id === userId) || null; },
    upsertUser(user) {
      const current = state.users.find((item) => item.id === user.id);
      const next = { id: user.id, name: user.name || user.email || 'Rovva player', email: user.email || null, phone: user.phone || null, authProvider: user.authProvider || null, authSubject: user.authSubject || null, createdAt: current?.createdAt || new Date().toISOString() };
      if (current) Object.assign(current, next); else state.users.push(next);
      if (!state.wallets.some((item) => item.userId === user.id)) state.wallets.push({ id: `wallet-${user.id}`, userId: user.id, currency: 'ETB', balanceMinor: 100000, openingBalanceMinor: 100000 });
      save();
      return next;
    },
    wallet(userId = 'demo-user') { return state.wallets.find((item) => item.userId === userId) || null; },
    addQuote(quote) { state.quotes.push(quote); save(); return quote; },
    quote(id) { return state.quotes.find((quote) => quote.id === id); },
    bets(userId = 'demo-user') { return state.bets.filter((bet) => bet.userId === userId); },
    bet(id, userId = 'demo-user') { return state.bets.find((bet) => bet.id === id && bet.userId === userId); },
    addBet(bet) { state.bets.unshift(bet); save(); return bet; },
    updateBet(id, next) { const index = state.bets.findIndex((bet) => bet.id === id); if (index < 0) throw new Error('Bet not found.'); state.bets[index] = next; save(); return next; },
    addLedgerEntry(entry) { state.ledger.unshift(entry); save(); return entry; },
    ledger(userId = 'demo-user') { const walletId = state.wallets.find((item) => item.userId === userId)?.id; return state.ledger.filter((entry) => entry.walletId === walletId); },
    addSettlement(settlement) { state.settlements.unshift(settlement); save(); return settlement; },
    addAuditEvent(event) { state.auditEvents.unshift(event); save(); return event; },
    acceptBetTransaction({ bet, ledgerEntry, auditEvent }) {
      const currentWallet = wallet(bet.userId);
      const duplicate = state.bets.find((item) => item.idempotencyKey === bet.idempotencyKey);
      if (duplicate) return { duplicate: true, bet: duplicate, ledgerEntry: state.ledger.find((entry) => entry.betId === duplicate.id) || null, balanceMinor: currentWallet.balanceMinor };
      if (!currentWallet || currentWallet.balanceMinor < bet.stakeMinor) throw new Error('Insufficient demo balance.');
      const balanceAfterMinor = currentWallet.balanceMinor - bet.stakeMinor;
      const nextLedgerEntry = { ...ledgerEntry, balanceAfterMinor };
      nextLedgerEntry.walletId = currentWallet.id;
      currentWallet.balanceMinor = balanceAfterMinor;
      state.bets.unshift(bet);
      state.ledger.unshift(nextLedgerEntry);
      state.auditEvents.unshift(auditEvent);
      save();
      return { duplicate: false, bet, ledgerEntry: nextLedgerEntry, balanceMinor: currentWallet.balanceMinor };
    },
    settleBetTransaction({ bet, settlement, ledgerEntry, auditEvent }) {
      const currentWallet = wallet(bet.userId);
      const current = state.bets.find((item) => item.id === bet.id);
      if (!current) throw new Error('Bet not found.');
      if (state.settlements.some((item) => item.betId === bet.id && item.result !== 'corrected')) throw new Error('Bet has already been settled.');
      const balanceAfterMinor = currentWallet.balanceMinor + settlement.creditMinor;
      if (balanceAfterMinor < 0) throw new Error('Settlement would make the wallet negative.');
      const nextLedgerEntry = ledgerEntry ? { ...ledgerEntry, walletId: currentWallet.id, balanceAfterMinor } : null;
      currentWallet.balanceMinor = balanceAfterMinor;
      state.bets = state.bets.map((item) => item.id === bet.id ? bet : item);
      state.settlements.unshift(settlement);
      if (nextLedgerEntry) state.ledger.unshift(nextLedgerEntry);
      state.auditEvents.unshift(auditEvent);
      save();
      return { bet, settlement, ledgerEntry: nextLedgerEntry, balanceMinor: currentWallet.balanceMinor };
    },
    serializeWallet(userId = 'demo-user') {
      const current = wallet(userId);
      return { ...current, balance: fromMinorUnits(current.balanceMinor) };
    },
  };
}
