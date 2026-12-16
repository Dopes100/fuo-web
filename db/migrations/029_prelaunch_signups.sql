-- Pre-launch sign-ups from the public website: drivers, riders and partners who want to hear when FUO launches.
-- Only what is needed to invite them on launch day. ID numbers, licences and documents are collected later, in the app.
CREATE TABLE prelaunch_signups (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role             text NOT NULL CHECK (role IN ('driver', 'rider', 'partner')),
  first_name       text NOT NULL,
  last_name        text NOT NULL,
  phone            text NOT NULL,                 -- E.164, e.g. +27821234567
  email            citext,
  country          char(2) NOT NULL,              -- ISO 3166-1 alpha-2, e.g. ZA
  city             text NOT NULL,
  locale           text NOT NULL DEFAULT 'en',
  details          jsonb NOT NULL DEFAULT '{}',   -- role-specific answers (vehicle, services, company ...)
  consent_version  text NOT NULL,                 -- which privacy notice they agreed to
  consent_at       timestamptz NOT NULL DEFAULT now(),
  marketing_opt_in boolean NOT NULL DEFAULT false,
  referral_code    text NOT NULL UNIQUE,
  referred_by      uuid REFERENCES prelaunch_signups(id) ON DELETE SET NULL,
  source           jsonb NOT NULL DEFAULT '{}',   -- utm_source / utm_medium / utm_campaign / page
  status           text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'invited', 'joined')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (role, phone)
);
CREATE INDEX prelaunch_signups_place ON prelaunch_signups (role, country, city);
CREATE INDEX prelaunch_signups_created ON prelaunch_signups (created_at);
