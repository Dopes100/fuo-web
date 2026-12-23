-- Sending emails properly (23 December 2026), for the verification email with a button.
-- A plain-text version goes with the HTML, a short outage at the email service is tried again, and an email that waited
-- too long is not sent at all, because the link or code in it has expired.
-- The verification links need no table: Redis keeps a hash of each one for 30 minutes.

ALTER TABLE email_outbox
  ADD COLUMN text_body   text,                          -- the plain-text version
  ADD COLUMN attempts    int NOT NULL DEFAULT 0,
  ADD COLUMN retry_at    timestamptz,                   -- after a failed try: not before this time
  ADD COLUMN send_before timestamptz;                   -- too late to send after this time

-- Emails already waiting count from when they were written, so connecting an email service does not send old ones.
UPDATE email_outbox SET send_before = created_at + interval '1 day';
ALTER TABLE email_outbox
  ALTER COLUMN send_before SET DEFAULT now() + interval '1 day',
  ALTER COLUMN send_before SET NOT NULL;

CREATE INDEX email_outbox_queued_idx ON email_outbox (created_at) WHERE status = 'queued';
