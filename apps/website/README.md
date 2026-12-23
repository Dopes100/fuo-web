# FUO website

Static site: `index.html`, `account.html`, `news.json`, `img/` and `vendor/leaflet/`. No build step; serve the folder with any web server.

## Email verification
The "Verify your email" email is finished. **All its code is in one folder: [`email-verification/`](../../email-verification/).** The guide, [docs/EMAIL_VERIFICATION.md](../../docs/EMAIL_VERIFICATION.md), explains how it works and how to switch sending on.

It runs on the FUO server, not in this folder: everything here is public, and the email account's secret token must never be. The website's part:

- **The pre-register form asks for an email address.** The server emails a link to it, and the form shows *Check your email* with *Send it again* and *Use another email address*. When the person presses the button in the email, the page changes to *You're on the list* by itself.
- **Until an email service is connected to the server, the form says "Pre-registration isn't open yet"** and saves nothing.
- Keep the two links under [Privacy and Terms links](#privacy-and-terms-links) working.

## Connect it to the FUO server
Set `const API=''` near the end of `index.html` to the server address (for example `https://api.example.com`).
While it is empty, the forms tell visitors honestly that nothing was sent, and the assistant uses its built-in answers.

With the server connected:
- Pre-register form → `POST /v1/prelaunch/signups`, then `GET /v1/prelaunch/verification` every 5 seconds while *Check your email* is open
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
- The section `id="founding-riders"` sits right under the hero (direct link: `myfuo.com/#founding-riders`). Its Pre-register button opens the form at the top on Ride.
- "Read the full rules" and the footer link "Founding Riders rules" open the same rules as the app. The FAQ and FUO Assistant also answer questions about the offer.
- The numbers are written into the page and match the campaign's defaults (migration 040): R150, first 1,000 riders, 25 paid rides of R50 or more within 60 days, 60 days to use it, at most 4 rides a day and 5 with the same driver, rides under 1 km or 3 minutes don't count. If staff change the campaign in the console, change the page too, and `FACTS` in `apps/api/src/modules/website/service.ts`.
- When the 1,000 places are taken or the offer ends, remove the section, its FAQ line, the `founding` entry in `LEGAL`, the footer link and the first FUO Assistant topic.
- Pre-registering doesn't reserve a place: places go to the first 1,000 riders who verify their ID in the app. The page and the rules say so.

## iPhone 18 Pro draw (pre-registration)
- Two prizes: one iPhone 18 Pro for a rider and one for a driver. For people aged 18 and over in South Africa and Zimbabwe who do five steps: pre-register with a +27 or +263 number and verify their email address, follow FUO's official Instagram page, like the iPhone 18 Pro reel, comment "MY FUO" on it, and tag at least 5 friends in the comments. Closes 31 January 2027 at 23:59 (South African time); winners drawn by 7 February 2027.
- **It shows by itself only while the form is connected** (`API` is set) and until the closing time: a note at the top of the form, the section `id="iphone-draw"` after the R150 offer, an FAQ line, the rules (`draw` in `LEGAL`), a line in the Privacy notice and a FUO Assistant answer. While `API` is empty nobody can enter, so it stays hidden. To look at it before then, add `?preview=draw` to the address (e.g. `myfuo.com/?preview=draw`). To switch it off early, set `DRAW_ON=false` here and in `apps/api/src/modules/website/service.ts`.
- The prize picture (`img/iphone18pro.webp`) is a photo of the iPhone 18 Pro that FUO supplied, cut out of its black background. It looks like Apple's own product photo, with the Apple logo, and Apple's guidelines ask other companies not to use their photos or logo in promotions. If Apple objects, or you can get your own photo of the prize (for example from the shop that sells you the phones), swap the file. Keep the lines "Picture for illustration only. Colour may differ." and "Apple is not a participant in or sponsor of this draw".
- **Instagram** asks every promotion to release it from responsibility and to say that it doesn't sponsor, endorse or administer it. Both are in the rules. If the steps change, change them everywhere they are written: the note at the form, *You're on the list*, the section, the FAQ, the rules and the assistant's answer in `index.html`; `DRAW_FACT` and `DRAW_TOPIC` in `apps/api/src/modules/website/service.ts`; and `signupPage` in `apps/api/src/modules/email/page.ts`.
- **Before switching it on** (South Africa: Consumer Protection Act, section 36 and regulation 11):
  - appoint an independent attorney or registered auditor (not FUO staff) to oversee and certify the draw. The rules promise this;
  - ask a Zimbabwean lawyer whether the draw needs approval from Zimbabwe's Lotteries and Gaming Board;
  - keep the draw records for at least three years: the rules, the entries, how and when the winners were drawn, who won and proof that the prizes were delivered.
- **Running the draw:** download the sign-ups (`GET /v1/admin/prelaunch/export.csv`). Keep riders and drivers with a +27 or +263 number whose `emailVerifiedAt` is filled in and before the closing time (staff can also tick *Verified email only* in the console and press *CSV*). The database keeps one sign-up per role and phone number, so each person has one entry per draw. With the independent person present, draw one rider and one driver at random; if the same person comes up in both, draw again for the second prize. Contact the winners on the number they gave. They have 7 days to reply, give their Instagram username and show an ID or passport that proves they are 18 or older. Check on Instagram that they follow FUO's page and that the like, the "MY FUO" comment and at least 5 tags were there before the closing time. If anything is missing, draw again. FUO's server can't see Instagram, so this check is done by hand. Announce winners by first name and surname initial only.

## Privacy and Terms links
`https://www.myfuo.com/#privacy` and `/#terms` open the Privacy and Terms pop-ups. FUO's emails link to them, so keep both addresses working.

## Add news
Add an entry to `news.json` (`id`, `date` as YYYY-MM-DD, `tag`, `title`, `summary`, `body` as a list of paragraphs). Newest shows first.

## Before going live
Have the Privacy, Terms and Cookies text in `index.html` checked by a lawyer, and add FUO's real contact email and phone.
