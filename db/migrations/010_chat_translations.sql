-- Simulated messages carry both an English and an Amharic version; the API returns the one the viewer's language asks for.
ALTER TABLE match_chat_messages ADD COLUMN IF NOT EXISTS translations JSONB;
ALTER TABLE squad_posts ADD COLUMN IF NOT EXISTS translations JSONB;
