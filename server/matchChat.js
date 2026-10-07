// Match chat endpoints, kept out of index.js so the request handler only needs one hook.
// GET  /api/events/:id/chat?after=<seq>&limit=<n>   public; only messages newer than `after` are returned
// POST /api/events/:id/chat                          rate limited; optional betId must be the poster's own bet
// POST /api/events/:id/chat/typing                   "I am typing" ping from a signed-in or demo user; shown to others for a few seconds
import { SIM_INTERNAL } from './sim/trust.js';
import { languageFrom, localize, trustedTranslations } from './localize.js';

export const MATCH_CHAT_LIMITS = { maxLength: 240, pageSize: 30, maxPageSize: 50, perMinute: 12, minGapMs: 1200, activeWindowMs: 10 * 60 * 1000, maxPreviewEvents: 8, maxPreviewMessages: 20 };

const failure = (statusCode, message) => ({ status: statusCode, body: { error: message } });

export function cleanChatBody(value) {
  // Strip control characters and collapse whitespace so one message cannot fake line breaks or hide text.
  return String(value ?? '').replace(/[\u0000-\u001f\u007f​-‏‪-‮]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MATCH_CHAT_LIMITS.maxLength);
}

export function createMatchChat({ store, idFactory, now, provider, authRequired = () => process.env.ROVVA_AUTH_MODE === 'required', clock = Date.now, activeWindowMs = MATCH_CHAT_LIMITS.activeWindowMs, presence = null, typing = new Map() }) {
  const recent = new Map(); // userId -> timestamps (ms) of recent posts

  function allowed(userId, at, minGapMs = MATCH_CHAT_LIMITS.minGapMs, perMinute = MATCH_CHAT_LIMITS.perMinute) {
    const stamps = (recent.get(userId) || []).filter((stamp) => at - stamp < 60_000);
    if (stamps.length >= perMinute || (stamps.length && at - stamps.at(-1) < minGapMs)) { recent.set(userId, stamps); return false; }
    stamps.push(at);
    recent.set(userId, stamps);
    return true;
  }

  // Who is typing right now in a match: Map(name -> time it stops showing). The simulation fills it before it posts a message and
  // real users fill it through the typing ping, so both look the same to everyone reading the chat.
  const typingNow = (eventId) => {
    const room = typing.get(eventId);
    if (!room) return { names: [], more: 0 };
    const nowMs = clock();
    for (const [name, until] of room) if (until <= nowMs) room.delete(name);
    const names = [...room.keys()];
    return { names: names.slice(0, 3), more: Math.max(0, names.length - 3) };
  };
  const activeSince = () => new Date(Date.parse(now()) - activeWindowMs).toISOString();
  // Who is "chatting": people who spoke recently, or everyone the simulation currently has in the room if that is more.
  // When the simulation owns the room its live head-count is the answer (it rises and falls); counting recent posters as well would pin it at the highest value.
  const chattingNow = async (eventId, since = activeSince()) => (presence?.get(eventId) > 0 ? presence.get(eventId) : await store.matchChatActiveCount(eventId, since));

  return async function handleMatchChat({ req, url, parts, userId, isAuthenticated, readBody }) {
    // GET /api/chat/previews?eventIds=a,b,c&limit=12 -> the latest messages for several matches in one request (home featured card)
    if (parts[0] === 'api' && parts[1] === 'chat' && parts[2] === 'previews' && parts.length === 3 && req.method === 'GET') {
      const ids = [...new Set((url.searchParams.get('eventIds') || '').split(',').map((id) => id.trim()).filter(Boolean))].slice(0, MATCH_CHAT_LIMITS.maxPreviewEvents);
      const limit = Math.min(MATCH_CHAT_LIMITS.maxPreviewMessages, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '12', 10) || 12));
      const since = activeSince();
      const previews = {};
      const lang = languageFrom(url);
      for (const id of ids) previews[id] = { messages: (await store.listMatchChat(id, { after: 0, limit })).map((message) => localize(message, lang)), chatting: await chattingNow(id, since) };
      return { status: 200, body: { previews } };
    }
    // GET /api/events/:id/bets/recent?since=<iso>&limit=40 -> anonymous recent bets (outcome + stake only) for the chart reel; public and read-only
    if (parts[0] === 'api' && parts[1] === 'events' && parts[2] && parts[3] === 'bets' && parts[4] === 'recent' && parts.length === 5 && req.method === 'GET') {
      if (!store.recentEventBets) return { status: 200, body: { bets: [], cursor: null } };
      const floor = new Date(Date.parse(now()) - 5 * 60_000).toISOString();
      const asked = Date.parse(url.searchParams.get('since') || '');
      const since = Number.isFinite(asked) && new Date(asked).toISOString() > floor ? new Date(asked).toISOString() : floor;
      const limit = Math.min(60, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '40', 10) || 40));
      const bets = (await store.recentEventBets(decodeURIComponent(parts[2]), since, limit)).map((bet) => ({ id: bet.id, outcome: bet.outcome, stake: Math.round(bet.stakeMinor / 100), at: bet.at }));
      return { status: 200, body: { bets, cursor: bets.length ? bets.at(-1).at : since } };
    }
    const isTyping = parts[0] === 'api' && parts[1] === 'events' && parts[2] && parts[3] === 'chat' && parts[4] === 'typing' && parts.length === 5;
    if (!isTyping && !(parts[0] === 'api' && parts[1] === 'events' && parts[2] && parts[3] === 'chat' && parts.length === 4)) return null;
    const eventId = decodeURIComponent(parts[2]);

    if (isTyping) {
      if (req.method !== 'POST') return null;
      if (authRequired() && !isAuthenticated) return failure(401, 'Log in to join the chat.');
      const body = await readBody(req);
      const name = (!isAuthenticated && body.displayName ? cleanChatBody(body.displayName).slice(0, 24) : null) || (await store.user?.(userId))?.name || 'Someone';
      if (!allowed(`typing:${userId}`, clock(), 1500, 40)) return { status: 204, body: {} };
      if (!typing.has(eventId)) typing.set(eventId, new Map());
      typing.get(eventId).set(name, clock() + 4_000);
      return { status: 204, body: {} };
    }

    if (req.method === 'GET') {
      const after = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0);
      const limit = Math.min(MATCH_CHAT_LIMITS.maxPageSize, Math.max(1, Number.parseInt(url.searchParams.get('limit') || String(MATCH_CHAT_LIMITS.pageSize), 10) || MATCH_CHAT_LIMITS.pageSize));
      const messages = (await store.listMatchChat(eventId, { after, limit })).map((message) => localize(message, languageFrom(url)));
      return { status: 200, body: { messages, cursor: messages.length ? messages.at(-1).seq : after, chatting: await chattingNow(eventId), typing: typingNow(eventId) } };
    }

    if (req.method === 'POST') {
      if (authRequired() && !isAuthenticated) return failure(401, 'Log in to join the chat.');
      const body = await readBody(req);
      const text = cleanChatBody(body.body);
      if (!text) return failure(400, 'Message is required.');
      if (!(await provider.getEvent(eventId))) return failure(404, 'Match not found.');
      let betId = null;
      if (body.betId) {
        if (!(await store.bet(String(body.betId), userId))) return failure(404, 'Position not found.');
        betId = String(body.betId);
      }
      if (!allowed(userId, clock())) return failure(429, 'You are sending messages too fast. Try again in a moment.');
      // Only the unauthenticated demo user may supply a display name; signed-in users always use their account name.
      const authorName = !isAuthenticated && body.displayName ? cleanChatBody(body.displayName).slice(0, 24) || null : null;
      const message = await store.createMatchChatMessage({ id: idFactory('chat'), eventId, userId, authorName, body: text, kind: betId ? 'pick' : 'user', betId, translations: trustedTranslations(body.translations, req?.[SIM_INTERNAL] === true), createdAt: now() });
      return { status: 201, body: { message: localize(message, languageFrom(url)) } };
    }
    return null;
  };
}
