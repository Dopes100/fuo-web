-- FUO Rides · 009 corporate accounts, driver network, alerts, notifications
CREATE TABLE organisations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL,
  reg_no             text,
  vat_no             text,
  billing_email      citext NOT NULL,
  credit_limit_cents bigint NOT NULL DEFAULT 0,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','suspended')),
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cost_centres (
  id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  code   text NOT NULL,
  name   text NOT NULL,
  UNIQUE (org_id, code)
);

CREATE TABLE org_members (
  org_id         uuid NOT NULL REFERENCES organisations(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role           text NOT NULL DEFAULT 'member' CHECK (role IN ('admin','member')),
  cost_centre_id uuid REFERENCES cost_centres(id),
  work_email     citext,
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE travel_policies (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL UNIQUE REFERENCES organisations(id) ON DELETE CASCADE,
  allowed_classes text[] NOT NULL DEFAULT '{economy,premium,business}',
  max_fare_cents  bigint,
  earliest_hour   int CHECK (earliest_hour BETWEEN 0 AND 23),
  latest_hour     int CHECK (latest_hour BETWEEN 0 AND 23),
  requires_reason boolean NOT NULL DEFAULT false
);

CREATE TABLE org_invoices (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organisations(id),
  period_start date NOT NULL,
  period_end   date NOT NULL,
  trip_count   int NOT NULL,
  total_cents  bigint NOT NULL,
  status       text NOT NULL DEFAULT 'issued' CHECK (status IN ('draft','issued','paid','overdue')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, period_start)
);

ALTER TABLE trips ADD CONSTRAINT trips_org_fk FOREIGN KEY (org_id) REFERENCES organisations(id);
ALTER TABLE trips ADD CONSTRAINT trips_cost_centre_fk FOREIGN KEY (cost_centre_id) REFERENCES cost_centres(id);
ALTER TABLE trips ADD CONSTRAINT trips_payment_method_fk FOREIGN KEY (payment_method_id) REFERENCES payment_methods(id);

-- Driver network feed (prototype "Network" tab).
CREATE TABLE network_posts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id     uuid NOT NULL REFERENCES users(id),
  kind          text NOT NULL CHECK (kind IN ('news','danger','police','help')),
  body          text NOT NULL CHECK (length(body) <= 500),
  location      geography(Point,4326),
  helpful_count int NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'visible' CHECK (status IN ('visible','hidden','removed')),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX network_posts_recent_idx ON network_posts (created_at DESC) WHERE status = 'visible';

CREATE TABLE moderation_actions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id      uuid NOT NULL REFERENCES network_posts(id),
  moderator_id uuid NOT NULL REFERENCES users(id),
  action       text NOT NULL CHECK (action IN ('hide','remove','restore')),
  reason       text,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alerts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  audience   text NOT NULL CHECK (audience IN ('all','riders','drivers','security')),
  title      text NOT NULL,
  body       text NOT NULL,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Outbox for SMS / push / WhatsApp. Written in the same transaction as the event that
-- caused it; a worker delivers it, so nothing is lost if the provider is down.
CREATE TABLE notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid REFERENCES users(id),
  channel      text NOT NULL CHECK (channel IN ('sms','push','whatsapp','email')),
  recipient    text NOT NULL,
  template     text NOT NULL,
  body         text NOT NULL,
  priority     int NOT NULL DEFAULT 5,       -- 1 = SOS
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  attempts     int NOT NULL DEFAULT 0,
  provider_ref text,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  sent_at      timestamptz
);
CREATE INDEX notifications_queue_idx ON notifications (priority, created_at) WHERE status = 'queued';
