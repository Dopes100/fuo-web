# API reference

Base address: `http://localhost:8080` in development. Every endpoint is versioned under `/v1`.

**Interactive documentation:** run the API and open **http://localhost:8080/docs**. You can see every request and response shape there, and try the endpoints. The machine-readable OpenAPI 3 file is at `/docs/json`; use it to generate client code.

## Conventions

- **Sign-in:** send `Authorization: Bearer <access token>`. Access tokens last 15 minutes. Swap the refresh token at `POST /v1/auth/refresh` for a new pair; each refresh token works once (sent again within 60 s, for example after a lost answer, it returns the same new pair). Signing out, a ban, or a removed role ends that device's access tokens and live connections at once, not after 15 minutes.
- **Roles** (`rider`, `driver`, `admin`, `security`, `support`, `analyst`, `corporate_admin`) are checked on the server for every request. A wrong role gets `403`.
- **Money** is always in integer cents (`6050` = R60.50).
- **Locations** are `{ "lat": -26.1076, "lng": 28.0567 }`.
- **Phone numbers** can be local (`082 555 0101`) or international (`+27825550101`); the server stores `+27...`.
- **Errors:** `{ "error": { "code": "...", "message": "Readable text", "details": ... } }`. Validation errors (`400`, code `invalid_input`) list each wrong field in `details`. A move the trip cannot make (for example, completing a cancelled trip) gets `409`.
- **Rate limits:** 300 requests a minute per user or IP by default (`RATE_LIMIT_PER_MIN`). Signed-in requests are counted per user; signed-out requests per IP address. Sign-in, identity checks, bank details and data export have tighter limits.
- **Safe retries:** `POST /v1/safety/sos` (same `clientRef`) and payment charges can be repeated safely; they never run twice.
- **Real-time:** WebSocket at `/v1/ws`. See [ARCHITECTURE.md](ARCHITECTURE.md#real-time).



## Auth

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/auth/otp/request` | Send a 6-digit sign-in code by SMS *(no sign-in)* |
| `POST` | `/v1/auth/otp/verify` | Check the code; creates the account on first sign-in *(no sign-in)* |
| `POST` | `/v1/auth/password/login` | Staff sign-in (admin, security, corporate) *(no sign-in)*. An account with the admin role or a staff password cannot sign in with an SMS code or Apple/Google (`403 password_required`) |
| `POST` | `/v1/auth/refresh` | Swap a refresh token for new tokens (rotation) *(no sign-in)* |
| `POST` | `/v1/auth/logout` | Sign out this device |

## Me

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/me` | My account, roles and rider preferences; `email_verified` says whether my email is confirmed |
| `POST` | `/v1/me/email/verification` | Send the "Verify your email" email again (also sent when the email changes). The button in it verifies the address. Only a verified email can be used for email sign-in. `{ sentTo: "email", expiresInS: 1800 }`, or `{ alreadyVerified: true }`. `429` after 5 in an hour. See [EMAIL_VERIFICATION.md](EMAIL_VERIFICATION.md) |
| `PATCH` | `/v1/me` | Update my name, language, gender and ride preferences. Also `chatLang` (the language chat is translated into for me: any code from `/v1/languages`, e.g. `sn` Shona, `zh` Chinese; `null` = same as the app language) and `access` (`{ blind, guideDog, hearing }`: what my driver is told before pickup), and `favouritesFirst` (`true`/`false`: offer my trips to my favourite drivers first; on by default) |
| `GET` | `/v1/languages` | The 40 chat languages, and `translation: true/false` (whether a translation service is connected) |
| `GET` | `/v1/me/contacts` | Trusted contacts (get an SMS when I press SOS) |
| `POST` | `/v1/me/contacts` | Add a trusted contact |
| `DELETE` | `/v1/me/contacts/{id}` | Remove a trusted contact |
| `GET` | `/v1/me/places` | Saved places (Home, Work, ...) |
| `POST` | `/v1/me/places` | Save a place |
| `DELETE` | `/v1/me/places/{id}` | Delete a saved place |
| `GET` | `/v1/me/favourite-drivers` | My favourite drivers: `{ first, max, drivers: [{ driverId, name, rating, vehicle, colour, avatarUrl, tripsTogether, savedAt, available }] }`. Never a location or online status |
| `POST` | `/v1/me/favourite-drivers` | Save the driver of one of my trips as a favourite: `{ tripId }`. The trip must have started. Saving twice changes nothing |
| `DELETE` | `/v1/me/favourite-drivers/{driverId}` | Remove a favourite driver |
| `POST` | `/v1/me/devices` | Register this phone for push notifications |

## Verification & privacy

| Method | Path | What it does |
|---|---|---|
| `DELETE` | `/v1/me` | POPIA: delete my account (personal details are removed; trip and payment records kept as the law requires) |
| `POST` | `/v1/me/verification` | Verify my identity (SA ID or passport + selfie). Needed for women-only rides and for drivers. |
| `GET` | `/v1/me/verification` | My verification status |
| `GET` | `/v1/me/consents` | What I have agreed to (terms, privacy, location, marketing, recording) |
| `POST` | `/v1/me/consents` | Give or withdraw a consent |
| `GET` | `/v1/me/export` | POPIA: download a copy of my personal information |
| `GET` | `/v1/admin/verifications` | Identity checks waiting for a person to review *(admin or support)* |
| `POST` | `/v1/admin/verifications/{id}/decide` | Approve or reject an identity check (not your own) *(admin or support)* |
| `POST` | `/v1/me/verification/session` | Start a verification (test mode: capture in the app; Smile ID: SDK session) |
| `DELETE` | `/v1/me/verification/session` | Cancel the verification in progress |
| `POST` | `/v1/me/verification/assisted` | Ask for help verifying (opens a support ticket) |
| `PUT` | `/v1/me/profile` | "Tell us about yourself": names, date of birth, gender, country, email, consents. Refused under the minimum age |
| `GET` | `/v1/me/account` | Account state, `canBook`, identity badge, FUO Women eligibility and the rules (also included in `GET /v1/me`) |
| `POST` | `/v1/me/phone` | Change mobile number: send a code to the new number |
| `POST` | `/v1/me/phone/verify` | Confirm the new number (signs out other devices; asks to verify again if already verified) |
| `POST` | `/v1/me/women-review` | Ask for a confidential FUO Women eligibility review or appeal |
| `GET` | `/v1/me/women-review` | My review requests |
| `GET` | `/v1/admin/women-reviews` | Open FUO Women reviews *(admin or support)* |
| `POST` | `/v1/admin/women-reviews/{id}/decide` | Decide a review (not your own) *(admin or support)* |
| `POST` | `/v1/admin/users/{id}/reverify` | Ask a user to verify again *(admin or support)* |

Booking errors from the rider gate: `profile_incomplete`, `identity_required`, `verification_pending`, `reverification_required`, `account_blocked`, `phone_unverified` (each with `details.accountState`); FUO Women: `women_unavailable`, `women_under_review`, `women_only`, `verify_first`. Sign-in (`/v1/auth/otp/verify`, Google, Apple) takes `device.installId`; a linked Google/Apple sign-in from a new phone answers `{ needsCode: true, reason: "new_device" }` and needs the SMS code first. The driver's offer and `GET /v1/trips/{id}` for the driver include `rider: { firstName, photoUrl, rating, completedRides, identityVerified }`.

## Payments

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/me/payment-methods` | My cards and wallet balance |
| `POST` | `/v1/me/payment-methods` | Save a card TOKEN from the gateway SDK (the app never sends card numbers to FUO) |
| `DELETE` | `/v1/me/payment-methods/{id}` | Remove a card |
| `POST` | `/v1/me/wallet/top-up` | Top up the FUO Wallet from my card |
| `POST` | `/v1/promos/check` | Check a promo or refer-a-friend code against a quote before booking |
| `GET` | `/v1/me/referral` | My refer-a-friend code: friends get money off their first trip, I get wallet credit when they ride |
| `GET` | `/v1/me/receipts/{id}` | Receipt for a trip, with the full fare split |
| `GET` | `/v1/me/splits` | Split-fare requests sent to me, and ones I sent |
| `POST` | `/v1/splits/{id}/pay` | Pay my share of a split fare |
| `POST` | `/v1/splits/{id}/decline` | Decline my share (the booker pays it) |
| `GET` | `/v1/driver/bank-account` | My payout bank account (number masked) *(driver)* |
| `PUT` | `/v1/driver/bank-account` | Set my payout bank account (stored encrypted; you get an SMS whenever it changes) *(driver)* |
| `GET` | `/v1/admin/payouts` | Recent payouts *(admin)* |
| `POST` | `/v1/admin/payouts/batches` | Create a payout batch and send it with the payout provider *(admin)* |
| `GET` | `/v1/admin/payouts/batches/{batch}/file` | Bank bulk-payment CSV for a batch *(admin)* |
| `POST` | `/v1/admin/payouts/batches/{batch}/paid` | The bank paid the batch: mark every payout in it paid *(admin)* |

## Trips

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/ride-classes` | Ride classes with base fare and per-km rate (cents) *(no sign-in)* |
| `GET` | `/v1/places` | Search known places *(no sign-in)* |
| `POST` | `/v1/quotes` | Upfront price for one class from the dynamic pricing engine. Valid 120 s, locked when booked; returns `highDemand`, `demandNote`, `pickupEtaS`, `currency`. Optional `deviceLocation` |
| `POST` | `/v1/quotes/all` | Prices for every class (booking screen list) |
| `POST` | `/v1/trips` | Book a trip from a quote (now, scheduled, for someone else, company, split) |
| `GET` | `/v1/trips` | My trips (rider or driver) |
| `GET` | `/v1/trips/{id}` | Trip details (PIN shown to the rider only) |
| `POST` | `/v1/trips/{id}/cancel` | Cancel. Rider: free for 2 min after a driver accepts, then R30 (also once the driver is waiting). Driver: reason `no_show` after 5 min at pickup charges the rider the same fee; any other reason hands the trip back and it is matched again. The driver gets the fee less the platform fee. Riders send `reasonCode`: `mistake`, `too_long`, `driver_asked`, `plans_changed`, `wrong_pickup`, `other_ride`, `safety` or `other`. No fee for `safety`, or for `driver_asked` up to 2 times in 30 days; both open a help-desk case. The response adds `cancelReason` and `feeNote`. |
| `POST` | `/v1/trips/{id}/destination` | Rider: change the drop-off during the trip (fare priced again, driver told) |
| `POST` | `/v1/trips/{id}/arrived` | Driver: I am at the pickup *(driver)*. The driver's last GPS fix must be within `arrive_max_m` (300 m) of the pickup, else `400 not_at_pickup` with `{ distanceM, maxM }` |
| `POST` | `/v1/trips/{id}/start` | Driver: enter the rider's PIN to start *(driver)*. Allowed from `arrived` and from `accepted` (meeting the rider counts as arriving). 5 wrong PINs lock it: `400 pin_locked`, the rider is told and the trip gets a `pin_locked` event |
| `POST` | `/v1/trips/{id}/complete` | Driver: trip finished (charges the rider) *(driver or admin)*. The driver's last GPS fix must be within `complete_max_m` (1 km) of the drop-off, or their GPS trail since the start must cover half the trip, else `400 not_at_dropoff` with `{ distanceM, drivenM, maxM }`. FUO support (admin) can finish any trip |
| `POST` | `/v1/trips/{id}/rating` | Rate the other person |
| `POST` | `/v1/trips/{id}/tip` | Tip the driver (100% goes to the driver) |
| `POST` | `/v1/trips/{id}/messages` | Trip chat (masked). Open during the trip, for 24 hours after it, and while a lost-item case is open (`chatOpen` on the trip says which). Otherwise `400 chat_closed`. Translated into the reader's chat language (`chatLang`, else the app language) when AI is on; the reply has `body` (what the reader sees), `original` and `lang` (the language it was written in). |
| `GET` | `/v1/trips/{id}/messages` | Chat history for this trip |
| `GET` | `/v1/trips/{id}/quick-replies` | One-tap replies for the rider or driver |
| `POST` | `/v1/trips/{id}/call` | Call the other person through a FUO number (numbers stay hidden) |
| `POST` | `/v1/trips/{id}/photos` | Drive My Car: photo of the car before pickup or after drop-off *(driver)* |
| `POST` | `/v1/trips/{id}/new-driver` | Rider: the driver is late, find another one. Allowed once `late.canSwap` is true (more than `late_grace_s`, 5 min, past their arrival time). Same price; the old driver is told; a new PIN is made for the new driver. `400 not_late_yet` before that, `400 no_driver_to_replace` if no driver is on the way. |
| `POST` | `/v1/trips/{id}/pay` | Rider: pay a finished trip again after the payment failed, with `{ paymentMethodId }` or `{ useWallet: true }`. Never charges twice: a paid trip answers `{ status: 'succeeded', alreadyPaid: true }`. |

**When things go wrong (operational reliability).** `GET /v1/trips/{id}` also carries:

- `late` (rider, while the driver is on the way): `{ dueAt, lateByS, canSwap, graceS, autoS }`. Due time = when the driver accepted + their estimated drive to the pickup. Past `late_grace_s` (300 s) the rider may ask for another driver or cancel with reason `too_long` free of charge. Past `late_auto_s` (900 s) the server finds another driver by itself (background job, every minute).
- `payment` (finished trips): `{ status, reason, failedMethodId }`. With `status: 'failed'` the rider pays again with `POST /v1/trips/{id}/pay`. Until then `POST /v1/trips` answers `400 unpaid_trip` with `details.tripId`, so the app can open that trip.
- `gpsPoor`: for `gps_poor_after_s` (60 s) the driver's phone has sent only rough or impossible GPS fixes. The rider is told the car's position is approximate; the trip gets a `gps_poor` event. Realtime events `gps_poor` and `gps_ok`.

GPS fixes (`POST /v1/driver/location` or the WebSocket) may include `accuracyM`. A fix rougher than `gps_max_accuracy_m` (100 m), or a jump of more than 300 m that would need more than `gps_max_kmh` (220 km/h), is ignored and answered `{ accepted: false, reason }`, so a bad fix cannot set off a false route-lock alarm. If the WebSocket is down, the driver app sends fixes over HTTP instead.

A driver who drops a trip (cancel with any reason but `no_show`) or is replaced for being late: the trip goes back to `requested` and is offered to the next driver at once.

**Rider access needs on trips and offers.** `GET /v1/trips/{id}`, `GET /v1/driver/offer` and the realtime `offer` event carry `riderNeeds`: `null`, or `{ blind?, guideDog?, hearing?, tips: [...] }` with what the driver should do (come to the door and say their name; guide dogs always accepted; message instead of calling). Trips also carry `languages: { rider, driver }`, the language each side reads chat in.

## Driver

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/driver/me` | Driver profile and go-online checklist *(driver)* |
| `PUT` | `/v1/driver/vehicle` | Register or change my vehicle *(driver)* |
| `POST` | `/v1/driver/documents` | Submit a document (upload the file to storage first, then send its key) *(driver)* |
| `PATCH` | `/v1/driver/preferences` | Women riders only, avoid red zones at night, child seat, pets, wheelchair *(driver)* |
| `PUT` | `/v1/driver/heading-home` | Heading home: only get trips that end closer to this place (twice a day) *(driver)* |
| `DELETE` | `/v1/driver/heading-home` | Stop heading home: get every trip again *(driver)* |
| `POST` | `/v1/driver/online` | Go online (only if every check passes) *(driver)* |
| `POST` | `/v1/driver/offline` | Go offline *(driver)* |
| `POST` | `/v1/driver/location` | GPS fix (also accepted over the WebSocket); optional `accuracyM`. Rough or impossible fixes are ignored (see *When things go wrong*) *(driver)* |
| `GET` | `/v1/driver/offer` | The trip currently offered to me, if any *(driver)* |
| `POST` | `/v1/offers/{id}/accept` | Accept an offer *(driver)*. `409 vehicle_not_checked` if the driver's vehicle changed and FUO has not checked it yet |
| `POST` | `/v1/offers/{id}/decline` | Decline an offer *(driver)* |
| `GET` | `/v1/driver/earnings` | Today, balance owed and payouts *(driver)* |

## Safety

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/safety/sos` | EMERGENCY. Saved before it returns. Retry with the same clientRef is safe. |
| `GET` | `/v1/safety/safe-places` | Nearest police stations and 24h fuel stations |
| `GET` | `/v1/safety/zone` | Is this point in a red, amber or green zone? |
| `GET` | `/v1/safety/zones` | Published hotspot polygons (GeoJSON) for the map |
| `POST` | `/v1/safety/reports` | Report a danger (smash-and-grab, hijacking, ...) for analyst review |
| `POST` | `/v1/trips/{id}/recordings` | Attach an audio/video recording to the trip (kept 30 days, longer if there is an incident) |
| `GET` | `/v1/trips/{id}/recordings` | Recordings for a trip (my own; staff see all) |
| `POST` | `/v1/routes/options` | **Route lock:** up to three roads for a trip (`{stops}`), sorted `fastest`, `medium`, `slowest`, each with `distanceM`, `durationS` and its `line` (`[[lat,lng],...]`). `approximate: true` when no routing provider is set |
| `GET` | `/v1/trips/{id}/routes` | The roads from where the car is now through the remaining stops (rider or driver) |
| `POST` | `/v1/trips/{id}/route` | Rider only: "On the way: change route" (`{choice}`). The new road is locked, the watch starts again and the driver is told (`route_changed` event + push) |
| `POST` | `/v1/trips/{id}/route-check` | Rider answers "Is everything OK?": `{pin}` (the trip PIN; the PIN backwards looks the same but raises a silent duress alarm) or `{help: true}` (SOS). Wrong PIN: 400 `pin_wrong`, try again until the 20 s run out |
| `POST` | `/v1/trips/{id}/ping` | Rider's phone, every 10 s during the trip: still here, with its GPS (`{lat,lng}`). Returns the watch `state` |

**Route lock rules** (server, `modules/trips/routelock.ts`). `POST /v1/trips` takes `routeChoice` (`fastest` by default; not for day hire) and locks that road. The fare does not change with the road. During the trip every position from **both** phones is compared with the road, and the worse of the two recent readings counts:
- within 200 m: fine. More than 200 m for 30 s: a silent `route_deviation` incident for the control room, and the rider gets `route_check` (realtime + push) with `expiresAt`, 20 s to answer. The driver is never told.
- no answer in 20 s, Help, more than 1 km off the road, the rider's phone silent for 30 s while off the road, or **both** phones silent for 60 s during the trip: an **SOS** raised as the rider (`sos` incident, nearest armed response, trusted contacts by SMS), and `route_sos` to the rider only.
- After "I'm OK" no new question for 3 minutes. A server loop checks the deadlines every 5 s, so they pass even when no phone is sending anything.
`GET /v1/trips/{id}` carries `routeLock`: `{choice, label, line, options, durationS, distanceM, approximate}`, plus `watch: {state, expiresAt, offM}` for the rider, or `warning` for the driver.

## Control room

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/control/incidents` | Open incidents, most severe first *(security or admin)* |
| `GET` | `/v1/control/incidents/{id}` | Incident with timeline and trip GPS trail *(security or admin)* |
| `POST` | `/v1/control/incidents/{id}/{action}` | acknowledge | resolve | false_alarm *(security or admin)* |
| `POST` | `/v1/control/incidents/{id}/dispatch` | Send the nearest (or a chosen) response unit *(security or admin)* |
| `GET` | `/v1/control/units` | Response units and status *(security or admin)* |
| `POST` | `/v1/control/units/{callsign}` | Update a unit position or status *(security or admin)* |
| `GET` | `/v1/control/live-trips` | Trips on the road now with last position *(security or admin)* |

## Admin

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/admin/drivers` | Drivers by approval status, with document status *(admin)* |
| `PUT` | `/v1/admin/drivers/{id}/dmc` | Drive My Car: set the support partner and insurance reference (both needed to get DMC trips) *(admin)* |
| `POST` | `/v1/admin/documents/{id}/review` | Approve or reject a driver document *(admin)* |
| `POST` | `/v1/admin/drivers/{id}/status` | Approve, reject or suspend a driver *(admin)* |
| `GET` | `/v1/admin/users` | Search users *(admin)* |
| `POST` | `/v1/admin/users/{id}/status` | Activate, suspend or ban an account (signs them out) *(admin)* |
| `POST` | `/v1/admin/users/{id}/roles` | Grant or remove a staff role *(admin)* |
| `GET` | `/v1/admin/trips` | Recent trips *(admin)* |
| `GET` | `/v1/admin/audit` | Audit log *(admin)* |
| `POST` | `/v1/admin/promos` | Create a promo code (FUO pays the discount; drivers are paid on the full fare) *(admin)* |
| `GET` | `/v1/admin/settings/platform-fee` | Current platform fee (basis points: 2000 = 20%) *(admin)* |
| `PUT` | `/v1/admin/settings/platform-fee` | Change the platform fee. Applies to NEW quotes only; audited. *(admin)* |
| `GET` | `/v1/admin/finance/summary` | Ledger totals: FUO revenue, owed to drivers, wallets; checks the ledger balances *(admin)* |
| `POST` | `/v1/admin/payouts/run` | Create payouts for every driver owed at least R100 *(admin)* |
| `POST` | `/v1/admin/payouts/{id}/paid` | Mark a payout as paid after the bank transfer *(admin)* |
| `POST` | `/v1/admin/payments/{id}/refund` | Refund a trip payment (shared 20/80 between FUO and driver) *(admin)* |
| `POST` | `/v1/admin/network/{id}/moderate` | Hide, remove or restore a driver-network post *(admin)* |
| `GET` | `/v1/admin/network/posts` | All driver-network posts of the last 7 days, including hidden and removed ones (to restore) *(admin)* |
| `POST` | `/v1/admin/alerts` | Broadcast an alert (e.g. load-shedding, road closures) *(admin)* |

## Hotspots

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/admin/zones/versions` | Start a draft (copy of what is live) *(admin or analyst)* |
| `PUT` | `/v1/admin/zones/versions/{version}/zones` | Add or change a zone in a draft (circle or polygon) *(admin or analyst)* |
| `POST` | `/v1/admin/zones/versions/{version}/publish` | Publish a draft (must be a different person) *(admin or analyst)* |
| `GET` | `/v1/admin/risk-reports` | Danger reports waiting for review *(admin or analyst)* |
| `POST` | `/v1/admin/risk-reports/{id}/review` | Accept or reject a report *(admin or analyst)* |
| `GET` | `/v1/admin/demand` | Demand heat map: requests per cell, last N hours *(admin or analyst)* |

## Network

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/network/posts` | Latest posts from drivers and FUO Safety *(driver or admin or security)* |
| `POST` | `/v1/network/posts` | Post a warning or news *(driver or admin)* |
| `POST` | `/v1/network/posts/{id}/helpful` | Mark helpful *(driver)* |
| `GET` | `/v1/alerts` | Recent FUO alerts |

## Corporate

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/corporate/orgs` | Create a company account (FUO admin) *(admin)* |
| `GET` | `/v1/corporate/orgs` | Company accounts I manage *(corporate_admin or admin)* |
| `GET` | `/v1/me/orgs` | Company accounts I can book on |
| `GET` | `/v1/corporate/orgs/{id}/members` | Employees *(corporate_admin or admin)* |
| `POST` | `/v1/corporate/orgs/{id}/members` | Add an employee by phone (they must have signed up) *(corporate_admin or admin)* |
| `POST` | `/v1/corporate/orgs/{id}/cost-centres` | Add a cost centre *(corporate_admin or admin)* |
| `GET` | `/v1/corporate/orgs/{id}/cost-centres` | Cost centres *(corporate_admin or admin)* |
| `GET` | `/v1/corporate/orgs/{id}/policy` | Travel policy *(corporate_admin or admin)* |
| `PUT` | `/v1/corporate/orgs/{id}/policy` | Travel policy: classes, max fare, hours *(corporate_admin or admin)* |
| `GET` | `/v1/corporate/orgs/{id}/trips` | Company trips *(corporate_admin or admin)* |
| `POST` | `/v1/corporate/orgs/{id}/invoices` | Issue the monthly invoice *(admin)* |

## Uploads

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/uploads` | Get a signed link to upload a file (documents, selfie, recordings, photos) |
| `POST` | `/v1/uploads/confirm` | Tell the API the upload finished (it checks the file is there) |
| `POST` | `/v1/uploads/download` | Signed link to view a file (owner or staff) |

Upload purposes: `driver_document`, `id_document`, `selfie`, `recording`, `lost_item_photo`, `ticket_attachment`, `dmc_photo`, `parcel_photo`, `company_document`, `vehicle_photo` (admin only; JPEG, PNG or WebP up to 8 MB).

## Vehicle library

A photo for each make, model and colour. A driver's car is shown with a photo only when make, model **and** colour all match (makes such as VW / Volkswagen and Mercedes / Mercedes-Benz count as the same; admins add other model names such as V300). Colours: white, black, silver, grey, red, blue, green, yellow, orange, brown, beige, gold, maroon.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/vehicle-library/classes` | Public. Example photo for each ride class (booking screen) |
| `GET` | `/v1/vehicle-library/options` | Colours, and the makes and models that have photos (driver form suggestions) |
| `GET` | `/v1/vehicle-library/match?makeModel=&colour=` | The photo for a make/model and colour, or `null` |
| `GET` | `/v1/vehicle-library/:id/photo` | Public. The image itself (cached a day) |
| `GET` | `/v1/admin/vehicle-library` | Admin. Every photo, with how many drivers' cars each one matches |
| `GET` | `/v1/admin/vehicle-library/missing` | Admin. Drivers' cars with no photo yet, most common first |
| `POST` | `/v1/admin/vehicle-library` | Admin. `{make, model, colour, aliases?, rideClass?, imageKey, paintedFrom?}`. Upload the photo first (purpose `vehicle_photo`). The same make, model and colour again replaces the photo. `paintedFrom` is the id of a white photo of the same make and model that this photo was painted from (blueprint); a painted photo never replaces a real one (the answer then says `skipped: "real_photo"`), and a real photo replaces a painted one |
| `PATCH` | `/v1/admin/vehicle-library/:id` | Admin. `{active?, rideClass?, aliases?}`: turn off or on, set or clear the class example |

**Blueprints.** The staff console repaints a photo of a **white** car in the other 12 colours in the browser (`apps/console/js/paint.js`): it finds the bright, colourless, smooth body panels and recolours them, keeping shading and reflections; glass, wheels, lights and grille are left alone. The admin ticks the colours that look right, and each one is saved with `paintedFrom`. Photos carry `painted: true` and the app labels them *Colour preview*. A photo that isn't a white car is refused as a blueprint.

**Where the apps show it:** only after a driver accepts. The rider's trip card shows the car (`driver.photoUrl`) as a cut-out with no background, the number plate, and the driver's own photo (`driver.avatarUrl`).

**Photos should be cut-outs:** the whole car, side-front view, on a transparent background (PNG or WebP; the console converts to WebP and keeps the transparency). The API stores whatever is uploaded; it does not remove backgrounds. To cut photos out offline: `pip install "rembg[cpu]" pillow` then `python scripts/cutout-photos.py photo.jpg out.webp` (centres the car on a 960 × 600 transparent canvas, standing on the bottom edge), or `--trim files...` to re-frame cut-outs in place. The first run downloads the rembg model (about 170 MB). The ride categories keep their own pictures; the class example (`rideClass`, `/v1/vehicle-library/classes`) is still in the API but the apps and console no longer show or set it.

**Driver's photo:** upload with purpose `profile_photo`, then `PUT /v1/me/photo {key}` (`DELETE /v1/me/photo` removes it; `GET /v1/me` gives `photoUrl`). Riders only get it as a one-hour signed link inside the trip view of their own trip.

Also: `GET /v1/ride-classes` gives each class a `photo` (or `null`); a trip's `driver.photoUrl` (and `driver.photoPainted`, `driver.avatarUrl`) and the driver's `PUT /v1/driver/vehicle` and `GET /v1/driver/me` (`readiness.vehicle.photo`) give the matched photo or `null`.

## Help desk

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/support/tickets` | Ask for help (lost item, fare, safety, account ...). A person replies in the app. |
| `GET` | `/v1/support/tickets` | My help conversations |
| `GET` | `/v1/support/tickets/{id}` | A help conversation with its messages |
| `POST` | `/v1/support/tickets/{id}/messages` | Reply (rider, driver or FUO staff) |
| `GET` | `/v1/support/queue` | Staff inbox: open conversations, most urgent first *(support or admin)* |
| `POST` | `/v1/support/tickets/{id}/status` | Reopen, resolve or close; optionally assign *(support or admin)* |
| `GET` | `/v1/lost-items/{id}` | Lost item case |
| `POST` | `/v1/lost-items/{id}/answer` | Driver: I have it / I could not find it *(driver)* |
| `POST` | `/v1/lost-items/{id}/return` | Rider: collect at a FUO Help Point (free) or delivery (R40, all to the driver) |
| `POST` | `/v1/lost-items/{id}/returned` | Driver or staff: the item is back with the rider |

## Airport

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/flights/{number}` | Flight status and suggested pickup time |
| `POST` | `/v1/flights/departure-pickup` | Catching a flight? When the driver should collect me |

## Places

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/places/search` | Search places by name (typo-tolerant) |
| `POST` | `/v1/places/match` | Voice booking: turn what the rider said into places and a ride class. Works in other languages: built-in phrases for Shona, isiZulu, isiXhosa, Sesotho, Afrikaans, Kiswahili, Portuguese, French, Spanish and Chinese ("Ndoda kwenda kwa Harare" → `Harare`); any language with the AI provider. `parsed.lang` says which language was heard |
## FUO Getaway

Holiday travel with a private driver. Shuttle categories only. All money in cents. The booking is confirmed only when it is fully paid and a driver has accepted.

| Method and path | Who | What it does |
|---|---|---|
| `GET /v1/getaway/catalogue` | anyone | Vehicle categories, arrangements A–D and the price rules |
| `POST /v1/getaway/quote` | rider | Distances, nights, vehicles that fit, all four arrangements priced. Refuses departures less than 5 days away |
| `POST /v1/getaway/bookings` | rider | Book; offers it to eligible drivers |
| `GET /v1/getaway/bookings` | rider | My holidays |
| `GET /v1/getaway/bookings/:id` | organiser, contributor, driver | My Getaway dashboard |
| `PUT /v1/getaway/bookings/:id/split` | organiser | Full, equal, custom (amounts or percentages) or by passengers. Locked once anyone has paid |
| `POST /v1/getaway/bookings/:id/split/adjust` | organiser | Move amounts between unpaid shares; the total stays the same |
| `POST /v1/getaway/bookings/:id/contributors/:cid/replace` | organiser | Replace someone who has not paid |
| `POST /v1/getaway/bookings/:id/contributors/:cid/invite` | organiser | SMS, WhatsApp link, email, app, secure link, QR |
| `GET`, `POST /v1/getaway/pay/:token` | anyone with the link | See and pay one share without the app (rate-limited) |
| `POST /v1/getaway/bookings/:id/pay` | contributor | Pay my share with a saved card or wallet |
| `POST /v1/getaway/bookings/:id/cover` | organiser | Pay everything still outstanding |
| `POST /v1/getaway/bookings/:id/cancel` | organiser | Cancel with refunds by the published scale |
| `POST /v1/getaway/bookings/:id/changes` | organiser | Price an extra stop, extension, new collection time or extra service |
| `POST /v1/getaway/bookings/:id/changes/:cid/approve` | organiser | Approve the cost; the driver must then accept |
| `POST /v1/getaway/bookings/:id/expenses` | organiser | Extra expense paid by me or as a new group request |
| `POST /v1/getaway/bookings/:id/rate` | organiser | Rate the driver |
| `GET /v1/driver/getaway/offers` | driver | Offers with the full itinerary, earnings, commission and payout |
| `POST /v1/driver/getaway/offers/:id/accept`, `/decline` | driver | Whole booking only. Accepting reserves the dates (`409 driver_busy` on overlap) |
| `POST /v1/driver/getaway/bookings/:id/withdraw` | driver | Emergency: hand over to a replacement driver |
| `POST /v1/driver/getaway/bookings/:id/start`, `/complete` | driver | Start releases the allowance if not yet paid; complete pays the driver |
| `POST /v1/driver/getaway/changes/:id/:decision` | driver | Accept or decline a change the customer approved |
| `GET /v1/admin/getaway/bookings` | admin, support | All holidays, filter by status |
| `POST /v1/admin/getaway/bookings/:id/replace-driver` | admin, support | Replace the driver |
| `PUT /v1/admin/vehicles/:id/getaway` | admin | Approve a vehicle for a Getaway category after inspection |

## Payments: hold, capture, receipts (added 15 December 2026)

How it works: when a rider requests a card ride, FUO asks the gateway to **hold** (pre-authorise) the estimated fare. Only when the bank approves is a driver searched for. When the trip ends FUO **captures** the final fare and **releases** the rest. If the final fare is higher (tolls, waiting, extra stops), FUO tries to raise the hold; if the bank says no, it charges the difference separately; if that fails it is recorded as an owed balance. The app's word is never taken: the server asks the gateway, and gateway webhooks are checked by signature. Card numbers never reach FUO (the gateway's secure form gives FUO a token).

Some actions need a **step-up code** (SMS to the staff member's phone): get one with `POST /v1/admin/step-up` `{action}`, confirm it with `POST /v1/admin/step-up/verify` `{challengeId, code}`, then send the returned token in the `x-fuo-step-up` header. Actions: `refund`, `payout`, `commission`, `bank_account`, `dispute`. Each token works once, for one action, for 10 minutes.

| Method | Path | Who | What |
|---|---|---|---|
| GET | `/v1/me/payment-methods` | rider | Cards, wallet balance, sandbox or live (FUO is cashless) |
| POST | `/v1/me/payment-methods` | rider | Add a card token from the gateway's form (card numbers refused; expired cards refused; 5 new cards a day) |
| POST | `/v1/me/payment-methods/:id/default` | rider | Make a card the default |
| DELETE | `/v1/me/payment-methods/:id` | rider | Remove a card (refused while a hold or balance is open on it) |
| POST | `/v1/payments/holds/:id/complete-action` | rider | After 3-D Secure: FUO asks the gateway how it ended |
| GET | `/v1/trips/:id/payment` | rider, staff | Hold, capture, release, refunds and status history |
| POST | `/v1/trips/:id/pay-balance` | rider | Pay an owed balance with another card or the wallet |
| POST | `/v1/driver/trips/:id/tolls` | driver | Add a toll paid on the trip (R1 to R500 each, R2,000 a trip); the rider is told |
| POST | `/v1/splits/:id/accept` | friend | Accept a split share before the trip (a hold on your own card) |
| POST | `/v1/splits/:id/decline` | friend | Decline; the booker pays, you are never charged |
| GET | `/v1/trips/:id/receipts` | rider | Trip, extra payment, cancellation fee and refund receipts |
| GET | `/v1/receipts/:number` | rider | One receipt with every detail |
| GET | `/v1/receipts/:number/pdf` | rider | PDF |
| POST | `/v1/receipts/:number/link` | rider | A signed 5-minute link to the PDF (for the phone's browser) |
| GET | `/v1/receipts/:number/file` | public, signed | The PDF behind that link |
| POST | `/v1/receipts/:number/email` | rider | Email it to the profile's address |
| POST | `/v1/payments/webhooks/:provider` | gateway | Gateway events (signature checked, each event applied once) |
| POST | `/v1/admin/step-up`, `/v1/admin/step-up/verify` | staff | Step-up codes (see above) |
| GET | `/v1/admin/payments/overview` | admin, finance | Collected, refunded, open holds, pending captures, commission, driver earnings, fees, disputes, flags |
| GET | `/v1/admin/payments/transactions` (`.csv`) | admin, finance | Search by trip, gateway reference, customer or phone; filter by status, purpose, gateway, dates; CSV export (audited) |
| GET | `/v1/admin/payments/reports?period=day|week|month` | admin, finance | Payment report |
| POST | `/v1/admin/payments/reconciliation` | admin | Compare the gateway's settlement CSV with FUO's payments; lists each difference |
| GET / POST | `/v1/admin/payments/flags`, `/flags/:id` | admin | Suspicious activity; clear, or block the account |
| POST | `/v1/admin/payments/users/:id/unblock` | admin | Lift a block |
| GET / POST | `/v1/admin/payments/disputes`, `/disputes/:id` | admin | Disputes and chargebacks; close as won or lost (step-up) |
| POST | `/v1/admin/payments/:id/refund` | admin | Partial or full refund (step-up above `refund_step_up_cents`) |
| POST | `/v1/admin/payouts/batches` | admin | Pay drivers' **available** earnings (step-up above `payout_step_up_cents`) |
| POST | `/v1/admin/drivers/:id/bank-account/verify` | admin | Confirm a driver's bank account (step-up); payouts only go to verified accounts |
| POST | `/v1/admin/drivers/:id/adjustments` | admin | Bonus or correction, with a reason the driver sees |
| PUT | `/v1/admin/settings/platform-fee` | admin | Commission change now needs step-up `commission` |

`GET /v1/driver/earnings` now also returns the stages **pending** (trip not finished), **confirmed** (paid, clearing for `earnings_clear_hours`, default 48), **available**, **processing**, **completed** and **adjustments**, plus `payoutReady` and the reason if not. `POST /v1/quotes` and `/v1/quotes/all` return `holdCents` and `holdNotice`. `GET /v1/trips/:id` returns `paymentStatus`, `holdCents` and, while the bank wants 3-D Secure, `paymentAction`.

## Also available

| Path | What it is |
|---|---|
| `GET /health` | Database, Redis and the provider in use for each service (no sign-in) |
| `GET /metrics` | Prometheus metrics. Off unless `METRICS_TOKEN` is set; send `Authorization: Bearer <token>` |
| `GET /brand/fuo-logo.png` | The FUO logo as a PNG, used in emails (email apps do not show SVG). No sign-in, cached for a day |
| `GET /verify-email?token=…` | The page behind the button in the verification email. Opening it changes nothing; the button on it (`POST`, same address) verifies. `410` when the link no longer works. No sign-in |
| `GET /verify-signup?token=…` | The same page for a pre-registration on the website: the button (`POST`) puts the person on the list as verified. The link works for 24 hours. No sign-in |
| `GET /email/{file}` | The pictures in FUO's emails. No sign-in, cached for a week |
| `PUT/GET /v1/uploads/local/*` | Development file storage behind the signed links (not present when `STORAGE_PROVIDER=s3`) |
| `GET /v1/ws` | WebSocket for live events |

## Dynamic pricing (admin, added 16 December 2026)

| Method | Path | What it does |
|---|---|---|
| `GET` | `/v1/admin/pricing/cities` | Cities with currency, time zone and live rule version *(admin, analyst)* |
| `PUT` | `/v1/admin/pricing/cities/:key` | Add or change a city *(admin)* |
| `GET` | `/v1/admin/pricing/rules?city=` | Live rules (defaults filled in) and all versions *(admin, analyst)* |
| `POST` | `/v1/admin/pricing/rules/drafts` | Save a checked draft *(admin, analyst)* |
| `POST` | `/v1/admin/pricing/rules/:id/publish` | Publish (different person; step-up if the commission changes) *(admin)* |
| `POST` | `/v1/admin/pricing/rules/rollback` | Publish a copy of an earlier version *(admin)* |
| `GET` | `/v1/admin/pricing/overrides` | Suspensions and manual levels *(admin, analyst)* |
| `POST` | `/v1/admin/pricing/overrides` | Suspend higher demand prices or set a level (all, city, zone), with reason and end time *(admin)* |
| `POST` | `/v1/admin/pricing/overrides/:id/end` | End an override *(admin)* |
| `GET` | `/v1/admin/pricing/monitor` | Heat map, drivers, fares, revenue, commission, driver earnings, benchmarks, cancelled and unfulfilled, profitability *(admin, analyst)* |
| `POST` | `/v1/admin/pricing/recalculate` | Run the 60-second demand job now *(admin)* |
| `POST` | `/v1/admin/pricing/preview` | A trip's price at each demand level under live or draft rules *(admin, analyst)* |
| `GET` | `/v1/admin/pricing/zone?lat=&lng=` | The demand level a quote would use at a point *(admin, analyst)* |

The driver's offer (`GET /v1/driver/offer` and the `offer` push) now includes `earnings: { estimatedCents, commissionBps, commissionCents }`.

## Changes from the check-up (19 December 2026)

The reviewers' check-up found 90 problems; all are fixed and each has an automated check. What changed for apps and integrations:

**New endpoints**

| Method | Path | What it does |
|---|---|---|
| `POST` | `/v1/me/email/verification` | Send the email that verifies my address (see *Me*). On 23 December 2026 it replaced `/v1/me/email/code` and `/v1/me/email/verify`: a button instead of a code |
| `POST` | `/v1/track/{token}/call` | From a tracking link: FUO calls the phone the link was sent to and connects it to the driver. Numbers stay hidden *(no sign-in)* |

**New error codes**

| Code | Status | Where |
|---|---|---|
| `not_at_pickup` | 400 | `/arrived`: the driver's GPS is more than 300 m from the pickup. `details: { distanceM, maxM }` |
| `not_at_dropoff` | 400 | `/complete`: the driver's GPS is more than 1 km from the drop-off and their trail covers less than half the trip. `details: { distanceM, drivenM, maxM }` |
| `pin_locked` | 400 | `/start`: 5 wrong PINs (counted from `accepted` and `arrived`) |
| `vehicle_not_checked` | 409 | Accepting an offer with a new or changed vehicle FUO has not checked |
| `women_for_self` | 400 | Booking FUO Women for someone else |
| `credit_limit` | 400 | A company booking that would go past the company's credit limit |
| `payment_in_progress` | 409 | Tip, top-up or "Pay now" while the same payment is still being processed |
| `payment_unconfirmed` | 502 | The bank did not answer. Trying again is safe: the same payment is never taken twice |
| `wallet_spent` | 400 | Admin refund of a top-up that is no longer in the FUO Wallet |
| `password_required` | 403 / 400 | Sign-in by SMS code or Apple/Google for a staff account (403); granting the admin role to an account without a staff password (400) |
| `account_blocked` | 403 | A suspended or banned account deleting itself, or signing in |
| `too_early` | 409 | Getaway: starting before the departure day, or finishing before the last day |
| `vehicle_not_eligible` | 403 / 409 | Getaway: accepting with a vehicle no longer approved for that holiday |

**Changed behaviour and response shapes**

- **Step-up actions** (`POST /v1/admin/step-up`): `role` (granting any staff role) and `phone` (an admin changing their phone) are new. Refunds and driver adjustments ask for the code when one admin's amounts in the same direction add up past the limit within 24 hours, not only per request.
- **Name or phone change** on a verified account sets the identity to `reverification_required` (the person verifies again before their next ride). A gender sent by the app with a passport is ignored: only an SA ID number gives a gender.
- **Privacy before the PIN:** the driver gets no route line (`routeLock.line`, route options without `line`) and no drop-off address (`dropoff_address` is `null` in `/v1/trips`) until the rider's PIN is verified.
- **Tracking page** (`GET /v1/track/{token}`): `driver.phone` is removed; `driver.canCall` says whether `POST /v1/track/{token}/call` can be used.
- **Vehicles:** a new vehicle, or a change of class, make and model, colour or seats, waits for FUO's check (`checked_at` is null). The driver goes offline and readiness lists `vehicle_awaiting_fuo_check`. Approving the driver again checks the vehicle. Vehicle responses carry `checked_at` and `checked_by`; the admin driver list carries `vehicle_id` and `vehicle_checked_at`.
- **Payments:** `POST /v1/trips/{id}/pay` can answer `status: 'pending'` while the bank confirms (do not pay again). A cancellation's `cancellationFee.status` can be `'pending'` while the fee is retried. Receipts and invoices carry `durationCents` (extra trip time) and `tollCents`, and `totalCents` includes them. Company trips bill tolls and extra time to the company. A destination changed during the ride is priced from where the car is.
- **Alerts:** an alert for the security team goes to the control room only; other alerts still go to every connection.
- **Network** endpoints answer `403` for driver applicants until they are approved.
- **Live connection** (`/v1/ws`): messages are at most 16 KB (bigger ones close the connection with code 1009). Drivers' connections are pinged every 20 s; the phone's answer keeps a parked, online driver matchable. Signing out, a ban, or a removed role closes the connection with code 4401 and reason `signed out`; an expired or refused token closes it with 4401 and `bad token`. Send nothing but the sign-in message until the server answers `ready`.

## Favourite drivers (added 20 December 2026)

A rider saves the driver of a trip they took (`POST /v1/me/favourite-drivers` with `{ tripId }`). FUO then offers their next trips to a favourite first when that driver is:

- online, free and allowed to take the trip (the same checks as every offer: approval, documents, ride class, seats, FUO Women, child seat, pets and the rest), and
- able to reach the pickup at most `favourite_extra_s` (default 300 s, 5 minutes) after the driver who would be asked anyway. When nobody else is free, a favourite anywhere in the search area (12 km) is asked.

At most `favourite_max_asks` (default 2) favourites go ahead of the usual order on one trip. A favourite who declines or does not answer is not asked again; the search goes on as usual. The rider turns this off with `PATCH /v1/me` `{ favouritesFirst: false }`.

Response changes:

- `GET /v1/driver/offer` and the realtime `offer` event: `favourite: true` when the offer went to this driver because the rider saved them.
- `GET /v1/trips/{id}` for the rider: `driver.favourite` (`true`/`false`). Drivers do not get this field.
- `GET /v1/me` returns `favourites_first`; *Download my data* lists `favouriteDrivers`.

| Error code | HTTP | When |
|---|---|---|
| `not_ridden_yet` | 409 | Saving a driver from a trip that has no driver yet or has not started |
| `favourites_full` | 409 | Saving a 21st favourite driver |

## Founding Riders Rewards (added 20 December 2026)

Promotional reward credit for the first verified riders (R150, locked until 25 qualifying paid rides; see STATUS.md). Riders can only **read** their reward and dismiss its popups: every balance is changed by the server alone. Giving and unlocking a reward are internal ledger entries; no bank, card or gateway call is made.

**Rider**

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/me/rewards` | The rider's reward, the popup to show (if any), the terms and the wallet balance. A verified rider who has no reward yet joins here if a campaign is live and has room |
| POST | `/v1/me/rewards/seen` | `{ popup: 'welcome' \| 'unlocked' }`: the popup was shown; it is not shown again |

`GET /v1/me/rewards` returns `{ reward, popup, terms, walletCents }`. `reward` is `null` before the rider joins, otherwise:

- `status` (`locked`, `available`, `used`, `expired`, `forfeited`) and `statusLabel` (*Locked Reward*, *Available Reward*, ...), `foundingRider`, `onHold`
- `amountCents` (the amount to show), `allocationCents`, `lockedCents`, `availableCents`, `reservedCents` (set aside for a ride under way), `redeemedCents`, `expiredCents`, `spendableCents` (what can pay for a ride now)
- `qualifyingTrips`, `requiredTrips`, `remainingTrips`, `progressText` (*12/25 rides completed.*), `nextText` (*Complete 13 more rides to unlock your R150 reward.*)
- `enrolledAt`, `qualifyBy` (deadline), `unlockedAt`, `expiresAt`
- `history`: `[{ kind, label, cents, tripRef, at }]` (added, unlocked, used on a ride, returned, given back, expired, cancelled)
- `trips`: `[{ tripRef, counted, status, reason, paidCents, at }]`: every ride checked and, when it didn't count, why

`popup` uses FUO's exact words: `{ kind: 'welcome', title, lines, buttons }` or `{ kind: 'unlocked', title, body }`, or `null`.

**Booking and paying with credit**

- `POST /v1/trips` takes `useReward: true` to pay with unlocked credit. The credit is set aside when the payment hold is placed (fare plus 25% for fare changes); the card or FUO Wallet hold is only for the rest, and there is no card hold when the credit covers it all. What isn't needed goes back after the ride or when it is cancelled.
- `GET /v1/trips/{id}` and `GET /v1/trips/{id}/payment` for the rider: `reward: { reservedCents, usedCents }`; `paidWith` reads *FUO reward credit* or *FUO reward credit + Visa •••• 4242*. Drivers never get this field.
- Receipts: `rewardCreditCents` and the line *Paid with FUO reward credit*.
- The driver's share is worked out on the full fare as usual. Ledger: Dr `reward_credit` (FUO's promotional expense), Cr `driver_payable` and `platform_revenue`.
- Realtime, on the rider's channel: `{ type: 'reward', what: 'updated' | 'unlocked' | 'released' | 'restored' }`. Pushes: `reward.welcome`, `reward.unlocked`, `reward.expiring` (a week before), `reward.expired`, `reward.restored`.

**Staff** (read: admin, analyst; change: admin; every change is audited)

| Method | Path | What it does |
|---|---|---|
| GET | `/v1/admin/rewards/campaigns` | Campaigns with riders joined, rewards by state, promotional spend, driver settlement and open flags |
| POST | `/v1/admin/rewards/campaigns` | Create a campaign, always as a draft |
| GET | `/v1/admin/rewards/campaigns/{id}` | One campaign, plus what riders see (popup and terms) and `ledgerRewardCreditCents` for the ledger check |
| PATCH | `/v1/admin/rewards/campaigns/{id}` | Change settings. A live campaign needs a step-up code (`campaign`). Reward, rides and period are fixed once riders join |
| POST | `/v1/admin/rewards/campaigns/{id}/status` | `{ status: 'active' \| 'paused' }`. Making live needs a step-up code; one campaign at a time. Pausing stops new riders joining; riders who joined keep their reward and progress |
| GET | `/v1/admin/rewards/campaigns/{id}/participants` | Riders and their progress: `status`, `onHold`, `q` (name or last digits of the phone), `limit`, `offset` |
| GET | `/v1/admin/rewards/{id}` | One reward: every credit movement with the balances after it, every ride checked, its flags |
| POST | `/v1/admin/rewards/{id}/hold` | `{ hold, note }`: pause for review (can't unlock or be spent) or lift the pause |
| POST | `/v1/admin/rewards/{id}/forfeit` | `{ note }`: cancel a reward; unused credit is forfeited |
| GET | `/v1/admin/rewards/flags` | Suspicious activity: `status` (`open`, `cleared`, `forfeited`, `all`), `campaignId` |
| POST | `/v1/admin/rewards/flags/{id}/resolve` | `{ action: 'clear' \| 'forfeit', note }` |
| POST | `/v1/admin/rewards/trips/{id}/restore` | `{ reason }`: give back the credit used on a ride; FUO and the driver each return their part. Above the daily refund limit a step-up code is needed |

| Error code | HTTP | When |
|---|---|---|
| `reward_not_here` | 400 | `useReward` on a company, split, FUO VIP Escort or day-hire trip |
| `other_campaign_active` | 409 | Making a campaign live while another one is live |
| `campaign_full` | 400 | Making live a campaign with no places or budget left |
| `campaign_started` | 400 | Changing the reward, rides or period after riders joined |
| `below_allocated`, `budget_too_small` | 400 | A budget below what was already given, or below one reward |
| `campaign_exists`, `bad_key` | 409, 400 | Creating a campaign with a name already used, or with no letters or numbers |
| `reward_closed` | 400 | Pausing a reward that has ended |
| `open_flags` | 409 | Lifting a pause while high-risk flags are still open |
| `flag_closed` | 409 | Resolving a flag twice |
| `no_reward_credit`, `already_restored`, `reward_not_valid` | 400, 409, 400 | Giving back credit on a ride paid without it, twice, or on an expired or cancelled reward |
| `step_up_required` | 403 | A change that needs the SMS code (`campaign`) |
