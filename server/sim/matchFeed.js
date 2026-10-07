// Match events as the simulated crowd sees them. This is the single place where "what is happening in the match"
// enters the simulation, so a real data feed can be plugged in later without touching the crowd itself.
//
// Every match event has a `type` plus whatever fields that type needs:
//   kickoff                                         the match has started
//   goal         { side: 'home'|'away', player?, score?, minute? }
//   red_card     { side?, player?, minute? }
//   halftime / second_half
//   fulltime     { winnerSide: 'home'|'away'|null }
//   swing        { from, to }                       the home win chance moved, in percentage points
//   restart                                         the match went back to the start (replay was restarted)
// Reserved for a richer feed (the crowd ignores unknown types for now): yellow_card, substitution, lineup, injury, var.
//
// Two feeds exist today and they can run together:
//   createSnapshotFeed()  derives events by comparing consecutive provider snapshots (score, status, minute, odds)
//   createManualFeed()    lets other code push events, which is what a real feed adapter would do:
//                           engine.pushMatchEvent(eventId, { type: 'goal', side: 'home', player: 'Haaland', minute: 23 })
export const MATCH_EVENT_TYPES = ['kickoff', 'goal', 'red_card', 'halftime', 'second_half', 'fulltime', 'swing', 'restart'];

export const parseScore = (score) => { const match = /(\d+)\D+(\d+)/.exec(String(score || '')); return match ? [Number(match[1]), Number(match[2])] : null; };
export const minuteOf = (event) => { const match = /(\d+)/.exec(String(event.replayMinute || '')); return match ? Number(match[1]) : null; };
export function homePct(event) {
  const { home, draw, away } = event.odds || {};
  if (!(home > 0 && away > 0)) return null;
  const inverse = [1 / home, draw > 0 ? 1 / draw : 0, 1 / away];
  return Math.round((inverse[0] / inverse.reduce((a, b) => a + b, 0)) * 100);
}
const redCards = (event) => (event.matchEvents || []).filter((item) => item.type === 'red' || item.card === 'red').length;

export function createSnapshotFeed() {
  const previous = new Map();
  return {
    observe(event, nowMs) {
      const before = previous.get(event.id);
      const score = parseScore(event.score);
      const minute = minuteOf(event);
      const pct = homePct(event);
      const next = { status: event.status, score, minute, pct: before?.pct ?? pct, pctAt: before?.pctAt ?? nowMs, cards: redCards(event) };
      previous.set(event.id, next);
      if (!before) return []; // the first look only records a baseline: nothing is announced for what was already true
      const out = [];
      if (before.status !== 'scheduled' && event.status === 'scheduled') { previous.set(event.id, { ...next, pct, pctAt: nowMs }); return [{ type: 'restart' }]; }
      if (before.status === 'scheduled' && event.status === 'live') out.push({ type: 'kickoff' });
      if (before.score && score && score[0] + score[1] > before.score[0] + before.score[1]) {
        const side = score[0] > before.score[0] ? 'home' : 'away';
        const scorer = [...(event.matchEvents || [])].reverse().find((item) => item.outcome === side);
        out.push({ type: 'goal', side, player: scorer?.player, score: event.score, minute });
      } else if (!before.score && score && score[0] + score[1] > 0 && before.status === 'live') {
        out.push({ type: 'goal', side: score[0] ? 'home' : 'away', score: event.score, minute });
      }
      if (event.status === 'live' && before.minute != null && minute != null && before.minute < 45 && minute >= 45) { out.push({ type: 'halftime' }); out.push({ type: 'second_half', delayMs: 15_000 }); }
      if (before.status === 'live' && (event.status === 'final' || event.status === 'settled')) out.push({ type: 'fulltime', winnerSide: score ? (score[0] > score[1] ? 'home' : score[1] > score[0] ? 'away' : null) : null });
      if (next.cards > before.cards) out.push({ type: 'red_card', minute });
      if (pct != null && before.pct != null && Math.abs(pct - before.pct) >= 7 && nowMs - before.pctAt > 20_000) { out.push({ type: 'swing', from: before.pct, to: pct }); next.pct = pct; next.pctAt = nowMs; }
      else if (pct != null && nowMs - before.pctAt > 120_000) { next.pct = pct; next.pctAt = nowMs; }
      return out;
    },
  };
}

export function createManualFeed() {
  const queues = new Map();
  return {
    push(eventId, matchEvent) {
      if (!matchEvent || !MATCH_EVENT_TYPES.includes(matchEvent.type)) return false; // unknown types (a richer feed) are ignored for now
      queues.set(eventId, [...(queues.get(eventId) || []), matchEvent]);
      return true;
    },
    observe(event) { const waiting = queues.get(event.id) || []; queues.delete(event.id); return waiting; },
  };
}

export function createCombinedFeed(...feeds) {
  return { observe: (event, nowMs) => feeds.flatMap((feed) => feed.observe(event, nowMs)) };
}
