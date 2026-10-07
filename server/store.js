import fs from 'node:fs';
import path from 'node:path';
import { fromMinorUnits } from '../src/domain/money.js';

export function createDevelopmentStore({ filePath = process.env.ROVVA_DEV_STORE || 'server/data/rovva-dev.json', persist = true } = {}) {
  const resolvedPath = path.resolve(filePath);
  const initial = {
    users: [{ id: 'demo-user', name: 'Demo Player', createdAt: '2026-09-27T12:00:00.000Z' }],
    wallets: [{ id: 'demo-wallet', userId: 'demo-user', currency: 'ETB', balanceMinor: 100000, openingBalanceMinor: 100000 }],
    quotes: [], bets: [], ledger: [], settlements: [],
    squads: [{ id: 'demo-squad', ownerId: 'demo-user', name: 'Demo Squad', description: 'Seeded squad for the Skip Login demo path.', visibility: 'public', avatarUrl: null, positionSharingMode: 'all', createdAt: '2026-09-27T12:00:00.000Z', updatedAt: '2026-09-27T12:00:00.000Z' }],
    squadMembers: [{ squadId: 'demo-squad', userId: 'demo-user', role: 'owner', createdAt: '2026-09-27T12:00:00.000Z' }],
    squadInvites: [], squadPosts: [], matchChatMessages: [], auditEvents: [],
    marketPriceHistory: [], externalMarketLinks: [], sportsbookOddsSnapshots: [],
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
    async saveMarketPriceHistory(points) {
      const byKey = new Map(state.marketPriceHistory.map((point) => [`${point.provider}:${point.marketId}:${point.outcome || ''}:${point.timestamp}`, point]));
      for (const point of points) byKey.set(`${point.provider}:${point.marketId}:${point.outcome || ''}:${point.timestamp}`, { ...point, fetchedAt: new Date().toISOString() });
      state.marketPriceHistory = [...byKey.values()].sort((a, b) => a.timestamp - b.timestamp).slice(-100000);
      save();
      return points.length;
    },
    async marketPriceHistory({ provider, marketId, start, end, limit = 10000 }) {
      return state.marketPriceHistory.filter((point) => point.provider === provider && point.marketId === String(marketId) && (start == null || point.timestamp >= start) && (end == null || point.timestamp <= end)).sort((a, b) => a.timestamp - b.timestamp).slice(-limit);
    },
    async saveExternalMarkets(markets) {
      const byKey = new Map(state.externalMarketLinks.map((market) => [`${market.provider}:${market.marketId}`, market]));
      for (const market of markets) byKey.set(`${market.provider}:${market.marketId}`, { ...market, updatedAt: new Date().toISOString() });
      state.externalMarketLinks = [...byKey.values()];
      save();
      return markets.length;
    },
    async externalMarkets({ provider, query = '', limit = 100 } = {}) {
      return state.externalMarketLinks.filter((market) => (!provider || market.provider === provider) && (!query || `${market.title} ${market.eventTitle || ''}`.toLowerCase().includes(query.toLowerCase()))).slice(0, limit);
    },
    async saveSportsbookSnapshots(events) {
      const snapshots = [];
      for (const event of events) for (const market of event.markets || []) for (const outcome of market.outcomes || []) snapshots.push({ provider: event.provider, providerEventId: event.providerEventId, sportKey: event.sportKey, league: event.league, homeTeam: event.home, awayTeam: event.away, scheduledAt: event.scheduledAt, marketKey: market.key, bookmakerKey: market.bookmaker, bookmakerName: market.bookmakerName, outcomeKey: outcome.key, outcomeName: outcome.name, point: outcome.point ?? 0, decimalOdds: outcome.price, observedAt: market.updatedAt || event.fetchedAt, fetchedAt: event.fetchedAt, raw: outcome });
      const byKey = new Map(state.sportsbookOddsSnapshots.map((row) => [`${row.provider}:${row.providerEventId}:${row.marketKey}:${row.bookmakerKey}:${row.outcomeName}:${row.point ?? ''}:${row.observedAt}`, row]));
      for (const snapshot of snapshots) byKey.set(`${snapshot.provider}:${snapshot.providerEventId}:${snapshot.marketKey}:${snapshot.bookmakerKey}:${snapshot.outcomeName}:${snapshot.point ?? ''}:${snapshot.observedAt}`, snapshot);
      state.sportsbookOddsSnapshots = [...byKey.values()].slice(-200000);
      save();
      return snapshots.length;
    },
    async sportsbookSnapshots({ provider = 'the-odds-api', eventId, limit = 10000 } = {}) {
      return state.sportsbookOddsSnapshots.filter((row) => row.provider === provider && (!eventId || row.providerEventId === String(eventId))).slice(-limit);
    },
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
      const duplicate = state.bets.find((item) => item.userId === bet.userId && item.idempotencyKey === bet.idempotencyKey);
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
    listSquads(userId = 'demo-user') {
      return state.squads
        .filter((squad) => squad.visibility === 'public' || state.squadMembers.some((member) => member.squadId === squad.id && member.userId === userId))
        .map((squad) => ({ ...squad, memberCount: state.squadMembers.filter((member) => member.squadId === squad.id).length, viewerRole: state.squadMembers.find((member) => member.squadId === squad.id && member.userId === userId)?.role || null }));
    },
    squad(id) { return state.squads.find((squad) => squad.id === id) || null; },
    squadMembership(squadId, userId) { return state.squadMembers.find((member) => member.squadId === squadId && member.userId === userId) || null; },
    createSquad({ id, ownerId, name, description, visibility, avatarUrl, positionSharingMode, createdAt }) {
      const squad = { id, ownerId, name, description: description || '', visibility, avatarUrl: avatarUrl || null, positionSharingMode: positionSharingMode || 'all', createdAt, updatedAt: createdAt };
      state.squads.unshift(squad);
      state.squadMembers.push({ squadId: id, userId: ownerId, role: 'owner', createdAt });
      save();
      return squad;
    },
    updateSquad(id, patch) {
      const squad = state.squads.find((item) => item.id === id);
      if (!squad) return null;
      if (patch.name !== undefined) squad.name = patch.name;
      if (patch.description !== undefined) squad.description = patch.description;
      if (patch.visibility !== undefined) squad.visibility = patch.visibility;
      if (patch.avatarUrl !== undefined) squad.avatarUrl = patch.avatarUrl;
      if (patch.positionSharingMode !== undefined) squad.positionSharingMode = patch.positionSharingMode;
      squad.updatedAt = new Date().toISOString();
      save();
      return squad;
    },
    deleteSquad(id) {
      state.squads = state.squads.filter((squad) => squad.id !== id);
      state.squadMembers = state.squadMembers.filter((member) => member.squadId !== id);
      state.squadInvites = state.squadInvites.filter((invite) => invite.squadId !== id);
      state.squadPosts = state.squadPosts.filter((post) => post.squadId !== id);
      save();
    },
    squadMembers(squadId) {
      return state.squadMembers
        .filter((member) => member.squadId === squadId)
        .map((member) => { const memberUser = state.users.find((item) => item.id === member.userId); return { ...member, name: memberUser?.name || 'Rovva player', email: memberUser?.email || null }; });
    },
    addSquadMember(squadId, userId, role = 'member') {
      if (!state.squadMembers.some((member) => member.squadId === squadId && member.userId === userId)) {
        state.squadMembers.push({ squadId, userId, role, createdAt: new Date().toISOString() });
        save();
      }
      return this.squadMembership(squadId, userId);
    },
    updateSquadMemberRole(squadId, userId, role) {
      const member = state.squadMembers.find((item) => item.squadId === squadId && item.userId === userId);
      if (member) { member.role = role; save(); }
      return member || null;
    },
    removeSquadMember(squadId, userId) {
      state.squadMembers = state.squadMembers.filter((member) => !(member.squadId === squadId && member.userId === userId));
      save();
    },
    listSquadPosts(squadId, { after = 0, limit = 50 } = {}) {
      const all = state.squadPosts
        .map((post, index) => ({ ...post, seq: post.seq ?? index + 1 }))
        .filter((post) => post.squadId === squadId)
        .sort((a, b) => a.seq - b.seq);
      const page = after > 0 ? all.filter((post) => post.seq > after).slice(0, limit) : all.slice(-limit);
      return page.map((post) => ({ ...post, name: state.users.find((user) => user.id === post.userId)?.name || 'Rovva player' }));
    },
    createSquadPost({ id, squadId, userId, betId = null, body, translations = null, createdAt }) {
      const seq = state.squadPosts.reduce((max, post, index) => Math.max(max, post.seq ?? index + 1), 0) + 1;
      const post = { id, seq, squadId, userId, betId, body, translations, createdAt };
      state.squadPosts.push(post);
      save();
      return { ...post, name: state.users.find((user) => user.id === userId)?.name || 'Rovva player' };
    },
    // Match chat. `seq` is a per-store counter so clients can ask only for messages newer than the last one they saw.
    listMatchChat(eventId, { after = 0, limit = 30 } = {}) {
      const all = state.matchChatMessages.filter((message) => message.eventId === eventId);
      const page = after > 0 ? all.filter((message) => message.seq > after).slice(0, limit) : all.slice(-limit);
      return page.map((message) => ({ ...message, name: message.authorName || state.users.find((user) => user.id === message.userId)?.name || 'Rovva player', synthetic: Boolean(state.users.find((user) => user.id === message.userId)?.isSynthetic) }));
    },
    createMatchChatMessage({ id, eventId, userId, authorName = null, body, kind = 'user', betId = null, translations = null, createdAt }) {
      const seq = state.matchChatMessages.reduce((max, message) => Math.max(max, message.seq), 0) + 1;
      const message = { seq, id, eventId, userId, authorName, body, kind, betId, translations, createdAt };
      state.matchChatMessages.push(message);
      // Keep the development file small: each match keeps its newest 500 messages.
      const forEvent = state.matchChatMessages.filter((item) => item.eventId === eventId);
      if (forEvent.length > 500) state.matchChatMessages = state.matchChatMessages.filter((item) => item.eventId !== eventId || item.seq > forEvent[forEvent.length - 500].seq - 1);
      save();
      return { ...message, name: authorName || state.users.find((user) => user.id === userId)?.name || 'Rovva player', synthetic: Boolean(state.users.find((user) => user.id === userId)?.isSynthetic) };
    },
    matchChatActiveCount(eventId, sinceIso) {
      return new Set(state.matchChatMessages.filter((message) => message.eventId === eventId && message.createdAt >= sinceIso).map((message) => message.userId)).size;
    },
    // Public, anonymous feed of recent match-result bets for the odds-chart reel: no user identity, only outcome and stake.
    recentEventBets(eventId, sinceIso, limit = 40) {
      return state.bets
        .filter((bet) => bet.eventId === eventId && (bet.marketType || 'MATCH_RESULT') === 'MATCH_RESULT' && ['home', 'draw', 'away'].includes(bet.outcome) && String(bet.acceptedAt) > sinceIso)
        .sort((a, b) => String(a.acceptedAt).localeCompare(String(b.acceptedAt)))
        .slice(-limit)
        .map((bet) => ({ id: bet.id, outcome: bet.outcome, stakeMinor: Number(bet.stakeMinor), at: new Date(bet.acceptedAt).toISOString() }));
    },
    // Keeps simulated bettors funded; a normal ledger credit so wallets still reconcile (opening balance + ledger = balance).
    creditSyntheticWallet(userId, amountMinor, { id, createdAt = new Date().toISOString() } = {}) {
      const target = state.wallets.find((wallet) => wallet.userId === userId && state.users.find((user) => user.id === userId)?.isSynthetic);
      if (!target || !(amountMinor > 0)) return null;
      target.balanceMinor += amountMinor;
      state.ledger.unshift({ id: id || `credit-${userId}-${Date.now()}`, walletId: target.id, betId: null, type: 'adjustment_credit', amountMinor, balanceAfterMinor: target.balanceMinor, createdAt, description: 'Simulation top-up' });
      save();
      return target.balanceMinor;
    },
    // Simulated users for demos and load tests. Real wallets and bets treat them like any other user.
    ensureSyntheticUser({ id, name, persona = null }) {
      let user = state.users.find((item) => item.id === id);
      if (!user) {
        user = { id, name, createdAt: new Date().toISOString(), isSynthetic: true, persona };
        state.users.push(user);
        state.wallets.push({ id: `wallet-${id}`, userId: id, currency: 'ETB', balanceMinor: 100000, openingBalanceMinor: 100000 });
      }
      return user;
    },
    purgeSyntheticUsers() {
      // Simulated users are fake by definition, so everything they own (bets, ledger, settlements, chat) goes with them.
      const synthetic = new Set(state.users.filter((user) => user.isSynthetic).map((user) => user.id));
      const messages = state.matchChatMessages.filter((message) => synthetic.has(message.userId)).length;
      const betIds = new Set(state.bets.filter((bet) => synthetic.has(bet.userId)).map((bet) => bet.id));
      const walletIds = new Set(state.wallets.filter((wallet) => synthetic.has(wallet.userId)).map((wallet) => wallet.id));
      state.matchChatMessages = state.matchChatMessages.filter((message) => !synthetic.has(message.userId));
      state.squadPosts = state.squadPosts.filter((post) => !synthetic.has(post.userId));
      state.squadMembers = state.squadMembers.filter((member) => !synthetic.has(member.userId));
      state.bets = state.bets.filter((bet) => !betIds.has(bet.id));
      state.settlements = state.settlements.filter((settlement) => !betIds.has(settlement.betId));
      state.ledger = state.ledger.filter((entry) => !betIds.has(entry.betId) && !walletIds.has(entry.walletId));
      state.users = state.users.filter((user) => !synthetic.has(user.id));
      state.wallets = state.wallets.filter((wallet) => !synthetic.has(wallet.userId));
      save();
      return { users: synthetic.size, messages, bets: betIds.size };
    },
    squadPositions(squadId) {
      const squad = this.squad(squadId);
      const memberIds = new Set(state.squadMembers.filter((member) => member.squadId === squadId).map((member) => member.userId));
      const sharedBetIds = new Set(state.squadPosts.filter((post) => post.squadId === squadId && post.betId).map((post) => post.betId));
      return state.bets
        .filter((bet) => memberIds.has(bet.userId) && (squad?.positionSharingMode === 'all' || sharedBetIds.has(bet.id)))
        .map((bet) => ({ ...bet, user: state.users.find((user) => user.id === bet.userId)?.name || 'Rovva player' }))
        .sort((a, b) => new Date(b.acceptedAt || 0) - new Date(a.acceptedAt || 0));
    },
    createSquadInvite({ id, squadId, code, createdBy, createdAt }) {
      const invite = { id, squadId, code, createdBy, status: 'pending', createdAt, acceptedBy: null, acceptedAt: null };
      state.squadInvites.unshift(invite);
      save();
      return invite;
    },
    squadInviteByCode(code) { return state.squadInvites.find((invite) => invite.code === code) || null; },
    acceptSquadInvite(code, userId) {
      const invite = state.squadInvites.find((item) => item.code === code);
      if (!invite) throw Object.assign(new Error('Invite not found.'), { statusCode: 404 });
      if (invite.status !== 'pending') throw Object.assign(new Error('Invite is no longer valid.'), { statusCode: 409 });
      invite.status = 'accepted';
      invite.acceptedBy = userId;
      invite.acceptedAt = new Date().toISOString();
      this.addSquadMember(invite.squadId, userId, 'member');
      save();
      return invite.squadId;
    },
  };
}
