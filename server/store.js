import fs from 'node:fs';
import { matchSettlementReceipt, settlementConflict } from './settlementDelivery.js';
import path from 'node:path';
import { fromMinorUnits } from '../src/domain/money.js';
import { FINGERPRINT_VERSION, OPERATION_KEY_PATTERN, normalizeBetScope } from './betOperations.js';
import { paymentCaseAssignees, paymentStaffPermissions } from './security/paymentStaff.js';

function requireUserId(userId) {
  if (typeof userId !== 'string' || !userId.trim()) throw new TypeError('userId is required for user-owned store operations.');
  return userId;
}

const SUPPORT_TOPICS = new Set(['bet', 'wallet', 'account', 'technical', 'responsible_play', 'casino', 'other']);
function validateSupportRequest(input) {
  const topic = String(input.topic || 'other');
  const reason = String(input.reason || '').trim();
  const message = String(input.message || '').trim();
  if (!SUPPORT_TOPICS.has(topic)) throw Object.assign(new Error('Choose a valid support topic.'), { statusCode: 400, code: 'invalid_support_topic' });
  if (reason.length < 1 || reason.length > 80) throw Object.assign(new Error('A support reason is required.'), { statusCode: 400, code: 'invalid_support_reason' });
  if (message.length < 1 || message.length > 4000) throw Object.assign(new Error('Your support message must be between 1 and 4000 characters.'), { statusCode: 400, code: 'invalid_support_message' });
  return { topic, reason, message, betId: input.betId ? String(input.betId) : null, transactionId: input.transactionId ? String(input.transactionId) : null, sourcePage: input.sourcePage ? String(input.sourcePage).slice(0, 120) : null, locale: input.locale === 'am' ? 'am' : 'en' };
}

export function createDevelopmentStore({ filePath = process.env.ROVVA_DEV_STORE || 'server/data/rovva-dev.json', persist = true } = {}) {
  const resolvedPath = path.resolve(filePath);
  const initial = {
    users: [{ id: 'demo-user', name: 'Demo Player', createdAt: '2026-09-27T12:00:00.000Z' }],
    wallets: [{ id: 'demo-wallet', userId: 'demo-user', currency: 'ETB', balanceMinor: 100000, heldMinor: 0, openingBalanceMinor: 100000 }],
    quotes: [], bets: [], betOperations: [], ledger: [], settlements: [], settlementReceipts: [],
    squads: [{ id: 'demo-squad', ownerId: 'demo-user', name: 'Demo Squad', description: 'Seeded squad for the Skip Login demo path.', visibility: 'public', avatarUrl: null, positionSharingMode: 'all', createdAt: '2026-09-27T12:00:00.000Z', updatedAt: '2026-09-27T12:00:00.000Z' }],
    chapaPaymentIntents: [], reconciliationItems: [], webhookEvents: [], paymentVerifications: [], heldStakes: {},
    squadMembers: [{ squadId: 'demo-squad', userId: 'demo-user', role: 'owner', createdAt: '2026-09-27T12:00:00.000Z' }],
    squadInvites: [], squadPosts: [], squadPostReports: [], squadUserControls: [], squadModerationActions: [], matchChatMessages: [], auditEvents: [],
    marketPriceHistory: [], externalMarketLinks: [], sportsbookOddsSnapshots: [], supportRequests: [], supportRequestActions: [], supportRequestMessages: [], notifications: [],
  };
  let state = structuredClone(initial);
  if (persist && fs.existsSync(resolvedPath)) {
    try { state = { ...state, ...JSON.parse(fs.readFileSync(resolvedPath, 'utf8')) }; } catch { /* start with a clean demo store */ }
  }
  state.supportRequests ||= [];
  state.supportRequestActions ||= [];
  state.supportRequestMessages ||= [];
  state.notifications ||= [];
  state.squadPostReports ||= [];
  state.squadUserControls ||= [];
  state.squadModerationActions ||= [];
  const save = () => {
    if (!persist) return;
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    fs.writeFileSync(resolvedPath, JSON.stringify(state, null, 2));
  };
  const wallet = (userId) => {
    const found = state.wallets.find((item) => item.userId === requireUserId(userId)) || null;
    if (found && found.heldMinor == null) found.heldMinor = 0; // stores written before the held bucket existed
    return found;
  };
  const findOperation = (userId, operationKey, where) => {
    const row = state.betOperations.find((item) => item.userId === userId && item.environment === where.environment && item.executionSource === where.executionSource && item.operationKey === operationKey);
    if (row) return { ...row, bet: row.betId ? state.bets.find((bet) => bet.id === row.betId && bet.userId === userId) || null : null };
    const legacy = state.bets.find((bet) => bet.userId === userId && bet.idempotencyKey === operationKey);
    return legacy ? { operationKey, state: 'accepted', reasonCode: null, message: null, httpStatus: null, betId: legacy.id, requestFingerprint: legacy.requestFingerprint || null, fingerprintVersion: 0, createdAt: legacy.acceptedAt, resolvedAt: legacy.acceptedAt, bet: legacy } : null;
  };
  const recordDecision = ({ userId, scope, operationKey, state: decision, requestFingerprint, reasonCode, message, httpStatus, at }) => {
    userId = requireUserId(userId);
    if (!OPERATION_KEY_PATTERN.test(String(operationKey))) throw Object.assign(new Error('Invalid operation key.'), { statusCode: 400, code: 'invalid_operation_key' });
    if (!reasonCode) throw new TypeError('A declined operation needs a stable reason code.');
    const where = normalizeBetScope(scope);
    const existing = findOperation(userId, operationKey, where);
    if (existing) return { decision: existing, created: false };
    const decidedAt = at || new Date().toISOString();
    state.betOperations.push({ userId, environment: where.environment, executionSource: where.executionSource, operationKey, fingerprintVersion: FINGERPRINT_VERSION, requestFingerprint: requestFingerprint || null, state: decision, reasonCode, message: message || null, httpStatus: httpStatus || null, betId: null, createdAt: decidedAt, resolvedAt: decidedAt });
    save();
    return { decision: findOperation(userId, operationKey, where), created: true };
  };
  const OPEN_BET = new Set(['pending', 'accepted', 'live', 'under_review']);
  // The live wallet object (the replay corrects balances in place), with derived fields that behave like the PostgreSQL wallet
  // but never reach the persisted JSON.
  const walletView = (userId) => {
    const current = wallet(userId);
    if (!current || Object.getOwnPropertyDescriptor(current, 'availableMinor')) return current;
    const pending = (direction, test) => state.chapaPaymentIntents.filter((intent) => intent.userId === current.userId && intent.direction === direction && test(intent)).reduce((sum, intent) => sum + Number(intent.amountMinor), 0);
    Object.defineProperties(current, {
      availableMinor: { get: () => current.balanceMinor, enumerable: false, configurable: true },
      pendingInMinor: { get: () => pending('deposit', (intent) => intent.status === 'pending'), enumerable: false, configurable: true },
      pendingOutMinor: { get: () => pending('withdrawal', (intent) => intent.fundsReserved), enumerable: false, configurable: true },
      ledgerSeq: { get: () => state.ledger.filter((entry) => entry.walletId === current.id).length, enumerable: false, configurable: true },
      openReconciliationItems: { get: () => state.reconciliationItems.filter((item) => item.userId === current.userId && item.status === 'open').length, enumerable: false, configurable: true },
      withdrawalsBlocked: { get: () => state.reconciliationItems.some((item) => item.userId === current.userId && item.status === 'open'), enumerable: false, configurable: true },
    });
    return current;
  };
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
    user(userId) { userId = requireUserId(userId); return state.users.find((item) => item.id === userId) || null; },
    createSupportRequest(input) {
      const userId = requireUserId(input.userId);
      const data = validateSupportRequest(input);
      if (data.betId && !state.bets.some((bet) => bet.id === data.betId && bet.userId === userId)) throw Object.assign(new Error('The selected bet was not found for this account.'), { statusCode: 404, code: 'support_bet_not_found' });
      if (data.transactionId) {
        const walletId = state.wallets.find((wallet) => wallet.userId === userId)?.id;
        const owned = state.ledger.some((entry) => entry.id === data.transactionId && entry.walletId === walletId)
          || state.chapaPaymentIntents.some((intent) => intent.transactionId === data.transactionId && intent.userId === userId);
        if (!owned) throw Object.assign(new Error('The selected transaction was not found for this account.'), { statusCode: 404, code: 'support_transaction_not_found' });
      }
      if (data.topic === 'bet' && !data.betId) throw Object.assign(new Error('Select the bet this request concerns.'), { statusCode: 400, code: 'support_bet_required' });
      if (data.topic === 'wallet' && !data.transactionId) throw Object.assign(new Error('Select the transaction this request concerns.'), { statusCode: 400, code: 'support_transaction_required' });
      const request = { id: input.id, userId, ...data, status: 'submitted', assignedTo: null, caseVersion: 0, createdAt: input.createdAt || new Date().toISOString(), updatedAt: input.createdAt || new Date().toISOString() };
      state.supportRequests.unshift(request);
      save();
      return request;
    },
    supportRequests(userId) { userId = requireUserId(userId); return state.supportRequests.filter((item) => item.userId === userId).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))); },
    supportRequest(id, userId) { userId = requireUserId(userId); const request = state.supportRequests.find((item) => item.id === id && item.userId === userId) || null; return request ? { ...request, messages: state.supportRequestMessages.filter((message) => message.requestId === id).map(({ authorId: _authorId, ...message }) => message) } : null; },
    addSupportCustomerMessage({ requestId, userId, id, body, createdAt }) { userId = requireUserId(userId); const request = state.supportRequests.find((item) => item.id === requestId && item.userId === userId); if (!request) throw Object.assign(new Error('Support request not found.'), { statusCode: 404, code: 'support_request_not_found' }); const message = String(body || '').trim(); if (!message || message.length > 4000) throw Object.assign(new Error('Message must be between 1 and 4000 characters.'), { statusCode: 400, code: 'invalid_support_message' }); const row = { id, requestId, authorType: 'customer', authorId: userId, body: message, createdAt: createdAt || new Date().toISOString() }; state.supportRequestMessages.push(row); request.updatedAt = row.createdAt; if (request.status === 'needs_information') request.status = 'in_review'; save(); const { authorId: _authorId, ...publicMessage } = row; return publicMessage; },
    supportQueue(params, { actorId, role }) {
      if (!paymentStaffPermissions(role, actorId).view) throw Object.assign(new Error('Staff access required.'), { statusCode: 403, code: 'support_staff_forbidden' });
      const status = params.get('status') || 'submitted';
      const topic = params.get('topic') || '';
      const assignee = params.get('assignee') || '';
      const limit = Math.min(100, Math.max(1, Number(params.get('limit') || 50)));
      let items = state.supportRequests.filter((item) => (status === 'all' || item.status === status) && (!topic || item.topic === topic) && (assignee === 'unassigned' ? !item.assignedTo : !assignee || assignee === 'me' && item.assignedTo === actorId || item.assignedTo === assignee));
      return { schemaVersion: 1, items: items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0, limit), assignees: paymentCaseAssignees(), filters: { status, topic, assignee, limit } };
    },
    supportCase(id, { actorId, role }) {
      if (!paymentStaffPermissions(role, actorId).view) throw Object.assign(new Error('Staff access required.'), { statusCode: 403, code: 'support_staff_forbidden' });
      const request = state.supportRequests.find((item) => item.id === id);
      return request ? { request, actions: state.supportRequestActions.filter((action) => action.requestId === id).sort((a, b) => a.caseVersion - b.caseVersion), messages: state.supportRequestMessages.filter((message) => message.requestId === id) } : null;
    },
    applySupportCaseAction(input, role) {
      const permission = input.kind === 'assignment' ? 'assign' : 'comment';
      if (!paymentStaffPermissions(role, input.actorId)[permission]) throw Object.assign(new Error('Your staff role cannot perform this support action.'), { statusCode: 403, code: 'support_action_forbidden' });
      const request = state.supportRequests.find((item) => item.id === input.requestId);
      if (!request) throw Object.assign(new Error('Support request not found.'), { statusCode: 404, code: 'support_request_not_found' });
      const duplicate = state.supportRequestActions.find((action) => action.requestId === input.requestId && action.actorId === input.actorId && action.idempotencyKey === input.idempotencyKey);
      if (duplicate) return { duplicate: true, action: duplicate, request };
      if (!['note', 'assignment', 'status'].includes(input.kind)) throw Object.assign(new Error('Invalid support action.'), { statusCode: 400, code: 'invalid_support_case_action' });
      if (input.kind === 'assignment' && !paymentCaseAssignees().some((item) => item.id === input.assigneeId)) throw Object.assign(new Error('Choose an eligible staff assignee.'), { statusCode: 400, code: 'invalid_assignee' });
      if (input.kind === 'status' && !['submitted', 'in_review', 'needs_information', 'resolved'].includes(input.nextStatus)) throw Object.assign(new Error('Choose a valid support status.'), { statusCode: 400, code: 'invalid_support_status' });
      const action = { id: input.id, requestId: input.requestId, actorId: input.actorId, kind: input.kind, body: input.kind === 'note' ? String(input.body || '').trim() : null, assigneeId: input.kind === 'assignment' ? input.assigneeId : null, nextStatus: input.kind === 'status' ? input.nextStatus : null, caseVersion: Number(request.caseVersion || 0) + 1, createdAt: new Date().toISOString(), idempotencyKey: input.idempotencyKey };
      if (input.kind === 'note' && !action.body) throw Object.assign(new Error('A note is required.'), { statusCode: 400, code: 'invalid_support_note' });
      request.caseVersion = action.caseVersion; request.updatedAt = action.createdAt;
      if (action.kind === 'assignment') request.assignedTo = action.assigneeId;
      if (action.kind === 'status') request.status = action.nextStatus;
      state.supportRequestActions.push(action); save(); return { duplicate: false, action, request };
    },
    addSupportStaffReply({ requestId, id, actorId, body }, role) { if (!paymentStaffPermissions(role, actorId).comment) throw Object.assign(new Error('Your staff role cannot reply to support cases.'), { statusCode: 403, code: 'support_reply_forbidden' }); const request = state.supportRequests.find((item) => item.id === requestId); if (!request) throw Object.assign(new Error('Support request not found.'), { statusCode: 404, code: 'support_request_not_found' }); const message = String(body || '').trim(); if (!message || message.length > 4000) throw Object.assign(new Error('Reply must be between 1 and 4000 characters.'), { statusCode: 400, code: 'invalid_support_message' }); const row = { id, requestId, authorType: 'staff', authorId, body: message, createdAt: new Date().toISOString() }; state.supportRequestMessages.push(row); state.notifications.push({ id: `NOTIF-${id}`, userId: request.userId, kind: 'support_reply', title: 'Rovva support replied', body: 'There is a new reply on your support request.', requestId, readAt: null, createdAt: row.createdAt }); request.updatedAt = row.createdAt; if (request.status === 'submitted') request.status = 'in_review'; save(); return { message: row }; },
    notifications(userId) { userId = requireUserId(userId); return state.notifications.filter(item => item.userId === userId).sort((a,b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 50).map(({ userId: _userId, ...item }) => item); },
    markNotificationRead(id, userId) { userId = requireUserId(userId); const notification = state.notifications.find(item => item.id === id && item.userId === userId); if (!notification) return null; notification.readAt ||= new Date().toISOString(); save(); const { userId: _userId, ...publicNotification } = notification; return publicNotification; },
    upsertUser(user) {
      const current = state.users.find((item) => item.id === user.id);
      const next = { id: requireUserId(user.id), name: user.preserveName && current ? current.name : user.name || user.email || 'Rovva player', email: user.email || null, phone: user.phone || null, authProvider: user.authProvider || null, authSubject: user.authSubject || null, isSynthetic: Boolean(current?.isSynthetic || user.isSynthetic), createdAt: current?.createdAt || new Date().toISOString() };
      if (current) Object.assign(current, next); else state.users.push(next);
      if (!state.wallets.some((item) => item.userId === user.id)) state.wallets.push({ id: `wallet-${user.id}`, userId: user.id, currency: 'ETB', balanceMinor: 100000, heldMinor: 0, openingBalanceMinor: 100000 });
      save();
      return next;
    },
    updateUserName(userId, name) {
      const user = state.users.find((item) => item.id === requireUserId(userId));
      if (!user) return null;
      user.name = name;
      save();
      return { id: user.id, name: user.name };
    },
    wallet(userId) { userId = requireUserId(userId); return walletView(userId); },
    ensureWallet(userId) { userId = requireUserId(userId); if (!wallet(userId)) { state.wallets.push({ id: `wallet-${userId}`, userId, currency: 'ETB', balanceMinor: 100000, heldMinor: 0, openingBalanceMinor: 100000 }); save(); } },
    addQuote(quote) { state.quotes.push(quote); save(); return quote; },
    quote(id) { return state.quotes.find((quote) => quote.id === id); },
    bets(userId) { userId = requireUserId(userId); return state.bets.filter((bet) => bet.userId === userId); },
    bet(id, userId) { userId = requireUserId(userId); return state.bets.find((bet) => bet.id === id && bet.userId === userId); },
    addBet(bet) { state.bets.unshift(bet); save(); return bet; },
    updateBet(id, next) { const index = state.bets.findIndex((bet) => bet.id === id); if (index < 0) throw new Error('Bet not found.'); state.bets[index] = next; save(); return next; },
    addLedgerEntry(entry) { state.ledger.unshift(entry); save(); return entry; },
    ledger(userId) { userId = requireUserId(userId); const walletId = state.wallets.find((item) => item.userId === userId)?.id; return state.ledger.filter((entry) => entry.walletId === walletId); },
    createChapaIntent(intent) {
      const existing = state.chapaPaymentIntents.find((item) => item.userId === intent.userId && item.idempotencyKey === intent.idempotencyKey);
      if (existing) {
        if (existing.direction !== intent.direction || existing.amountMinor !== intent.amountMinor) throw Object.assign(new Error('Idempotency key was already used for a different payment request.'), { statusCode: 409 });
        return { created: false, intent: existing };
      }
      if (state.chapaPaymentIntents.some((item) => item.txRef === intent.txRef)) throw Object.assign(new Error('Duplicate payment reference.'), { statusCode: 409 });
      const saved = { ...intent, status: 'initializing', checkoutUrl: null, providerReference: null, fundsReserved: false };
      state.chapaPaymentIntents.unshift(saved);
      save();
      return { created: true, intent: saved };
    },
    updateChapaIntent({ id, status, checkoutUrl, providerReference, providerResponse = {} }) {
      const intent = state.chapaPaymentIntents.find((item) => item.id === id);
      if (!intent) return null;
      // A callback can beat the initialize HTTP response. Never let that slower response undo final state.
      if (intent.status !== 'success' || status === 'success') intent.status = status;
      if (checkoutUrl) intent.checkoutUrl = checkoutUrl;
      if (providerReference) intent.providerReference = providerReference;
      intent.providerResponse = providerResponse;
      intent.updatedAt = new Date().toISOString();
      save();
      return intent;
    },
    chapaIntentByRef(txRef, userId) {
      userId = requireUserId(userId);
      return state.chapaPaymentIntents.find((item) => item.txRef === txRef && item.userId === userId) || null;
    },
    chapaIntentForProvider(txRef) { return state.chapaPaymentIntents.find((item) => item.txRef === txRef) || null; },
    completeChapaIntent({ txRef, userId, status, providerReference, ledgerId, description, createdAt }) {
      userId = requireUserId(userId);
      const intent = this.chapaIntentByRef(txRef, userId);
      if (!intent) throw Object.assign(new Error('Payment reference not found.'), { statusCode: 404 });
      const currentWallet = wallet(intent.userId);
      if (!currentWallet) throw new Error('Wallet not found.');
      if (intent.status === 'success') return { duplicate: true, status: 'success', balance: fromMinorUnits(currentWallet.balanceMinor) };
      if (!['success', 'failed', 'pending'].includes(status)) throw new Error('Invalid payment status.');
      if (intent.status === 'failed' && status === 'pending') return { duplicate: true, status: 'failed', balance: fromMinorUnits(currentWallet.balanceMinor) };
      if (intent.status === 'failed' && status === 'success') {
        // A provider now saying "success" for something we closed as failed is a discrepancy for a human, never an automatic credit.
        this.flagPaymentForReconciliation({ txRef, kind: 'manual_review', detail: { providerStatus: status, internalState: 'failed' } });
        return { duplicate: true, status: 'failed', balance: fromMinorUnits(currentWallet.balanceMinor), reconciliationRequired: true };
      }
      if (status !== 'success') {
        if (intent.direction === 'withdrawal' && status === 'failed' && intent.fundsReserved) {
          const balanceAfterMinor = currentWallet.balanceMinor + Number(intent.amountMinor);
          currentWallet.balanceMinor = balanceAfterMinor;
          currentWallet.heldMinor -= Number(intent.amountMinor);
          state.ledger.unshift({ id: ledgerId, walletId: currentWallet.id, betId: null, type: 'withdrawal_refund', amountMinor: Number(intent.amountMinor), balanceAfterMinor, createdAt, description: `${description} refund` });
          intent.fundsReserved = false;
        }
        intent.status = status;
        intent.providerReference = providerReference || intent.providerReference;
        intent.updatedAt = new Date().toISOString();
        save();
        return { duplicate: false, status };
      }
      const amountMinor = Number(intent.amountMinor);
      const isDeposit = intent.direction === 'deposit';
      if (!isDeposit && intent.fundsReserved) {
        currentWallet.heldMinor -= amountMinor;
        intent.fundsReserved = false;
        intent.status = 'success';
        intent.providerReference = providerReference || intent.providerReference;
        intent.updatedAt = new Date().toISOString();
        save();
        return { duplicate: false, status: 'success', balance: fromMinorUnits(currentWallet.balanceMinor) };
      }
      if (!isDeposit && currentWallet.balanceMinor < amountMinor) throw Object.assign(new Error('Insufficient wallet balance for this test withdrawal.'), { statusCode: 409 });
      const amountDelta = isDeposit ? amountMinor : -amountMinor;
      const balanceAfterMinor = currentWallet.balanceMinor + amountDelta;
      const ledgerEntry = { id: ledgerId, walletId: currentWallet.id, betId: null, type: intent.direction, amountMinor: amountDelta, balanceAfterMinor, createdAt, description };
      currentWallet.balanceMinor = balanceAfterMinor;
      state.ledger.unshift(ledgerEntry);
      intent.status = 'success';
      intent.providerReference = providerReference || intent.providerReference;
      intent.updatedAt = new Date().toISOString();
      save();
      return { duplicate: false, status: 'success', balance: fromMinorUnits(balanceAfterMinor) };
    },
    reserveChapaWithdrawal({ txRef, userId, ledgerId, description, createdAt }) {
      userId = requireUserId(userId);
      const intent = this.chapaIntentByRef(txRef, userId);
      if (!intent || intent.direction !== 'withdrawal') throw Object.assign(new Error('Test withdrawal not found.'), { statusCode: 404 });
      if (intent.fundsReserved) return { duplicate: true, balance: fromMinorUnits(wallet(intent.userId).balanceMinor) };
      const currentWallet = wallet(intent.userId);
      const amountMinor = Number(intent.amountMinor);
      if (state.reconciliationItems.some((item) => item.userId === intent.userId && item.status === 'open')) throw Object.assign(new Error('Withdrawals are paused while a payment on your account is under review. Deposits and bets are not affected.'), { statusCode: 409 });
      if (!currentWallet || currentWallet.balanceMinor < amountMinor) throw Object.assign(new Error('Insufficient wallet balance for this test withdrawal.'), { statusCode: 409 });
      const balanceAfterMinor = currentWallet.balanceMinor - amountMinor;
      currentWallet.balanceMinor = balanceAfterMinor;
      currentWallet.heldMinor += amountMinor;
      state.ledger.unshift({ id: ledgerId, walletId: currentWallet.id, betId: null, type: 'withdrawal_pending', amountMinor: -amountMinor, balanceAfterMinor, createdAt, description });
      intent.fundsReserved = true;
      intent.status = 'pending';
      intent.updatedAt = new Date().toISOString();
      save();
      return { duplicate: false, balance: fromMinorUnits(balanceAfterMinor) };
    },
    addSettlement(settlement) { state.settlements.unshift(settlement); save(); return settlement; },
    addAuditEvent(event) { state.auditEvents.unshift(event); save(); return event; },
    // Decisions for one operation identity. This store runs one request at a time, so no extra locking is needed.
    betOperation(userId, operationKey, scope) { return findOperation(requireUserId(userId), operationKey, normalizeBetScope(scope)); },
    recordBetOperationRejection({ userId, scope, operationKey, requestFingerprint, reasonCode, message, httpStatus, at }) {
      return recordDecision({ userId, scope, operationKey, state: 'rejected', requestFingerprint, reasonCode, message, httpStatus, at });
    },
    cancelBetOperation({ userId, scope, operationKey, reasonCode, message, at }) {
      return recordDecision({ userId, scope, operationKey, state: 'cancelled', requestFingerprint: null, reasonCode, message, httpStatus: 409, at });
    },
    acceptBetTransaction({ bet, ledgerEntry, auditEvent, scope }) {
      const currentWallet = wallet(bet.userId);
      const operationScope = normalizeBetScope(scope);
      const prior = findOperation(bet.userId, bet.idempotencyKey, operationScope);
      if (prior && prior.state !== 'accepted') return { duplicate: false, declined: prior };
      const duplicate = state.bets.find((item) => item.userId === bet.userId && item.idempotencyKey === bet.idempotencyKey);
      if (duplicate) {
        if (duplicate.requestFingerprint && duplicate.requestFingerprint !== bet.requestFingerprint) throw Object.assign(new Error('This idempotency key was already used for a different bet.'), { statusCode: 409, code: 'idempotency_conflict' });
        return { duplicate: true, bet: duplicate, ledgerEntry: state.ledger.find((entry) => entry.betId === duplicate.id) || null, balanceMinor: currentWallet?.balanceMinor };
      }
      if (!currentWallet || currentWallet.balanceMinor < bet.stakeMinor) throw new Error('Insufficient demo balance.');
      const balanceAfterMinor = currentWallet.balanceMinor - bet.stakeMinor;
      const nextLedgerEntry = { ...ledgerEntry, balanceAfterMinor };
      nextLedgerEntry.walletId = currentWallet.id;
      currentWallet.balanceMinor = balanceAfterMinor;
      currentWallet.heldMinor += bet.stakeMinor;
      state.heldStakes[bet.id] = bet.stakeMinor;
      state.bets.unshift(bet);
      state.ledger.unshift(nextLedgerEntry);
      state.auditEvents.unshift(auditEvent);
      if (OPERATION_KEY_PATTERN.test(bet.idempotencyKey)) state.betOperations.push({ userId: bet.userId, environment: operationScope.environment, executionSource: operationScope.executionSource, operationKey: bet.idempotencyKey, fingerprintVersion: FINGERPRINT_VERSION, requestFingerprint: bet.requestFingerprint || null, state: 'accepted', reasonCode: null, message: null, httpStatus: null, betId: bet.id, createdAt: bet.acceptedAt, resolvedAt: bet.acceptedAt });
      save();
      return { duplicate: false, bet, ledgerEntry: nextLedgerEntry, balanceMinor: currentWallet.balanceMinor };
    },
    settlementReceipt(userId, betId, delivery) {
      requireUserId(userId);
      const row = state.settlementReceipts.find(item => item.userId === userId && item.betId === betId && item.environment === delivery.environment && item.source === delivery.source && item.sourceResultId === delivery.sourceResultId);
      return matchSettlementReceipt(row, delivery);
    },
    settleBetTransaction({ bet, settlement, ledgerEntry, auditEvent, delivery }) {
      const currentWallet = wallet(bet.userId);
      const current = state.bets.find((item) => item.id === bet.id && item.userId === bet.userId);
      if (!current) throw new Error('Bet not found.');
      const previous = state.settlementReceipts.find(item => item.betId === bet.id);
      if (delivery && previous) {
        if (previous.environment !== delivery.environment || previous.source !== delivery.source || previous.sourceResultId !== delivery.sourceResultId) throw settlementConflict();
        return matchSettlementReceipt(previous, delivery);
      }
      if (state.settlements.some((item) => item.betId === bet.id && item.result !== 'corrected')) throw settlementConflict();
      const balanceAfterMinor = currentWallet.balanceMinor + settlement.creditMinor;
      if (balanceAfterMinor < 0) throw new Error('Settlement would make the wallet negative.');
      if (settlement.result !== 'corrected' && state.heldStakes[bet.id] != null) { currentWallet.heldMinor -= state.heldStakes[bet.id]; delete state.heldStakes[bet.id]; }
      const nextLedgerEntry = ledgerEntry ? { ...ledgerEntry, walletId: currentWallet.id, balanceAfterMinor } : null;
      currentWallet.balanceMinor = balanceAfterMinor;
      state.bets = state.bets.map((item) => item.id === bet.id ? bet : item);
      state.settlements.unshift(settlement);
      if (nextLedgerEntry) state.ledger.unshift(nextLedgerEntry);
      state.auditEvents.unshift(auditEvent);
      const receipt = { bet, settlement, ledgerEntry: nextLedgerEntry, balanceMinor: currentWallet.balanceMinor };
      if (delivery) {
        receipt.delivery = { sourceResultId: delivery.sourceResultId, resultVersion: delivery.version, source: delivery.source, environment: delivery.environment };
        state.settlementReceipts.push({ ...delivery, userId: bet.userId, betId: bet.id, receipt: structuredClone(receipt) });
      }
      save();
      return { ...receipt, duplicate: false };
    },
    serializeWallet(userId) {
      userId = requireUserId(userId);
      const current = walletView(userId);
      return { ...current, availableMinor: current.availableMinor, pendingInMinor: current.pendingInMinor, pendingOutMinor: current.pendingOutMinor, ledgerSeq: current.ledgerSeq, openReconciliationItems: current.openReconciliationItems, withdrawalsBlocked: current.withdrawalsBlocked, balance: fromMinorUnits(current.availableMinor), available: fromMinorUnits(current.availableMinor), held: fromMinorUnits(current.heldMinor), pendingIn: fromMinorUnits(current.pendingInMinor), pendingOut: fromMinorUnits(current.pendingOutMinor) };
    },
    // The JSON store keeps one balance plus a held bucket; it has no double-entry ledger. These mirror the PostgreSQL ledger API so callers do not care which store is behind them.
    flagPaymentForReconciliation({ txRef, kind = 'reversal', detail = {} }) {
      const intent = state.chapaPaymentIntents.find((item) => item.txRef === txRef);
      const id = intent ? `rec-${intent.id}-${kind}` : `rec-ref-${txRef}-${kind}`;
      if (!state.reconciliationItems.some((item) => item.id === id)) {
        state.reconciliationItems.push({ id, userId: intent?.userId || null, transactionId: intent?.id || null, provider: 'chapa', providerRef: txRef, kind: intent ? kind : 'unknown_reference', status: 'open', detail, openedAt: new Date().toISOString() });
        save();
      }
      return { flagged: Boolean(intent), unknownReference: !intent, id };
    },
    paymentInvestigation() { throw Object.assign(new Error('Payment investigation requires PostgreSQL evidence storage.'), { statusCode: 503 }); },
    reconciliationQueue() { throw Object.assign(new Error('Reconciliation queue requires PostgreSQL evidence storage.'), { statusCode: 503 }); },
    applyReconciliationCaseAction() { throw Object.assign(new Error('Case history requires PostgreSQL evidence storage.'), { statusCode: 503 }); },
    recordPaymentVerification({ txRef, userId, evidence }) {
      const intent = this.chapaIntentByRef(txRef, userId);
      if (!intent) throw Object.assign(new Error('Payment reference not found.'), { statusCode: 404 });
      state.paymentVerifications ||= [];
      let row = state.paymentVerifications.find(item => item.intentId === intent.id && item.digest === evidence.digest);
      if (!row) { row = { id: String(state.paymentVerifications.length + 1), intentId: intent.id, digest: evidence.digest, snapshot: structuredClone(evidence.snapshot), observedAt: new Date().toISOString() }; state.paymentVerifications.push(row); save(); }
      return { id: row.id, digest: row.digest };
    },
    recordWebhookEvent({ provider = 'chapa', eventHash, signatureValid = false }) {
      const key = `${provider}:${eventHash}`;
      const seen = state.webhookEvents.find((item) => item.key === key);
      if (seen) return { first: false, id: seen.id, processed: seen.processed };
      const record = { key, id: state.webhookEvents.length + 1, provider, eventHash, signatureValid: Boolean(signatureValid), processed: false, transactionId: null, result: null };
      state.webhookEvents.push(record);
      save();
      return { first: true, id: record.id, processed: false };
    },
    finishWebhookEvent(id, { result = null, transactionId = null } = {}) { const record = state.webhookEvents.find((item) => item.id === id); if (record) { record.processed = true; record.result = result; record.transactionId = transactionId; save(); } },
    reconciliationItems({ status = 'open', limit = 100 } = {}) { return state.reconciliationItems.filter((item) => item.status === status).slice(0, limit); },
    resolveReconciliationItem({ id, resolution, resolvedBy, note }) {
      if (!['resolved', 'dismissed'].includes(resolution)) throw Object.assign(new Error('Resolution must be "resolved" or "dismissed".'), { statusCode: 400 });
      if (!resolvedBy) throw Object.assign(new Error('An operator id is required.'), { statusCode: 400 });
      if (!String(note || '').trim()) throw Object.assign(new Error('A note explaining the decision is required.'), { statusCode: 400 });
      const item = state.reconciliationItems.find((candidate) => candidate.id === id);
      if (!item) throw Object.assign(new Error('Reconciliation item not found.'), { statusCode: 404 });
      if (item.status !== 'open') return { id, alreadyClosed: true, status: item.status };
      Object.assign(item, { status: resolution, resolvedAt: new Date().toISOString(), resolvedBy, detail: { ...item.detail, resolutionNote: String(note).trim().slice(0, 500) } });
      save();
      return { id, alreadyClosed: false, status: resolution };
    },
    rebuildWallet(userId) {
      userId = requireUserId(userId);
      const current = wallet(userId);
      if (!current) return null;
      const entries = state.ledger.filter((entry) => entry.walletId === current.id);
      const open = state.bets.filter((bet) => bet.userId === userId && OPEN_BET.has(bet.status)).reduce((sum, bet) => sum + bet.stakeMinor, 0);
      const reserved = state.chapaPaymentIntents.filter((intent) => intent.userId === userId && intent.direction === 'withdrawal' && intent.fundsReserved).reduce((sum, intent) => sum + Number(intent.amountMinor), 0);
      return { cached: { availableMinor: current.balanceMinor, heldMinor: current.heldMinor }, ledger: { availableMinor: current.openingBalanceMinor + entries.reduce((sum, entry) => sum + entry.amountMinor, 0), heldMinor: open + reserved } };
    },
    verifyLedger() {
      const walletMismatches = state.wallets.filter((item) => { const rebuilt = this.rebuildWallet(item.userId); return rebuilt && (rebuilt.cached.availableMinor !== rebuilt.ledger.availableMinor || rebuilt.cached.heldMinor !== rebuilt.ledger.heldMinor); }).map((item) => ({ id: item.id }));
      return { ok: walletMismatches.length === 0, walletMismatches, unbalancedTransactions: [], accountMismatches: [], chainBreaks: [], stateDrift: [] };
    },
    ledgerSelfCheck() { return this.verifyLedger(); },
    listSquads(userId) {
      userId = requireUserId(userId);
      return state.squads
        .filter((squad) => squad.visibility === 'public' || state.squadMembers.some((member) => member.squadId === squad.id && member.userId === userId))
        .map((squad) => ({ ...squad, memberCount: state.squadMembers.filter((member) => member.squadId === squad.id).length, viewerRole: state.squadMembers.find((member) => member.squadId === squad.id && member.userId === userId)?.role || null }));
    },
    squad(id) { return state.squads.find((squad) => squad.id === id) || null; },
    squadMembership(squadId, userId) { userId = requireUserId(userId); return state.squadMembers.find((member) => member.squadId === squadId && member.userId === userId) || null; },
    createSquad({ id, ownerId, name, description, visibility, avatarUrl, positionSharingMode, createdAt }) {
      ownerId = requireUserId(ownerId);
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
      const reportIds = new Set(state.squadPostReports.filter((row) => row.squadId === id).map((row) => row.id));
      state.squadModerationActions = state.squadModerationActions.filter((row) => !reportIds.has(row.reportId));
      state.squadPostReports = state.squadPostReports.filter((row) => row.squadId !== id);
      state.squadUserControls = state.squadUserControls.filter((row) => row.squadId !== id);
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
      userId = requireUserId(userId);
      if (!state.squadMembers.some((member) => member.squadId === squadId && member.userId === userId)) {
        state.squadMembers.push({ squadId, userId, role, createdAt: new Date().toISOString() });
        save();
      }
      return this.squadMembership(squadId, userId);
    },
    updateSquadMemberRole(squadId, userId, role) {
      userId = requireUserId(userId);
      const member = state.squadMembers.find((item) => item.squadId === squadId && item.userId === userId);
      if (member) { member.role = role; save(); }
      return member || null;
    },
    removeSquadMember(squadId, userId) {
      userId = requireUserId(userId);
      state.squadMembers = state.squadMembers.filter((member) => !(member.squadId === squadId && member.userId === userId));
      save();
    },
    // Squad chat is cursor based, like match chat: `after` returns only newer posts, otherwise the latest `limit`.
    listSquadPosts(squadId, { after = 0, limit = 50 } = {}) {
      const all = state.squadPosts
        .map((post, index) => ({ ...post, seq: post.seq ?? index + 1 }))
        .filter((post) => post.squadId === squadId)
        .sort((a, b) => a.seq - b.seq);
      const page = after > 0 ? all.filter((post) => post.seq > after).slice(0, limit) : all.slice(-limit);
      return page.map((post) => ({ ...post, name: state.users.find((user) => user.id === post.userId)?.name || 'Rovva player' }));
    },
    squadPost(squadId, postId) { return state.squadPosts.find((post) => post.squadId === squadId && post.id === postId) || null; },
    recentSquadPostCount(squadId, userId, since) { return state.squadPosts.filter((post) => post.squadId === squadId && post.userId === userId && post.createdAt >= since).length; },
    squadControls(squadId, actorId) { return state.squadUserControls.filter((row) => row.squadId === squadId && row.actorUserId === actorId); },
    setSquadControl(squadId, actorId, targetId, kind, enabled) {
      state.squadUserControls = state.squadUserControls.filter((row) => !(row.squadId === squadId && row.actorUserId === actorId && row.targetUserId === targetId && row.kind === kind));
      if (enabled) state.squadUserControls.push({ squadId, actorUserId: actorId, targetUserId: targetId, kind, createdAt: new Date().toISOString() });
      save();
      return { enabled };
    },
    reportSquadPost({ id, squadId, postId, reporterId, reason, createdAt }) {
      const existing = state.squadPostReports.find((row) => row.postId === postId && row.reporterId === reporterId);
      if (existing) return existing;
      const row = { id, squadId, postId, reporterId, reason, status: 'open', createdAt, reviewedAt: null, reviewedBy: null };
      state.squadPostReports.push(row); save(); return row;
    },
    squadReports(status = 'open') { return state.squadPostReports.filter((row) => row.status === status).map((row) => ({ ...row, post: this.squadPost(row.squadId, row.postId) })); },
    reviewSquadReport(id, actorId, decision, at) {
      const row = state.squadPostReports.find((item) => item.id === id);
      if (!row) return null;
      if (row.status !== 'open') return row;
      row.status = decision === 'dismiss' ? 'dismissed' : 'reviewed'; row.reviewedBy = actorId; row.reviewedAt = at;
      if (decision === 'hide') { const post = this.squadPost(row.squadId, row.postId); if (post) post.hiddenAt = at; }
      state.squadModerationActions.push({ reportId: id, actorId, decision, createdAt: at }); save(); return row;
    },
    createSquadPost({ id, squadId, userId, betId = null, body, translations = null, createdAt }) {
      userId = requireUserId(userId);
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
      userId = requireUserId(userId);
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
      userId = requireUserId(userId);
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
    createSquadInvite({ id, squadId, code, createdBy, createdAt, expiresAt }) {
      const invite = { id, squadId, code, createdBy, status: 'pending', createdAt, expiresAt: expiresAt || new Date(new Date(createdAt).getTime() + 7 * 86400000).toISOString(), revokedAt: null, acceptedBy: null, acceptedAt: null };
      state.squadInvites.unshift(invite);
      save();
      return invite;
    },
    listSquadInvites(squadId) { return state.squadInvites.filter((invite) => invite.squadId === squadId).map((invite) => ({ ...invite })); },
    squadInviteByCode(code) { return state.squadInvites.find((invite) => invite.code === code) || null; },
    revokeSquadInvite(squadId, inviteId) {
      const invite = state.squadInvites.find((item) => item.id === inviteId && item.squadId === squadId);
      if (!invite) return null;
      if (invite.status === 'pending') { invite.status = 'revoked'; invite.revokedAt = new Date().toISOString(); save(); }
      return invite;
    },
    acceptSquadInvite(code, userId) {
      userId = requireUserId(userId);
      const invite = state.squadInvites.find((item) => item.code === code);
      if (!invite) throw Object.assign(new Error('Invite not found.'), { statusCode: 404 });
      if (invite.status === 'accepted' && invite.acceptedBy === userId && this.squadMembership(invite.squadId, userId)) return invite.squadId;
      if (invite.status !== 'pending') throw Object.assign(new Error('Invite is no longer valid.'), { statusCode: 409 });
      if (invite.expiresAt && new Date(invite.expiresAt).getTime() <= Date.now()) { invite.status = 'revoked'; invite.revokedAt = new Date().toISOString(); save(); throw Object.assign(new Error('Invite has expired.'), { statusCode: 409 }); }
      invite.status = 'accepted';
      invite.acceptedBy = userId;
      invite.acceptedAt = new Date().toISOString();
      this.addSquadMember(invite.squadId, userId, 'member');
      save();
      return invite.squadId;
    },
  };
}
