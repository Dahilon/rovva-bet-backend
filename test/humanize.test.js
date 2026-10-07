import test from 'node:test';
import assert from 'node:assert/strict';
import { humanize } from '../server/sim/humanize.js';
import { mulberry32 } from '../server/sim/personas.js';

const casual = { archetype: 'degen' }; const careful = { archetype: 'analyst' };
const sample = (text, persona, times = 3000, seed = 1) => { const rng = mulberry32(seed); return Array.from({ length: times }, () => humanize(text, persona, rng)); };

test('Ge\'ez script is never changed', () => {
  for (const text of ['ጎል! {team}!', 'ሰላም! እንኳን ደህና መጡ', 'እኔ City ላይ ነኝ — 2.10x']) assert.ok(sample(text, casual, 200).every((out) => out === text));
});

test('casual people vary their typing a lot, careful ones much less', () => {
  const text = 'That was a goal, you are going to see it again.';
  const casualRuns = sample(text, casual); const carefulRuns = sample(text, careful);
  const changed = (runs) => runs.filter((out) => out !== text).length / runs.length;
  assert.ok(changed(casualRuns) > 0.5, `casual changed ${changed(casualRuns)}`);
  assert.ok(changed(carefulRuns) < changed(casualRuns) * 0.6, 'careful people change less');
  assert.ok(casualRuns.some((out) => out.startsWith('that')), 'lowercase starts happen');
  assert.ok(casualRuns.some((out) => /g(oo+al|oaa+l)/.test(out)), 'stretched words happen');
  assert.ok(casualRuns.some((out) => /\bu\b/.test(out)), 'shorthand happens');
  assert.ok(casualRuns.some((out) => / (lol|bro|guys|honestly|tbh|man|haha)$/.test(out)), 'fillers happen');
  assert.ok(new Set(casualRuns).size > 10, 'plenty of different results');
});

test('odds, percentages, stakes, @mentions and the question mark are preserved', () => {
  const text = '@dawit_bole I am leaning City at 2.10x, 53% and ETB 105. You sure?';
  for (const persona of [casual, careful]) for (const out of sample(text, persona, 1500)) {
    assert.ok(out.startsWith('@dawit_bole '), out);
    for (const token of ['2.10x', '53%', 'ETB 105']) assert.ok(out.includes(token), `${token} in "${out}"`);
    assert.ok(out.endsWith('?'), `still a question: ${out}`);
    assert.ok(out.length <= text.length + 12, `too long: ${out}`);
  }
});

test('the same seed always gives the same result', () => {
  assert.deepEqual(sample('Come on City, what a game!', casual, 50, 9), sample('Come on City, what a game!', casual, 50, 9));
});
