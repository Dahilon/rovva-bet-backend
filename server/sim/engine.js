// Simulated match-chat crowd. Synthetic users post through the same chat handler real users use, reacting to what
// the match data says is happening (goals, half-time, full-time, price swings) plus background talk whose volume
// follows how live and how important the match is. Everything random comes from a seeded generator so runs repeat.
import { crowdFor, messagesPerMinute } from './importance.js';
import { generatePopulation, mulberry32, weightedPick, pickOne } from './personas.js';
import { EMOJI_TAILS, KNOWN_SLOTS, PHRASES, slotsOf } from './phrases.js';
import { BET_WEIGHT, betsPerMinute, createBettor } from './betting.js';
import { AMHARIC, ENGLISH } from './translations.js';
import { SIM_INTERNAL } from './trust.js';
import { classifyMessage } from './replies.js';
import { humanize } from './humanize.js';
import { createCombinedFeed, createManualFeed, createSnapshotFeed, homePct, minuteOf, parseScore } from './matchFeed.js';

export { parseScore };

const SHORT_NAMES = {
  'manchester city': 'City', 'manchester united': 'United', 'tottenham hotspur': 'Spurs', 'brighton and hove albion': 'Brighton', 'nottingham forest': 'Forest',
  'leeds united': 'Leeds', 'newcastle united': 'Newcastle', 'st. george': 'Giorgis', 'ethiopia bunna': 'Bunna', 'west ham united': 'West Ham',
  'wolverhampton wanderers': 'Wolves', 'ipswich town': 'Ipswich', 'aston villa': 'Villa', 'crystal palace': 'Palace', 'hull city': 'Hull', 'coventry city': 'Coventry',
};
export const shortName = (name) => SHORT_NAMES[String(name || '').toLowerCase()] || String(name || '').replace(/\b(AFC|FC|SC|CF)\b/g, '').replace(/\s+/g, ' ').trim() || String(name || '');
const norm = (name) => String(name || '').toLowerCase();
const supports = (club, team) => Boolean(club) && (norm(team).includes(norm(club)) || norm(club).includes(norm(team)));

// Kickoff as people say it in Ethiopia (East Africa Time, UTC+3): the weekday, the time, and "tonight" / "tomorrow" / "on Saturday".
export const DAYS_EN = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DAYS_AM = ['እሑድ', 'ሰኞ', 'ማክሰኞ', 'ረቡዕ', 'ሐሙስ', 'አርብ', 'ቅዳሜ'];
export function kickoffWords(event, nowMs) {
  const start = Date.parse(event.scheduledAt || '');
  if (!Number.isFinite(start) || start <= nowMs) return null;
  const eat = (ms) => new Date(ms + 3 * 3_600_000);
  const kickoff = eat(start); const today = eat(nowMs);
  const dayDiff = Math.round((Date.UTC(kickoff.getUTCFullYear(), kickoff.getUTCMonth(), kickoff.getUTCDate()) - Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) / 86_400_000);
  const weekday = kickoff.getUTCDay();
  const time = `${String(kickoff.getUTCHours()).padStart(2, '0')}:${String(kickoff.getUTCMinutes()).padStart(2, '0')}`;
  if (dayDiff === 0) { const evening = kickoff.getUTCHours() >= 17; return { day: DAYS_EN[weekday], time, when: evening ? 'tonight' : 'today', dayAm: DAYS_AM[weekday], whenAm: evening ? 'ዛሬ ማታ' : 'ዛሬ' }; }
  if (dayDiff === 1) return { day: DAYS_EN[weekday], time, when: 'tomorrow', dayAm: DAYS_AM[weekday], whenAm: 'ነገ' };
  return { day: DAYS_EN[weekday], time, when: `on ${DAYS_EN[weekday]}`, dayAm: DAYS_AM[weekday], whenAm: `በ${DAYS_AM[weekday]}` };
}
const poisson = (rng, lambda) => { let k = 0; let p = 1; const limit = Math.exp(-lambda); do { k += 1; p *= rng(); } while (p > limit); return k - 1; };
function hashUnit(text) { let h = 2166136261; for (const ch of text) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); } return ((h >>> 0) % 100000) / 100000; }

export function createSimulation({ store, provider, handleMatchChat, invoke = null, presence = null, typing = null, now = () => new Date().toISOString(), clock = Date.now, population, feed: customFeed = null, config = {} }) {
  // Each match gets up to `maxCrowd` bots present (hundreds for a big live match). Every bot has their own random timer, and the
  // room's total chat speed (messages a minute, at most liveCap live / preCap before kickoff) is shared out among them.
  const settings = { maxCrowd: 600, crowdExponent: 0.8, liveCap: 120, preCap: 100, rateExponent: 0.9, density: 1, minGapMs: 20_000, burstFactor: 2.5, betLiveCap: 40, betPreCap: 14, pickShare: 0.35, maxBetsPerUserPerEvent: 4, users: 2000, seed: 1, maxSquads: 8, squadRateBoost: 1, perTickCap: 150, betsPerTickCap: 6, repeatWindowMs: 90_000, burstMs: 75_000, ...config };
  const rng = mulberry32(settings.seed);
  const people = population || generatePopulation({ count: settings.users, seed: settings.seed });
  const memory = new Map();
  const pools = new Map();
  const bettor = invoke ? createBettor({ invoke, rng, topUp: store.creditSyntheticWallet ? async (userId) => { const minor = await store.creditSyntheticWallet(userId, 100_000); return Number.isFinite(minor) ? minor / 100 : null; } : null }) : null;
  const chatStats = { messages: 0, squadMessages: 0, activeBots: 0 };
  const peopleById = new Map(people.map((person) => [person.id, person]));
  const manualFeed = createManualFeed();
  const feed = createCombinedFeed(...(customFeed ? [customFeed] : [createSnapshotFeed()]), manualFeed);
  let rotation = 0;
  const eventIndex = new Map(); // latest view of each event, so squad shares can name teams

  const mem = (id) => { if (!memory.has(id)) memory.set(id, { realCursor: null, repliedAt: new Map(), bets: new Map(), room: null, burstUntil: 0, queue: [], outbox: [], recent: [], lastSpoke: new Map() }); return memory.get(id); };

  // Slow overlapping waves (about 9, 3.5 and 1.3 minutes) give a clear, natural rise and fall of up to about +-35 %.
  function driftFor(eventId, nowMs) {
    const minutes = nowMs / 60_000;
    const phase = (salt) => hashUnit(`${eventId}|drift${salt}`) * Math.PI * 2;
    return 1 + 0.22 * Math.sin(minutes / 9 * Math.PI * 2 + phase(1)) + 0.09 * Math.sin(minutes / 3.5 * Math.PI * 2 + phase(2)) + 0.04 * Math.sin(minutes / 1.3 * Math.PI * 2 + phase(3));
  }

  // Second-by-second wobble on top of the slow waves, like a live viewer count: a random walk that is pulled back toward zero.
  const jitters = new Map();
  function jitterFor(eventId) {
    const next = Math.max(-0.07, Math.min(0.07, (jitters.get(eventId) || 0) * 0.93 + (rng() - 0.5) * 0.03));
    jitters.set(eventId, next);
    return next;
  }

  function poolFor(event, present) {
    const cached = pools.get(event.id);
    if (cached && cached.present === present) return cached.people;
    // The ranking of who would be in this room is fixed per match (club fans first); the head-count only decides how far down it we go.
    const ranking = cached?.ranking || people.map((person) => ({ person, key: (supports(person.persona.team, event.home) || supports(person.persona.team, event.away) ? 0 : 1) + hashUnit(`${event.id}|${person.id}`) })).sort((a, b) => a.key - b.key).map((entry) => entry.person);
    const chosen = ranking.slice(0, present);
    pools.set(event.id, { present, people: chosen, ranking });
    return chosen;
  }

  // Supporters of either club are the ones who react loudest to goals and results.
  function pickSpeaker(event, state, pool, favourFans = false, windowMs = settings.repeatWindowMs) {
    const nowMs = clock();
    const eligible = pool.filter((person) => nowMs - (state.lastSpoke.get(person.id) || 0) > windowMs);
    const fan = (person) => supports(person.persona.team, event.home) || supports(person.persona.team, event.away);
    return eligible.length ? weightedPick(rng, eligible.map((person) => [person, person.persona.rate * (favourFans && fan(person) ? 5 : 1)])) : null;
  }

  function contextFor(event, speaker, extra = {}) {
    const home = shortName(event.home); const away = shortName(event.away);
    const odds = event.odds || {};
    const homeFav = odds.home && odds.away ? odds.home <= odds.away : true;
    const loyal = supports(speaker.persona.team, event.home) ? 'home' : supports(speaker.persona.team, event.away) ? 'away' : null;
    const side = extra.side || loyal || (rng() < 0.5 ? 'home' : 'away');
    const team = side === 'home' ? home : away;
    const pct = homePct(event);
    const kickoff = event.status === 'scheduled' ? kickoffWords(event, Date.parse(now())) : null;
    return {
      home, away, team, other: side === 'home' ? away : home, fav: homeFav ? home : away, dog: homeFav ? away : home,
      score: event.score || undefined, minute: event.replayMinute ? String(minuteOf(event)) : undefined, pct: pct == null ? undefined : String(pct),
      odds: odds[side] ? Number(odds[side]).toFixed(2) : undefined, oddsDraw: odds.draw ? Number(odds.draw).toFixed(2) : undefined,
      oddsDog: (homeFav ? odds.away : odds.home) ? Number(homeFav ? odds.away : odds.home).toFixed(2) : undefined, oddsFav: (homeFav ? odds.home : odds.away) ? Number(homeFav ? odds.home : odds.away).toFixed(2) : undefined,
      todayish: event.status !== 'scheduled' || (kickoff ? ['today', 'tonight'].includes(kickoff.when) : true),
      ...(kickoff ? { day: kickoff.day, time: kickoff.time, when: kickoff.when, _am: { day: kickoff.dayAm, when: kickoff.whenAm } } : {}), ...extra.values,
    };
  }

  // Prefers lines nobody has said recently; when a personality runs out it widens gradually, but never repeats the last few.
  function chooseLine(situation, speaker, context, state, { englishOnly = false } = {}) {
    const speakable = (text, language) => (context.todayish !== false || !/(\btoday\b|\bzare\b|ዛሬ)/i.test(`${text} ${language === 'geez' ? ENGLISH[text] || '' : AMHARIC[text] || ''}`)); // "who wins today?" is for today
    const lines = (PHRASES[situation] || []).filter(([text, language, personas]) => (!englishOnly || language === 'en') && (!personas || personas.includes(speaker.persona.archetype)) && slotsOf(text).every((slot) => KNOWN_SLOTS.has(slot) && context[slot] !== undefined) && speakable(text, language));
    const spokenAs = (text, language) => fill(text, language === 'geez' ? { ...context, ...(context._am || {}) } : context);
    const notIn = (recent) => lines.filter(([text, language]) => !recent.includes(spokenAs(text, language)));
    const pool = [notIn(state.recent), notIn(state.recent.slice(-12)), notIn(state.recent.slice(-3))].find((candidates) => candidates.length);
    if (!pool) return null;
    const languages = [...new Set(pool.map(([, language]) => language))];
    const language = weightedPick(rng, languages.map((key) => [key, speaker.persona.lang[key] ?? 0.05]));
    const [text] = pickOne(rng, pool.filter(([, lang]) => lang === language));
    const amharicContext = { ...context, ...(context._am || {}), ...(context.team === 'the draw' ? { team: 'አቻ' } : {}) }; // a draw bet and weekday names read naturally in Amharic
    const base = fill(text, language === 'geez' ? amharicContext : context);
    const spoken = language === 'geez' ? base : humanize(base, speaker.persona, rng); // typed like a person, not a template
    const tail = rng() < 0.22 && base.length < 200 && !/\p{Extended_Pictographic}\s*$/u.test(base) ? pickOne(rng, EMOJI_TAILS[language]) : '';
    // Every line also exists in the other language, so the same message can be shown in the viewer's header language.
    const counterpart = language === 'geez' ? ENGLISH[text] : AMHARIC[text];
    const other = counterpart ? fill(counterpart, language === 'geez' ? context : amharicContext, text) : base;
    const otherSpoken = language === 'geez' ? humanize(other, speaker.persona, rng) : other;
    const translations = language === 'geez' ? { en: `${otherSpoken}${tail}`, am: `${base}${tail}` } : { en: `${spoken}${tail}`, am: `${other}${tail}` };
    return { body: `${spoken}${tail}`, base, translations };
  }
  function fill(text, context, basis = text) {
    // The price quoted always belongs to the side the line names: the underdog, the favourite, the draw, or the speaker's own team.
    const odds = /\{dog\}/.test(basis) && context.oddsDog ? context.oddsDog : /\{fav\}/.test(basis) && context.oddsFav ? context.oddsFav : /\bdraw\b/i.test(basis) && context.oddsDraw ? context.oddsDraw : context.odds;
    return text.replace(/\{(\w+)\}/g, (_, slot) => (slot === 'odds' ? odds : context[slot]) ?? '');
  }

  async function post(event, state, speaker, { body, base, translations }, situation, betId = null) {
    await store.ensureSyntheticUser?.({ id: speaker.id, name: speaker.name, persona: speaker.persona });
    const eventKey = encodeURIComponent(event.id);
    const result = await handleMatchChat({ req: { method: 'POST', [SIM_INTERNAL]: true }, url: new URL(`http://sim/api/events/${eventKey}/chat`), parts: ['api', 'events', eventKey, 'chat'], userId: speaker.id, isAuthenticated: true, readBody: async () => ({ body, betId, translations }) });
    if (result?.status !== 201) return null;
    state.lastSpoke.set(speaker.id, clock());
    chatStats.messages += 1;
    return { eventId: event.id, userId: speaker.id, name: speaker.name, body, situation };
  }

  function sideReaction(speaker, event, winnerSide) {
    if (!winnerSide) return 'neutral';
    const mine = supports(speaker.persona.team, event.home) ? 'home' : supports(speaker.persona.team, event.away) ? 'away' : null;
    return !mine ? 'neutral' : mine === winnerSide ? 'win' : 'loss';
  }

  const expDelay = (meanMs) => -Math.log(1 - rng()) * meanMs;
  const isFan = (event, person) => supports(person.persona.team, event.home) || supports(person.persona.team, event.away);
  const meanFor = (person, perMinute, weight) => (60_000 * weight) / (perMinute * person.persona.rate);

  // How much of the room reacts to each kind of match event, and the most people who ever do.
  const WAVES = { goal: [0.3, 60], fulltime: [0.35, 70], halftime: [0.18, 45], kickoff: [0.15, 40], second_half: [0.08, 20], red_card: [0.2, 40], swing: [0.05, 12] };

  // Weighted choice without replacement: supporters of either club are far likelier to react.
  function sample(event, pool, count) {
    return pool.map((person) => ({ person, key: expDelay(1) / (person.persona.rate * (isFan(event, person) ? 5 : 1)) })).sort((a, b) => a.key - b.key).slice(0, count).map((entry) => entry.person);
  }

  function startBurst(state) {
    const wasQuiet = clock() >= state.burstUntil;
    state.burstUntil = clock() + settings.burstMs;
    // Everyone who was about to speak later now speaks sooner.
    if (wasQuiet && state.room) for (const [id, due] of state.room.next) state.room.next.set(id, clock() + Math.max(0, due - clock()) / settings.burstFactor);
  }

  // A match event makes a share of the room react, each on their own short random delay: a few straight away, a long tail after.
  function scheduleWave(event, state, pool, matchEvent) {
    if (matchEvent.type === 'restart') { state.queue = []; state.outbox = []; state.recent = []; state.room = null; return; }
    const wave = WAVES[matchEvent.type];
    if (!wave || !pool.length) return;
    const count = Math.min(wave[1], Math.max(2, Math.round(pool.length * wave[0])));
    const base = clock() + (matchEvent.delayMs || 0);
    for (const speaker of sample(event, pool, count)) state.queue.push({ ...matchEvent, kind: matchEvent.type, speaker, notBefore: base + 700 + Math.min(30_000, expDelay(6_000)) });
    if (['goal', 'fulltime', 'red_card'].includes(matchEvent.type)) startBurst(state);
  }

  // Everyone present has their own timer; people join and leave as the crowd grows and shrinks.
  function joinRoom(state, pool, perMinute) {
    const room = state.room || (state.room = { pool: null, next: new Map(), weight: 0 });
    if (room.pool === pool) return room;
    room.pool = pool;
    const present = new Set(pool.map((person) => person.id));
    for (const id of [...room.next.keys()]) if (!present.has(id)) room.next.delete(id);
    room.weight = pool.reduce((sum, person) => sum + person.persona.rate, 0);
    for (const person of pool) if (!room.next.has(person.id)) room.next.set(person.id, clock() + expDelay(perMinute > 0 ? meanFor(person, perMinute, room.weight) : 120_000));
    return room;
  }

  function situationFor(event, state, crowd, speaker = null) {
    const hours = (Date.parse(event.scheduledAt || event.startsAt || '') - Date.parse(now())) / 3_600_000;
    if (speaker && isFan(event, speaker) && (event.status === 'live' || (event.status === 'scheduled' && hours <= 48)) && rng() < 0.14) return 'banter_rivals';
    if (event.status === 'live') return weightedPick(rng, [['idle_live', 55], ['lean', 12], ['react', 14], ['question', 6], ['tip', 5], ['swing', 0]]);
    if (event.status === 'final' || event.status === 'settled') return weightedPick(rng, [['fulltime_neutral', 40], ['react', 30], ['tip', 5]]);
    if (hours <= 2) return weightedPick(rng, [['pre_soon', 40], ['pre_near', 25], ['lean', 15], ['question', 10], ['react', 10]]);
    if (hours <= 24) return weightedPick(rng, [['pre_near', 55], ['question', 12], ['lean', 15], ['react', 12], ['tip', 6]]);
    return weightedPick(rng, [['pre_far', 60], ['question', 15], ['lean', 10], ['react', 15]]);
  }

  // "@Name " in front of a reply, in every language version, as long as it still fits the message limit.
  const addressTo = (line, name) => {
    const prefix = `@${String(name || '').trim().slice(0, 24)} `;
    if (prefix.length < 3 || [line.body, line.translations.en, line.translations.am].some((text) => prefix.length + text.length > 240)) return line;
    return { ...line, body: prefix + line.body, translations: { en: prefix + line.translations.en, am: prefix + line.translations.am } };
  };

  // Like a real chat, a person shows as "typing" for a moment (longer for a longer message) before their message appears.
  const typingDelay = (line) => Math.min(5_000, 800 + line.body.length * 38 + rng() * 900);
  function send(event, state, speaker, line, situation, { betId = null, onPosted = null } = {}) {
    const at = clock() + typingDelay(line);
    if (typing) { if (!typing.has(event.id)) typing.set(event.id, new Map()); typing.get(event.id).set(speaker.name, at + 600); }
    state.lastSpoke.set(speaker.id, at); // the gap before their next message counts from when this one appears
    state.recent = [...state.recent.slice(-59), line.base]; // counts as said straight away, so two people typing at once do not pick the same line
    state.outbox.push({ at, speaker, line, situation, betId, onPosted });
  }
  async function flush(event, state, budget, posted) {
    const ready = state.outbox.filter((item) => item.at <= clock());
    state.outbox = state.outbox.filter((item) => item.at > clock());
    for (const item of ready) {
      typing?.get(event.id)?.delete(item.speaker.name);
      if (budget.left <= 0) { state.outbox.push({ ...item, at: clock() + 500 }); continue; }
      const message = await post(event, state, item.speaker, item.line, item.situation, item.betId);
      if (message) { posted.push(message); budget.left -= 1; item.onPosted?.(message); }
    }
  }

  // People answer each other. A question, greeting, pick or opinion from a simulated person can draw one to three replies from others
  // a few seconds later, addressed to them by name; a reply can draw a reply of its own, but never more than two levels deep.
  const REPLY_CHANCE = { question: 0.75, greeting: 0.5, pick: 0.3, generic: 0.1 };
  const queueReply = (state, author, info, extra) => state.queue.push({ kind: 'reply', info, mention: author.name, exclude: author.id, ...extra });
  function spawnReplies(event, state, author, line, situation, depth, origin = null) {
    if (depth >= 3) return;
    if (depth >= 1) {
      // Someone who just got an answer usually answers back; now and then a third person joins in.
      if (origin && rng() < 0.4) queueReply(state, author, { kind: 'generic' }, { speaker: origin, depth: depth + 1, notBefore: clock() + 3_000 + expDelay(5_000) });
      else if (rng() < 0.08) queueReply(state, author, { kind: 'generic' }, { depth: depth + 1, origin, notBefore: clock() + 3_000 + expDelay(6_000) });
      return;
    }
    const info = classifyMessage(line.base, event, shortName);
    const kind = ['lean', 'bet_post'].includes(situation) ? 'pick' : info.kind === 'goal' ? 'generic' : info.kind;
    if (rng() >= (REPLY_CHANCE[kind] ?? 0.1)) return;
    const count = kind === 'question' ? weightedPick(rng, [[1, 50], [2, 35], [3, 15]]) : rng() < 0.7 ? 1 : 2;
    for (let i = 0; i < count; i += 1) queueReply(state, author, kind === 'pick' ? { kind: 'generic', team: info.team } : info, { depth: 1, origin: author, notBefore: clock() + 3_000 + expDelay(5_000) + i * 3_000 });
  }

  // When a real person writes in a match chat, one or two simulated users answer a few seconds later.
  async function watchReal(event, state) {
    if (state.realCursor === null) { // do not answer history that was there before we started watching
      state.realCursor = (await store.listMatchChat(event.id, { after: 0, limit: 1 })).at(-1)?.seq ?? 0;
      return;
    }
    const page = await store.listMatchChat(event.id, { after: state.realCursor, limit: 20 });
    for (const message of page) {
      state.realCursor = Math.max(state.realCursor, message.seq);
      if (/^sim:/.test(message.userId) || /^sim-\d+/.test(message.userId)) continue;
      if (clock() - (state.repliedAt.get(message.userId) || 0) < 20_000) continue;
      state.repliedAt.set(message.userId, clock());
      const info = classifyMessage(message.body, event, shortName);
      const replies = rng() < 0.55 ? 2 : 1;
      for (let i = 0; i < replies; i += 1) state.queue.push({ kind: 'reply', info, mention: message.name, depth: 1, notBefore: clock() + 3_000 + rng() * 9_000 + i * 4_000 });
    }
  }

  async function tickEvent(event, dtSeconds, budget) {
    const nowMs = Date.parse(now());
    const state = mem(event.id);
    eventIndex.set(event.id, event);
    const crowd = crowdFor(event, nowMs, settings);
    // People come and go: the head-count drifts slowly around its base (a few percent per minute, never a jump), differently for every match.
    if (crowd.present > 3) crowd.present = Math.max(2, Math.round(crowd.present * (driftFor(event.id, nowMs) + jitterFor(event.id))));
    const matchEvents = feed.observe(event, clock());
    if (crowd.present <= 0 && !state.queue.length && !matchEvents.length) { state.room = null; return []; }
    if (crowd.present > 0) await watchReal(event, state);
    const pool = poolFor(event, Math.max(crowd.present, 1));
    for (const matchEvent of matchEvents) scheduleWave(event, state, pool, matchEvent);
    const posted = [];
    await flush(event, state, budget, posted);
    // 1. Reactions to things that just happened, and answers to real people.
    const due = state.queue.filter((item) => item.notBefore <= clock());
    state.queue = state.queue.filter((item) => item.notBefore > clock());
    for (const item of due) {
      if (budget.left <= 0) { state.queue.push(item); continue; }
      // A person who writes in the chat should never be ignored, so replies use a short cool-down and fall back to anyone available.
      const isReply = item.kind === 'reply';
      let speaker = item.speaker;
      for (let attempt = 0; !speaker && attempt < 4; attempt += 1) {
        const candidate = isReply ? pickSpeaker(event, state, pool, true, Math.min(15_000, settings.minGapMs)) || (item.exclude ? null : pickSpeaker(event, state, pool, true, 0)) : pickSpeaker(event, state, pool, true);
        if (candidate && candidate.id !== item.exclude) speaker = candidate;
      }
      if (!speaker) continue;
      if (item.exclude && clock() - (state.lastSpoke.get(speaker.id) || 0) < Math.min(15_000, settings.minGapMs)) { state.queue.push({ ...item, notBefore: clock() + 2_000, retries: (item.retries || 0) + 1 }); if (item.retries > 3) state.queue.pop(); continue; }
      let situation = item.kind; let extra = {};
      if (item.kind === 'goal') { const reaction = sideReaction(speaker, event, item.side); situation = reaction === 'win' ? 'goal_cheer' : reaction === 'loss' ? 'goal_groan' : 'goal_neutral'; extra = { side: item.side, values: { player: item.player, ...(item.score ? { score: item.score } : {}) } }; }
      else if (item.kind === 'fulltime') { const reaction = sideReaction(speaker, event, item.winnerSide); situation = !item.winnerSide ? 'fulltime_draw' : reaction === 'win' ? 'fulltime_win' : reaction === 'loss' ? 'fulltime_loss' : 'fulltime_neutral'; extra = { side: item.winnerSide || undefined }; }
      else if (item.kind === 'swing') extra = { side: 'home', values: { from: String(item.from), to: String(item.to) } };
      else if (item.kind === 'reply') { situation = item.info.kind === 'greeting' ? 'reply_greeting' : item.info.kind === 'question' ? weightedPick(rng, event.status === 'live' ? [['lean', 60], ['react', 25], ['idle_live', 15]] : [['lean', 65], ['react', 35]]) : 'react'; extra = { side: item.info.team || undefined }; }
      let line = chooseLine(situation, speaker, contextFor(event, speaker, extra), state);
      if (!line) continue;
      if (item.kind === 'reply') line = addressTo(line, item.mention);
      send(event, state, speaker, line, situation, { onPosted: item.kind === 'reply' && item.exclude ? () => spawnReplies(event, state, speaker, line, situation, item.depth, item.origin) : null });
    }
    // 2. Everyone else talks on their own random timers: busier for important and live matches, faster after big moments.
    const burst = clock() < state.burstUntil ? settings.burstFactor : 1;
    const perMinute = messagesPerMinute(crowd, event.status, settings) * settings.density * burst;
    const room = joinRoom(state, pool, perMinute);
    presence?.set(event.id, crowd.present > 0 ? room.next.size : 0);
    if (perMinute > 0.01 && crowd.present > 0) {
      for (const [id, dueAt] of room.next) {
        if (dueAt > clock()) continue;
        const speaker = peopleById.get(id);
        if (!speaker) continue;
        const mean = meanFor(speaker, perMinute, room.weight);
        // Someone who has just spoken (an answer, a reaction) waits at least the minimum gap before their own timer lets them speak again.
        const sinceLast = clock() - (state.lastSpoke.get(id) || 0);
        if (sinceLast < settings.minGapMs) { room.next.set(id, clock() + (settings.minGapMs - sinceLast) + expDelay(mean * 0.1)); continue; }
        room.next.set(id, clock() + 5_000 + Math.max(settings.minGapMs, expDelay(mean))); // 5 s allows for the time spent typing
        if (clock() - dueAt > 5_000) continue; // a timer that fell far behind (paused room, slow tick) is rescheduled, not fired late in a flood
        if (budget.left <= 0) break;
        const situation = situationFor(event, state, crowd, speaker);
        const line = chooseLine(situation, speaker, contextFor(event, speaker), state);
        if (!line) continue;
        send(event, state, speaker, line, situation, { onPosted: () => spawnReplies(event, state, speaker, line, situation, 0) });
      }
    }
    // 3. Fake-money bets through the real routes; some are announced in chat as picks linked to the real bet.
    if (bettor && event.marketAvailable !== false && ['scheduled', 'live'].includes(event.status)) {
      const betLambda = (betsPerMinute(crowd, event.status, { liveCap: settings.betLiveCap, preCap: settings.betPreCap }) / 60) * dtSeconds * burst;
      for (let i = 0, n = betLambda > 0 ? Math.min(poisson(rng, betLambda), 2) : 0; i < n && budget.bets > 0; i += 1) {
        const bettors = pool.filter((person) => (state.bets.get(person.id) || 0) < settings.maxBetsPerUserPerEvent);
        if (!bettors.length) break;
        const person = weightedPick(rng, bettors.map((candidate) => [candidate, candidate.persona.rate * (BET_WEIGHT[candidate.persona.archetype] ?? 1)]));
        budget.bets -= 1;
        await store.ensureSyntheticUser?.({ id: person.id, name: person.name, persona: person.persona }); // replay runs use a fresh store each time
        const bet = await bettor.place(event, person);
        if (!bet) continue;
        state.bets.set(person.id, (state.bets.get(person.id) || 0) + 1);
        if (rng() < settings.pickShare && budget.left > 0 && clock() - (state.lastSpoke.get(person.id) || 0) > settings.repeatWindowMs) {
          const draw = bet.outcome === 'draw';
          const context = contextFor(event, person, { side: draw ? undefined : bet.outcome, values: { stake: String(bet.stake), odds: bet.odds.toFixed(2), ...(draw ? { team: 'the draw' } : {}) } });
          const line = chooseLine('bet_post', person, context, state, { englishOnly: draw });
          if (line) send(event, state, person, line, 'bet_post', { betId: bet.betId });
        }
      }
    }
    return posted;
  }

  // Squads: synthetic members join public squads and chat through the real squad route; some share a real bet.
  const TALK_CLUBS = ['Arsenal', 'City', 'United', 'Liverpool', 'Chelsea', 'Giorgis', 'Bunna', 'Barcelona', 'Real Madrid'];
  async function tickSquads(dtSeconds, budget) {
    if (!invoke || !store.listSquads) return [];
    const squads = (await store.listSquads(people[0].id)).filter((squad) => squad.visibility === 'public').slice(0, settings.maxSquads);
    const posted = [];
    for (const squad of squads) {
      if (budget.left <= 0) break;
      const state = mem(`squad:${squad.id}`);
      const size = Math.max(6, Math.min(60, 6 + 3 * (squad.memberCount || 1)));
      const rate = Math.min(2.2, 0.4 + size * 0.025) * settings.squadRateBoost;
      const n = Math.min(poisson(rng, (rate / 60) * dtSeconds), 2);
      if (!n) continue;
      const pool = people.map((person) => ({ person, key: hashUnit(`squad:${squad.id}|${person.id}`) })).sort((a, b) => a.key - b.key).slice(0, size).map((entry) => entry.person);
      for (let i = 0; i < n && budget.left > 0; i += 1) {
        const speaker = pickSpeaker({ home: '', away: '' }, state, pool);
        if (!speaker) break;
        const shared = bettor?.lastBet(speaker.id);
        const event = shared && eventIndex.get(shared.eventId);
        const sharing = Boolean(event) && rng() < 0.25 && !state.bets.get(shared.betId);
        const team = sharing ? shortName(shared.outcome === 'home' ? event.home : shared.outcome === 'away' ? event.away : 'the draw') : (speaker.persona.team ? shortName(speaker.persona.team) : pickOne(rng, TALK_CLUBS));
        const context = { team, odds: sharing ? shared.odds.toFixed(2) : undefined, stake: sharing ? String(shared.stake) : undefined };
        const line = chooseLine(sharing ? 'squad_share' : 'squad_chat', speaker, context, state, { englishOnly: sharing && shared.outcome === 'draw' });
        if (!line) continue;
        await store.ensureSyntheticUser?.({ id: speaker.id, name: speaker.name, persona: speaker.persona });
        if (!(await store.squadMembership(squad.id, speaker.id))) await store.addSquadMember(squad.id, speaker.id, 'member');
        const result = await invoke('POST', `/api/squads/${encodeURIComponent(squad.id)}/chat`, { userId: speaker.id, body: { body: line.body, translations: line.translations, betId: sharing ? shared.betId : undefined } });
        if (result.status !== 201) continue;
        state.recent = [...state.recent.slice(-59), line.base];
        state.lastSpoke.set(speaker.id, clock());
        if (sharing) state.bets.set(shared.betId, 1);
        chatStats.squadMessages += 1; budget.left -= 1;
        posted.push({ squadId: squad.id, userId: speaker.id, name: speaker.name, body: line.body, situation: sharing ? 'squad_share' : 'squad_chat' });
      }
    }
    return posted;
  }

  return {
    people, settings,
    // The hook a real match-data feed plugs into: engine.pushMatchEvent('<event id>', { type: 'goal', side: 'home', player: 'Haaland', minute: 23 })
    pushMatchEvent: (eventId, matchEvent) => manualFeed.push(eventId, matchEvent),
    stats: () => ({ messages: chatStats.messages, squadMessages: chatStats.squadMessages, activeBots: chatStats.activeBots, bets: bettor ? { ...bettor.stats, reasons: { ...bettor.stats.reasons } } : null }),
    async seed() { for (const person of people) await store.ensureSyntheticUser?.({ id: person.id, name: person.name, persona: person.persona }); return people.length; },
    async tick(dtSeconds = 2) {
      const events = await provider.getEvents();
      const budget = { left: settings.perTickCap, bets: settings.betsPerTickCap };
      const posted = [];
      // Start from a different match each tick so a busy one cannot use up the whole message budget every time.
      const order = events.length ? [...events.slice(rotation % events.length), ...events.slice(0, rotation % events.length)] : [];
      rotation += 1;
      for (const event of order) { if (budget.left <= 0) break; posted.push(...await tickEvent(event, dtSeconds, budget)); }
      chatStats.activeBots = [...memory.values()].reduce((sum, state) => sum + (state.room?.next.size || 0), 0);
      posted.push(...await tickSquads(dtSeconds, budget));
      return posted;
    },
  };
}
