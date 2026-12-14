# Project status

Last updated: 14 December 2026. Read this before planning work.

**In one line:** all the features of the prototype now have server code, database tables, app screens and automated tests. What is left needs FUO itself: contracts and keys for the outside providers (card payments, SMS, road maps, ID checks, calls, WhatsApp, flights, bank payouts), app store accounts, legal documents and an outside security test. Until the keys are added, those providers run in **test mode**.

Labels used here:

- ✅ **Done and tested:** implemented and covered by an automated test that passes against a real database.
- 🟡 **Done, test mode:** works end to end with a stand-in provider, and that is tested. The code for the real provider is written but has **not** been run against the provider, because that needs FUO's account and keys.
- ⚪ **Not tested:** code exists, but nothing has proved it works.
- 🔴 **Outstanding:** not built yet, or needs something only FUO can supply.

## Proof

| Check | Result |
|---|---|
| Automated tests (`npm test`) | **140 / 140 pass** against PostgreSQL 16 + PostGIS and Redis 7 (4 test files: unit, integration, coverage of every older endpoint, and the new features) |
| Every API endpoint has a test | Yes. The 135 endpoints in [API.md](API.md) are each called at least once by the tests. |
| Price rules vs the prototype | 4,980 of 5,000 random trips give the same price. The other 20 differ by **50 cents**: the prototype's decimal rounding drops exact halves; the server rounds them correctly. |
| Database | All 10 migrations apply to an empty database. Demo data loads, and loads again safely. |
| API type-check and build | Clean |
| Docker | **Verified.** The API image builds; in the container the migrations and demo data ran, `/health` was green, and a smoke test passed (sign-in, file upload, place search, voice match, 12 prices, `/docs`). This found and fixed one real bug (the container crashed looking for a development-only log formatter). Note: where this was made, the build needed the sandbox's proxy certificate added; on a normal machine `docker compose up --build` needs nothing extra. |
| Load test | `apps/api/scripts/load-test.mjs`, one 4-core machine, 15 s per endpoint, **0 errors**: `/health` 8,377 req/s (p99 12 ms); place search 2,249 req/s (p99 35 ms); one price 1,505 req/s (p99 50 ms); all 12 prices at once 177 req/s (p99 161 ms). This is a single-machine check, not a production capacity test. |
| Mobile app type-check | Clean |
| Mobile app web bundle | Builds (`expo export -p web`) |
| Mobile app in the browser | 11 scripted runs against the live API, all pass, **0 console errors**: rider booking with stops, schedule, someone else and split; trip chat; help desk and lost item; saved places; split requests; alerts; ID verification; privacy (consents, export); driver setup with document photo; driver network; driver trip with chat. Screenshots in `docs/screenshots/`. |
| Staff web console | Two scripted browser runs against the live API: **38 / 38** checks on the main suite and **6 / 6** on the later additions, **0 page errors**. Every staff role was signed in except support (no demo support login). The rider's SOS reached the control room live over the WebSocket in about 0.3 s. Screenshots in `docs/screenshots/console/`. |

## Backend (API + database)

| Area | Status | Notes |
|---|---|---|
| Phone sign-in with SMS code, new accounts | ✅ / 🟡 | SMS goes to the `console` (log). Clickatell and Twilio SMS adapters ⚪ |
| Staff password sign-in and lockout | ✅ | |
| Roles checked on the server | ✅ | |
| Refresh-token rotation, reuse detection | ✅ | |
| Rate limits per user (signed in) or per IP (signed out) | ✅ | Tighter limits on sign-in, ID checks, bank details, data export |
| Prices for every class, airport fee, passengers, multi-stop | ✅ | |
| Executive Shuttle multi-day hire | ✅ | |
| 18% / 82% split; admin can change it (audited, new trips only) | ✅ | |
| Booking: now, scheduled, for someone else, company account | ✅ | |
| Driver matching, offers, women-only rides | ✅ | |
| Nearest drivers first, widening circles | ✅ | Offers go one driver at a time, nearest first. The search widens 1.5 → 3 → 5 → 8 → 12 km only when no closer suitable driver is free or all said no. 15 s per driver. Tested with drivers at 1, 4 and 10 km. Circles set in `.env` (`DISPATCH_RINGS_M`). |
| **Drive My Car**: support partner, insurance and manual-gearbox checks in matching; admin sets partner and insurance | ✅ | The insurance reference is only stored; checking it with an insurer is 🔴 |
| PIN, silent duress, destination hidden before PIN | ✅ | |
| Live GPS, WebSocket events | ✅ | |
| **Trip chat** (typed or voice-typed) and quick replies | ✅ | |
| **Masked calls** through FUO | 🟡 | `console` provider. Twilio adapter ⚪ |
| **Trip photos and audio/video recordings** | ✅ | Stored through signed upload links; kept longer when there is an incident |
| **File uploads** (signed upload links, size and type checks) | 🟡 | `local` storage tested. S3-compatible storage adapter ⚪ |
| **Voice destination and place matching** | ✅ / 🟡 | Built-in matcher tested. The optional Claude matcher (`AI_PROVIDER=anthropic`) is ⚪; it has refusal fallbacks turned on |
| **Flight tracking for airport pickups** | 🟡 | `mock` provider tested, including a background job that moves the pickup when the flight is late. AeroDataBox adapter ⚪ |
| Charge on completion, safe to retry | 🟡 | `mock` gateway. Peach and Paystack adapters ⚪ |
| **Card capture in the app** | 🔴 | Still a "test card" button. Needs the gateway's SDK and account (card numbers must never reach FUO's server) |
| Double-entry ledger, tips, waiting fee, refunds, wallet | ✅ | |
| **Split fare**: requests, pay, decline, expiry | ✅ | Each person pays with their own card or wallet |
| **Driver bank details and payout batches** (CSV file for the bank, mark paid) | ✅ | Bank account numbers are encrypted |
| **Payouts by API** | 🟡 | `manual` (CSV) tested. Paystack transfer adapter ⚪ |
| SOS: saved first, nearest unit, contacts texted, WhatsApp | ✅ / 🟡 | SMS `console`; WhatsApp `none`. Meta WhatsApp adapter ⚪; its message templates need Meta approval 🔴 |
| SOS without internet | ✅ (app) | The app opens a ready-made SMS to trusted contacts |
| Control room API: incidents, timeline, GPS trail, units, dispatch | ✅ | |
| Safe places, hotspots (two people to publish), danger reports, heat map | ✅ | |
| Company accounts: policy, members, cost centres, invoice | ✅ | |
| Admin: users, suspend, roles, driver approval, documents, audit log | ✅ | |
| Driver network posts, moderation, alerts | ✅ | |
| **Help desk and lost items** | ✅ | |
| **ID / selfie verification** (needed for women-only rides; gender locked once verified) | 🟡 | `mock` provider tested, staff review queue tested. Smile ID adapter ⚪ |
| **Push notifications** | 🟡 | `console` provider tested, including removing uninstalled devices. Expo push adapter ⚪; needs FUO's EAS project 🔴 |
| **POPIA tools**: consents, data export, account deletion, retention clean-up job | ✅ | The legal documents themselves are 🔴 |
| Background jobs (flights, split expiry, retention), one runner at a time | ✅ | |
| Configuration | ✅ | Fixed in this round: `npm run dev` now reads `.env` (before, only Docker did), and `OTP_DEV_ECHO=false` in `.env` was read as "on" |
| `/metrics` for monitoring (Prometheus, needs a token) and `/health` | ✅ | |
| Road distance for prices | 🟡 | `straight` (as the crow flies × 1.3). OSRM and Google adapters ⚪ |

## Mobile app (`apps/mobile`)

Built and checked in the browser: sign-in, booking (every class, stops, schedule, for someone else, split, company, flight number, Drive My Car details, typed or voice destination), live trip (chat, call, flight card, SOS, lost item), receipt, tip, rating, driver home (online switch, offers, PIN, chat, Drive My Car photos), driver setup (vehicle, document photos, preferences, bank), driver network, safety and trusted contacts, saved places, split requests, alerts, help desk, ID verification, privacy (language, consents, export, delete account), light and dark mode.

**Booking and trip map (changed after reviewer feedback):**
- The map now fills the screen. The panel on top can be swiped down to see the whole map (pinch to zoom, drag to move) and swiped up again; tapping the handle does the same.
- Pickup is no longer fixed to the phone's position. Pickup, destination and stops can each be set by search, by "use my current location", or by moving the map under a pin. This lets a rider check prices anywhere, e.g. Cape Town while in Johannesburg.
- Search covers the whole world map: on phones it uses the phone's own map search (Apple Maps on iPhone, Google on Android) with no country added, results nearest to the rider first. FUO's own place list (landmarks and airports, words in any order) is shown alongside.
- Prices work for any pickup and destination, but they are in rand at South African rates. Each new country needs its own currency and price list ⚪.
- The booking button stays visible at the bottom. On the live trip, the SOS button stays visible even when the panel is lowered.
- Checked in the browser (8 / 8 new checks, 11 / 11 earlier checks, 0 errors). The real map, the pin on the real map and the phone's address search only run on Android and iOS and **have not yet been tried on a real phone** ⚪.

Notes:
- **Languages:** English is complete. isiZulu, Afrikaans, Sesotho and isiXhosa are **drafts** and must be checked by native speakers 🔴.
- **Push notifications** need FUO's Expo (EAS) project id in `app.json` 🔴.
- **Offline maps** are not built 🔴. Only the offline SOS text message is.
- Android and iOS were not run on real phones here. The app was checked in its web build. Test on devices before release.
- `npx expo lint` could not run here (it downloads its settings from Expo's servers, which were blocked). Run it once on a developer machine.

## Staff web console (`apps/console`)

✅ Built and checked in the browser. Plain HTML and JavaScript, no build step (see `apps/console/README.md`). Same colours, font, logo and components as the prototype, light and dark.

| Section | Who sees it | What it does |
|---|---|---|
| Control room | security, admin | Live incidents over the WebSocket; SOS, duress and crash shown in red; silent alerts hide the phone number; timeline; acknowledge, send nearest or chosen unit, resolve / false alarm with a note; units on/off duty; live trips |
| Drivers | admin | Applications by status, view and approve/reject documents, approve/suspend drivers, Drive My Car partner and insurance |
| Verifications | admin, support | ID photo and selfie side by side; ID number masked; warning when the same ID is on another account; approve / reject |
| Help desk | support, admin | Ticket queue, conversation, reply, resolve/close/reopen, mark lost item returned |
| Payments | admin | Ledger check, FUO fee change (with reason), refunds, payout batches, bank CSV, mark batch paid |
| Users and trips | admin | Search, suspend/ban/reactivate, staff roles, recent trips with a Refund button |
| Risk and demand | admin, analyst | Danger reports review, demand by area |
| Network and alerts | admin | Hide/remove/restore driver posts, broadcast alerts |
| Company | corporate admin, admin | Employees, cost centres, travel policy, company trips |
| Audit log | admin | Every staff action, with readable names |

Building the console showed 8 gaps in the API. Seven are now fixed and tested: document files and Drive My Car details in the driver list; payment ids in the trip list (for refunds); a list of hidden posts to restore; reading a company's policy and cost centres; audit entries for danger-report reviews, alerts and moderation; ID photos viewable from the console's web address. The eighth is minor and left as is: a malformed file key gets "400 invalid" rather than "404 not found". Bugs found by the browser runs and fixed: the refund amount box refused cents.

Not done here: a map view (the console links to a map instead); payout bank file download with real amounts (no driver in the demo data is owed R100 yet; the CSV itself is covered by an API test); the support role sign-in (no demo support account; its permissions are covered by API tests).

## Needs FUO (cannot be finished in code)

- **Provider accounts and keys:** payment gateway (Peach or Paystack, plus its card SDK in the app), SMS (Clickatell or Twilio), road distance (OSRM server or Google), ID checks (Smile ID), masked calls (Twilio), WhatsApp (Meta, with approved templates), flights (AeroDataBox), bank payouts (Paystack), push (Expo EAS project). Each adapter is written; each needs a sandbox test with the real account. In production the server refuses to start with the test-mode payment, SMS or ID-check provider, and warns about the others.
- **App store accounts** (Apple and Google) and app signing.
- **Native-speaker review** of the four draft translations.
- **POPIA:** privacy policy, terms, information officer registration, and legal review of the 18% / 82% driver terms. Set `retention_days` to what the lawyers decide.
- **Armed-response partner contract** and their radio or phone link for `response_units`.
- **Insurance partner** for Drive My Car.
- **Production hosting:** managed PostgreSQL with backups, Redis, HTTPS, log storage, alerts on `/metrics`.
- **External security test (pen test)**, a production-size load test, and a backup restore test.
- **Offline maps** (to build, if wanted).

## Before launch: checklist

- [ ] Production `.env` (the server refuses development values, see SETUP.md)
- [ ] Payment gateway contract + sandbox test + live test with a real card; card capture SDK in the app
- [ ] SMS provider account + test
- [ ] Routing provider + price check on 50 real routes
- [ ] KYC provider sandbox test
- [ ] Twilio, Meta WhatsApp, AeroDataBox, Paystack payouts sandbox tests
- [ ] Expo EAS project, push test on real phones
- [ ] Apps tested on real Android and iOS phones
- [ ] Armed-response partner contract and integration
- [ ] Pen test, load test on production hardware, backup restore test
- [ ] POPIA documents and legal review
- [ ] Native-speaker review of translations
