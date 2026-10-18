import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createCashOutOffer, cashOutOfferIsCurrent } from '../src/application/cashOut.js';
import { createDevelopmentStore } from '../server/store.js';
import { createRovvaRequestHandler } from '../server/index.js';

const bet = { id: 'bet-1', eventId: 'match-1', outcome: 'home', marketType: 'MATCH_RESULT', status: 'accepted', stakeMinor: 1000, potentialReturnMinor: 2000 };
const event = { id: 'match-1', home: 'Home', away: 'Away', status: 'scheduled', odds: { home: 2, draw: 3, away: 4 }, marketStatus: 'open', marketAvailable: true, marketStateVerified: true };

test('cash-out offer derives a bounded demo amount from current odds and expires quickly', () => {
  const offer = createCashOutOffer({ event, bet, quoteId: 'offer-1', now: 1000 });
  assert.equal(offer.amountMinor, 950);
  assert.equal(offer.currentOdds, 2);
  assert.equal(offer.simulationOnly, true);
  assert.equal(Date.parse(offer.expiresAt) - Date.parse(offer.issuedAt), 20_000);
  assert.equal(cashOutOfferIsCurrent(offer, event, bet, 2000), true);
  assert.equal(cashOutOfferIsCurrent(offer, event, bet, 21_000), false);
  assert.equal(cashOutOfferIsCurrent(offer, { ...event, odds: { ...event.odds, home: 1.8 } }, bet, 2000), false);
});

test('cash-out is paused for unavailable, unverified live, and non-1X2 markets', () => {
  assert.throws(() => createCashOutOffer({ event: { ...event, marketAvailable: false }, bet, quoteId: 'x' }), /market is suspended/i);
  assert.throws(() => createCashOutOffer({ event: { ...event, status: 'live', marketStateVerified: false }, bet, quoteId: 'x' }), /market is suspended|Live match state is not verified/i);
  assert.throws(() => createCashOutOffer({ event, bet: { ...bet, marketType: 'PLAYER_PROP' }, quoteId: 'x' }), /current quote is not available/i);
});

function apiRequest(handler) {
  return async (url, body) => {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    Object.assign(req, { url, method: body ? 'POST' : 'GET', headers: {} });
    let status, payload;
    await handler(req, { writeHead(code) { status = code; }, end(value) { payload = JSON.parse(value); } });
    return { status, ...payload };
  };
}

test('HTTP cash-out requires a fresh offer, credits its exact amount once, and records the settlement', async () => {
  let currentEvent = { ...event, odds: { ...event.odds } };
  let version = 0;
  const provider = {
    async getEvents() { return [currentEvent]; },
    async getEvent(id) { return id === currentEvent.id ? currentEvent : null; },
    async getQuote() { return { id: `q-${++version}`, version, eventId: currentEvent.id, outcome: 'home', odds: currentEvent.odds.home, quotedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }; },
    async placeBet() { return { providerBetId: 'provider-bet', status: 'accepted' }; },
  };
  const store = createDevelopmentStore({ persist: false });
  const request = apiRequest(createRovvaRequestHandler({ provider, store, authenticate: async () => ({ id: 'demo-user' }) }));
  const { quote } = await request('/api/quotes', { eventId: event.id, outcome: 'home' });
  const placed = await request('/api/bets', { eventId: event.id, outcome: 'home', quoteId: quote.id, stake: 10, idempotencyKey: 'cashout-test-bet' });
  assert.equal(placed.status, 201);

  const { offer } = await request(`/api/bets/${placed.bet.id}/cashout/quote`, {});
  assert.equal(offer.amount, 9.5);
  const accepted = await request(`/api/bets/${placed.bet.id}/cashout`, { quoteId: offer.id });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.bet.status, 'cashed_out');
  assert.equal(accepted.bet.returnedAmount, 9.5);
  assert.equal(accepted.settlement.creditMinor, offer.amountMinor);
  assert.equal(accepted.wallet.balance, 999.5);
  assert.equal(accepted.ledgerEntry.type, 'cash_out');
  const duplicate = await request(`/api/bets/${placed.bet.id}/cashout`, { quoteId: offer.id });
  assert.equal(duplicate.status, 409);
  assert.equal(store.state.settlements.length, 1);
});

test('HTTP cash-out rejects acceptance if market price changes after quote', async () => {
  let currentEvent = { ...event, odds: { ...event.odds } };
  const provider = { async getEvents() { return [currentEvent]; }, async getEvent(id) { return id === currentEvent.id ? currentEvent : null; }, async getQuote() { return { id: 'q-stale', version: 1, eventId: event.id, outcome: 'home', odds: 2, quotedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }; }, async placeBet() { return { providerBetId: 'provider-bet', status: 'accepted' }; } };
  const store = createDevelopmentStore({ persist: false });
  const request = apiRequest(createRovvaRequestHandler({ provider, store, authenticate: async () => ({ id: 'demo-user' }) }));
  const { quote } = await request('/api/quotes', { eventId: event.id, outcome: 'home' });
  const placed = await request('/api/bets', { eventId: event.id, outcome: 'home', quoteId: quote.id, stake: 10, idempotencyKey: 'cashout-stale-bet' });
  const { offer } = await request(`/api/bets/${placed.bet.id}/cashout/quote`, {});
  currentEvent = { ...currentEvent, odds: { ...currentEvent.odds, home: 1.75 } };
  const result = await request(`/api/bets/${placed.bet.id}/cashout`, { quoteId: offer.id });
  assert.equal(result.status, 409);
  assert.equal(store.state.bets[0].status, 'accepted');
  assert.equal(store.state.settlements.length, 0);
});
