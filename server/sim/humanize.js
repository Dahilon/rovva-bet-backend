// Makes a clean template line read like something a person typed on a phone: lowercase starts, stretched words, shorthand, the odd
// typo, trailing filler. Applied to English and Latin-script lines only (Ge'ez script is left exactly as written). Numbers, odds,
// percentages, @mentions and team names are never touched beyond a lowercase first letter, and the result never gets longer than
// the original plus a short filler.
const CASUAL = new Set(['arada_fan', 'degen', 'banter', 'newbie']);
const FILLERS = [' lol', ' bro', ' guys', ' honestly', ' tbh', ' man', ' haha'];
const STRETCH = /\b(goal|gol|yes|no|wow|come on|nooo?|ayy|yess?|please|sheesh)\b/i;

const protectedSpans = (text) => [...text.matchAll(/@\S+|\d[\d.,%x]*|\bETB\b/g)].map((match) => [match.index, match.index + match[0].length]);
const insideProtected = (spans, index) => spans.some(([from, to]) => index >= from && index < to);

export function humanize(text, persona, rng) {
  if (!text || /[ሀ-፿]/.test(text)) return text; // Ge'ez script stays exactly as written
  const casual = CASUAL.has(persona?.archetype);
  const chance = (casualOdds, carefulOdds) => rng() < (casual ? casualOdds : carefulOdds);
  let out = text;
  const spans = protectedSpans(out);
  // Lowercase the first letter (after an @mention if there is one).
  if (chance(0.3, 0.08)) {
    const start = /^@\S+ /.exec(out)?.[0].length ?? 0;
    if (/[A-Z]/.test(out[start]) && !/^[A-Z]{2,}/.test(out.slice(start)) && !insideProtected(spans, start)) out = out.slice(0, start) + out[start].toLowerCase() + out.slice(start + 1);
  }
  // Stretch an exclamation word: goal -> goaal, yes -> yesss.
  if (chance(0.1, 0.02)) {
    const match = STRETCH.exec(out);
    if (match && match[1].length > 1) { const word = match[1]; const pos = match.index + word.search(/[aeiou]/i); out = out.slice(0, pos + 1) + out[pos] + out[pos] + out.slice(pos + 1); }
  }
  // Shorthand people really type.
  if (chance(0.12, 0.02)) out = out.replace(/\byou\b/g, 'u').replace(/\bare\b/g, 'r').replace(/\bto be honest\b/gi, 'tbh');
  // One transposed pair of letters in a longer word.
  if (chance(0.05, 0.01)) {
    const words = [...out.matchAll(/\b[a-z]{6,}\b/g)].filter((match) => !insideProtected(spans, match.index));
    if (words.length) { const match = words[Math.floor(rng() * words.length)]; const i = match.index + 1 + Math.floor(rng() * (match[0].length - 3)); out = out.slice(0, i) + out[i + 1] + out[i] + out.slice(i + 2); }
  }
  // Drop the full stop; sometimes shout a little harder.
  if (chance(0.35, 0.1)) out = out.replace(/[.]$/, '');
  if (chance(0.08, 0.01)) out = out.replace(/!$/, '!!');
  // A short filler on the end.
  if (chance(0.1, 0.02) && !/[?]$/.test(out) && out.length < 90) out += FILLERS[Math.floor(rng() * FILLERS.length)];
  return out;
}
