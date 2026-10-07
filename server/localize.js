// Shows a chat message in the viewer's language. Only simulated messages have translations; what real people type
// is always shown exactly as written.
export const CHAT_LANGUAGES = ['en', 'am'];

export function languageFrom(url) {
  const lang = url.searchParams.get('lang');
  return CHAT_LANGUAGES.includes(lang) ? lang : null;
}

export function localize(message, lang) {
  if (!message) return message;
  const { translations, ...rest } = message;
  const variant = lang && translations && typeof translations[lang] === 'string' ? translations[lang] : null;
  return variant ? { ...rest, body: variant } : rest;
}

// Translations are accepted only from the in-process simulation, never from a client request.
export function trustedTranslations(raw, trusted, maxLength = 240) {
  if (!trusted || !raw || typeof raw !== 'object') return null;
  const clean = {};
  for (const lang of CHAT_LANGUAGES) if (typeof raw[lang] === 'string' && raw[lang].trim()) clean[lang] = raw[lang].replace(/\s+/g, ' ').trim().slice(0, maxLength);
  return Object.keys(clean).length ? clean : null;
}
