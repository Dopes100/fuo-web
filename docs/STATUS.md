# Project status

Last updated: 15 December 2026. Read this before planning work.

**In one line:** all the features of the prototype now have server code, database tables, app screens and automated tests. What is left needs FUO itself: contracts and keys for the outside providers (card payments, SMS, road maps, ID checks, calls, WhatsApp, flights, bank payouts), app store accounts, legal documents and an outside security test. Until the keys are added, those providers run in **test mode**.

Labels used here:

- ✅ **Done and tested:** implemented and covered by an automated test that passes against a real database.
- 🟡 **Done, test mode:** works end to end with a stand-in provider, and that is tested. The code for the real provider is written but has **not** been run against the provider, because that needs FUO's account and keys.
- ⚪ **Not tested:** code exists, but nothing has proved it works.
- 🔴 **Outstanding:** not built yet, or needs something only FUO can supply.

## Proof

| Check | Result |
|---|---|
| Automated tests (`npm test`) | **274 / 274 pass** against PostgreSQL 16 + PostGIS and Redis 7 (16 test files, including the vehicle library (photo per make, model and colour; exact-match rule; admin upload, replace, turn off; missing-photo list), route lock (choose the road, change it on the way, the 20-second check, SOS when there is no answer, 1 km off or the phones go silent), chat in any language, saying the destination in other languages, rider access needs (blind, guide dog, deaf), cancellation fees and reasons, promo codes and referrals, change destination, heading home, and messaging the driver after a trip) |
| Every API endpoint has a test | Yes. The endpoints in [API.md](API.md), including the 6 added on 15 December (promos, referral, change destination, heading home), are each called at least once by the tests. |
| Price rules vs the prototype | 4,980 of 5,000 random trips give the same price. The other 20 differ by **50 cents**: the prototype's decimal rounding drops exact halves; the server rounds them correctly. |
| Database | All 23 migrations apply to an empty database. Demo data loads, and loads again safely. |
| API type-check and build | Clean |
| Docker | **Verified.** The API image builds; in the container the migrations and demo data ran, `/health` was green, and a smoke test passed (sign-in, file upload, place search, voice match, 12 prices, `/docs`). This found and fixed one real bug (the container crashed looking for a development-only log formatter). Note: where this was made, the build needed the sandbox's proxy certificate added; on a normal machine `docker compose up --build` needs nothing extra. |
| Load test | `apps/api/scripts/load-test.mjs`, one 4-core machine, 15 s per endpoint, **0 errors**: `/health` 8,377 req/s (p99 12 ms); place search 2,249 req/s (p99 35 ms); one price 1,505 req/s (p99 50 ms); all 12 prices at once 177 req/s (p99 161 ms). This is a single-machine check, not a production capacity test. |
| Mobile app type-check | Clean |
| Mobile app web bundle | Builds (`expo export -p web`) |
| Mobile app in the browser (15 Dec) | Latest runs against the live API: booking flow 42/42, VIP 20/20, escort 15/15, parcel security 17/17, promo + invite + cancel 7/7, help tab + cancel reasons + chat after the trip 15/15, translator + accessibility 21/21, route lock 33/33, vehicle library 12/12 (Saver shows the grey Polo Vivo, Premium the red C-Class, Executive Shuttle the black V-Class; the trip shows the driver's car photo and plate; driver form colour chips and model suggestions), all with 0 page errors. Earlier: 11 scripted runs against the live API, all pass, **0 console errors**: rider booking with stops, schedule, someone else and split; trip chat; help desk and lost item; saved places; split requests; alerts; ID verification; privacy (consents, export); driver setup with document photo; driver network; driver trip with chat. Screenshots in `docs/screenshots/`. |
| Layout check (15 Dec) | Automatic check of every button, tag, chip and icon for text spilling out, cut-off text and content running off the screen. Demo: every screen and tab in all 5 languages and 3 text sizes, on phone and desktop width (1,500 screens), plus every button tapped one and two levels deep (about 700 taps). App: every screen as rider and driver in all 5 languages. **0 layout faults and 0 errors remaining.** Fixed: VIP "Pending" and "Quoted, waiting for client" tags spilling out of their pills; demo section switcher on phones; plate "ZA" flag; long isiXhosa tab names; Help links; demo top bar taking 40% of a phone screen; driver-setup vehicle names ("dmc" → "Drive My Car") and seats label; PSIRA date hint cut off; empty-state text on Safety, Split fares and Wallet; the app forgetting driver mode after a restart. |
| Demo prototype (15 Dec) | 20 scripted browser runs, **349 checks, 0 failures, 0 page errors**: vehicle library (class example photos, the driver's car photo with plate on the trip, admin upload with preview, turn off and on, the missing-photo list, saved after reload), route lock (choose the road, change it on the way, "Is everything OK?" with the PIN, the PIN backwards, SOS after 20 s with no answer, SOS at 1 km off), the chat translator (Shona both ways, with a stand-in for FUO AI), saying the destination in Shona, isiZulu and Chinese, blind-rider mode with trip updates read aloud, booking, maps and live car tracking, VIP, escort, parcels, cancellation fees and reasons, promo codes, change destination, heading home, the 3D driver and rider maps, help with quick answers, and messaging the driver after a trip. |
| Staff web console | Two scripted browser runs against the live API: **38 / 38** checks on the main suite, **6 / 6** on the later additions and **14 / 14** on the vehicle library (upload a photo, preview, prefill from the missing list, turn off and on, audit log), **0 page errors**. Every staff role was signed in except support (no demo support login). The rider's SOS reached the control room live over the WebSocket in about 0.3 s. Screenshots in `docs/screenshots/console/`. |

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
| 20% / 80% split; admin can change it (audited, new trips only) | ✅ | |
| Booking: now, scheduled, for someone else, company account | ✅ | |
| Driver matching, offers, women-only rides | ✅ | |
| Nearest drivers first, widening circles | ✅ | Offers go one driver at a time, nearest first. The search widens 1.5 → 3 → 5 → 8 → 12 km only when no closer suitable driver is free or all said no. 15 s per driver. Tested with drivers at 1, 4 and 10 km. Circles set in `.env` (`DISPATCH_RINGS_M`). |
| **Drive My Car**: support partner, insurance and manual-gearbox checks in matching; admin sets partner and insurance | ✅ | The insurance reference is only stored; checking it with an insurer is 🔴 |
| **FUO VIP Escort**: **R2,000 base per booking, always paid, plus R45/km for each escort vehicle (1-3)** (e.g. 6 km with 1 escort = R2,270), no extras; escorted car and registration required; offered only to escort-class drivers (migration 012, 2 tests) | ✅ | 🟡 With 2 or 3 escort vehicles the price is right, but only **one** escort driver is dispatched: sending a convoy of 2-3 drivers to one trip is not built. ✅ PSIRA company and officer checks are now built (see "FUO VIP Escort for security companies only" below). 🔴 Not tested on a real phone. |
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

## Matching other ride-hailing apps (added 15 December 2026)

Checked against what riders and drivers expect from the big ride-hailing apps. Money rule everywhere: **FUO keeps 20% of the fare, the driver gets 80%**, plus 100% of tips and waiting fees.

| Feature | Status | Notes |
|---|---|---|
| Late cancellation fee (R30 after 2 min, or once the driver is waiting) | ✅ | Server, app and demo. Driver gets R24, FUO R6. Amounts are settings (`cancel_fee_cents`, `cancel_free_s`). The app shows the free-cancel countdown and asks before charging. |
| No-show fee (driver waited 5 min at pickup) | ✅ | Same fee and split. Refused before 5 min (`no_show_too_early`). |
| Driver hands a trip back → rider is matched again, free | ✅ | The trip goes back to the search; the driver who dropped it is not asked again. |
| Promo codes (admin-created) and refer-a-friend (R50 / R50) | ✅ | FUO pays every discount (ledger account `promotions`); the driver is paid on the **full** fare. Rider always pays at least R10. A cancelled trip gives the code back. Demo code: `WELCOME` (20% off the first trip, up to R40). |
| Change destination during a trip | ✅ | Priced again with the booking's rules and commission; driver notified (address only after the PIN). Not for deliveries, VIP or day hire. |
| Driver "Heading home" filter (twice a day) | ✅ | Only trips that end closer to home than they start. |
| Driver navigation: tilted 3D map, heading-up, turn banner | Demo ✅ · App ⚪ | Demo tested. App: 3D follow camera with buildings plus one-tap **Waze** / **Google Maps** hand-off; type-checked but not yet run on a phone (the web preview has no map). Real turn-by-turn voice comes from Waze or Google Maps. |
| Cancel with a reason ("Requested by mistake", "Driver asked me to cancel", "I felt unsafe", ...) | ✅ | Server, app and demo. The rider must pick a reason; the screen shows the fee before confirming. **No fee** for "I felt unsafe", or "Driver asked me to cancel" (up to 2 times in 30 days, so it can't be abused). Those two also open a help-desk case about the driver automatically. |
| Help tab (rider and driver) with quick answers | ✅ | App: new **Help** tab next to Safety. Recent trips with one tap to Message, Lost item, Fare question; "Talk to FUO Support" (real person, in-app conversation); 10 rider and 7 driver quick answers. Demo: Help button on the home screen with the same. Before this the help desk existed but was only reachable from Account. |
| Message the driver after the trip (lost items) | ✅ | The trip chat stays open **24 hours after the trip**, and for as long as a lost-item case is open. Numbers stay hidden. After that the rider uses Help and FUO contacts the driver. Server tested; app and demo tested in the browser. |
| FUO car on the 3D maps | Demo ✅ · App ⚪ | The white FUO car with the brown roof, seen from behind, drives along the road on the driver and rider 3D maps (the rear badge was removed so no other brand shows). Image: `apps/mobile/assets/cars/rear.png`. App: used as the car marker in 3D mode; type-checked, not yet run on a phone. The flat 2D map keeps the simple car icon until a top-down view is made. |
| Rider 3D map with live car | Demo ✅ · App ⚪ | Demo tested: tilted map that follows the car, "Thabo is 3 min away" banner, 2D/3D switch. App: 3D follow camera on the car with a 2D/3D button; type-checked, not yet run on a phone. |
| **Chat translator, any language** (40 languages: Shona, isiNdebele, Chichewa, Kiswahili, Chinese, Portuguese, French, Arabic, Hindi and the 11 South African languages...) | Server ✅ · App ✅ · Demo ✅ · **real translation 🟡** | Each person picks the language they read chat in (*Account → Translator and accessibility*). Messages are translated into the reader's language and the original is shown underneath. **Tested with a stand-in translator**; real translation needs `AI_PROVIDER=anthropic` and an API key (Claude), not yet run live. Without it, messages arrive as written and the app says so. In the published demo, FUO AI translates for real when the viewer allows it. |
| **Speak instead of typing (any language)** | 🟡 | Uses the phone's own voice typing (keyboard microphone). Chinese, Portuguese, French etc. are well supported. **Shona and some South African languages are often not offered by phones**; for those the rider types. A cloud speech-to-text service for them is **not built** ⚪ (needs a provider choice). |
| **Read aloud** (Listen button on messages; new messages and trip updates read aloud) | App ✅ in browser · phones ⚪ | Uses the phone's voices (`expo-speech`). Phones often have **no Shona or isiZulu voice**; the settings screen tells the rider when there is none. Not yet heard on a real phone. |
| **Say the destination in another language** ("Ndoda kwenda kwa Harare") | ✅ / 🟡 | Built-in: Shona, isiZulu, isiXhosa, Sesotho, Afrikaans, Kiswahili, Portuguese, French, Spanish, Chinese openings, plus words for airport / hospital / station. Any language with the AI provider (⚪ not run live). If the place is not in FUO's list, the app puts what it heard ("Harare") into the map search. |
| **Blind or low vision / guide dog / deaf riders** | Server ✅ · App ✅ · Demo ✅ | The rider ticks what applies once. The driver sees it **before accepting** and on the trip, with what to do (come to the door, say your name and "FUO", guide to the car, read the PIN check aloud; guide dogs always accepted, never charged as pets; message instead of calling). For blind riders: a large "Say where you're going" button first on the home screen, trip updates read aloud (driver name, car, plate letter by letter), "Hear trip status" (also reads the PIN). Screen-reader labels added; a full screen-reader (VoiceOver / TalkBack) test on phones is ⚪. Dispatch does not yet prefer drivers trained for this ⚪. |
| **Vehicle library** (a photo per make, model and colour; riders see the car that is coming) | Server ✅ · Console ✅ · App ✅ · Demo ✅ | Admin uploads a photo for a make, model and colour in the staff console (*Vehicles*), optionally as the example photo for a ride class. When a driver registers a car, the app finds the photo for that **exact** make, model and colour; the rider sees it on the trip with the driver's plate. Booking shows the class example (Saver: grey VW Polo Vivo; Premium: red Mercedes-Benz C-Class; Executive Shuttle: black Mercedes-Benz V-Class). Makes written different ways match (VW / Volkswagen, Mercedes / Mercedes-Benz), and admins add other names (V300 for a V-Class). Colours are a fixed list of 13 so they match; "Gray" and "Platinum Grey" count as grey. **No exact match = no photo** (never a wrong-colour car); the console lists drivers' cars still without a photo. **Limits:** the three demo photos are the ones supplied for this demo; FUO must confirm it may use them, or replace them with its own. Photos are stock pictures of the model, not of the driver's own car. An uploaded photo reaches every API server within 30 s. Image moderation (checking an upload really is that car) is by the admin ⚪. |
| **Route lock** (rider chooses fastest, medium or slowest; the car must keep to it) | Server ✅ · App ✅ · Demo ✅ · **real roads 🟡** · **in-car tracker 🔴** | The rider picks the road before booking; the price does not change. On the way the rider can change it (*On the way: change route*); the driver is told. Every position from both phones is checked against the road: more than 200 m off for 30 s sends a silent alert to the control room and asks the rider "Is everything OK?" with 20 seconds to enter their PIN (backwards = silent duress). No answer, Help, more than 1 km off, the rider's phone going silent while off the road, or **both phones silent for 60 s** raises a full SOS (control room, armed response, trusted contacts). The driver never sees the check. **Honest limits:** a switched-off phone cannot call anyone; the alarm comes from FUO's server, which notices the silence. A GPS tracker wired into the car is needed to keep tracking when both phones are taken (hardware, outstanding). Without OSRM or Google, the three roads are **approximate shapes**, not real streets (the app says so); OSRM/Google alternatives are written but not yet run. The thresholds (200 m, 30 s, 20 s, 1 km, 60 s) need tuning in a pilot, especially for areas with poor signal, to avoid false alarms. Google Maps gets the chosen road as waypoints; Waze cannot follow a chosen road (the driver is told). |
| Surge pricing | Not built (decision) | FUO sells fixed prices. Add only if the team decides to. |
| Rider offers their own price (bidding) | Not built (decision) | Conflicts with fixed prices; a team decision. |
| Per-minute waiting charge at pickup | Not built | The no-show fee covers the long-wait case. |
| Tolls on city trips | Not needed now | Gauteng e-tolls were switched off in 2024. Long-distance tolls are already in FUO Getaway prices. |

## FUO Getaway (holiday travel with a private driver)

Added 14 December 2026. Code: `apps/api/src/modules/getaway/` (pricing, service, routes), migration `db/migrations/011_getaway.sql`, tests `apps/api/test/getaway.test.ts`.

| Area | Status | Notes |
|---|---|---|
| Shuttle categories only: 4×4 double cab bakkie, SUV/4×4, Executive Shuttle, VIP V-Class. Vehicles filtered by passengers (excluding the driver) and bags | ✅ | Staff approve each vehicle for a category after inspection (`PUT /v1/admin/vehicles/:id/getaway`). Economy cars, motorbikes, parcel and truck classes can never be offered |
| Plan: pickup, destination, stopovers, departure and return, adults, children, bags, special luggage, child seats, instructions; distance, days and nights worked out | ✅ | Booking at least **5 days** before departure is enforced by the server |
| Pricing: R7/km, R700 per driver day, R700 per accommodation night; four arrangements (A dedicated chauffeur, B stay park & return with a disclosed standby fee, C drop off & collect with empty km, D one-way with repositioning); compare side by side | ✅ | Tolls, parking, standby fee, local km per day and child seats are **placeholders** for FUO to confirm (`getaway_rules` setting). Prices include VAT |
| Driver accommodation: included (R700/night, allowance paid to the driver 24 h before departure) or customer-provided room (bed, bathroom, privacy) | ✅ | If the driver is replaced before departure, the allowance is taken back and goes to the new driver (bug found and fixed by the tests) |
| Split fare: full, equal, custom (amounts or percentages), by family/group; invites by SMS, WhatsApp link, email, app, secure link and QR; pay without the app; organiser dashboard; daily reminders; cover the balance; replace contributors; adjust unpaid shares; split locked once anyone has paid | 🟡 | Card payments and SMS run on the test-mode providers. WhatsApp returns a wa.me link (no WhatsApp Business account yet). Email is queued as a notification row; no email provider is connected 🔴 |
| Confirmed only when **fully paid and a driver has accepted** | ✅ | |
| Driver offer with the full itinerary, earnings, 20% commission and payout; accept or decline the whole booking; dates reserved | ✅ | The database itself refuses overlapping reservations for a driver (PostgreSQL exclusion constraint) |
| Emergency replacement driver (driver withdraws or staff replace) | ✅ | |
| My Getaway: itinerary, countdown, driver and vehicle, schedule, arrangement, accommodation, price, split status, expenses, changes, cancellation | ✅ | API only. **Live tracking during the holiday reuses the normal trip tracking and is not wired to Getaway yet** 🔴 |
| Changes (extra stop, extend, collection time, extra service): customer approves the cost, then the driver must accept | ✅ | |
| Extra expenses paid by one person or as a new group request | ✅ | |
| Cancellation and refund scale | ✅ | The scale (100% / 75% / 50% / 0%) is a **placeholder** for FUO's lawyers to confirm |
| Rest rules: max 700 km and 10 working hours a day, breaks, no 24-hour service | ✅ | Enforced in pricing and booking; driving-hour logging on the road is not built 🔴 |
| Mobile app screens for Getaway | 🔴 | Built in the clickable prototype only. The Expo app does not have the Getaway screens yet |
| Staff console page for Getaway | 🔴 | API endpoints exist (`GET /v1/admin/getaway/bookings`, replace driver); no console page yet |
| 3D vehicle: white double cab bakkie with canopy | ✅ | `assets/vehicles/getaway-bakkie-canopy/` (glTF model, renders, source). A procedural model: clean but simpler than the photo-real renders of the other classes. A 3D artist should refine it before app-store screenshots |
| Destination photography | 🔴 | The prototype uses drawn illustrations. Licensed photos are needed |

## Mobile app (`apps/mobile`)

Prototype home screen: a **Special services** section (Drive My Car, Executive Shuttle, VIP Escort, FUO Women, FUO Assist, FUO Pets) and the Inter font bundled with the page. ✅ The mobile app now has the Special services page too (apps/mobile/src/app/services.tsx).

Prototype and mobile navigation (✅ built in both; the mobile screens are browser-tested against the real API with `expo export --platform web` + Playwright, 42 checks): the home screen is a **full-screen coastal photo**: Welcome to FUO, the greeting, "Your safety is our #1 priority", a small red **SOS** button and the safety shield at the top, and at the bottom one **Let's go** bar (plus the mic) and two tiles: **Holiday & Getaway · Coming soon** and **Special services**. Let's go asks **Set pickup location** (Current location first, search, or choose on the map), then **Set destination**, then opens the map with a small back button and SOS on top and the cars below, all pictured at the same size. The button reads **Let's go with {class}**, **Choose {parcel}** for deliveries, **Schedule {class}** for a later time. Quick options in the search: Plan my trips (tomorrow 08:00), Courier my package (parcel vehicles only), Trip for someone. Special services is a shortcut: a service goes Set pickup location → Set destination → that service only. FUO Women is refused for male profiles with a message; the server refuses it too (trips/service.ts). Mobile files: src/app/ride.tsx (home), src/app/book.tsx (booking flow), src/app/services.tsx, src/women.tsx, SosPill in src/sos.tsx. 🟡 Not in the mobile app yet: "Keep someone in the loop" contacts for planned trips (the server does not store notify contacts), the Holiday & Getaway booking itself (coming soon). The map is blank in the browser preview (no web map); phones use the native map.

Courier sender / receiver (✅ server, mobile and prototype; server 8 tests in `apps/api/test/parcel.test.ts`, mobile 5 browser checks, prototype 17 checks): **Courier my package** opens **Are you sending or receiving?**, then the other person's name and phone, and **Send the tracking link by SMS / WhatsApp / Both** (Both by default). Sharing cannot be turned off. A delivery cannot be booked without these details, and your own number is refused. When a driver accepts, the server queues a message to that person with the driver's name, car, number plate and phone and a live tracking link (`/t/:token`, public, no sign-in; the driver's phone is hidden once the trip ends). The driver sees the person's name and number with **Call**. The rider's trip screen shows who was told and can share the link again. "Trip for someone" now really sends the passenger the driver, plate and PIN by SMS (before this it was only promised in the text). Files: `db/migrations/013_parcel_share.sql`, `apps/api/src/modules/trips/share.ts`, `apps/mobile/src/parcel.tsx`. 🟡 WhatsApp needs a Meta WhatsApp Business number and an approved `fuo_trip_track` template (`WHATSAPP_PROVIDER=meta`); until then WhatsApp requests go by SMS. In development SMS is printed to the console, not sent. The tracking page is a simple page that refreshes every 10 s; it shows the driver's last reported position, not a live map. In the prototype the messages are simulated in the activity feed.

Parcel security (✅ server, mobile and prototype; server 9 tests in `apps/api/test/parcel-security.test.ts`, mobile 17 browser checks against the real API including the server's minute job, prototype 24 checks): **(1) Photo at pickup.** The driver must photograph the parcel before the trip can start, and must also enter the pickup PIN. When the rider is receiving, the sender gets that PIN by SMS. **(2) Sender checks the photo.** The person who handed the parcel over confirms "Yes, that's my parcel", in the app or on the tracking page. "Not my parcel" raises a `parcel_dispute` incident in the control room and warns the driver not to hand it over. The receiver also sees the photo on the tracking page, so they can recognise the parcel. **(3) Drop-off code.** A 4-digit code goes only to the receiver: by SMS/WhatsApp, or in the app when the rider is the receiver. The driver must photograph the parcel at the door and enter the code. The trip cannot finish without both. After 5 wrong codes the driver must call support. **(4) Late-delivery watch** (`watchParcels`, every minute). Due time = route time + 10 min, set when the parcel is collected. Once it is past due, the driver is asked "Are you still OK?" by push and SMS. "Yes" gives 10 more minutes. No answer within 5 minutes raises a `parcel_late` incident with the driver's last location, and the rider and the other person are told by SMS. 30 minutes past the original due time, whatever the driver says, the nearest available response unit is sent to the driver's location. The rider, the other person and the tracking page then show "FUO security is following your parcel". Files: `db/migrations/014_parcel_security.sql`, `apps/api/src/modules/trips/parcelguard.ts`, `DriverParcelCard`/`ParcelCheckCard` in `apps/mobile/src/parcel.tsx`. 🟡 Not yet: an automatic voice call to the driver (the control room calls by hand; a voice provider is needed); response units are the seeded test units, and a contract with a real armed-response company is still outstanding (see the list below); in the prototype, the photo is a stock parcel image and "make it late" / "30 min late" are demo buttons; the 10, 5 and 30 minute times are constants in `parcelguard.ts`, not admin settings yet.

FUO VIP Escort for security companies only (✅ server, mobile and prototype; server 7 tests in `apps/api/test/escort-companies.test.ts`, mobile 15 browser checks against the real API, prototype 12 checks): **(1) Company registers** in the app (Account › Security company) with its company registration number, PSIRA number, licence expiry and an upload of the PSIRA certificate. It starts as *pending*; an expired licence or a reused PSIRA number is refused. **(2) FUO checks the licence** (`/v1/admin/security-companies`, Admin › Security companies in the prototype) and approves, rejects or suspends it. **(3) The company loads its escort vehicles** (fleet) and **confirms its drivers**. **(4) Each driver** chooses the company in Driver setup › VIP Escort, gives their PSIRA security-officer number and sends the officer certificate, which FUO approves like any driver document. **(5) Escort trips are offered only when all of these hold:** company approved, company licence not expired, driver confirmed by the company, officer certificate approved and not expired, and the driver's car is in the company's fleet. A driver cannot even register an escort-class vehicle that is not in their company's fleet. Suspending the company, removing the driver or taking the car out of the fleet stops escort offers immediately (checked in dispatch, `ESCORT_OK_SQL`). The seeded escort drivers d28/d29 belong to a demo company (`DEMO-PSIRA-0001`, not a real registration). Files: `db/migrations/015_security_companies.sql`, `apps/api/src/modules/escort/`, `apps/mobile/src/escort.tsx`, `apps/mobile/src/app/security-company.tsx`. 🟡 Not yet: FUO checks the PSIRA licence by hand from the uploaded certificate; there is no automatic lookup against PSIRA's register (no public API is known; needs FUO to arrange access). Licence expiry stops escort offers automatically, but there is no reminder before it expires yet. The admin screen exists only in the prototype and the API; the staff web console is still outstanding.

FUO VIP Escort & Protection booking module (✅ server, mobile and prototype; server 14 tests in `apps/api/test/vip-protection.test.ts` plus the updated escort price tests, mobile 20 browser checks against the real API, prototype 37 checks). **Service types:** VIP Vehicle Escort (1-3 escort vehicles, client's car required), Personal Protection Officer (0-3 vehicles), VIP Chauffeur & Protection (0-3), Executive Convoy (2-3, needs provider approval). **Purpose:** personal, airport, business, corporate delegation, private event, holiday, long-distance, other. **Booking types and protection fee:** point-to-point = R2,000 booking base (team included) + R45/km per escort vehicle; return trip = the same on the total return distance, with return options straight away / team waits at destination / return at a set time / another day (set time and another day need a return date after departure); hourly R80 per officer per hour (1-24 h); half-day R400 per officer; full-day R780 per officer; multi-day R650 per officer per day, minimum 2 days. **Protection:** standard unarmed officers included; armed + R900 per armed officer per booking period (days for multi-day, otherwise the whole booking) and always needs provider approval, with a notice that it is not guaranteed. **Officers:** 1-4 priced; 5 or more needs a custom quotation. **Waiting time** (standby or scheduled return, or the Standby extra): R80 per officer per hour. **Extras:** discreet presence, airport meet & greet, overnight protection, armoured vehicle (also needs approval), luggage assistance, VIP chauffeur: priced by the provider (custom quotation); overnight accommodation is always quoted. **Live price summary** from the server: outbound, return, protection package, officers, armed surcharge, waiting, accommodation and extras (shown as "Quote"), VAT 15% shown as included, total. **Book Now / Schedule for Later / Request Custom Quotation.** Bookings with armed protection, a convoy, an armoured vehicle or a quotation wait in the new status `pending_provider` (migration 016) and are not dispatched. An approved security company with a valid licence sees them (`GET /v1/security-companies/:id/vip-requests`; mobile Security company screen; prototype Admin › Security companies), and approves, declines, or sends a quotation (at least the priced part). The client accepts the quotation (`POST /v1/trips/:id/vip/accept-quote`) or cancels. Once approved, the booking is dispatched only to that company's cleared escort drivers. **Confidential booking:** drivers and the provider see "Confidential client". Files: `apps/api/src/modules/pricing/vip.ts`, `apps/api/src/modules/escort/service.ts`, `db/migrations/016_vip_protection.sql`, `apps/mobile/src/vip.tsx`. 🟡 Pricing choices to confirm with FUO: officers are not charged per head on point-to-point and return bookings (the R2,000 base covers the team); time packages are charged per officer; the armed surcharge is per booking (per day on multi-day), not per hour; prices are treated as VAT-inclusive. 🟡 Not yet: a convoy still dispatches one escort driver per trip (several drivers on one trip is not built); the return leg is priced but not dispatched as a second trip; receipts exist as JSON (`/v1/me/receipts/:id`) with no downloadable PDF invoice; "share journey" uses the existing booked-for/tracking link; overnight accommodation and extras have no FUO rate card. 🔴 Not tested on a real phone.

Built and checked in the browser: sign-in, booking (every class, stops, schedule, for someone else, split, company, flight number, Drive My Car details, typed or voice destination), live trip (chat, call, flight card, SOS, lost item), receipt, tip, rating, driver home (online switch, offers, PIN, chat, Drive My Car photos), driver setup (vehicle, document photos, preferences, bank), driver network, safety and trusted contacts, saved places, split requests, alerts, help desk, ID verification, privacy (language, consents, export, delete account), light and dark mode.

**Booking and trip map (changed after reviewer feedback):**
- The map now fills the screen. The panel on top can be swiped down to see the whole map (pinch to zoom, drag to move) and swiped up again; tapping the handle does the same.
- Pickup is no longer fixed to the phone's position. Pickup, destination and stops can each be set by search, by "use my current location", or by moving the map under a pin. This lets a rider check prices anywhere, e.g. Cape Town while in Johannesburg.
- Search covers the whole world map: on phones it uses the phone's own map search (Apple Maps on iPhone, Google on Android) with no country added, results nearest to the rider first. FUO's own place list (landmarks and airports, words in any order) is shown alongside.
- Prices work for any pickup and destination, but they are in rand at South African rates. Each new country needs its own currency and price list ⚪.
- The booking button stays visible at the bottom. On the live trip, the SOS button stays visible even when the panel is lowered.
- Checked in the browser (8 / 8 new checks, 11 / 11 earlier checks, 0 errors). The real map, the pin on the real map and the phone's address search only run on Android and iOS and **have not yet been tried on a real phone** ⚪.

Notes:
- **Translator phrases:** the demo's prepared Shona and Chinese phrases (used only in `?demo=1` without AI) and the app's "Test the voice" samples must be checked by native speakers 🔴.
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
- **Translator:** an Anthropic API key (`AI_PROVIDER=anthropic`) to switch real translation on; and, if Shona voice input is wanted on phones that don't offer it, a choice of cloud speech-to-text provider.
- **Route lock:** a routing provider (OSRM server or Google Routes key) for real road choices; a decision on in-car GPS trackers (hardware and installer); the armed-response partner's agreement on how route-lock alarms are handled; a pilot to tune the thresholds and false-alarm rate.
- **Vehicle library:** confirm the rights to the three demo car photos (or replace them), then photograph or license photos for the common makes, models and colours; the console's *cars without a photo* list shows which to do first.
- **Accessibility:** testing with blind riders and a guide-dog user (with a local organisation for the blind) before launch.
- **Native-speaker review** of the four draft translations.
- **POPIA:** privacy policy, terms, information officer registration, and legal review of the 20% / 80% driver terms. Set `retention_days` to what the lawyers decide.
- **Armed-response partner contract** and their radio or phone link for `response_units`.
- **Insurance partner** for Drive My Car.
- **Production hosting:** managed PostgreSQL with backups, Redis, HTTPS, log storage, alerts on `/metrics`.
- **External security test (pen test)**, a production-size load test, and a backup restore test.
- **Offline maps** (to build, if wanted).
- **Promo budget:** decide the welcome and referral amounts (settings `referral_friend_cents`, `referral_reward_cents`) and who may create promo codes.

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
