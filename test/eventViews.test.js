import test from 'node:test';
import assert from 'node:assert/strict';
import { downsampleHistory, roundHistory, toDetailEvent, toListEvent } from '../server/eventViews.js';

const history = Array.from({ length: 400 }, (_, index) => ({ time: 1000 + index, home: 60 + Math.sin(index / 20) * 3 + (index === 200 ? 30 : 0), draw: 25.123456, away: 15 - (index === 301 ? 9 : 0) }));

test('downsampling keeps endpoints, ordering and spikes', () => {
  const small = downsampleHistory(history);
  assert.ok(small.length < history.length / 3);
  assert.equal(small[0], history[0]);
  assert.equal(small.at(-1), history.at(-1));
  assert.ok(small.every((point, index) => index === 0 || point.time > small[index - 1].time));
  assert.ok(small.some((point) => point.time === 1200), 'the home-price spike must survive');
  assert.ok(small.some((point) => point.time === 1301), 'the away-price dip must survive');
});

test('short histories are returned untouched and rounding keeps time exact', () => {
  assert.equal(downsampleHistory(history.slice(0, 20)).length, 20);
  const [point] = roundHistory([{ time: 1788721690, home: 75.60434381320817, draw: 15.096321897767217 }]);
  assert.deepEqual(point, { time: 1788721690, home: 75.6, draw: 15.1 });
});

test('list events drop markets and full history; detail events keep them', () => {
  const event = { id: 'e1', odds: { home: 1.5 }, availableMarkets: [{ id: 'm' }], probabilityHistory: history };
  const card = toListEvent(event);
  assert.equal(card.slim, true);
  assert.equal('availableMarkets' in card, false);
  assert.ok(card.probabilityHistory.length < history.length);
  const detail = toDetailEvent(event);
  assert.equal(detail.availableMarkets.length, 1);
  assert.equal(detail.probabilityHistory.length, history.length);
  assert.equal(detail.slim, undefined);
});

test('mock match details share a labeled, deterministic demo history without inventing prices for other providers', () => {
  const mock = { id: 'al-ahly-esperance', provider: 'mock', status: 'live', odds: { home: '1.95', draw: '2.90', away: '3.60' } };
  const first = toDetailEvent(mock);
  const second = toDetailEvent(mock);
  assert.equal(first.historyKind, 'synthetic');
  assert.match(first.historySource, /Synthetic demo/);
  assert.equal(first.probabilityHistory.length, 721);
  assert.deepEqual(first.probabilityHistory.map(({ home, draw, away }) => [home, draw, away]), second.probabilityHistory.map(({ home, draw, away }) => [home, draw, away]));
  assert.equal(toListEvent(mock).probabilityHistory, undefined);
  assert.equal(toDetailEvent({ ...mock, provider: 'the-odds-api' }).probabilityHistory, undefined);
  assert.deepEqual(toDetailEvent({ ...mock, probabilityHistory: [] }).probabilityHistory, []);
});
