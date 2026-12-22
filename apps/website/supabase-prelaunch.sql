-- Run in the Supabase SQL Editor for website pre-registrations.
-- Browser visitors can INSERT only. Reading, updating and deleting rows
-- requires a trusted service-role connection and must never use the anon key.
create table if not exists public.prelaunch_signups (
  id uuid primary key default gen_random_uuid(),
  role text not null check (role in ('rider', 'driver')),
  first_name text not null,
  last_name text not null,
  phone text not null,
  country text not null,
  city text not null,
  details jsonb not null default '{}'::jsonb,
  consent_version text not null default 'website-2026-12',
  marketing_opt_in boolean not null default false,
  created_at timestamptz not null default now(),
  constraint prelaunch_signups_role_phone_key unique (role, phone)
);

alter table public.prelaunch_signups enable row level security;
revoke all on public.prelaunch_signups from anon, authenticated;
grant insert (role, first_name, last_name, phone, country, city, details, consent_version, marketing_opt_in)
  on public.prelaunch_signups to anon, authenticated;

drop policy if exists "Anyone can submit a pre-registration" on public.prelaunch_signups;
create policy "Anyone can submit a pre-registration"
  on public.prelaunch_signups for insert to anon, authenticated
  with check (
    role in ('rider', 'driver')
    and length(trim(first_name)) between 1 and 100
    and length(trim(last_name)) between 1 and 100
    and length(phone) between 8 and 20
    and length(trim(country)) = 2
    and length(trim(city)) between 1 and 120
    and consent_version = 'website-2026-12'
    and jsonb_typeof(details) = 'object'
  );

-- Do not grant SELECT to anon/authenticated. View rows in the Supabase
-- dashboard as an authorized project administrator, or use a protected
-- server-side staff console.
