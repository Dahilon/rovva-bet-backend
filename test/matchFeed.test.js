import test from 'node:test';
import assert from 'node:assert/strict';
import { MATCH_EVENT_TYPES, createCombinedFeed, createManualFeed, createSnapshotFeed } from '../server/sim/matchFeed.js';

const snap = (extra = {}) => ({ id: 'm1', status: 'live', score: '0–0', replayMinute: '10′', odds: { home: 2, draw: 3.4, away: 3.8 }, matchEvents: [], ...extra });

test('the first look at a match only records a baseline', () => {
  const feed = createSnapshotFeed();
  assert.deepEqual(feed.observe(snap({ score: '2–1', replayMinute: '70′' }), 1000), [], 'a match already 2-1 does not announce goals that happened before we looked');
});

test('goals name the side, the scorer and the score', () => {
  const feed = createSnapshotFeed();
  feed.observe(snap(), 1000);
  const [goal] = feed.observe(snap({ score: '1–0', replayMinute: '12′', matchEvents: [{ minute: 12, outcome: 'home', player: 'Erling Haaland' }] }), 2000);
  assert.deepEqual(goal, { type: 'goal', side: 'home', player: 'Erling Haaland', score: '1–0', minute: 12 });
  const [away] = feed.observe(snap({ score: '1–1', replayMinute: '30′', matchEvents: [{ minute: 30, outcome: 'away', player: 'Brian Brobbey' }] }), 3000);
  assert.equal(away.side, 'away');
  assert.deepEqual(feed.observe(snap({ score: '1–1', replayMinute: '31′' }), 4000), [], 'no new goal, no event');
});

test('kickoff, half time, full time and restarts', () => {
  const feed = createSnapshotFeed();
  feed.observe(snap({ status: 'scheduled', score: null, replayMinute: null }), 0);
  assert.deepEqual(feed.observe(snap({ replayMinute: '1′' }), 1000).map((e) => e.type), ['kickoff']);
  assert.deepEqual(feed.observe(snap({ score: '2–1', replayMinute: '44′' }), 2000).map((e) => e.type), ['goal'], 'goals that happened since the last look are announced');
  assert.deepEqual(feed.observe(snap({ score: '2–1', replayMinute: '45′' }), 3000).map((e) => e.type), ['halftime', 'second_half']);
  const [fulltime] = feed.observe(snap({ status: 'final', score: '2–1', replayMinute: null }), 4000);
  assert.deepEqual(fulltime, { type: 'fulltime', winnerSide: 'home' });
  assert.deepEqual(feed.observe(snap({ status: 'scheduled', score: null }), 5000), [{ type: 'restart' }]);
});

test('red cards and price swings are announced once', () => {
  const feed = createSnapshotFeed();
  feed.observe(snap(), 0);
  assert.deepEqual(feed.observe(snap({ matchEvents: [{ type: 'red', outcome: 'away' }], replayMinute: '20′' }), 1000).map((e) => e.type), ['red_card']);
  assert.deepEqual(feed.observe(snap({ matchEvents: [{ type: 'red', outcome: 'away' }], replayMinute: '21′' }), 2000), []);
  const swing = feed.observe(snap({ odds: { home: 1.4, draw: 4.5, away: 8 }, replayMinute: '22′' }), 30_000);
  assert.equal(swing[0].type, 'swing');
  assert.ok(swing[0].to > swing[0].from + 6);
});

test('the manual feed is the hook for real data: known types pass through, unknown ones are ignored', () => {
  const manual = createManualFeed();
  assert.equal(manual.push('m1', { type: 'goal', side: 'home', player: 'Haaland', minute: 23 }), true);
  assert.equal(manual.push('m1', { type: 'yellow_card' }), false, 'reserved for a richer feed, ignored today');
  assert.equal(manual.push('m1', null), false);
  assert.deepEqual(manual.observe({ id: 'other' }), []);
  assert.deepEqual(manual.observe({ id: 'm1' }).map((e) => e.type), ['goal']);
  assert.deepEqual(manual.observe({ id: 'm1' }), [], 'events are delivered once');
  assert.ok(MATCH_EVENT_TYPES.includes('goal') && MATCH_EVENT_TYPES.includes('restart'));
  const combined = createCombinedFeed(createSnapshotFeed(), manual);
  manual.push('m1', { type: 'kickoff' });
  assert.deepEqual(combined.observe(snap({ status: 'scheduled', score: null }), 0).map((e) => e.type), ['kickoff']);
});
