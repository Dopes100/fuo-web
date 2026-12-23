-- Supabase Auth backed pre-registration email confirmation.
-- Safe to re-run: only adds nullable columns/triggers and preserves existing rows.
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

alter table public.prelaunch_signups add column if not exists email text;
alter table public.prelaunch_signups add column if not exists auth_user_id uuid references auth.users(id) on delete set null;
alter table public.prelaunch_signups add column if not exists email_verified_at timestamptz;
create unique index if not exists prelaunch_signups_auth_user_id_key on public.prelaunch_signups(auth_user_id) where auth_user_id is not null;

alter table public.prelaunch_signups enable row level security;
revoke all on public.prelaunch_signups from anon, authenticated;
drop policy if exists "Anyone can submit a pre-registration" on public.prelaunch_signups;
drop policy if exists "Verified users can submit their own pre-registration" on public.prelaunch_signups;

-- Auth writes the signup once, and updates its verification timestamp when the link is confirmed.
-- SECURITY DEFINER allows these trigger functions to write while browser roles have no table access.
create or replace function public.capture_fuo_prelaunch_signup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  payload jsonb := new.raw_user_meta_data -> 'fuo_prelaunch';
  signup_role text;
  signup_phone text;
  signup_first text;
  signup_last text;
  signup_country text;
  signup_city text;
begin
  if payload is null then return new; end if;
  signup_role := payload ->> 'role';
  signup_phone := payload ->> 'phone';
  signup_first := payload ->> 'firstName';
  signup_last := payload ->> 'lastName';
  signup_country := payload ->> 'country';
  signup_city := payload ->> 'city';
  if signup_role is null or signup_role not in ('rider', 'driver') or signup_phone is null or signup_first is null
     or signup_last is null or signup_country is null or signup_city is null then return new; end if;

  insert into public.prelaunch_signups
    (role, first_name, last_name, phone, country, city, details, consent_version, marketing_opt_in, email, auth_user_id, email_verified_at)
  values
    (signup_role, signup_first, signup_last, signup_phone, signup_country, signup_city,
     coalesce(payload -> 'details', '{}'::jsonb), coalesce(payload ->> 'consentVersion', 'website-2026-12'),
     coalesce((payload ->> 'marketing')::boolean, false), new.email, new.id, new.email_confirmed_at)
  on conflict (role, phone) do update set
    first_name = excluded.first_name, last_name = excluded.last_name, details = excluded.details,
    consent_version = excluded.consent_version, marketing_opt_in = excluded.marketing_opt_in,
    email = excluded.email, auth_user_id = excluded.auth_user_id, email_verified_at = excluded.email_verified_at
  where public.prelaunch_signups.email_verified_at is null;
  return new;
end;
$$;

create or replace function public.mark_fuo_prelaunch_email_verified()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.email_confirmed_at is null and new.email_confirmed_at is not null then
    update public.prelaunch_signups
       set email_verified_at = new.email_confirmed_at
     where auth_user_id = new.id and email_verified_at is null;
  end if;
  return new;
end;
$$;

drop trigger if exists fuo_capture_prelaunch_signup on auth.users;
create trigger fuo_capture_prelaunch_signup
  after insert on auth.users
  for each row execute function public.capture_fuo_prelaunch_signup();

drop trigger if exists fuo_mark_prelaunch_email_verified on auth.users;
create trigger fuo_mark_prelaunch_email_verified
  after update of email_confirmed_at on auth.users
  for each row execute function public.mark_fuo_prelaunch_email_verified();
