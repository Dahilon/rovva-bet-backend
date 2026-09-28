import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createMockSportsbookProvider } from '../src/providers/mockSportsbookProvider.js';
import { createDevelopmentStore } from './store.js';
import { createPostgresStore } from './postgresStore.js';
import { placeBet } from '../src/application/placeBet.js';
import { settleBetApplication } from '../src/application/settleBet.js';
import { fromMinorUnits } from '../src/domain/money.js';
import { createSupabaseAuthenticator, requireAuthenticatedUser } from './auth.js';

export const REAL_MONEY_ENABLED = false;

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Idempotency-Key, Authorization', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
  res.end(JSON.stringify(payload));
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

function createDefaultStore() {
  if (process.env.ROVVA_DB_MODE === 'json') return createDevelopmentStore();
  return createPostgresStore({ connectionString: process.env.DATABASE_URL || 'postgres://rovva:rovva_dev_password@127.0.0.1:5433/rovva_dev' });
}

export function createRovvaRequestHandler({ store = createDefaultStore(), provider = createMockSportsbookProvider(), authenticate = createSupabaseAuthenticator() } = {}) {
  if (REAL_MONEY_ENABLED !== false) throw new Error('Real-money functionality must remain disabled.');
  const idFactory = (prefix) => `${prefix}-${randomUUID()}`;
  const now = () => new Date().toISOString();
  const route = async (req, res) => {
    if (req.method === 'OPTIONS') return json(res, 204, {});
      const url = new URL(req.url, 'http://127.0.0.1');
      const parts = url.pathname.split('/').filter(Boolean);
      try {
      const protectedRoute = url.pathname === '/api/auth/me' || url.pathname.startsWith('/api/wallet') || url.pathname.startsWith('/api/bets');
      const suppliedToken = Boolean(req.headers.authorization);
      const authUser = await authenticate(req);
      if (authUser) await store.upsertUser({ id: authUser.id, name: authUser.user_metadata?.full_name || authUser.user_metadata?.name || authUser.email || 'Rovva player', email: authUser.email, phone: authUser.phone, authProvider: authUser.app_metadata?.provider || 'oauth', authSubject: authUser.id });
      if (protectedRoute && (process.env.ROVVA_AUTH_MODE === 'required' || suppliedToken)) requireAuthenticatedUser(authUser);
      const userId = authUser?.id || 'demo-user';
      if (req.method === 'GET' && url.pathname === '/api/auth/me') {
        const user = requireAuthenticatedUser(authUser);
        return json(res, 200, { user: { id: user.id, email: user.email || null, phone: user.phone || null, userMetadata: user.user_metadata || {} } });
      }
      if (req.method === 'GET' && url.pathname === '/health') return json(res, 200, { ok: true, realMoneyEnabled: REAL_MONEY_ENABLED, provider: provider.name });
      if (req.method === 'GET' && url.pathname === '/api/events') return json(res, 200, { provider: provider.name, events: await provider.getEvents() });
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'events' && parts[3] === 'markets') return json(res, 200, { eventId: parts[2], markets: await provider.getMarkets(parts[2]) });
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'events' && parts[2]) return json(res, 200, { event: await provider.getEvent(parts[2]) });
      if (req.method === 'POST' && url.pathname === '/api/quotes') {
        const body = await readBody(req);
        const quote = await provider.getQuote([`${body.eventId}:${body.outcome}`]);
        const event = await provider.getEvent(body.eventId);
        await store.addQuote(quote, event);
        return json(res, 201, { quote });
      }
      if (req.method === 'POST' && url.pathname === '/api/bets') {
        const body = await readBody(req);
        const idempotencyKey = body.idempotencyKey || req.headers['idempotency-key'];
        if (!idempotencyKey) return json(res, 400, { error: 'Idempotency-Key is required.' });
        const bets = await store.bets(userId);
        const duplicate = bets.find((bet) => bet.idempotencyKey === idempotencyKey);
        if (duplicate) return json(res, 200, { duplicate: true, bet: publicBet(duplicate), wallet: await store.serializeWallet(userId) });
        const quote = await store.quote(body.quoteId);
        if (!quote || quote.eventId !== body.eventId || quote.outcome !== body.outcome) return json(res, 400, { error: 'Quote is missing or does not match the selection.' });
        const providerBet = await provider.placeBet({ quoteId: quote.id, eventId: quote.eventId, outcome: quote.outcome, stake: body.stake });
        const wallet = await store.wallet(userId);
        const result = placeBet({ selection: { eventId: quote.eventId, outcome: quote.outcome, odds: quote.odds }, stake: body.stake, availableBalance: fromMinorUnits(wallet.balanceMinor), existingBets: bets, existingLedger: await store.ledger(userId), idFactory, idempotencyKey, now: now(), providerBetId: providerBet.providerBetId, quoteId: quote.id });
        const bet = { ...result.bet, userId };
        const persisted = await store.acceptBetTransaction({ bet, ledgerEntry: result.ledgerEntry, auditEvent: { id: idFactory('AUDIT'), action: 'bet.accepted', entityId: bet.id, createdAt: now() } });
        return json(res, 201, { duplicate: false, bet: publicBet(persisted.bet), wallet: await store.serializeWallet(userId), ledgerEntry: persisted.ledgerEntry });
      }
      if (req.method === 'GET' && url.pathname === '/api/bets') return json(res, 200, { bets: (await store.bets(userId)).map(publicBet) });
      if (req.method === 'GET' && parts[0] === 'api' && parts[1] === 'bets' && parts[2] && parts.length === 3) {
        const bet = await store.bet(parts[2], userId);
        return bet ? json(res, 200, { bet: publicBet(bet) }) : json(res, 404, { error: 'Bet not found.' });
      }
      if (req.method === 'POST' && parts[0] === 'api' && parts[1] === 'bets' && parts[3] === 'settle') {
        const body = await readBody(req);
        const bet = await store.bet(parts[2], userId);
        if (!bet) return json(res, 404, { error: 'Bet not found.' });
        const wallet = await store.wallet(userId);
        const result = settleBetApplication({ bet, result: body.result, balance: fromMinorUnits(wallet.balanceMinor), existingLedger: await store.ledger(userId), idFactory, now: now(), reason: body.reason });
        const persisted = await store.settleBetTransaction({ bet: result.bet, settlement: result.settlement, ledgerEntry: result.ledgerEntry, auditEvent: { id: idFactory('AUDIT'), action: 'bet.settled', entityId: bet.id, createdAt: now() } });
        return json(res, 200, { bet: publicBet(persisted.bet), settlement: persisted.settlement, wallet: await store.serializeWallet(userId), ledgerEntry: persisted.ledgerEntry });
      }
      if (req.method === 'GET' && url.pathname === '/api/wallet') return json(res, 200, { wallet: await store.serializeWallet(userId) });
      if (req.method === 'GET' && url.pathname === '/api/wallet/ledger') return json(res, 200, { ledger: await store.ledger(userId) });
      return json(res, 404, { error: 'Route not found.' });
    } catch (error) {
      return json(res, error?.statusCode || 422, { error: error instanceof Error ? error.message : 'Request failed.' });
    }
  };
  return route;
}

export function createRovvaServer(options = {}) {
  return http.createServer(createRovvaRequestHandler(options));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.ROVVA_SERVER_PORT || 8787);
  const server = createRovvaServer();
  server.listen(port, '127.0.0.1', () => console.log(`Rovva Bet API listening at http://127.0.0.1:${port} (mock provider, real money disabled)`));
}
