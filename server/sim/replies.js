// Works out what a real person's chat message is about, so the simulated crowd can answer it sensibly.
// Deliberately simple keyword rules in English and Amharic (both scripts); anything unrecognised gets a light, generic reply.
const GREETING = /(^|\s)(hi|hello|hey|hola|salam|selam|ሰላም|ሄይ|ሃይ)(\s|$|[!.,?])/i;
const QUESTION = /\?|؟|፧|(^|\s)(who|which|what|how|when|why|where|ማን|ምን|እንዴት|ስንት|መቼ|የት|man|min|endet)(\s|$)/i;
const GOAL = /(^|\s)(goal|gol|golll+|ጎል)(\s|$|[!.,?])/i;

export function classifyMessage(text, event, shortName = (name) => name) {
  const body = String(text || '').toLowerCase();
  const mentions = (name) => { const short = shortName(name).toLowerCase(); return Boolean(short) && body.includes(short); };
  const team = mentions(event.home) && !mentions(event.away) ? 'home' : mentions(event.away) && !mentions(event.home) ? 'away' : null;
  // A greeting that also asks something is answered as a question; a bare greeting is greeted back.
  if (QUESTION.test(body)) return { kind: 'question', team };
  if (GREETING.test(body) && body.length <= 40) return { kind: 'greeting', team };
  if (GOAL.test(body)) return { kind: 'goal', team };
  return { kind: 'generic', team };
}
