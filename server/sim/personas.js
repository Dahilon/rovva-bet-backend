// The simulated population: names, club loyalties and how each person talks. Deterministic for a given seed.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pickOne = (rng, list) => list[Math.floor(rng() * list.length)];
export function weightedPick(rng, entries) {
  const total = entries.reduce((sum, [, weight]) => sum + weight, 0);
  let roll = rng() * total;
  for (const [value, weight] of entries) { roll -= weight; if (roll < 0) return value; }
  return entries.at(-1)[0];
}

// rate = relative chattiness; lang = weights for English / Latin-script Amharic ("Amglish") / Ge'ez-script Amharic.
export const ARCHETYPES = {
  arada_fan: { weight: 28, rate: 1.0, lang: { en: 0.2, latin: 0.4, geez: 0.4 } },
  analyst: { weight: 14, rate: 0.6, lang: { en: 0.8, latin: 0.15, geez: 0.05 } },
  sharp: { weight: 10, rate: 0.5, lang: { en: 0.9, latin: 0.08, geez: 0.02 } },
  degen: { weight: 12, rate: 1.3, lang: { en: 0.35, latin: 0.4, geez: 0.25 } },
  lurker: { weight: 12, rate: 0.25, lang: { en: 0.5, latin: 0.3, geez: 0.2 } },
  newbie: { weight: 10, rate: 0.35, lang: { en: 0.6, latin: 0.3, geez: 0.1 } },
  banter: { weight: 14, rate: 0.8, lang: { en: 0.35, latin: 0.4, geez: 0.25 } },
};

const FIRST_NAMES = ['abel', 'abebe', 'biruk', 'bereket', 'dawit', 'eyob', 'fitsum', 'henok', 'kaleb', 'mikias', 'natnael', 'samson', 'surafel', 'tamirat', 'yonas', 'yared', 'hana', 'selam', 'meklit', 'liya', 'tigist', 'betty', 'rediet', 'saron', 'helen', 'eden', 'nahom', 'robel', 'amanuel', 'mule'];
const PLACES = ['bole', 'piassa', 'mercato', 'kazanchis', 'sarbet', 'megenagna', 'cmc', 'gerji', '4kilo', '6kilo', 'arat_kilo', 'lideta', 'ayat', 'summit', 'kera', 'lebu', 'gotera', 'shiromeda'];
const TAGS = ['tips', 'pick', 'bets', 'sniper', 'kid', 'fan', 'og', 'live', 'goal', 'wins', 'odds', 'king'];
// Fans by club. Weights echo how popular each club is in Addis, not any official numbers.
const CLUB_LOYALTIES = [['Arsenal', 14], ['Manchester United', 14], ['Liverpool', 11], ['Chelsea', 8], ['Manchester City', 8], ['Tottenham Hotspur', 4], ['Newcastle United', 2], ['Real Madrid', 6], ['Barcelona', 7], ['Bayern', 2], ['St. George', 9], ['Ethiopia Bunna', 6], ['Fasil Kenema', 3], [null, 20]];

function handleFor(rng, name) {
  const style = Math.floor(rng() * 4);
  const place = pickOne(rng, PLACES); const tag = pickOne(rng, TAGS);
  if (style === 0) return `${name}_${place}`;
  if (style === 1) return `${place}_${name}`;
  if (style === 2) return `${name}${Math.floor(rng() * 90 + 10)}`;
  return `${name}_${tag}`;
}

export function generatePopulation({ count = 400, seed = 1 } = {}) {
  const rng = mulberry32(seed);
  const used = new Set();
  const people = [];
  for (let index = 0; index < count; index += 1) {
    const name = pickOne(rng, FIRST_NAMES);
    let handle = handleFor(rng, name);
    for (let attempt = 1; used.has(handle); attempt += 1) handle = `${handleFor(rng, name)}${attempt}`;
    used.add(handle);
    const archetype = weightedPick(rng, Object.entries(ARCHETYPES).map(([key, value]) => [key, value.weight]));
    const team = weightedPick(rng, CLUB_LOYALTIES);
    people.push({ id: `sim-${String(index + 1).padStart(4, '0')}`, name: handle, persona: { archetype, team, rate: ARCHETYPES[archetype].rate * (0.6 + rng() * 0.8), lang: ARCHETYPES[archetype].lang } });
  }
  return people;
}
