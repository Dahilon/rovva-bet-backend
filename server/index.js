import http from 'node:http';
import zlib from 'node:zlib';
import fs from 'node:fs';
import { createTeamAssets } from './teamAssets.js';
import { createHash, randomUUID } from 'node:crypto';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';
import { createDevelopmentStore } from './store.js';
import { createPostgresStore } from './postgresStore.js';
import { placeBet } from '../src/application/placeBet.js';
import { settleBetApplication } from '../src/application/settleBet.js';
import { fromMinorUnits } from '../src/domain/money.js';
import { createSupabaseAuthenticator, requireAuthenticatedUser } from './auth.js';
import { createMarketDataProviders, marketDataProviderInfo } from '../src/providers/marketDataProviders.js';
import { createTheOddsApiProvider } from '../src/providers/theOddsApiProvider.js';
import { createSimulatedSportsbookProvider } from '../src/providers/simulatedSportsbookProvider.js';
import { createHistoricalReplay } from './historicalReplay.js';
import { toDetailEvent, toListEvent } from './eventViews.js';
import { createMatchChat } from './matchChat.js';
import { startSimulation } from './sim/start.js';
import { SIM_INTERNAL, simulatedUserFrom } from './sim/trust.js';
import { languageFrom, localize, trustedTranslations } from './localize.js';

export const REAL_MONEY_ENABLED = false;

const CORS_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS', 'Access-Control-Expose-Headers': 'ETag' };
const COMPRESS_MIN_BYTES = 1024;

// Customers pay for every byte, so JSON is compressed whenever the client advertises support.
// Responses to clients that send no Accept-Encoding (tests, scripts) stay plain.
function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  const accepted = String(res.acceptEncoding || '');
  const encoding = body.length < COMPRESS_MIN_BYTES ? null : /\bbr\b/.test(accepted) ? 'br' : /\bgzip\b/.test(accepted) ? 'gzip' : null;
  const headers = { 'Content-Type': 'application/json; charset=utf-8', ...CORS_HEADERS, Vary: 'Accept-Encoding' };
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

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1_000_000) throw new Error('Request body is too large.');
  }
  if (!body) return {};
  try { return JSON.parse(body); } catch { throw new Error('Request body must be valid JSON.'); }
}

function publicBet(bet) {
  return { ...bet, stake: fromMinorUnits(bet.stakeMinor), potentialReturn: fromMinorUnits(bet.potentialReturnMinor) };
}

function forbidden(message) { return Object.assign(new Error(message), { statusCode: 403 }); }
function notFound(message) { return Object.assign(new Error(message), { statusCode: 404 }); }

async function loadSquadForViewer(store, squadId, userId) {
  const squad = await store.squad(squadId);
  if (!squad) throw notFound('Squad not found.');
  if (squad.visibility === 'private') {
    const membership = await store.squadMembership(squadId, userId);
    if (!membership) throw notFound('Squad not found.');
    return { squad, membership };
  }
  const membership = await store.squadMembership(squadId, userId);
  return { squad, membership };
}

function createDefaultStore() {
  if (process.env.ROVVA_DB_MODE === 'json') return createDevelopmentStore();
  return createPostgresStore({ connectionString: process.env.DATABASE_URL || 'postgres://rovva:rovva_dev_password@127.0.0.1:5433/rovva_dev' });
}

function createDefaultSportsbookProvider() {
  const fallback = createMockSportsbookProvider();
  const feed = process.env.THE_ODDS_API_KEY ? createTheOddsApiProvider() : null;
  return createSimulatedSportsbookProvider({ feed, fallback });
}

export function createRovvaRequestHandler(options = {}) {
  const replay = options.replay || (process.env.ROVVA_DATA_MODE === 'historical' && !options.provider && !options.store ? createHistoricalReplay() : null);
  const store = options.store || replay?.store || createDefaultStore();
  const provider = options.provider || replay?.provider || createDefaultSportsbookProvider();
  const teamAssets = options.teamAssets || createTeamAssets();
  const enrichEvents = events => { teamAssets.remember(events); return events.map(event => teamAssets.enrich(event)); };
  const publicBetWithAssets = bet => ({ ...publicBet(bet), eventSnapshot: teamAssets.event(bet.eventId) });
  const marketDataProviders = options.marketDataProviders || createMarketDataProviders();
  const sportsbookFeed = options.sportsbookFeed || createTheOddsApiProvider();
  const authenticate = options.authenticate || createSupabaseAuthenticator();
  if (REAL_MONEY_ENABLED !== false) throw new Error('Real-money functionality must remain disabled.');
  const idFactory = (prefix) => `${prefix}-${randomUUID()}`;
  const now = replay?.now || (() => new Date().toISOString());
  // Replay runs on a clock that moves 60x faster than real time, so "recently active" must stretch with it.
  const presence = new Map(); // matchId -> how many simulated people are in the room right now (empty unless the simulation runs)
  const typing = new Map(); // matchId -> Map(name -> when they stop showing as typing), filled by the simulation and by real users' typing pings
  const handleMatchChat = createMatchChat({ store, idFactory, now, provider, activeWindowMs: replay ? 60 * 10 * 60_000 : undefined, clock: options.chatClock, presence, typing });
  const route = async (req, res) => {
    if (req.method === 'OPTIONS') return json(res, 204, {});
      const url = new URL(req.url, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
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
      if (req.method === 'POST' && url.pathname === '/api/replay/control') {
        if (!replay) return json(res, 409, { error: 'Start the backend with npm run replay.' });
        return json(res, 200, replay.control(await readBody(req)));
      }
      const protectedRoute = url.pathname === '/api/auth/me' || url.pathname.startsWith('/api/wallet') || url.pathname.startsWith('/api/bets') || url.pathname.startsWith('/api/squads');
      const suppliedToken = Boolean(req.headers.authorization);
      const authUser = await authenticate(req);
      if (authUser) await store.upsertUser({ id: authUser.id, name: authUser.user_metadata?.full_name || authUser.user_metadata?.name || authUser.email || 'Rovva player', email: authUser.email, phone: authUser.phone, authProvider: authUser.app_metadata?.provider || 'oauth', authSubject: authUser.id });
      const simulatedUser = simulatedUserFrom(req); // only set by the in-process simulation, never from the network
      if (protectedRoute && !simulatedUser && (process.env.ROVVA_AUTH_MODE === 'required' || suppliedToken)) requireAuthenticatedUser(authUser);
      req.user = authUser || null;
      req.userId = authUser?.id || simulatedUser || 'demo-user';
      req.isAuthenticated = Boolean(authUser) || Boolean(simulatedUser);
      const userId = req.userId;
      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        const user = requireAuthenticatedUser(authUser);
        return json(res, 200, { user: { id: user.id, email: user.email || null, phone: user.phone || null, userMetadata: user.user_metadata || {} } });
      }
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, realMoneyEnabled: REAL_MONEY_ENABLED, provider: provider.name });
      if (req.method === 'GET' && url.pathname === '/api/market-data/providers') return json(res, 200, { providers: marketDataProviderInfo() });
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
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'events' && parts[3] === 'markets') return json(res, 200, { eventId: parts[2], markets: await provider.getMarkets(parts[2]) });
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'events' && parts[2]) {
        const event = await provider.getEvent(parts[2]);
        return json(res, 200, { event: event ? toDetailEvent(enrichEvents([event])[0]) : null });
      }
      if (req.method === 'POST' && url.pathname === '/api/quotes') {
        const body = await readBody(req);
        replayAuditContext = { action: 'quote.rejected', requestId: body.clientAttemptId || idFactory('REQ'), eventId: body.eventId, marketId: body.marketId || null, selectionId: body.selectionId || null, outcome: body.outcome, displayedSelection: body.displayedSelection || null, displayedOdds: body.displayedOdds ?? null };
        const providerSelection = body.marketId && body.selectionId ? `${body.eventId}:${body.marketId}:${body.selectionId}` : `${body.eventId}:${body.outcome}`;
        const quote = await provider.getQuote([providerSelection]);
        const event = await provider.getEvent(body.eventId);
        teamAssets.remember([event]);
        await store.addQuote(quote, event);
        if (replay) await store.addAuditEvent({ id: idFactory('AUDIT'), action: 'quote.issued', runId: replay.info().run?.id, requestId: replayAuditContext.requestId, eventId: quote.eventId, outcome: quote.outcome, displayedSelection: replayAuditContext.displayedSelection, displayedOdds: replayAuditContext.displayedOdds, quoteId: quote.id, odds: quote.odds, createdAt: now() });
        replayAuditContext = null;
        return json(res, 201, { quote });
      }
      if (req.method === 'POST' && url.pathname === '/api/bets') {
        const body = await readBody(req);
        replayAuditContext = { action: 'bet.rejected', requestId: body.clientAttemptId || idFactory('REQ'), eventId: body.eventId, marketId: body.marketId || null, selectionId: body.selectionId || null, outcome: body.outcome, displayedSelection: body.displayedSelection || null, displayedOdds: body.displayedOdds ?? null, quoteId: body.quoteId || null };
        const idempotencyKey = body.idempotencyKey || req.headers['idempotency-key'];
        if (!idempotencyKey) throw Object.assign(new Error('Idempotency-Key is required.'), { statusCode: 400 });
        const bets = await store.bets(userId);
        const duplicate = bets.find((bet) => bet.idempotencyKey === idempotencyKey);
        if (duplicate) { replayAuditContext = null; return json(res, 200, { duplicate: true, bet: publicBetWithAssets(duplicate), wallet: await store.serializeWallet(userId) }); }
        const quote = await store.quote(body.quoteId);
        if (!quote || quote.eventId !== body.eventId || quote.outcome !== body.outcome || (body.marketId && quote.marketId !== body.marketId) || (body.selectionId && quote.selectionId !== body.selectionId)) throw Object.assign(new Error('Quote is missing or does not match the selection.'), { statusCode: 400 });
        replayAuditContext.quoteId = quote.id;
        replayAuditContext.odds = quote.odds;
        const event = await provider.getEvent(quote.eventId);
        const canonicalSelection = quote.selectionLabel || (quote.outcome === 'home' ? event.home : quote.outcome === 'away' ? event.away : quote.outcome === 'draw' ? 'Draw' : null);
        replayAuditContext.canonicalSelection = canonicalSelection;
        if (body.displayedSelection && body.displayedSelection !== canonicalSelection) throw Object.assign(new Error('The displayed selection no longer matches the selected outcome. Review the slip; no bet was placed.'), { statusCode: 409 });
        if (body.displayedOdds != null && Number(body.displayedOdds) !== Number(quote.odds)) throw Object.assign(new Error('The displayed price changed. Review the updated odds; no bet was placed.'), { statusCode: 409 });
        const providerBet = await provider.placeBet({ quoteId: quote.id, eventId: quote.eventId, outcome: quote.outcome, marketId: quote.marketId, selectionId: quote.selectionId, stake: body.stake });
        const wallet = await store.wallet(userId);
        const result = placeBet({ selection: { eventId: quote.eventId, outcome: quote.outcome, odds: quote.odds, marketId: quote.marketId, selectionId: quote.selectionId, marketType: quote.marketType, period: quote.period, line: quote.line, selectionLabel: quote.selectionLabel }, stake: body.stake, availableBalance: fromMinorUnits(wallet.balanceMinor), existingBets: bets, existingLedger: await store.ledger(userId), idFactory, idempotencyKey, now: now(), providerBetId: providerBet.providerBetId, quoteId: quote.id });
        const bet = { ...result.bet, userId };
        const persisted = await store.acceptBetTransaction({ bet, ledgerEntry: result.ledgerEntry, auditEvent: { id: idFactory('AUDIT'), action: 'bet.accepted', entityId: bet.id, runId: replay?.info().run?.id, requestId: replayAuditContext.requestId, eventId: quote.eventId, outcome: quote.outcome, canonicalSelection, displayedSelection: replayAuditContext.displayedSelection, displayedOdds: replayAuditContext.displayedOdds, quoteId: quote.id, odds: quote.odds, createdAt: now() } });
        replayAuditContext = null;
        if (persisted.duplicate) return json(res, 200, { duplicate: true, bet: publicBetWithAssets(persisted.bet), wallet: await store.serializeWallet(userId) });
        return json(res, 201, { duplicate: false, bet: publicBetWithAssets(persisted.bet), wallet: await store.serializeWallet(userId), ledgerEntry: persisted.ledgerEntry });
      }
      if (req.method === 'GET' && url.pathname === '/api/bets') return json(res, 200, { bets: (await store.bets(userId)).map(publicBetWithAssets) });
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'bets' && parts[2] && parts.length === 3) {
        const bet = await store.bet(parts[2], userId);
        return bet ? json(res, 200, { bet: publicBetWithAssets(bet) }) : json(res, 404, { error: 'Bet not found.' });
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'bets' && parts[3] === 'settle') {
        const body = await readBody(req);
        const bet = await store.bet(parts[2], userId);
        if (!bet) return json(res, 404, { error: 'Bet not found.' });
        if (replay) await replay.validateSettlement(bet, body.result);
        const wallet = await store.wallet(userId);
        const result = settleBetApplication({ bet, result: body.result, balance: fromMinorUnits(wallet.balanceMinor), existingLedger: await store.ledger(userId), idFactory, now: now(), reason: body.reason });
        const persisted = await store.settleBetTransaction({ bet: result.bet, settlement: result.settlement, ledgerEntry: result.ledgerEntry, auditEvent: { id: idFactory('AUDIT'), action: 'bet.settled', entityId: bet.id, createdAt: now() } });
        return json(res, 200, { bet: publicBet(persisted.bet), settlement: persisted.settlement, wallet: await store.serializeWallet(userId), ledgerEntry: persisted.ledgerEntry });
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
        const invite = await store.createSquadInvite({ id: idFactory('invite'), squadId: parts[2], code, createdBy: userId, createdAt: now() });
        return json(res, 201, { invite });
      }
      if (parts[0] === 'api' && parts[1] === 'squads' && parts[2] && parts.length === 4 && ['chat', 'positions'].includes(parts[3])) {
        const { squad, membership } = await loadSquadForViewer(store, parts[2], userId);
        if (parts[3] === 'chat' && req.method === 'GET') {
          const after = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0);
          const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '50', 10) || 50));
          const messages = (await store.listSquadPosts(parts[2], { after, limit })).map((post) => localize(post, languageFrom(url)));
          return json(res, 200, { messages, cursor: messages.length ? messages.at(-1).seq : after });
        }
        if (parts[3] === 'positions' && req.method === 'GET') return json(res, 200, { positions: await store.squadPositions(parts[2]) });
        if (parts[3] === 'chat' && req.method === 'POST') {
          if (!membership) throw forbidden('Only squad members can post in chat.');
          const body = await readBody(req);
          const message = String(body.body || '').trim();
          if (!message) return json(res, 400, { error: 'Message is required.' });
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
      if (replay && replayAuditContext) {
        try {
          await store.addAuditEvent({ id: idFactory('AUDIT'), action: replayAuditContext.action, runId: replay.info().run?.id, ...replayAuditContext, statusCode: error?.statusCode || 422, reason: error instanceof Error ? error.message : 'Request failed.', createdAt: now() });
        } catch { /* Preserve the original API error if local audit persistence fails. */ }
      }
      return json(res, error?.statusCode || 422, { error: error instanceof Error ? error.message : 'Request failed.' });
    }
  };
  // Serialize local replay operations so a restart cannot switch wallets halfway
  // through an in-flight bet and simultaneous settlement reads cannot double pay.
  let pending = Promise.resolve();
  // Only public market data is revalidated via ETag; account data is never marked cacheable.
  const withEncoding = (handle) => (req, res) => { res.acceptEncoding = req.headers?.['accept-encoding']; res.cacheable = req.method === 'GET' && /^\/api\/(events|chat\/previews)/.test(String(req.url || '')); res.ifNoneMatch = req.headers?.['if-none-match']; return handle(req, res); };
  const handler = withEncoding(replay ? (req, res) => { const work = pending.then(() => route(req, res)); pending = work.catch(() => {}); return work; } : route);
  handler.context = { store, provider, handleMatchChat, now, idFactory, handler, presence, typing }; // used by the optional chat simulation
  return handler;
}

export function createRovvaServer(options = {}) {
  const handler = createRovvaRequestHandler(options);
  const server = http.createServer(handler);
  if (process.env.ROVVA_SIMULATION === '1') {
    const simulation = startSimulation(handler.context);
    server.on('close', () => simulation.stop());
  }
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.ROVVA_SERVER_PORT || 8787);
  const server = createRovvaServer();
  server.listen(port, '127.0.0.1', () => console.log(`Rovva Bet API listening at http://127.0.0.1:${port} (fake-money execution; ${process.env.THE_ODDS_API_KEY ? 'external sportsbook feed enabled' : 'demo sportsbook feed enabled'})`));
}
