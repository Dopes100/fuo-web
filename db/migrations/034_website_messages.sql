-- Website "Contact us" messages and AI assistant usage.
--  * Anyone can send a message from the public website; staff read and close them in the console.
--  * Assistant conversations are not stored: only a daily count per source, for capacity planning.

CREATE TABLE website_messages (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  email       text,
  phone       text,
  topic       text NOT NULL CHECK (topic IN ('rider','driver','partner','media','careers','other')),
  message     text NOT NULL,
  locale      text,
  status      text NOT NULL DEFAULT 'new' CHECK (status IN ('new','answered','closed')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (email IS NOT NULL OR phone IS NOT NULL)
);
CREATE INDEX website_messages_new ON website_messages (status, created_at DESC);

CREATE TABLE website_assistant_usage (
  day     date NOT NULL,
  source  text NOT NULL CHECK (source IN ('anthropic','rules')),
  count   integer NOT NULL DEFAULT 0,
  PRIMARY KEY (day, source)
);
