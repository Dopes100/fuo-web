# FUO website

Static site: `index.html`, `account.html`, `news.json`, `img/` and `vendor/leaflet/`. No build step; Vercel serves the website.

## Pre-registration and email confirmation (Supabase Auth + Resend SMTP)

The website pre-registration form uses Supabase Auth email links. A database trigger records rider/driver details in `public.prelaunch_signups` and marks the address verified when Supabase confirms the Auth user. The browser uses only the project's URL and publishable key. Never put a Supabase secret/service-role key or Resend API key in website files or Vercel's frontend environment.

1. In the Supabase SQL Editor, run [`supabase-prelaunch.sql`](supabase-prelaunch.sql). It safely adds columns and triggers while preserving existing signup rows. The browser has no direct table read/write permission.
2. In Supabase **Authentication → SMTP Settings**, enable custom SMTP for Resend. Set the SMTP host, port, username, Resend API key password, and sender address/name to values for the domain verified in Resend.
3. In **Authentication → URL Configuration**, set Site URL to `https://www.myfuo.com` and allow `https://www.myfuo.com/*` and `https://myfuo.com/*`.
4. Keep the signup confirmation template's `{{ .ConfirmationURL }}` link. The website requests the confirmation redirect to the current FUO page and handles the returned Auth session.
5. Publish the website on Vercel, submit a test rider and driver registration, check the Supabase `prelaunch_signups` table, then click each confirmation link and confirm `email_verified_at` is populated.

Existing non-email website services still use the FUO API:
- Contact form → `POST /v1/website/contact` (staff read them at `GET /v1/admin/website/messages`).
- FUO Assistant → `POST /v1/website/assistant` (uses Claude when configured, otherwise built-in answers).

## Rider sign-in and booking (`account.html`)

The account/booking page uses the FUO API's existing authentication, not Supabase Auth. It supports phone/email codes and Google/Apple sign-in when configured by the API. Do not migrate account sign-in to Supabase without a separate user/session migration plan.

See the API and deployment docs for backend settings.
