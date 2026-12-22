# FUO website

Static site: `index.html`, `account.html`, `news.json`, `img/` and `vendor/leaflet/`. No build step; serve the folder with any web server.

## Connect it to the FUO server
Set `const API=''` near the end of `index.html` to the server address (for example `https://api.example.com`).
While it is empty, the forms tell visitors honestly that nothing was sent, and the assistant uses its built-in answers.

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

## Founding Riders offer (R150)
- The section `id="founding-riders"` sits right under the hero (direct link: `fuo.africa/#founding-riders`). Its Pre-register button opens the form at the top on Ride.
- "Read the full rules" and the footer link "Founding Riders rules" open the same rules as the app. The FAQ and FUO Assistant also answer questions about the offer.
- The numbers are written into the page and match the campaign's defaults (migration 040): R150, first 1,000 riders, 25 paid rides of R50 or more within 60 days, 60 days to use it, at most 4 rides a day and 5 with the same driver, rides under 1 km or 3 minutes don't count. If staff change the campaign in the console, change the page too, and `FACTS` in `apps/api/src/modules/website/service.ts`.
- When the 1,000 places are taken or the offer ends, remove the section, its FAQ line, the `founding` entry in `LEGAL`, the footer link and the first FUO Assistant topic.
- Pre-registering doesn't reserve a place: places go to the first 1,000 riders who verify their ID in the app. The page and the rules say so.

## Add news
Add an entry to `news.json` (`id`, `date` as YYYY-MM-DD, `tag`, `title`, `summary`, `body` as a list of paragraphs). Newest shows first.

## Before going live
Have the Privacy, Terms and Cookies text in `index.html` checked by a lawyer, and add FUO's real contact email and phone.
