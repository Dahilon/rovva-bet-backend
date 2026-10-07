// How big a crowd a match deserves and how fast it talks. Two ingredients:
//   - how much the match matters in real life (competition, club fame, derbies)
//   - how close it is to kickoff (live is the peak; a match next week is a trickle; far-off matches are silent)
const LEAGUES = [
  [/champions league|\bucl\b|world cup|afcon|africa cup/i, 1],
  [/ethiopia.*premier|ethiopian premier|et premier/i, 0.9],
  [/premier league|\bepl\b/i, 0.85],
  [/la ?liga/i, 0.8],
  [/serie a/i, 0.75],
  [/bundesliga/i, 0.75],
  [/europa/i, 0.7],
  [/ligue 1/i, 0.6],
  [/championship/i, 0.4],
];
const DEFAULT_LEAGUE = 0.35;

// Fame is how many fans the club has in Ethiopia, not league position.
const CLUB_FAME = {
  'manchester united': 1, 'real madrid': 1, 'barcelona': 1, 'manchester city': 0.95, 'arsenal': 0.95, 'liverpool': 0.95,
  'chelsea': 0.9, 'bayern': 0.9, 'st. george': 0.9, 'saint george': 0.9, 'tottenham': 0.8, 'juventus': 0.8, 'psg': 0.8, 'paris saint': 0.8,
  'ethiopia bunna': 0.8, 'bunna': 0.8, 'milan': 0.75, 'inter': 0.75, 'fasil': 0.75, 'newcastle': 0.65, 'aston villa': 0.6, 'west ham': 0.55,
  'everton': 0.55, 'leeds': 0.5, 'brighton': 0.45, 'sidama': 0.5,
};
const DEFAULT_FAME = 0.35;
const DERBIES = [
  ['manchester united', 'manchester city'], ['manchester united', 'liverpool'], ['arsenal', 'tottenham'], ['arsenal', 'chelsea'], ['liverpool', 'everton'],
  ['chelsea', 'tottenham'], ['real madrid', 'barcelona'], ['st. george', 'ethiopia bunna'], ['st. george', 'fasil'], ['newcastle', 'sunderland'],
];

const clamp01 = (value) => Math.max(0, Math.min(1, value));
const normalise = (name) => String(name || '').toLowerCase().replace(/\b(a?fc|sc|cf)\b/g, '').replace(/\s+/g, ' ').trim();

export function leagueWeight(name) {
  const text = String(name || '');
  for (const [pattern, weight] of LEAGUES) if (pattern.test(text)) return weight;
  return DEFAULT_LEAGUE;
}

export function clubFame(name) {
  const text = normalise(name);
  let best = DEFAULT_FAME;
  for (const [key, fame] of Object.entries(CLUB_FAME)) if (text.includes(key)) best = Math.max(best, fame);
  return best;
}

export function isDerby(home, away) {
  const a = normalise(home); const b = normalise(away);
  return DERBIES.some(([x, y]) => (a.includes(x) && b.includes(y)) || (a.includes(y) && b.includes(x)));
}

// 0..1: how much this match matters regardless of when it is played.
export function staticImportance(event) {
  const league = leagueWeight(event.competitionName || event.league);
  const home = clubFame(event.home); const away = clubFame(event.away);
  const fame = Math.max(home, away) * 0.65 + Math.min(home, away) * 0.35;
  return clamp01(0.45 * league + 0.55 * fame + (isDerby(event.home, event.away) ? 0.15 : 0));
}

const HOUR = 3_600_000;
// 0..1: how close the match is to being talked about.
export function timeFactor(event, nowMs) {
  if (event.status === 'live') return 1;
  if (event.status === 'final' || event.status === 'settled') {
    const finished = Date.parse(event.finishedAt || '');
    if (!Number.isFinite(finished)) return 0;
    const minutes = (nowMs - finished) / 60_000;
    return minutes < 0 ? 0.55 : minutes > 45 ? 0 : 0.55 * (1 - minutes / 45);
  }
  if (event.status !== 'scheduled') return 0;
  const start = Date.parse(event.scheduledAt || event.startsAt || '');
  if (!Number.isFinite(start)) return 0;
  const hours = (start - nowMs) / HOUR;
  if (hours <= 0) return 0.9;
  if (hours <= 1) return 0.85;
  if (hours <= 3) return 0.7;
  if (hours <= 24) return 0.5;
  if (hours <= 72) return 0.3;
  if (hours <= 168) return 0.18;
  if (hours <= 336) return 0.07;
  if (hours <= 720) return 0.03; // even a match a month away has a few early fans
  return 0;
}

export function crowdFor(event, nowMs, { maxCrowd = 250, crowdExponent = 1.4 } = {}) {
  const importance = staticImportance(event);
  const time = timeFactor(event, nowMs);
  const fraction = time * (0.25 + 0.75 * importance);
  return { importance, time, fraction, present: Math.round(maxCrowd * fraction ** crowdExponent) };
}

// Readable on a phone: a huge live match tops out around two dozen messages a minute (the app shows the newest
// few), while a quiet fixture a week away gets one every few minutes.
export function messagesPerMinute(crowd, status, { liveCap = 24, preCap = 6, rateExponent = 1.2 } = {}) {
  const cap = status === 'live' ? liveCap : preCap;
  return cap * crowd.fraction ** rateExponent;
}
