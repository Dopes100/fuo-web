# FUO website

Static site: `index.html`, `account.html`, `news.json`, `img/` and `vendor/leaflet/`. No build step; serve the folder with any web server.

## Save pre-registrations to Supabase
The website can submit pre-registrations directly to Supabase. It uses the public project URL and publishable/anon key from `index.html`; never put a Supabase service-role key or database password in website files.

1. In the Supabase SQL Editor, run [`supabase-prelaunch.sql`](supabase-prelaunch.sql). It creates the table and an insert-only Row Level Security policy. Browser visitors cannot read registration records.
2. In `index.html`, set `SUPABASE_URL` to the project URL and `SUPABASE_ANON_KEY` to the project's publishable (or legacy anon) key.
3. Publish the website from the Vercel project and submit test rider and driver registrations. Confirm they appear in Supabase **Table Editor → prelaunch_signups**.
4. Restrict viewing to trusted Supabase project administrators. If staff need a separate viewing page, add a protected server-side function; do not expose a service-role key in the site.

Until the URL/key are configured and the SQL has been run, the form reports that pre-registration is temporarily unavailable.

With the server connected:
- Pre-register form → `POST /v1/prelaunch/signups`
- Contact form → `POST /v1/website/contact` (staff read them at `GET /v1/admin/website/messages`)
- FUO Assistant → `POST /v1/website/assistant` (uses Claude when the server has an Anthropic key, otherwise built-in answers; chats are not stored)

Add the site's address to the server's `CORS_ORIGINS`.

## Rider sign-in and booking (`account.html`)
**Switched off for now:** the main site no longer links to this page (only Pre-register is shown until launch). To turn it back on, add a "Sign in" link to `account.html` in the header and footer of `index.html`. Set `const API=''` in `account.html` too; while it is empty the page says sign-in opens at launch.

What it does with the server connected:
- Sign in with phone or email code (`/v1/auth/otp/request`, `/v1/auth/otp/verify`), or Google / Apple (`/v1/auth/social`).
- Book a ride: place search, prices for every class, pay with a saved card or wallet, card-hold notice, then `POST /v1/trips`.
- Live trip: status, driver, car and plate, PIN, Route Lock, the driver's car on the map (WebSocket `driver_location`), SOS with a 3-second cancel window, cancel with the fee rules, rating, receipt PDF.
- My trips, profile, trusted contacts, saved places, sign out.
- The rider must pass the same checks as in the app (`canBook`). ID checks and adding cards stay in the mobile app.

Setup:
- Google button: set `WEB_GOOGLE_CLIENT_ID` (a Web client ID) on the server, and add the site's address as an authorised JavaScript origin in Google Cloud.
- Apple button: set `WEB_APPLE_SERVICES_ID` (a Services ID) and register the site's domain and return URL with Apple.
- Without these the buttons are hidden and phone/email sign-in still works.
- Map: uses OpenStreetMap tiles for now; swap the tile URL in `account.html` for FUO's map provider before launch (OSM's servers are not for heavy production use).
- The sign-in refresh token is kept in the browser's localStorage (`fuo-web-rt`); the access token stays in memory only. Serve the site over HTTPS with a strict Content-Security-Policy.

## Add news
Add an entry to `news.json` (`id`, `date` as YYYY-MM-DD, `tag`, `title`, `summary`, `body` as a list of paragraphs). Newest shows first.

## Before going live
Have the Privacy, Terms and Cookies text in `index.html` checked by a lawyer, and add FUO's real contact email and phone.

## View pre-registrations
Sign in to the Supabase dashboard as an authorized project administrator and open **Table Editor → prelaunch_signups**. Row Level Security deliberately prevents public website visitors from reading registrations. Keep dashboard access limited to trusted staff.
