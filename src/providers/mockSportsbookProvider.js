import { events } from '../data/fixtures.js';
import { assertProviderContract } from './contracts.js';

const OUTCOME_LABELS = { home: 'Home win', draw: 'Draw', away: 'Away win' };
const eventById = (id) => events.find((event) => event.id === id);
const liveClock = { now: () => new Date().toISOString() };

export function createMockSportsbookProvider({ clock = liveClock } = {}) {
  const quotes = new Map();
  const bets = new Map();
  const provider = {
    name: 'MockSportsbookProvider',
    mode: 'mock',
    live: false,
    async getEvents() { return events.map((event) => ({ ...event, odds: { ...event.odds } })); },
    async getEvent(eventId) { return eventById(eventId) || null; },
    async getMarkets(eventId) {
      const event = eventById(eventId);
      if (!event) return [];
      return Object.entries(event.odds).map(([outcome, odds]) => ({
        id: `market-${event.id}-result`, providerMarketId: `mock-market-${event.id}-result`, type: 'match_result',
        selectionId: `${event.id}:${outcome}`, providerSelectionId: `mock-${event.id}:${outcome}`,
        outcome, label: OUTCOME_LABELS[outcome], odds: Number(odds), eventId: event.id,
      }));
    },
    async getQuote(selectionIds = []) {
      const selectionId = selectionIds[0];
      const [eventId, outcome] = String(selectionId || '').split(':');
      const event = eventById(eventId);
      const odds = event?.odds?.[outcome];
      if (!event || !odds) throw new Error('Selection is not available.');
      const quote = { id: `QUOTE-${eventId}-${outcome}-${Date.now().toString(36)}`, version: 1, eventId, outcome, odds: Number(odds), quotedAt: clock.now(), expiresAt: new Date(new Date(clock.now()).getTime() + 60_000).toISOString() };
      quotes.set(quote.id, quote);
      return quote;
    },
    async validateBetQuote(request) {
      const quote = quotes.get(request.quoteId);
      if (!quote || new Date(quote.expiresAt) <= new Date(clock.now())) throw new Error('Quote expired.');
      return { valid: true, quote };
    },
    async placeBet(request) {
      const { quote } = await this.validateBetQuote(request);
      const providerBetId = `MOCK-BET-${Date.now().toString(36).toUpperCase()}`;
      bets.set(providerBetId, { providerBetId, request, status: 'accepted', acceptedAt: clock.now() });
      return { providerBetId, status: 'accepted', acceptedAt: clock.now(), quote };
    },
    async getBetStatus(providerBetId) { return bets.get(providerBetId) || null; },
    async getResults(eventId) {
      const event = eventById(eventId);
      if (!event) return null;
      return { eventId, status: event.status === 'final' ? 'final' : 'scheduled', homeScore: null, awayScore: null, fetchedAt: clock.now(), provider: 'mock' };
    },
  };
  return assertProviderContract(provider);
}
