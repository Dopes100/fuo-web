-- FUO Rides · 021 chat in any language, and rider access needs.
-- chat_lang: the language messages are translated into for this person (any ISO 639 code, e.g. sn = Shona, zh = Chinese).
--            NULL means "same as the app language" (users.locale).
-- access_needs: what the driver should know before pickup, set by the rider:
--   {"blind": true}      blind or low vision: come to the door, say who you are, guide to the car
--   {"guideDog": true}   travels with a guide dog (always accepted)
--   {"hearing": true}    deaf or hard of hearing: message, do not call
ALTER TABLE users ADD COLUMN IF NOT EXISTS chat_lang text CHECK (chat_lang IS NULL OR chat_lang ~ '^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$');
ALTER TABLE users ADD COLUMN IF NOT EXISTS access_needs jsonb NOT NULL DEFAULT '{}'::jsonb;
