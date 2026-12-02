import http from 'node:http';
import { paymentVerificationEvidence } from './paymentVerification.js';
import { paymentStaffRole, paymentStaffPermissions, paymentCaseAssignees } from './security/paymentStaff.js';
import { normalizeSettlementDelivery, settlementConflict } from './settlementDelivery.js';
import pg from 'pg';
import { createPaymentSimulator } from './paymentSimulator.js';
import { CANCELLED_CODE, CONFLICT_CODE, DEFAULT_BET_SCOPE, REJECTION_CODES, assertOperationKey, publicOperation } from './betOperations.js';
import zlib from 'node:zlib';
import fs from 'node:fs';
import { createTeamAssets } from './teamAssets.js';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';
import { createDevelopmentStore } from './store.js';
import { createPostgresStore } from './postgresStore.js';
import { placeBet } from '../src/application/placeBet.js';
import { settleBetApplication } from '../src/application/settleBet.js';
import { cashOutOfferIsCurrent, createCashOutOffer } from '../src/application/cashOut.js';
import { createLedgerEntry } from '../src/domain/ledger.js';
import { transitionBet } from '../src/domain/betStateMachine.js';
import { fromMinorUnits } from '../src/domain/money.js';
import { createSupabaseAuthenticator, requireAuthenticatedUser } from './auth.js';
import { createMarketDataProviders, marketDataProviderInfo } from '../src/providers/marketDataProviders.js';
import { createTheOddsApiProvider } from '../src/providers/theOddsApiProvider.js';
import { createSportsDataIoProvider } from '../src/providers/sportsDataIoProvider.js';
import { createSimulatedSportsbookProvider } from '../src/providers/simulatedSportsbookProvider.js';
import { createHistoricalReplay } from './historicalReplay.js';
import { toDetailEvent, toListEvent } from './eventViews.js';
import { createMatchChat } from './matchChat.js';
import { startSimulation } from './sim/start.js';
import { SIM_INTERNAL } from './sim/trust.js';
import { resolveRequestPrincipal, optionalRequestPrincipal } from './security/requestPrincipal.js';
import { classifyRoute } from './security/routePolicy.js';
import { languageFrom, localize, trustedTranslations } from './localize.js';
import { chapaTestModeEnabled, initializeChapaDeposit, verifyChapaDeposit, initiateChapaTestTransfer, verifyChapaTransfer, listChapaBanks } from './chapa.js';

export const REAL_MONEY_ENABLED = false;

const CORS_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key, Authorization, X-Rovva-Dev-User', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'Access-Control-Expose-Headers': 'ETag' };
const COMPRESS_MIN_BYTES = 1024;

// Customers pay for every byte, so JSON is compressed whenever the client advertises support.
// Responses to clients that send no Accept-Encoding (tests, scripts) stay plain.
function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  const accepted = String(res.acceptEncoding || '');
  const encoding = body.length < COMPRESS_MIN_BYTES ? null : /\bbr\b/.test(accepted) ? 'br' : /\bgzip\b/.test(accepted) ? 'gzip' : null;
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS, Vary: 'Accept-Encoding', ...(res.privateEvidence ? { 'Cache-Control': 'no-store', Pragma: 'no-cache' } : {}) };
  // Unchanged GET data revalidates to an empty 304 instead of re-sending the whole body.
  if (status === 200 && res.cacheable) {
    const etag = `"${createHash('sha1').update(body).digest('base64url')}"`;
    headers.ETag = etag;
    headers['Cache-Control'] = 'no-cache';
    if (res.ifNoneMatch === etag) { res.writeHead(304, headers); res.end(); return; }
  }
  if (!encoding) { res.writeHead(status, headers); res.end(body); return; }
  const compressed = encoding === 'br'
    ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } })
    : zlib.gzipSync(body, { level: 6 });
  res.writeHead(status, { ...headers, 'Content-Encoding': encoding, 'Content-Length': compressed.length });
  res.end(compressed);
}

function csv(res, rows) {
  const columns = ['timestamp', 'provider', 'marketId', 'outcome', 'price', 'resolutionSeconds', 'volume', 'open', 'high', 'low', 'close'];
  const quote = (value) => `"${String(value ?? '').replaceAll('"', '""')}"`;
  const body = [columns.join(','), ...rows.map((row) => columns.map((column) => quote(row[column])).join(','))].join('\n');
  res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="rovva-market-history.csv"', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS' });
  res.end(body);
}

async function readRawBody(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    length += bytes.length;
    if (length > 1_000_000) throw new Error('Request body is too large.');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function parseJsonBody(rawBody) {
  if (!rawBody.length) return {};
  try { return JSON.parse(rawBody.toString('utf8')); } catch { throw new Error('Request body must be valid JSON.'); }
}

async function readBody(req) {
  return parseJsonBody(await readRawBody(req));
}

function publicBet(bet) {
  const { requestFingerprint, ...publicFields } = bet;
  return { ...publicFields, stake: fromMinorUnits(bet.stakeMinor), potentialReturn: fromMinorUnits(bet.potentialReturnMinor), returnedAmount: bet.returnedAmountMinor == null ? undefined : fromMinorUnits(bet.returnedAmountMinor) };
}

function canonicalBetRequest(body) {
  return {
    eventId: String(body.eventId || ''),
    outcome: String(body.outcome || ''),
    quoteId: String(body.quoteId || ''),
    marketId: body.marketId == null ? null : String(body.marketId),
    selectionId: body.selectionId == null ? null : String(body.selectionId),
    stakeMinor: Math.round(Number(body.stake) * 100),
    displayedSelection: body.displayedSelection == null ? null : String(body.displayedSelection),
    displayedOdds: body.displayedOdds == null ? null : Number(body.displayedOdds),
  };
}

function betRequestFingerprint(request) {
  return createHash('sha256').update(JSON.stringify(request)).digest('hex');
}

function duplicateMatchesRequest(bet, request, fingerprint) {
  if (bet.requestFingerprint) return bet.requestFingerprint === fingerprint;
  // Pre-migration demo receipts have no fingerprint. Permit only a provable
  // match on the durable core fields; future receipts use the full payload.
  return bet.eventId === request.eventId && bet.outcome === request.outcome &&
    bet.quoteId === request.quoteId && bet.stakeMinor === request.stakeMinor &&
    (request.marketId == null || bet.marketId === request.marketId) &&
    (request.selectionId == null || bet.selectionId === request.selectionId) &&
    (request.displayedOdds == null || Number(bet.odds) === request.displayedOdds) &&
    (request.displayedSelection == null || bet.selectionLabel === request.displayedSelection);
}

function forbidden(message) { return Object.assign(new Error(message), { statusCode: 403 }); }
function notFound(message) { return Object.assign(new Error(message), { statusCode: 404 }); }

// Only deliberate business refusals carry a reasonCode and are persisted as terminal decisions.
// Timeouts, database failures and unrecognised provider errors stay unrecorded so a retry can still succeed.
function betRejection(message, statusCode, reasonCode) { return Object.assign(new Error(message), { statusCode, reasonCode }); }
function tagBetRefusal(error) {
  if (!(error instanceof Error) || error.reasonCode) return error;
  const message = String(error.message || '');
  if (/^Insufficient demo balance/i.test(message)) error.reasonCode = REJECTION_CODES.insufficientFunds;
  else if (/^Stake is (below|above) the/i.test(message)) error.reasonCode = REJECTION_CODES.stakeOutOfRange;
  return error;
}
function tagProviderQuoteRefusal(error) {
  if (!(error instanceof Error) || error.reasonCode) return error;
  const message = String(error.message || '');
  if (/odds changed|price changed/i.test(message)) { error.reasonCode = REJECTION_CODES.priceChanged; error.statusCode ||= 409; }
  else if (/quote expired|expired/i.test(message)) { error.reasonCode = REJECTION_CODES.quoteExpired; error.statusCode ||= 409; }
  else if (error.statusCode === 409 && /paused|unavailable|not available|suspended|closed/i.test(message)) error.reasonCode = REJECTION_CODES.marketUnavailable;
  return error;
}

function validChapaWebhookSignature(req, rawBody, secret) {
  if (!secret) return false;
  const received = req.headers['x-chapa-signature'];
  if (typeof received !== 'string' || !/^[a-f0-9]{64}$/i.test(received)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const actual = Buffer.from(received, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function loadSquadForViewer(store, squadId, userId) {
  const squad = await store.squad(squadId);
  if (!squad) throw notFound('Squad not found.');
  if (squad.visibility === 'private') {
    const membership = userId ? await store.squadMembership(squadId, userId) : null;
    if (!membership) throw notFound('Squad not found.');
    return { squad, membership };
  }
  const membership = userId ? await store.squadMembership(squadId, userId) : null;
  return { squad, membership };
}

function createDefaultStore() {
  if (process.env.ROVVA_DB_MODE === 'json') return createDevelopmentStore();
  return createPostgresStore({ connectionString: process.env.DATABASE_URL || 'postgres://rovva:rovva_dev_password@127.0.0.1:5433/rovva_dev' });
}

function createDefaultSportsbookProvider(store) {
  const fallback = createMockSportsbookProvider();
  // External bookmaker calls are opt-in. Local development must remain
  // deterministic and must not spend provider credits just because a key is
  // present in the backend environment.
  const externalEnabled = process.env.ROVVA_ODDS_MODE === 'external';
  const feed = externalEnabled && process.env.THE_ODDS_API_KEY ? createTheOddsApiProvider() : null;
  return createSimulatedSportsbookProvider({ feed, fallback, store });
}

export function createRovvaRequestHandler(options = {}) {
  if (process.env.ROVVA_PAYMENT_SIMULATOR === '1' && !options.paymentSimulator &&
      (options.store || options.replay || process.env.ROVVA_DB_MODE === 'json' || process.env.ROVVA_DATA_MODE === 'historical' || !process.env.DATABASE_URL || !new URL(process.env.DATABASE_URL).pathname.endsWith('_test'))) {
    throw new Error('Payment simulator requires the default PostgreSQL store on an isolated _test database, without historical replay.');
  }
  const paymentSimulator = options.paymentSimulator || (process.env.ROVVA_PAYMENT_SIMULATOR === '1'
    ? createPaymentSimulator({ pool: new pg.Pool({ connectionString: process.env.DATABASE_URL, allowExitOnIdle: true }) }) : null);
  const replay = options.replay || (process.env.ROVVA_DATA_MODE === 'historical' && !options.provider && !options.store ? createHistoricalReplay() : null);
  const store = options.store || replay?.store || createDefaultStore();
  const provider = options.provider || replay?.provider || createDefaultSportsbookProvider(store);
  const teamAssets = options.teamAssets || createTeamAssets();
  const enrichEvents = events => { teamAssets.remember(events); return events.map(event => teamAssets.enrich(event)); };
  const publicBetWithAssets = bet => ({ ...publicBet(bet), eventSnapshot: teamAssets.event(bet.eventId) });
  const marketDataProviders = options.marketDataProviders || createMarketDataProviders();
  const sportsbookFeed = options.sportsbookFeed || createTheOddsApiProvider();
  const sportsDataIo = options.sportsDataIo || createSportsDataIoProvider();
  const sportsbookCoverage = { value: null, expiresAt: 0 };
  const authenticate = options.authenticate || createSupabaseAuthenticator();
  const chapa = options.chapa || {
    isConfigured: chapaTestModeEnabled,
    initializeDeposit: initializeChapaDeposit,
    verifyDeposit: verifyChapaDeposit,
    initiateTransfer: initiateChapaTestTransfer,
    verifyTransfer: verifyChapaTransfer,
    listBanks: listChapaBanks,
  };
  const observePayment = async (intent, channel, perform) => {
    const evidenceFor = verified => paymentVerificationEvidence({ intent, channel, ...verified, source: options.chapa ? 'fixture' : 'chapa_test_api' });
    const record = evidence => store.recordPaymentVerification({ txRef: intent.txRef, userId: intent.userId, evidence });
    let verified;
    try { verified = await perform(); }
    catch (error) { await record(evidenceFor({ unavailable: true })); throw error; }
    const observation = evidenceFor({ verified });
    const evidence = await record(observation);
    return { ...verified, evidenceDigest: evidence.digest, evidenceIssues: observation.snapshot.issues };
  };
  const flagVerificationMismatch = (intent, verified, source) => {
    const issues = verified.evidenceIssues;
    const kind = issues.some(issue => ['mode_mismatch', 'reference_mismatch'].includes(issue)) ? 'manual_review' : issues.includes('currency_mismatch') ? 'currency_mismatch' : 'amount_mismatch';
    return store.flagPaymentForReconciliation({ txRef: intent.txRef, kind, detail: { source, verificationDigest: verified.evidenceDigest, issues } });
  };
  if (REAL_MONEY_ENABLED !== false) throw new Error('Real-money functionality must remain disabled.');
  const idFactory = (prefix) => `${prefix}-${randomUUID()}`;
  // Chapa v2 limits merchant_reference to 20 characters.
  const chapaReference = () => `rv${randomBytes(9).toString('hex')}`;
  const now = replay?.now || (() => new Date().toISOString());
  const cashOutOffers = new Map();
  // Replay runs on a clock that moves 60x faster than real time, so "recently active" must stretch with it.
  const presence = new Map(); // matchId -> how many simulated people are in the room right now (empty unless the simulation runs)
  const typing = new Map(); // matchId -> Map(name -> when they stop showing as typing), filled by the simulation and by real users' typing pings
  const handleMatchChat = createMatchChat({ store, idFactory, now, provider, activeWindowMs: replay ? 60 * 10 * 60_000 : undefined, clock: options.chatClock, presence, typing });
  const route = async (req, res) => {
    if (req.method === 'OPTIONS') return json(res, 204, {});
      const url = new URL(req.url, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      const routeClass = classifyRoute(req.method, url.pathname, { simulationInternal: req[SIM_INTERNAL] === true });
      let replayAuditContext = null;
      try {
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'team-assets' && parts.length === 3) {
        const width = Number(url.searchParams.get('w')) || 0;
        const file = (width && await teamAssets.thumbnail(parts[2], width)) || teamAssets.image(parts[2]);
        if (!file) return json(res, 404, { error: 'Logo not found' });
        const type = file.endsWith('.png') ? 'image/png' : file.endsWith('.jpg') ? 'image/jpeg' : 'image/webp';
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=31536000, immutable', 'Access-Control-Allow-Origin': '*', 'X-Content-Type-Options': 'nosniff' });
        return res.end(fs.readFileSync(file));
      }
      if (replay) {
        // Replay is a local development service; reject cross-site mutations.
        if (req.method !== 'GET' && req.headers.origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin)) throw forbidden('Replay writes require a local frontend.');
        replay.tick();
      }
      if (req.method === 'GET' && url.pathname === '/api/replay') return json(res, 200, replay ? replay.info() : { enabled: false });
      if (url.pathname.startsWith('/api/dev/sportsdataio/')) {
        if (process.env.NODE_ENV === 'production' || process.env.ROVVA_ENABLE_SPORTSDATAIO_DEV !== '1') return json(res, 404, { error: 'Route not found.' });
        if (req.method !== 'GET') return json(res, 405, { error: 'Only read-only GET requests are supported.' });
        if (req.headers.origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.origin)) throw forbidden('SportsDataIO test routes are local only.');
        if (!sportsDataIo.isConfigured()) return json(res, 503, { error: 'SportsDataIO API key is not configured.' });
        let data;
        if (url.pathname === '/api/dev/sportsdataio/soccer/games') data = await sportsDataIo.getSoccerGamesByDate({ competition: url.searchParams.get('competition') || '3', date: url.searchParams.get('date') });
        else if (url.pathname === '/api/dev/sportsdataio/soccer/odds/events') data = await sportsDataIo.getSoccerBettingEventsByDate({ competition: url.searchParams.get('competition') || '3', date: url.searchParams.get('date') });
        else if (url.pathname === '/api/dev/sportsdataio/soccer/odds/markets') data = await sportsDataIo.getSoccerBettingMarkets({ competition: url.searchParams.get('competition') || '3', eventId: url.searchParams.get('eventId') });
        else if (url.pathname === '/api/dev/sportsdataio/nfl/schedule') data = await sportsDataIo.getNflSchedule({ season: url.searchParams.get('season') });
        else if (url.pathname === '/api/dev/sportsdataio/nba/current-season') data = await sportsDataIo.getNbaCurrentSeason();
        else return json(res, 404, { error: 'Unknown SportsDataIO test route.' });
        return json(res, 200, { provider: 'sportsdataio', mode: 'development-probe', simulationOnly: true, data });
      }
      if (req.method === 'POST' && url.pathname === '/api/replay/control') {
        if (!replay) return json(res, 409, { error: 'Start the backend with npm run replay.' });
        return json(res, 200, replay.control(await readBody(req)));
      }
      if (req.method === 'GET' && url.pathname === '/api/payments/chapa/callback') {
        if (!chapa.isConfigured()) return json(res, 503, { error: 'Chapa test mode is not configured.' });
        const callbackPayload = url.searchParams.has('trx_ref') || url.searchParams.has('tx_ref') ? {} : await readBody(req);
        const txRef = url.searchParams.get('chapa_tx_ref') || url.searchParams.get('merchant_reference') || url.searchParams.get('trx_ref') || url.searchParams.get('tx_ref') || callbackPayload.merchant_reference || callbackPayload.trx_ref || callbackPayload.tx_ref;
        if (!txRef) return json(res, 400, { error: 'Chapa transaction reference is required.' });
        const intent = await store.chapaIntentForProvider(txRef);
        if (!intent || intent.direction !== 'deposit') return json(res, 404, { error: 'Chapa test deposit not found.' });
        const verified = await observePayment(intent, 'deposit_callback', () => chapa.verifyDeposit(intent.providerReference || txRef));
        if (verified.status === 'success' && verified.evidenceIssues.length) {
          await flagVerificationMismatch(intent, verified, 'callback_status_check');
          return json(res, 409, { error: 'Verified provider mode, reference, amount, or currency did not match the Rovva test intent.', reconciliationRequired: true, realMoneyEnabled: false });
        }
        const result = await store.completeChapaIntent({ txRef, userId: intent.userId, status: ['success', 'failed'].includes(verified.status) ? verified.status : 'pending', providerReference: verified.providerReference, verificationDigest: verified.evidenceDigest, ledgerId: idFactory('TX'), description: 'Chapa test-mode deposit', createdAt: now() });
        return json(res, 200, { received: true, status: result.status, reconciliationRequired: Boolean(result.reconciliationRequired), realMoneyEnabled: false });
      }
      if (req.method === 'POST' && url.pathname === '/api/payments/chapa/webhook') {
        if (!chapa.isConfigured()) return json(res, 503, { error: 'Chapa test mode is not configured.' });
        const rawBody = await readRawBody(req);
        if (!validChapaWebhookSignature(req, rawBody, process.env.CHAPA_WEBHOOK_SECRET)) return json(res, 401, { error: 'Invalid Chapa webhook signature.' });
        const event = parseJsonBody(rawBody);
        // Each distinct signed event is handled once; an event we started but never finished (crash, 5xx) is retried.
        const eventHash = createHash('sha256').update(rawBody).digest('hex');
        const inbox = await store.recordWebhookEvent({ provider: 'chapa', eventHash, signatureValid: true });
        if (!inbox.first && inbox.processed) return json(res, 200, { received: true, duplicate: true, realMoneyEnabled: false });
        const finish = (result, transactionId = null) => store.finishWebhookEvent(inbox.id, { result, transactionId });
        if (String(event.webhook_type || '').toLowerCase() === 'refund' || ['payment.partially_refunded', 'payment.fully_refunded', 'payout.reversed', 'charge.refunded', 'charge.reversed'].includes(String(event.event || '').toLowerCase())) {
          // A reversal never moves balances by itself: park the payment for a human and keep a durable record.
          const reversedRef = String(event.merchant_reference || event.tx_ref || event.reference || '');
          const kind = String(event.event || event.webhook_type || '').toLowerCase().includes('refund') ? 'refund' : 'reversal';
          const reversedIntent = reversedRef ? await store.chapaIntentForProvider(reversedRef) : null;
          if (reversedRef) await store.flagPaymentForReconciliation({ txRef: reversedRef, kind, detail: { event: String(event.event || event.webhook_type || '').slice(0, 60) }, eventHash });
          await finish('reconciliation_required', reversedIntent?.transactionId || reversedIntent?.id || null);
          return json(res, 200, { received: true, reconciliationRequired: true, realMoneyEnabled: false });
        }
        const isPayout = String(event.webhook_type || '').toLowerCase() === 'payout';
        const txRef = String(event.merchant_reference || event.reference || event.tx_ref || '');
        if (!txRef) { await finish('ignored_missing_reference'); return json(res, 200, { received: true, ignored: true, reason: 'missing_reference' }); }
        const intent = await store.chapaIntentForProvider(txRef);
        const expectedDirection = isPayout ? 'withdrawal' : 'deposit';
        if (!intent || intent.direction !== expectedDirection) { await finish('ignored_unknown_reference'); return json(res, 200, { received: true, ignored: true, reason: 'unknown_reference' }); }
        const mismatch = async (kind, error, detail = {}) => { await store.flagPaymentForReconciliation({ txRef, kind, detail: { providerStatus: 'success', verificationDigest: verified.evidenceDigest, ...detail }, eventHash }); await finish(`rejected_${kind}`, intent.transactionId || intent.id); return json(res, 409, { error, reconciliationRequired: true, realMoneyEnabled: false }); };
        const providerReference = event.chapa_reference || intent.providerReference || txRef;
        const verified = await observePayment(intent, isPayout ? 'payout_webhook' : 'payment_webhook', () => isPayout ? chapa.verifyTransfer(providerReference) : chapa.verifyDeposit(providerReference));
        if (verified.status === 'success') {
          if (verified.evidenceIssues.includes('amount_missing_or_invalid')) return mismatch('amount_mismatch', 'Provider verification did not supply a valid payment amount.');
          if (verified.evidenceIssues.includes('mode_mismatch')) return mismatch('manual_review', 'Provider verification did not confirm a test-mode payment.');
          if (!isPayout && ((verified.mode && verified.mode !== 'test') || (event.mode && event.mode !== 'test'))) return mismatch('manual_review', 'Provider verification did not confirm a test-mode payment.');
          if (verified.merchantReference && verified.merchantReference !== txRef) return mismatch('manual_review', 'Provider reference did not match the Rovva intent.');
          const amount = verified.amount;
          const currency = verified.currency;
          if (currency !== 'ETB') return mismatch('currency_mismatch', 'Verified provider amount or currency did not match the Rovva test intent.');
          if (!Number.isFinite(amount) || Math.round(amount * 100) !== intent.amountMinor) return mismatch('amount_mismatch', 'Verified provider amount or currency did not match the Rovva test intent.');
        }
        const status = ['success', 'failed'].includes(verified.status) ? verified.status : 'pending';
        const result = await store.completeChapaIntent({ txRef, userId: intent.userId, status, providerReference: verified.providerReference || providerReference, verificationDigest: verified.evidenceDigest, ledgerId: idFactory('TX'), description: `Chapa test-mode ${expectedDirection}`, createdAt: now() });
        await finish(`processed_${result.status}`, intent.transactionId || intent.id);
        return json(res, 200, { received: true, status: result.status, reconciliationRequired: Boolean(result.reconciliationRequired), duplicate: result.duplicate, realMoneyEnabled: false });
      }
      const authUser = await authenticate(req);
      if (authUser) {
        await store.upsertUser({ id: authUser.id, name: authUser.user_metadata?.full_name || authUser.user_metadata?.name || authUser.email || 'Rovva player', email: authUser.email, phone: authUser.phone, authProvider: authUser.app_metadata?.provider || 'oauth', authSubject: authUser.id, preserveName: true });
      }
      req.authUser = authUser || null;
      let principal = null;
      if (routeClass === 'account' || routeClass === 'simulation-internal') principal = resolveRequestPrincipal(req);
      else if (routeClass === 'public') principal = optionalRequestPrincipal(req);
      if (principal?.kind === 'development') {
        await store.upsertUser({ id: principal.userId, name: 'Demo Player', authProvider: 'development', isSynthetic: true, preserveName: true });
      }
      req.principal = principal;
      if (req.method === 'GET' && url.pathname === '/api/operator/reconciliation/queue') {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        if (!role) throw forbidden('Reconciliation queue requires staff access.');
        return json(res, 200, await store.reconciliationQueue(url.searchParams, { actorId: principal.userId, role }));
      }
      if (url.pathname === '/api/operator/payments/investigation') {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        if (!role) throw forbidden('Payment investigation requires an authorized staff account.');
        if (url.searchParams.getAll('reference').length !== 1) return json(res, 400, { error: 'Provide one exact payment reference.' });
        return json(res, 200, { ...await store.paymentInvestigation(url.searchParams.get('reference'), { actorId: principal.userId, role }), permissions: paymentStaffPermissions(role, principal.userId), assignees: role === 'finance' ? paymentCaseAssignees() : [] });
      }
      if (req.method === 'GET' && url.pathname === '/api/operator/support/queue') {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        if (!role) throw forbidden('Support queue requires staff access.');
        return json(res, 200, await store.supportQueue(url.searchParams, { actorId: principal.userId, role }));
      }
      if (req.method === 'GET' && url.pathname === '/api/operator/squads/reports') {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        if (!role) throw forbidden('Squad reports require staff access.');
        const status = ['open', 'reviewed', 'dismissed'].includes(url.searchParams.get('status')) ? url.searchParams.get('status') : 'open';
        return json(res, 200, { reports: await store.squadReports(status) });
      }
      const squadReportReview = url.pathname.match(/^\/api\/operator\/squads\/reports\/([^/]+)\/review$/);
      if (req.method === 'POST' && squadReportReview) {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        if (!['support', 'finance'].includes(role)) throw forbidden('Only support staff can review squad reports.');
        const body = await readBody(req);
        if (!['hide', 'dismiss'].includes(body.decision)) return json(res, 400, { error: 'Choose hide or dismiss.' });
        const report = await store.reviewSquadReport(decodeURIComponent(squadReportReview[1]), principal.userId, body.decision, now());
        if (!report) throw notFound('Report not found.');
        return json(res, 200, { report });
      }
      const supportCaseMatch = url.pathname.match(/^\/api\/operator\/support\/requests\/([^/]+)$/);
      if (supportCaseMatch && req.method === 'GET') {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        if (!role) throw forbidden('Support case access requires staff access.');
        const supportCase = await store.supportCase(decodeURIComponent(supportCaseMatch[1]), { actorId: principal.userId, role });
        if (!supportCase) return json(res, 404, { error: 'Support request not found.', code: 'support_request_not_found' });
        return json(res, 200, supportCase);
      }
      const supportActionMatch = url.pathname.match(/^\/api\/operator\/support\/requests\/([^/]+)\/(notes|assignment|status)$/);
      if (supportActionMatch && req.method === 'POST') {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        if (!role) throw forbidden('Support case actions require staff access.');
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Support action must be a JSON object.', code: 'invalid_support_action' });
        const kind = supportActionMatch[2] === 'notes' ? 'note' : supportActionMatch[2] === 'assignment' ? 'assignment' : 'status';
        const result = await store.applySupportCaseAction({ ...body, id: idFactory('SUP-ACT'), requestId: decodeURIComponent(supportActionMatch[1]), actorId: principal.userId, kind, idempotencyKey: req.headers['idempotency-key'] }, role);
        return json(res, result.duplicate ? 200 : 201, result);
      }
      const supportReplyMatch = url.pathname.match(/^\/api\/operator\/support\/requests\/([^/]+)\/reply$/);
      if (supportReplyMatch && req.method === 'POST') {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        if (!role) throw forbidden('Support replies require staff access.');
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Support reply must be a JSON object.', code: 'invalid_support_reply' });
        return json(res, 201, await store.addSupportStaffReply({ id: idFactory('SUP-MSG'), requestId: decodeURIComponent(supportReplyMatch[1]), actorId: principal.userId, body: body.body }, role));
      }
      const caseAction = url.pathname.match(/^\/api\/operator\/reconciliation\/([^/]+)\/(notes|assignment|resolve)$/);
      if (req.method === 'POST' && caseAction) {
        res.privateEvidence = true;
        const role = paymentStaffRole(principal);
        const permission = caseAction[2] === 'notes' ? 'comment' : caseAction[2] === 'resolve' ? 'resolve' : 'assign';
        if (!paymentStaffPermissions(role, principal.userId)[permission]) throw forbidden('Your staff role cannot perform this case action.');
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Case action must be a JSON object.' });
        const result = await store.applyReconciliationCaseAction({ caseId: decodeURIComponent(caseAction[1]), actorId: principal.userId, kind: caseAction[2] === 'notes' ? 'note' : caseAction[2] === 'resolve' ? 'resolution' : 'assignment', body: caseAction[2] === 'resolve' ? body.note : body.body, resolution: body.resolution, evidenceReferences: body.evidenceReferences, correctsActionId: body.correctsActionId, assigneeId: body.assigneeId, expectedVersion: body.expectedVersion, idempotencyKey: req.headers['idempotency-key'] }, role);
        return json(res, result.duplicate ? 200 : 201, result);
      }
      req.user = authUser || null;
      req.userId = principal?.userId;
      req.isAuthenticated = Boolean(principal);
      const userId = principal?.userId;
      const publicSupportRequest = (request) => {
        if (!request) return request;
        const { userId: _userId, ...safeRequest } = request;
        return safeRequest;
      };
      if (url.pathname === '/api/support/requests') {
        if (req.method === 'GET') return json(res, 200, { requests: (await store.supportRequests(userId)).map(publicSupportRequest) });
        if (req.method === 'POST') {
          const body = await readBody(req);
          if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Support request must be a JSON object.', code: 'invalid_support_request' });
          const request = await store.createSupportRequest({ ...body, id: idFactory('SUP'), userId, createdAt: now() });
          return json(res, 201, { request: publicSupportRequest(request) });
        }
      }
      const supportRequestMatch = url.pathname.match(/^\/api\/support\/requests\/([^/]+)$/);
      if (req.method === 'GET' && supportRequestMatch) {
        const request = await store.supportRequest(decodeURIComponent(supportRequestMatch[1]), userId);
        if (!request) return json(res, 404, { error: 'Support request not found.', code: 'support_request_not_found' });
        return json(res, 200, { request: publicSupportRequest(request) });
      }
      const supportMessageMatch = url.pathname.match(/^\/api\/support\/requests\/([^/]+)\/messages$/);
      if (req.method === 'POST' && supportMessageMatch) {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { error: 'Support message must be a JSON object.', code: 'invalid_support_message' });
        const message = await store.addSupportCustomerMessage({ requestId: decodeURIComponent(supportMessageMatch[1]), userId, id: idFactory('SUP-MSG'), body: body.body, createdAt: now() });
        return json(res, 201, { message });
      }
      if (url.pathname === '/api/notifications' && req.method === 'GET') return json(res, 200, { notifications: await store.notifications(userId) });
      const notificationReadMatch = url.pathname.match(/^\/api\/notifications\/([^/]+)\/read$/);
      if (notificationReadMatch && req.method === 'POST') {
        const notification = await store.markNotificationRead(decodeURIComponent(notificationReadMatch[1]), userId);
        if (!notification) return json(res, 404, { error: 'Notification not found.', code: 'notification_not_found' });
        return json(res, 200, { notification });
      }
      if (url.pathname.startsWith('/api/wallet/simulation/payments')) {
        if (!paymentSimulator || principal?.kind !== 'development') return json(res, 403, { error: 'Internal payment simulation requires a development account and an enabled test backend.' });
        const route = url.pathname.match(/^\/api\/wallet\/simulation\/payments(?:\/([^/]+)(\/resolve)?)?$/);
        if (!route) return json(res, 404, { error: 'Not found.' });
        const [, id, resolve] = route;
        if (req.method === 'POST' && !id) return json(res, 200, await paymentSimulator.create(userId, await readBody(req)));
        if (req.method === 'POST' && id && resolve) return json(res, 200, await paymentSimulator.resolve(userId, id, (await readBody(req)).outcome));
        if (req.method === 'GET' && !resolve) return json(res, 200, id ? await paymentSimulator.get(userId, id) : await paymentSimulator.list(userId));
        return json(res, 405, { error: 'Method not allowed.' });
      }
      if (url.pathname.startsWith('/api/wallet/chapa/') && !chapa.isConfigured()) return json(res, 503, { error: 'Chapa test mode is not configured on the backend.' });
      if (req.method === 'GET' && url.pathname === '/api/wallet/chapa/banks') {
        const banks = await chapa.listBanks();
        return json(res, 200, { banks, mode: 'test', realMoneyEnabled: false });
      }
      if (req.method === 'POST' && url.pathname === '/api/wallet/chapa/deposits') {
        const body = await readBody(req);
        const amount = Number(body.amount);
        const amountMinor = Math.round(amount * 100);
        const phoneNumber = String(body.phoneNumber || '').replace(/[\s-]/g, '');
        const idempotencyKey = String(req.headers['idempotency-key'] || '');
        if (!Number.isFinite(amount) || amountMinor < 100 || amountMinor > 1_000_000_00) return json(res, 400, { error: 'Enter a test deposit between ETB 1 and ETB 1,000,000.' });
        if (!/^0[79]\d{8}$/.test(phoneNumber)) return json(res, 400, { error: 'Enter a valid 10-digit Ethiopian mobile number starting with 09 or 07.' });
        if (!/^[A-Za-z0-9:_-]{8,120}$/.test(idempotencyKey)) return json(res, 400, { error: 'Idempotency-Key must be 8–120 letters, numbers, colons, underscores, or hyphens.' });
        const txRef = chapaReference();
        const created = await store.createChapaIntent({ id: idFactory('PAY'), userId, txRef, idempotencyKey, direction: 'deposit', amountMinor, createdAt: now() });
        if (!created.created) {
          if (created.intent.checkoutUrl) return json(res, 200, { intent: created.intent, checkoutUrl: created.intent.checkoutUrl, mode: 'test', duplicate: true });
          if (created.intent.status === 'success' || created.intent.status === 'failed') return json(res, 200, { intent: created.intent, mode: 'test', duplicate: true });
          return json(res, 409, { error: 'This test payment is already being initialized. Check its status before retrying.' });
        }
        try {
          const displayName = String(req.user?.user_metadata?.full_name || req.user?.user_metadata?.name || '').trim().split(/\s+/);
          const returnUrl = new URL('/wallet', process.env.ROVVA_FRONTEND_URL || 'http://127.0.0.1:5173');
          returnUrl.searchParams.set('chapa_tx_ref', txRef);
          const payment = await chapa.initializeDeposit({
            amount: amountMinor / 100,
            email: req.user?.email,
            firstName: displayName[0],
            lastName: displayName.slice(1).join(' '),
            phoneNumber,
            txRef,
            returnUrl: returnUrl.toString(),
          });
          const intent = await store.updateChapaIntent({ id: created.intent.id, status: 'pending', ...payment, providerResponse: { mode: 'test' } });
          return json(res, 201, { intent, checkoutUrl: payment.checkoutUrl, mode: 'test', realMoneyEnabled: false });
        } catch (error) {
          await store.updateChapaIntent({ id: created.intent.id, status: 'failed', providerResponse: { error: String(error.message).slice(0, 160) } });
          throw error;
        }
      }
      const chapaDepositStatus = url.pathname.match(/^\/api\/wallet\/chapa\/deposits\/([^/]+)$/);
      if (req.method === 'GET' && chapaDepositStatus) {
        const txRef = decodeURIComponent(chapaDepositStatus[1]);
        const intent = await store.chapaIntentByRef(txRef, userId);
        if (!intent || intent.direction !== 'deposit') return json(res, 404, { error: 'Test deposit not found.' });
        if (intent.reconciliationRequired) return json(res, 200, { intent, wallet: await store.serializeWallet(userId), reconciliationRequired: true, mode: 'test' });
        if (intent.status === 'success' || intent.status === 'failed') return json(res, 200, { intent, wallet: await store.serializeWallet(userId), mode: 'test' });
        const verified = await observePayment(intent, 'deposit_status', () => chapa.verifyDeposit(intent.providerReference || txRef));
        if (verified.status === 'success' && verified.evidenceIssues.length) {
          await flagVerificationMismatch(intent, verified, 'deposit_status_check');
          return json(res, 409, { error: 'Verified provider mode, reference, amount, or currency did not match the Rovva test intent.', reconciliationRequired: true, realMoneyEnabled: false });
        }
        const result = await store.completeChapaIntent({ txRef, userId: intent.userId, status: ['success', 'failed'].includes(verified.status) ? verified.status : 'pending', providerReference: verified.providerReference, verificationDigest: verified.evidenceDigest, ledgerId: idFactory('TX'), description: 'Chapa test-mode deposit', createdAt: now() });
        return json(res, 200, { intent: { ...intent, status: result.status }, wallet: result.status === 'success' ? await store.serializeWallet(userId) : undefined, mode: 'test', duplicate: result.duplicate });
      }
      if (req.method === 'POST' && url.pathname === '/api/wallet/chapa/withdrawals') {
        const body = await readBody(req);
        const amount = Number(body.amount);
        const amountMinor = Math.round(amount * 100);
        const bankSlug = String(body.bankSlug || '').trim();
        const accountName = String(body.accountName || '').trim().slice(0, 120);
        const accountNumber = String(body.accountNumber || '').trim();
        const idempotencyKey = String(req.headers['idempotency-key'] || '');
        if (!Number.isFinite(amount) || amountMinor < 100 || amountMinor > 1_000_000_00) return json(res, 400, { error: 'Enter a test withdrawal between ETB 1 and ETB 1,000,000.' });
        if (!/^[A-Za-z0-9_-]{2,40}$/.test(bankSlug) || !accountName || !/^[A-Za-z0-9-]{4,40}$/.test(accountNumber)) return json(res, 400, { error: 'Enter a valid test bank, account name, and account number.' });
        if (!/^[A-Za-z0-9:_-]{8,120}$/.test(idempotencyKey)) return json(res, 400, { error: 'Idempotency-Key must be 8–120 letters, numbers, colons, underscores, or hyphens.' });
        const selectedBank = (await chapa.listBanks()).find((bank) => bank.id === bankSlug);
        if (!selectedBank) return json(res, 400, { error: 'Choose an active bank or wallet from Chapa’s test destination list.' });
        const balanceBeforeTransfer = await store.wallet(userId);
        if (!balanceBeforeTransfer || balanceBeforeTransfer.balanceMinor < amountMinor) return json(res, 409, { error: 'Insufficient wallet balance for this test withdrawal.' });
        if (balanceBeforeTransfer.withdrawalsBlocked) return json(res, 409, { error: 'Withdrawals are paused while a payment on your account is under review. Deposits and bets are not affected.', code: 'reconciliation_open' });
        const txRef = chapaReference();
        const created = await store.createChapaIntent({ id: idFactory('PAY'), userId, txRef, idempotencyKey, direction: 'withdrawal', amountMinor, createdAt: now() });
        if (!created.created) return json(res, 200, { intent: created.intent, mode: 'test', duplicate: true });
        try {
          await store.reserveChapaWithdrawal({ txRef, userId, ledgerId: idFactory('TX'), description: 'Chapa test-mode withdrawal hold', createdAt: now() });
          const transfer = await observePayment(created.intent, 'payout_creation', () => chapa.initiateTransfer({ amount: amountMinor / 100, bankSlug, bankName: selectedBank.name, accountName, accountNumber, reference: txRef, idempotencyKey }));
          let status = transfer.status;
          let providerReference = transfer.providerReference;
          let verificationDigest = transfer.evidenceDigest;
          if (status === 'success') {
            const verified = await observePayment(created.intent, 'withdrawal_submission', () => chapa.verifyTransfer(providerReference || txRef));
            verificationDigest = verified.evidenceDigest;
            if (verified.status === 'success' && verified.evidenceIssues.length) {
              await flagVerificationMismatch(created.intent, verified, 'withdrawal_submission_verification');
              return json(res, 409, { error: 'Verified payout reference, amount, or currency did not match the Rovva test request.', reconciliationRequired: true, realMoneyEnabled: false });
            }
            status = verified.status;
            providerReference = verified.providerReference || providerReference;
          }
          const result = await store.completeChapaIntent({ txRef, userId, status: ['success', 'failed'].includes(status) ? status : 'pending', providerReference, verificationDigest, ledgerId: idFactory('TX'), description: 'Chapa test-mode withdrawal', createdAt: now() });
          const intent = await store.chapaIntentByRef(txRef, userId);
          return json(res, 201, { intent: { ...intent, status: result.status }, reconciliationRequired: Boolean(result.reconciliationRequired), wallet: result.status === 'success' ? await store.serializeWallet(userId) : undefined, mode: 'test', realMoneyEnabled: false });
        } catch (error) {
          const latest = await store.chapaIntentByRef(txRef, userId);
          if (!latest?.fundsReserved) {
            await store.completeChapaIntent({ txRef, userId, status: 'failed', ledgerId: idFactory('TX'), description: 'Chapa test-mode withdrawal', createdAt: now() });
            throw error;
          }
          const pendingIntent = await store.updateChapaIntent({ id: created.intent.id, status: 'pending', providerResponse: { error: 'Provider response uncertain; funds remain reserved pending status verification.' } });
          return json(res, 202, { intent: pendingIntent, mode: 'test', realMoneyEnabled: false, reconciliationRequired: true });
        }
      }
      const chapaWithdrawalStatus = url.pathname.match(/^\/api\/wallet\/chapa\/withdrawals\/([^/]+)$/);
      if (req.method === 'GET' && chapaWithdrawalStatus) {
        const txRef = decodeURIComponent(chapaWithdrawalStatus[1]);
        const intent = await store.chapaIntentByRef(txRef, userId);
        if (!intent || intent.direction !== 'withdrawal') return json(res, 404, { error: 'Test withdrawal not found.' });
        if (intent.reconciliationRequired) return json(res, 200, { intent, wallet: await store.serializeWallet(userId), reconciliationRequired: true, mode: 'test' });
        if (intent.status === 'success' || intent.status === 'failed') return json(res, 200, { intent, wallet: await store.serializeWallet(userId), mode: 'test' });
        const verified = await observePayment(intent, 'withdrawal_status', () => chapa.verifyTransfer(intent.providerReference || txRef));
        if (verified.status === 'success' && verified.evidenceIssues.length) {
          await flagVerificationMismatch(intent, verified, 'withdrawal_status_check');
          return json(res, 409, { error: 'Verified payout reference, amount, or currency did not match the Rovva test request.', reconciliationRequired: true, realMoneyEnabled: false });
        }
        const result = await store.completeChapaIntent({ txRef, userId: intent.userId, status: ['success', 'failed'].includes(verified.status) ? verified.status : 'pending', providerReference: verified.providerReference, verificationDigest: verified.evidenceDigest, ledgerId: idFactory('TX'), description: 'Chapa test-mode withdrawal', createdAt: now() });
        return json(res, 200, { intent: { ...intent, status: result.status }, wallet: result.status === 'success' ? await store.serializeWallet(userId) : undefined, mode: 'test', duplicate: result.duplicate });
      }
      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        if (!principal) requireAuthenticatedUser(authUser);
        const account = await store.user?.(principal.userId);
        return json(res, 200, { user: { id: principal.userId, email: authUser?.email || null, phone: authUser?.phone || null, name: account?.name || 'Rovva player', userMetadata: { ...(authUser?.user_metadata || {}), name: account?.name || 'Rovva player' }, kind: principal.kind } });
      }
      if (req.method === 'PATCH' && url.pathname === '/api/auth/profile') {
        const body = await readBody(req);
        if (typeof body.name !== 'string') return json(res, 400, { error: 'Enter a display name.' });
        const name = body.name.trim().replace(/\s+/g, ' ');
        if (name.length < 2 || name.length > 40 || /[\u0000-\u001f\u007f]/u.test(name)) return json(res, 400, { error: 'Display name must be 2 to 40 characters.' });
        const account = await store.updateUserName(principal.userId, name);
        if (!account) return json(res, 404, { error: 'Account not found.' });
        return json(res, 200, { user: account });
      }
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, realMoneyEnabled: REAL_MONEY_ENABLED, provider: provider.name });
      if (req.method === 'GET' && url.pathname === '/api/market-data/providers') return json(res, 200, { providers: marketDataProviderInfo() });
      if (req.method === 'GET' && url.pathname === '/api/sportsbook-feed/coverage') {
        if (sportsbookCoverage.value && sportsbookCoverage.expiresAt > Date.now()) return json(res, 200, sportsbookCoverage.value);
        const checkedAt = now();
        const coverage = {
          provider: sportsbookFeed.id,
          providerName: sportsbookFeed.name,
          mode: sportsbookFeed.mode,
          simulationOnly: true,
          configured: process.env.ROVVA_ODDS_MODE === 'external' && Boolean(process.env.THE_ODDS_API_KEY),
          requestProfile: { sport: 'soccer_epl', regions: 'uk,eu', markets: 'h2h', bookmakers: 'provider default' },
          checkedAt,
          feedStatus: 'unknown',
          sports: [],
        };
        try {
          const sports = await sportsbookFeed.getSports();
          coverage.feedStatus = 'available';
          coverage.sports = Array.isArray(sports) ? sports.map((sport) => ({ key: sport.key, title: sport.title, active: sport.active !== false, hasOutrights: Boolean(sport.has_outrights) })) : [];
          coverage.sportCount = coverage.sports.length;
        } catch (error) {
          coverage.feedStatus = error?.providerFailureCode || 'provider-error';
          coverage.error = coverage.feedStatus === 'provider-quota' ? 'Provider usage credits are exhausted.' : 'Provider coverage check failed.';
        }
        sportsbookCoverage.value = coverage;
        sportsbookCoverage.expiresAt = Date.now() + 60_000;
        return json(res, 200, coverage);
      }
      if (req.method === 'GET' && url.pathname === '/api/sportsbook-feed/sports') return json(res, 200, { provider: sportsbookFeed.id, sports: await sportsbookFeed.getSports() });
      if (req.method === 'GET' && url.pathname === '/api/sportsbook-feed/events') {
        const events = await sportsbookFeed.getEvents({ sport: url.searchParams.get('sport') || 'soccer_epl', regions: url.searchParams.get('regions') || 'uk,eu', markets: url.searchParams.get('markets') || 'h2h', bookmakers: url.searchParams.get('bookmakers') || undefined });
        await store.saveSportsbookSnapshots(events);
        return json(res, 200, { provider: sportsbookFeed.id, events, fetchedAt: now(), simulationOnly: true });
      }
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'sportsbook-feed' && parts[2] === 'events' && parts[3]) {
        const event = await sportsbookFeed.getEventOdds({ sport: url.searchParams.get('sport') || 'soccer_epl', eventId: decodeURIComponent(parts[3]), regions: url.searchParams.get('regions') || 'uk,eu', markets: url.searchParams.get('markets') || 'h2h', bookmakers: url.searchParams.get('bookmakers') || undefined });
        await store.saveSportsbookSnapshots([event]);
        return json(res, 200, { provider: sportsbookFeed.id, event, fetchedAt: now(), simulationOnly: true });
      }
      if (req.method === 'GET' && url.pathname === '/api/sportsbook-feed/snapshots') return json(res, 200, { provider: url.searchParams.get('provider') || 'the-odds-api', snapshots: await store.sportsbookSnapshots({ provider: url.searchParams.get('provider') || 'the-odds-api', eventId: url.searchParams.get('eventId') || undefined, limit: Math.min(20000, Number(url.searchParams.get('limit')) || 1000) }), simulationOnly: true });
      if (req.method === 'GET' && url.pathname === '/api/market-data/markets') {
        const selectedProvider = url.searchParams.get('provider');
        if (selectedProvider && !marketDataProviders[selectedProvider]) return json(res, 400, { error: 'Provider must be kalshi or polymarket.' });
        const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 100));
        const queryText = url.searchParams.get('q') || '';
        if (!selectedProvider) return json(res, 200, { markets: await store.externalMarkets({ query: queryText, limit }) });
        const markets = await marketDataProviders[selectedProvider].listMarkets({ limit, query: queryText, status: url.searchParams.get('status') || undefined });
        await store.saveExternalMarkets(markets);
        return json(res, 200, { provider: selectedProvider, markets, fetchedAt: now() });
      }
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'market-data' && parts[3] === 'markets' && parts[5] === 'history') {
        const source = marketDataProviders[parts[2]];
        if (!source) return json(res, 400, { error: 'Provider must be kalshi or polymarket.' });
        const marketId = decodeURIComponent(parts[4]);
        const numericParam = (key) => {
          const raw = url.searchParams.get(key);
          if (raw == null || raw === '') return null;
          const value = Number(raw);
          if (!Number.isSafeInteger(value) || value < 0) throw Object.assign(new Error(`${key} must be a non-negative Unix timestamp.`), { statusCode: 400 });
          return value;
        };
        const start = numericParam('start');
        const end = numericParam('end');
        if (start != null && end != null && end <= start) return json(res, 400, { error: 'end must be later than start.' });
        const request = { marketId, start, end };
        if (parts[2] === 'kalshi') {
          request.seriesTicker = url.searchParams.get('seriesTicker');
          request.periodInterval = Number(url.searchParams.get('periodInterval')) || 60;
        } else {
          request.interval = url.searchParams.get('interval') || 'max';
          const bucketSeconds = url.searchParams.get('bucketSeconds');
          if (bucketSeconds != null) request.bucketSeconds = Number(bucketSeconds);
        }
        const fetched = await source.getHistory(request);
        await store.saveMarketPriceHistory(fetched);
        const points = await store.marketPriceHistory({ provider: parts[2], marketId, start, end, limit: 20000 });
        if (url.searchParams.get('format') === 'csv') return csv(res, points);
        return json(res, 200, { provider: parts[2], marketId, points, count: points.length, fetchedCount: fetched.length, fetchedAt: now(), source: source.name });
      }
      const chatResponse = await handleMatchChat({ req, url, parts, userId, isAuthenticated: req.isAuthenticated, readBody });
      if (chatResponse) return json(res, chatResponse.status, chatResponse.body);
      if (req.method === 'GET' && url.pathname === '/api/events') {
        const events = enrichEvents(await provider.getEvents());
        return json(res, 200, { provider: provider.name, events: url.searchParams.get('view') === 'list' ? events.map(toListEvent) : events });
      }
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'events' && parts[3] === 'markets') {
        const eventId = decodeURIComponent(parts[2]);
        return json(res, 200, { eventId, markets: await provider.getMarkets(eventId) });
      }
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'events' && parts[2]) {
        const event = await provider.getEvent(decodeURIComponent(parts[2]));
        return json(res, 200, { event: event ? toDetailEvent(enrichEvents([event])[0]) : null });
      }
      if (req.method === 'POST' && url.pathname === '/api/quotes') {
        const body = await readBody(req);
        replayAuditContext = { action: 'quote.rejected', entityId: body.quoteId || 'quote-request', userId, requestId: body.clientAttemptId || idFactory('REQ'), eventId: body.eventId, marketId: body.marketId || null, selectionId: body.selectionId || null, outcome: body.outcome, displayedSelection: body.displayedSelection || null, displayedOdds: body.displayedOdds ?? null };
        const providerSelection = body.marketId && body.selectionId ? `${body.eventId}:${body.marketId}:${body.selectionId}` : `${body.eventId}:${body.outcome}`;
        const quote = await provider.getQuote([providerSelection]);
        const event = await provider.getEvent(body.eventId);
        teamAssets.remember([event]);
        await store.addQuote(quote, event);
        await store.addAuditEvent({ id: idFactory('AUDIT'), action: 'quote.issued', entityId: quote.id, userId, runId: replay?.info().run?.id, requestId: replayAuditContext.requestId, eventId: quote.eventId, outcome: quote.outcome, displayedSelection: replayAuditContext.displayedSelection, displayedOdds: replayAuditContext.displayedOdds, quoteId: quote.id, odds: quote.odds, source: quote.source || provider.name, createdAt: now() });
        replayAuditContext = null;
        return json(res, 201, { quote });
      }
      const betScope = { environment: process.env.ROVVA_ENVIRONMENT || DEFAULT_BET_SCOPE.environment, executionSource: replay ? 'historical_replay' : DEFAULT_BET_SCOPE.executionSource };
      const operationResponse = (decision) => publicOperation(decision, publicBetWithAssets);
      // Stable replay of a terminal decision. The caller has already verified ownership by looking it up under the principal.
      const sendDecision = async (decision, { snapshot, fingerprint, requestId } = {}) => {
        replayAuditContext = null;
        if (decision.state === 'accepted') {
          const bet = decision.bet;
          if (fingerprint && bet && !duplicateMatchesRequest(bet, snapshot, fingerprint)) throw Object.assign(new Error('This idempotency key was already used for a different bet. Review the slip and submit with a new attempt.'), { statusCode: 409, code: CONFLICT_CODE });
          try { await store.addAuditEvent({ id: idFactory('AUDIT'), action: 'bet.idempotent_replay', entityId: bet.id, userId: bet.userId, requestId, idempotencyKey: decision.operationKey, requestFingerprint: fingerprint, quoteId: bet.quoteId, createdAt: now() }); } catch { /* A retry still returns the original accepted receipt if diagnostics are unavailable. */ }
          return json(res, 200, { duplicate: true, bet: publicBetWithAssets(bet), operation: operationResponse(decision), wallet: await store.serializeWallet(bet.userId) });
        }
        if (decision.state === 'rejected' && fingerprint && decision.requestFingerprint && decision.requestFingerprint !== fingerprint) throw Object.assign(new Error('This idempotency key was already used for a different bet. Review the slip and submit with a new attempt.'), { statusCode: 409, code: CONFLICT_CODE });
        const code = decision.state === 'cancelled' ? 'operation_cancelled' : decision.reasonCode;
        return json(res, decision.httpStatus || 409, { error: decision.message || 'This bet attempt was not accepted.', code, operation: operationResponse(decision) });
      };
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'bet-operations' && parts[2] && parts.length === 3) {
        let operationKey;
        try { operationKey = decodeURIComponent(parts[2]); }
        catch { return json(res, 400, { error: 'Invalid operation key.' }); }
        assertOperationKey(operationKey);
        // Owner-scoped and indexed. No decision means not_seen: the original request may still be in flight, so it is never terminal.
        const decision = await store.betOperation(userId, operationKey, betScope);
        return json(res, 200, { operation: decision ? operationResponse(decision) : { operationKey, state: 'not_seen', terminal: false, reasonCode: null, betId: null } });
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'bet-operations' && parts[2] && parts[3] === 'cancel' && parts.length === 4) {
        let operationKey;
        try { operationKey = decodeURIComponent(parts[2]); }
        catch { return json(res, 400, { error: 'Invalid operation key.' }); }
        assertOperationKey(operationKey);
        // Abandons an unresolved placement attempt only. An accepted ticket is returned unchanged; nothing is refunded here.
        const { decision, created } = await store.cancelBetOperation({ userId, scope: betScope, operationKey, reasonCode: CANCELLED_CODE, message: 'This placement attempt was cancelled before it was accepted.', at: now() });
        if (created) { try { await store.addAuditEvent({ id: idFactory('AUDIT'), action: 'bet.operation_cancelled', entityId: operationKey, userId, idempotencyKey: operationKey, createdAt: now() }); } catch { /* The decision is already durable. */ } }
        return json(res, 200, { operation: operationResponse(decision), cancelled: decision.state === 'cancelled' });
      }
      if (req.method === 'POST' && url.pathname === '/api/bets') {
        const body = await readBody(req);
        replayAuditContext = { action: 'bet.rejected', entityId: body.quoteId || 'bet-request', userId, requestId: body.clientAttemptId || idFactory('REQ'), eventId: body.eventId, marketId: body.marketId || null, selectionId: body.selectionId || null, outcome: body.outcome, displayedSelection: body.displayedSelection || null, displayedOdds: body.displayedOdds ?? null, quoteId: body.quoteId || null };
        const headerKey = req.headers['idempotency-key'];
        if (body.idempotencyKey && headerKey && body.idempotencyKey !== headerKey) throw Object.assign(new Error('Body and header idempotency keys do not match.'), { statusCode: 400 });
        const idempotencyKey = body.idempotencyKey || headerKey;
        if (!idempotencyKey) throw Object.assign(new Error('Idempotency-Key is required.'), { statusCode: 400 });
        assertOperationKey(idempotencyKey);
        const requestSnapshot = canonicalBetRequest(body);
        if (!Number.isSafeInteger(requestSnapshot.stakeMinor) || requestSnapshot.stakeMinor <= 0) throw Object.assign(new Error('Stake must be a positive amount.'), { statusCode: 422 });
        const requestFingerprint = betRequestFingerprint(requestSnapshot);
        replayAuditContext.idempotencyKey = idempotencyKey;
        const replayContext = { snapshot: requestSnapshot, fingerprint: requestFingerprint, requestId: replayAuditContext.requestId };
        // A decision that already exists is always answered first, before any fresh quote validation, so it survives expiry and restart.
        const prior = await store.betOperation(userId, idempotencyKey, betScope);
        if (prior) return await sendDecision(prior, replayContext);
        try {
          const bets = await store.bets(userId);
          const quote = await store.quote(body.quoteId);
          if (!quote || quote.eventId !== body.eventId || quote.outcome !== body.outcome || (body.marketId && quote.marketId !== body.marketId) || (body.selectionId && quote.selectionId !== body.selectionId)) throw betRejection('Quote is missing or does not match the selection.', 400, REJECTION_CODES.quoteMismatch);
          replayAuditContext.quoteId = quote.id;
          replayAuditContext.odds = quote.odds;
          if (!replay && Date.parse(quote.expiresAt) <= Date.parse(now())) throw betRejection('Quote expired. Refresh the odds and review the bet.', 409, REJECTION_CODES.quoteExpired);
          const event = await provider.getEvent(quote.eventId);
          const canonicalSelection = quote.selectionLabel || (quote.outcome === 'home' ? event.home : quote.outcome === 'away' ? event.away : quote.outcome === 'draw' ? 'Draw' : null);
          replayAuditContext.canonicalSelection = canonicalSelection;
          if (body.displayedSelection && body.displayedSelection !== canonicalSelection) throw betRejection('The displayed selection no longer matches the selected outcome. Review the slip; no bet was placed.', 409, REJECTION_CODES.selectionChanged);
          if (body.displayedOdds != null && Number(body.displayedOdds) !== Number(quote.odds)) throw betRejection('The displayed price changed. Review the updated odds; no bet was placed.', 409, REJECTION_CODES.priceChanged);
          // This product flow records fake-money demo bets locally. An odds feed
          // is not an execution venue: validate its current quote read-only and
          // never create a simulated/provider-side wager before the wallet commit.
          if (typeof provider.validateBetQuote === 'function') {
            try { await provider.validateBetQuote({ quoteId: quote.id, eventId: quote.eventId, outcome: quote.outcome, marketId: quote.marketId, selectionId: quote.selectionId, stake: body.stake }); }
            catch (error) { throw tagProviderQuoteRefusal(error); }
          }
          const wallet = await store.wallet(userId);
          let result;
          try { result = placeBet({ selection: { eventId: quote.eventId, outcome: quote.outcome, odds: quote.odds, marketId: quote.marketId, selectionId: quote.selectionId, marketType: quote.marketType, period: quote.period, line: quote.line, selectionLabel: quote.selectionLabel }, stake: body.stake, availableBalance: fromMinorUnits(wallet.balanceMinor), existingBets: bets, existingLedger: await store.ledger(userId), idFactory, idempotencyKey, now: now(), quoteId: quote.id }); }
          catch (error) { throw tagBetRefusal(error); }
          const bet = { ...result.bet, userId, requestFingerprint };
          const persisted = await store.acceptBetTransaction({ scope: betScope, bet, ledgerEntry: result.ledgerEntry, auditEvent: { id: idFactory('AUDIT'), action: 'bet.accepted', entityId: bet.id, runId: replay?.info().run?.id, requestId: replayAuditContext.requestId, userId, idempotencyKey, requestFingerprint, eventId: quote.eventId, marketId: quote.marketId, selectionId: quote.selectionId, outcome: quote.outcome, canonicalSelection, displayedSelection: replayAuditContext.displayedSelection, displayedOdds: replayAuditContext.displayedOdds, quoteId: quote.id, odds: quote.odds, execution: 'rovva_fake_money_demo', createdAt: now() } });
          if (persisted.declined) return await sendDecision(persisted.declined, replayContext);
          if (persisted.duplicate) return await sendDecision({ operationKey: idempotencyKey, state: 'accepted', bet: persisted.bet }, replayContext);
          replayAuditContext = null;
          return json(res, 201, { duplicate: false, bet: publicBetWithAssets(persisted.bet), operation: operationResponse({ operationKey: idempotencyKey, state: 'accepted', betId: persisted.bet.id, bet: persisted.bet, createdAt: persisted.bet.acceptedAt, resolvedAt: persisted.bet.acceptedAt }), wallet: await store.serializeWallet(userId), ledgerEntry: persisted.ledgerEntry });
        } catch (error) {
          tagBetRefusal(error);
          if (!error?.reasonCode) throw error;
          // Persist the refusal under the same locks acceptance uses. If another request accepted first, that ticket wins.
          const statusCode = error.statusCode || 422;
          const { decision, created } = await store.recordBetOperationRejection({ userId, scope: betScope, operationKey: idempotencyKey, requestFingerprint, reasonCode: error.reasonCode, message: error.message, httpStatus: statusCode, at: now() });
          if (created && replayAuditContext) {
            try { await store.addAuditEvent({ id: idFactory('AUDIT'), runId: replay?.info().run?.id, ...replayAuditContext, statusCode, reasonCode: error.reasonCode, reason: error.message, createdAt: now() }); } catch { /* The refusal decision is already durable. */ }
          }
          return await sendDecision(decision, replayContext);
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/bets') return json(res, 200, { bets: (await store.bets(userId)).map(publicBetWithAssets) });
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'bets' && parts[2] && parts.length === 3) {
        const bet = await store.bet(parts[2], userId);
        return bet ? json(res, 200, { bet: publicBetWithAssets(bet) }) : json(res, 404, { error: 'Bet not found.' });
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'bets' && parts[2] && parts[3] === 'cashout' && parts[4] === 'quote') {
        const bet = await store.bet(parts[2], userId);
        if (!bet) return json(res, 404, { error: 'Bet not found.' });
        const event = await provider.getEvent(bet.eventId);
        const offer = createCashOutOffer({ event, bet, quoteId: idFactory('CASHOUT'), now: Date.parse(now()) });
        cashOutOffers.set(offer.id, { ...offer, userId });
        return json(res, 201, { offer });
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'bets' && parts[2] && parts[3] === 'cashout' && parts.length === 4) {
        const body = await readBody(req);
        const bet = await store.bet(parts[2], userId);
        if (!bet) return json(res, 404, { error: 'Bet not found.' });
        const offer = cashOutOffers.get(body.quoteId);
        if (!offer || offer.userId !== userId || offer.betId !== bet.id || offer.consumed) throw Object.assign(new Error('Cash-out offer expired or is no longer available. Request a new offer.'), { statusCode: 409 });
        const event = await provider.getEvent(bet.eventId);
        if (!cashOutOfferIsCurrent(offer, event, bet, Date.parse(now()))) {
          cashOutOffers.delete(offer.id);
          throw Object.assign(new Error('The market changed or the offer expired. Request a fresh demo offer.'), { statusCode: 409 });
        }
        offer.consumed = true;
        const timestamp = now();
        const reason = `Demo cash-out accepted; quote ${offer.id}; current odds ${offer.currentOdds.toFixed(2)}; 5% illustrative haircut.`;
        const nextBet = { ...transitionBet(bet, 'cashed_out', { now: timestamp, reason }), settledAt: timestamp, settlementReason: reason, returnedAmountMinor: offer.amountMinor };
        const settlement = { id: idFactory('SET'), betId: bet.id, result: 'cashed_out', creditMinor: offer.amountMinor, createdAt: timestamp, reason };
        const wallet = await store.wallet(userId);
        const ledgerEntry = createLedgerEntry({ id: idFactory('TX'), betId: bet.id, type: 'cash_out', amountMinor: offer.amountMinor, balanceAfterMinor: wallet.balanceMinor + offer.amountMinor, createdAt: timestamp, description: 'Demo cash-out credit.' });
        const persisted = await store.settleBetTransaction({ bet: nextBet, settlement, ledgerEntry, auditEvent: { id: idFactory('AUDIT'), action: 'bet.demo_cashout', entityId: bet.id, createdAt: timestamp } });
        cashOutOffers.delete(offer.id);
        return json(res, 200, { bet: publicBetWithAssets(persisted.bet), settlement: persisted.settlement, wallet: await store.serializeWallet(userId), ledgerEntry: persisted.ledgerEntry });
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'bets' && parts[3] === 'settle') {
        const body = await readBody(req);
        const bet = await store.bet(parts[2], userId);
        if (!bet) return json(res, 404, { error: 'Bet not found.' });
        if (body.result === 'cashed_out') throw Object.assign(new Error('Use the expiring demo cash-out offer flow; manual settlement cannot choose a cash-out amount.'), { statusCode: 400 });
        if (!replay) {
          const configuredOperators = new Set(String(process.env.ROVVA_SETTLEMENT_OPERATOR_IDS || '').split(',').map(value => value.trim()).filter(Boolean));
          const authorized = options.isSettlementOperator
            ? await options.isSettlementOperator(authUser, req)
            : Boolean(authUser?.id && configuredOperators.has(authUser.id));
          if (!authorized) throw forbidden('Settlement requires an authorized operator account.');
        }
        const delivery = normalizeSettlementDelivery(body, bet, { environment: process.env.ROVVA_ENVIRONMENT || 'local', source: replay ? 'historical_replay' : 'rovva_internal_result' });
        const respond = async persisted => json(res, 200, { duplicate: Boolean(persisted.duplicate), delivery: persisted.delivery, bet: publicBet(persisted.bet), settlement: persisted.settlement, wallet: await store.serializeWallet(userId), ledgerEntry: persisted.ledgerEntry });
        const previous = await store.settlementReceipt(userId, bet.id, delivery);
        if (previous) return await respond(previous);
        if (['won', 'lost', 'void', 'cancelled', 'cashed_out', 'corrected'].includes(bet.status)) throw settlementConflict();
        if (replay) await replay.validateSettlement(bet, body.result);
        const wallet = await store.wallet(userId);
        try {
        const result = settleBetApplication({ bet, result: body.result, balance: fromMinorUnits(wallet.balanceMinor), existingLedger: await store.ledger(userId), idFactory, now: now(), reason: delivery.reason });
        const persisted = await store.settleBetTransaction({ bet: result.bet, settlement: result.settlement, ledgerEntry: result.ledgerEntry, delivery, auditEvent: { id: idFactory('AUDIT'), action: 'bet.settled', entityId: bet.id, userId, sourceResultId: delivery.sourceResultId, resultVersion: delivery.version, source: delivery.source, fingerprint: delivery.fingerprint, createdAt: now() } });
        return await respond(persisted);
        } catch (error) {
          // Another identical delivery can commit after the earlier lookup but
          // before application validation reads the ledger. Recover its receipt.
          const committed = await store.settlementReceipt(userId, bet.id, delivery);
          if (committed) return await respond(committed);
          throw error;
        }
      }
      if (url.pathname === '/api/operator/reconciliation' || /^\/api\/operator\/reconciliation\/[^/]+\/resolve$/.test(url.pathname)) {
        // Operators are listed by id; a development or simulation identity can only be an operator if it is named here, and never in production.
        const operatorIds = new Set(String(process.env.ROVVA_OPERATOR_IDS || '').split(',').map(value => value.trim()).filter(Boolean));
        const isOperator = options.isOperator ? await options.isOperator(authUser, req) : operatorIds.has(userId) && !(principal?.kind === 'development' && process.env.NODE_ENV === 'production');
        if (!isOperator) throw forbidden('Reconciliation requires an authorized operator account.');
        if (req.method === 'GET' && url.pathname === '/api/operator/reconciliation') {
          const status = url.searchParams.get('status') === 'resolved' ? 'resolved' : url.searchParams.get('status') === 'dismissed' ? 'dismissed' : 'open';
          return json(res, 200, { items: await store.reconciliationItems({ status }), status });
        }
      }
      if (req.method === 'GET' && url.pathname === '/api/wallet') return json(res, 200, { wallet: await store.serializeWallet(userId) });
      if (req.method === 'GET' && url.pathname === '/api/wallet/ledger') return json(res, 200, { ledger: await store.ledger(userId) });

      if (req.method === 'GET' && url.pathname === '/api/squads') return json(res, 200, { squads: await store.listSquads(userId) });
      if (req.method === 'POST' && url.pathname === '/api/squads') {
        const body = await readBody(req);
        if (!body.name || !String(body.name).trim()) return json(res, 400, { error: 'Squad name is required.' });
        const visibility = body.visibility === 'private' ? 'private' : 'public';
        const positionSharingMode = body.positionSharingMode === 'manual' ? 'manual' : 'all';
        const squad = await store.createSquad({ id: idFactory('squad'), ownerId: userId, name: String(body.name).trim(), description: body.description || '', visibility, avatarUrl: body.avatarUrl || null, positionSharingMode, createdAt: now() });
        return json(res, 201, { squad });
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'squads' && parts[2] === 'join') {
        const body = await readBody(req);
        if (!body.code) return json(res, 400, { error: 'Invite code is required.' });
        const squadId = await store.acceptSquadInvite(String(body.code).trim().toUpperCase(), userId);
        return json(res, 200, { squad: await store.squad(squadId) });
      }
      if (parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts.length === 3) {
        if (req.method === 'GET') { const { squad } = await loadSquadForViewer(store, parts[2], userId); return json(res, 200, { squad }); }
        if (req.method === 'PATCH') {
          const { squad } = await loadSquadForViewer(store, parts[2], userId);
          if (squad.ownerId !== userId) throw forbidden('Only the squad owner can change squad settings.');
          const body = await readBody(req);
          const patch = {};
          if (body.name !== undefined) patch.name = String(body.name).trim();
          if (body.description !== undefined) patch.description = body.description;
          if (body.visibility !== undefined) patch.visibility = body.visibility === 'private' ? 'private' : 'public';
          if (body.avatarUrl !== undefined) patch.avatarUrl = body.avatarUrl;
          if (body.positionSharingMode !== undefined) patch.positionSharingMode = body.positionSharingMode === 'manual' ? 'manual' : 'all';
          return json(res, 200, { squad: await store.updateSquad(parts[2], patch) });
        }
        if (req.method === 'DELETE') {
          const { squad } = await loadSquadForViewer(store, parts[2], userId);
          if (squad.ownerId !== userId) throw forbidden('Only the squad owner can delete this squad.');
          await store.deleteSquad(parts[2]);
          return json(res, 200, { deleted: true });
        }
      }
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts[3] === 'members' && parts.length === 4) {
        await loadSquadForViewer(store, parts[2], userId);
        return json(res, 200, { members: await store.squadMembers(parts[2]) });
      }
      if (parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts[3] === 'controls') {
        const { membership } = await loadSquadForViewer(store, parts[2], userId);
        if (!membership) throw forbidden('Only squad members can manage chat controls.');
        if (req.method === 'GET' && parts.length === 4) return json(res, 200, { controls: await store.squadControls(parts[2], userId) });
        if (parts.length === 6 && ['POST', 'DELETE'].includes(req.method) && ['block', 'mute'].includes(parts[5])) {
          const targetId = decodeURIComponent(parts[4]);
          if (targetId === userId) return json(res, 400, { error: 'You cannot control your own messages.' });
          if (!await store.squadMembership(parts[2], targetId)) throw notFound('Squad member not found.');
          return json(res, 200, await store.setSquadControl(parts[2], userId, targetId, parts[5], req.method === 'POST'));
        }
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts[3] === 'chat' && parts[4] && parts[5] === 'reports' && parts.length === 6) {
        const { membership } = await loadSquadForViewer(store, parts[2], userId);
        if (!membership) throw forbidden('Only squad members can report messages.');
        const post = await store.squadPost(parts[2], decodeURIComponent(parts[4]));
        if (!post || post.hiddenAt) throw notFound('Message not found.');
        if (post.userId === userId) return json(res, 400, { error: 'You cannot report your own message.' });
        const body = await readBody(req);
        const reason = String(body.reason || '').trim();
        if (!reason || reason.length > 500) return json(res, 400, { error: 'Give a reason of up to 500 characters.' });
        const report = await store.reportSquadPost({ id: idFactory('squad-report'), squadId: parts[2], postId: post.id, reporterId: userId, reason, createdAt: now() });
        return json(res, 201, { report: { id: report.id, status: report.status } });
      }
      if (parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts[3] === 'members' && parts[4] && parts.length === 5) {
        const { squad, membership } = await loadSquadForViewer(store, parts[2], userId);
        const targetUserId = decodeURIComponent(parts[4]);
        const actingRole = squad.ownerId === userId ? 'owner' : membership?.role;
        if (req.method === 'PATCH') {
          if (actingRole !== 'owner' && actingRole !== 'admin') throw forbidden('Only the owner or an admin can manage members.');
          if (targetUserId === squad.ownerId) throw forbidden('The squad owner’s role cannot be changed.');
          const body = await readBody(req);
          if (!['admin', 'member'].includes(body.role)) return json(res, 400, { error: 'Role must be admin or member.' });
          return json(res, 200, { member: await store.updateSquadMemberRole(parts[2], targetUserId, body.role) });
        }
        if (req.method === 'DELETE') {
          const isSelf = targetUserId === userId;
          if (!isSelf && actingRole !== 'owner' && actingRole !== 'admin') throw forbidden('Only the owner or an admin can remove members.');
          if (targetUserId === squad.ownerId) throw forbidden('The squad owner cannot be removed.');
          await store.removeSquadMember(parts[2], targetUserId);
          return json(res, 200, { removed: true });
        }
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts[3] === 'invites' && parts.length === 4) {
        const { squad, membership } = await loadSquadForViewer(store, parts[2], userId);
        const actingRole = squad.ownerId === userId ? 'owner' : membership?.role;
        if (actingRole !== 'owner' && actingRole !== 'admin') throw forbidden('Only the owner or an admin can create invites.');
        const code = randomUUID().slice(0, 8).toUpperCase();
        const invite = await store.createSquadInvite({ id: idFactory('invite'), squadId: parts[2], code, createdBy: userId, createdAt: now(), expiresAt: new Date(Date.now() + 7 * 86400000).toISOString() });
        return json(res, 201, { invite });
      }
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts[3] === 'invites' && parts.length === 4) {
        const { squad, membership } = await loadSquadForViewer(store, parts[2], userId);
        const actingRole = squad.ownerId === userId ? 'owner' : membership?.role;
        if (actingRole !== 'owner' && actingRole !== 'admin') throw forbidden('Only the owner or an admin can view invites.');
        return json(res, 200, { invites: await store.listSquadInvites(parts[2]) });
      }
      if (req.method === 'DELETE' && parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts[3] === 'invites' && parts[4] && parts.length === 5) {
        const { squad, membership } = await loadSquadForViewer(store, parts[2], userId);
        const actingRole = squad.ownerId === userId ? 'owner' : membership?.role;
        if (actingRole !== 'owner' && actingRole !== 'admin') throw forbidden('Only the owner or an admin can revoke invites.');
        const invite = await store.revokeSquadInvite(parts[2], decodeURIComponent(parts[4]));
        if (!invite) throw notFound('Invite not found.');
        return json(res, 200, { invite });
      }
      if (parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts.length === 4 && ['chat', 'positions'].includes(parts[3])) {
        const { squad, membership } = await loadSquadForViewer(store, parts[2], userId);
        if (parts[3] === 'chat' && req.method === 'GET') {
          const after = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0);
          const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50));
          const controls = userId && membership ? await store.squadControls(parts[2], userId) : [];
          const hiddenAuthors = new Set(controls.filter((row) => ['block', 'mute'].includes(row.kind)).map((row) => row.targetUserId));
          const messages = (await store.listSquadPosts(parts[2], { after, limit })).map((post) => post.hiddenAt || hiddenAuthors.has(post.userId)
            ? { id: post.id, seq: post.seq, squadId: parts[2], body: 'Message hidden', hidden: true, createdAt: post.createdAt }
            : localize(post, languageFrom(url)));
          return json(res, 200, { messages, cursor: messages.length ? messages.at(-1).seq : after });
        }
        if (parts[3] === 'positions' && req.method === 'GET') return json(res, 200, { positions: await store.squadPositions(parts[2]) });
        if (parts[3] === 'chat' && req.method === 'POST') {
          if (!membership) throw forbidden('Only squad members can post in chat.');
          const body = await readBody(req);
          const message = String(body.body || '').trim();
          if (!message) return json(res, 400, { error: 'Message is required.' });
          const minuteAgo = new Date(Date.now() - 60_000).toISOString();
          if (await store.recentSquadPostCount(parts[2], userId, minuteAgo) >= 20) return json(res, 429, { error: 'Too many squad messages. Try again shortly.' });
          let betId = body.betId || null;
          if (betId) {
            const bet = await store.bet(betId, userId);
            if (!bet) throw notFound('Position not found.');
          }
          const post = await store.createSquadPost({ id: idFactory('post'), squadId: squad.id, userId, betId, body: message.slice(0, 2000), translations: trustedTranslations(body.translations, req[SIM_INTERNAL] === true, 2000), createdAt: now() });
          return json(res, 201, { message: localize(post, languageFrom(url)) });
        }
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts[3] === 'positions' && parts[4] && parts.length === 5) {
        const { squad, membership } = await loadSquadForViewer(store, parts[2], userId);
        if (!membership) throw forbidden('Only squad members can share positions.');
        const bet = await store.bet(parts[4], userId);
        if (!bet) throw notFound('Position not found.');
        const body = await readBody(req);
        const post = await store.createSquadPost({ id: idFactory('post'), squadId: squad.id, userId, betId: bet.id, body: String(body.body || 'Shared a position with the squad.').slice(0, 2000), createdAt: now() });
        return json(res, 201, { message: post });
      }

      return json(res, 404, { error: 'Route not found.' });
    } catch (error) {
      const databaseFailure = /^[0-9A-Z]{5}$/.test(String(error?.code || ''));
      const statusCode = error?.statusCode || (databaseFailure ? 500 : 422);
      if (statusCode >= 500 || databaseFailure) {
        // Keep SQL/provider internals in the backend log, not in the public API response.
        console.error(`[api] ${req.method} ${new URL(req.url, 'http://127.0.0.1').pathname} failed (${statusCode}): ${error instanceof Error ? error.message : 'Request failed.'}`);
      }
      if (replayAuditContext) {
        try {
          await store.addAuditEvent({ id: idFactory('AUDIT'), runId: replay?.info().run?.id, ...replayAuditContext, statusCode, reason: error instanceof Error ? error.message : 'Request failed.', createdAt: now() });
        } catch { /* Preserve the original API error if audit persistence fails. */ }
      }
      const message = statusCode >= 500 ? 'A backend error occurred. Check the backend log for details.' : error instanceof Error ? error.message : 'Request failed.';
      const publicCode = error?.reasonCode || (['idempotency_conflict', 'invalid_operation_key', 'settlement_conflict', 'unsupported_settlement', 'settlement_version_unsupported', 'settlement_not_final', 'stake_hold_conflict'].includes(error?.code) ? error.code : undefined);
      return json(res, statusCode, publicCode ? { error: message, code: publicCode } : { error: message });
    }
  };
  // Serialize local replay operations so a restart cannot switch wallets halfway
  // through an in-flight bet and simultaneous settlement reads cannot double pay.
  let pending = Promise.resolve();
  // Only public market data is revalidated via ETag; account data is never marked cacheable.
  const withEncoding = (handle) => (req, res) => { res.privateEvidence = ['/api/operator/payments/investigation', '/api/operator/reconciliation/queue'].includes(String(req.url || '').split('?')[0]); res.acceptEncoding = req.headers?.['accept-encoding']; res.cacheable = req.method === 'GET' && /^\/api\/(events|chat\/previews)/.test(String(req.url || '')); res.ifNoneMatch = req.headers?.['if-none-match']; return handle(req, res); };
  const handler = withEncoding(replay ? (req, res) => { const work = pending.then(() => route(req, res)); pending = work.catch(() => {}); return work; } : route);
  handler.context = { store, provider, handleMatchChat, now, idFactory, handler, presence, typing }; // used by the optional chat simulation
  return handler;
}

export function createRovvaServer(options = {}) {
  const handler = createRovvaRequestHandler(options);
  const server = http.createServer(handler);
  server.ledgerSelfCheck = () => handler.context.store.ledgerSelfCheck?.();
  if (process.env.ROVVA_SIMULATION === '1') {
    const simulation = startSimulation(handler.context);
    server.on('close', () => simulation.stop());
  }
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.ROVVA_SERVER_PORT || 8787);
  const server = createRovvaServer();
  // Production refuses to start on a ledger that does not add up or was ever funded with fake money; development only warns.
  try { await server.ledgerSelfCheck(); } catch (error) { if (process.env.NODE_ENV === 'production') throw error; console.warn(`[ledger] self-check skipped: ${error.message}`); }
  const oddsMode = process.env.ROVVA_ODDS_MODE === 'external' && process.env.THE_ODDS_API_KEY ? 'external sportsbook feed enabled' : 'simulated sportsbook feed enabled';
  server.listen(port, '127.0.0.1', () => console.log(`Rovva Bet API listening at http://127.0.0.1:${port} (fake-money execution; ${oddsMode})`));
}
