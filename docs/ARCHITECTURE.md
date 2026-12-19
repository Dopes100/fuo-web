# Architecture

```
 Rider app ─┐                         ┌─ PostgreSQL 16 + PostGIS   (all records, ledger, audit)
 Driver app ┼─ HTTPS /v1/* ─┐         │
 Staff web  │               ▼         │
 console    └─ WebSocket ─► FUO API ──┼─ Redis   (live driver positions, matching, rate limits,
 (apps/       (Node 22,    │          real-time messages between API servers)
  console)     Fastify)   ├─ File storage (local disk or S3-compatible, signed upload links)
                          └─ Providers: payments, SMS, road distance, ID checks, push,
                                        WhatsApp, masked calls, flights, payouts, AI matching
```

The API is **one deployable service**, split into modules inside `apps/api/src/modules`. You can run several copies behind a load balancer: shared state lives in PostgreSQL and Redis, and real-time messages go through Redis pub/sub.

## Modules

| Module | Responsibility |
|---|---|
| `auth` | SMS code sign-in for riders and drivers (6 digits, 5 tries, 3 requests per phone per 10 min). Password sign-in for staff (argon2id; locked for 15 minutes after 5 wrong tries). 15-minute access tokens and refresh tokens that rotate. Reusing an old refresh token signs out that whole device and writes an audit entry. |
| `users` | Profile, saved places, trusted contacts, cards and wallet. |
| `pricing` | A direct port of the prototype's price rules (`fareOf`, `priceOf`, hire, passenger multiplier). Quotes are locked for 10 minutes. |
| `trips` | Booking, the trip state machine, PIN check, chat, rating, cancel, and the company travel policy check. |
| `dispatch` | Finds the nearest eligible driver (Redis GEO). Offers one driver at a time for 15 s. Gives up after 180 s or 6 drivers. Respects women-only, child seat, wheelchair and "avoid red zones at night". |
| `location` | Driver GPS updates (HTTP or WebSocket), trip GPS trail, stale-driver cleanup. |
| `payments` | Charge on completion (safe to retry), double-entry ledger, receipts, tips, wallet top-up, refunds, driver payouts and finance summary. |
| `safety` | SOS (saved before the reply, safe to retry), silent duress PIN, incidents, control room, response units, trusted-contact SMS, safe places and danger reports. |
| `hotspots` | Red and amber zones, versioned. A second person must approve before a new version goes live. Demand heat map. |
| `drivers` | Profile, go-online checklist, documents, vehicle, preferences and earnings. |
| `admin` | Users, roles, drivers, documents, finance, platform fee, audit log, alerts, driver-network moderation. |
| `corporate` | Company accounts, employees, cost centres, travel policy and monthly invoices. |
| `notifications` | Outbox worker: SMS, push and WhatsApp messages are saved in the database first, then sent, then retried. Devices that were uninstalled are removed. |
| `uploads` | Signed upload links (size and type checked), then "confirm". Other modules only accept files confirmed for their purpose (driver documents, trip photos, recordings, ID selfies). |
| `identity` | ID / selfie verification (KYC provider, then staff review), device registration for push, consents, data export and account deletion (POPIA). |
| `support` | Help desk tickets, messages and lost items. |
| `trips/extras` | Masked calls, trip photos and recordings, flight lookup for airport pickups, place search and voice matching. |
| `jobs` (`src/jobs.ts`) | Background work every minute, one server at a time (PostgreSQL advisory lock): flight updates move airport pickups, unpaid split shares expire, and old data is deleted by the `retention_days` rules (kept longer when there is an incident). |

## Trip states

```
scheduled ─► requested ─► offered ─► accepted ─► arrived ─► in_progress ─► completed
                 │  ▲         │            │                (PIN)    ▲
                 │  │         │            └──────── (PIN) ──────────┘  meeting the rider counts as arriving
                 │  └─────────┘ (driver declines / 15 s timeout → next driver)
                 ├─► no_driver   (180 s, or 6 drivers tried)
                 └─► cancelled   (any time before in_progress)
```

All transitions go through `trips/stateMachine.ts`. Any move not listed there is rejected.

FUO checks the driver's GPS at two moves (since 19 December 2026): **arrived** needs the last fix within `arrive_max_m` (300 m) of the pickup; **completed** needs it within `complete_max_m` (1 km) of the drop-off, or a GPS trail since the start covering half the trip (the rider got out early). FUO support (admin) can finish any trip. The app sends a fresh fix just before both.

## Safety-critical rules

- **PIN:** 4 digits, never a palindrome. The rider sees it; the driver must type it to start the trip. Typed **backwards** it still starts the trip, so the driver notices nothing, but it silently opens a critical incident for the control room (duress).
- **SOS:** the incident row is written before the app gets an answer. The nearest free response unit is sent automatically. Trusted contacts get an SMS through the outbox. The app retries with the same `clientRef` until it gets an answer, so one press never creates two incidents.
- **Driver privacy:** the driver does not see the destination, the drop-off address or the route line until the PIN is entered.
- **PIN tries:** 5 wrong PINs, counted from `accepted` as well as `arrived`, lock the start. The rider is told and the trip gets a `pin_locked` event.
- **Sessions:** signing out, a ban or a removed role is recorded in Redis, so that device's access tokens stop at once (not after 15 minutes) and its live connections close. Refresh tokens are revoked in Postgres.
- **Client address:** per-address limits and the audit log use `X-Forwarded-For` only from the proxies named in `TRUST_PROXY` (default: never).
- **Roles are checked on the server for every request,** never only in the app.

## Real-time

Connect to `GET /v1/ws` (WebSocket) and send `{"type":"auth","token":"<access token>"}` within 5 seconds.
The server answers `ready`. Then it pushes events with these `type` values: `offer`, `trip_status`, `driver_location`, `message`, `payment`, `tip`, `alert` and `network_post` (to everyone), and `incident`, `incident_update`, `dispatch` and `unit` (control room).
Drivers can send `{"type":"location","lat":..,"lng":..}` over the same socket. Send `{"type":"ping"}` to keep the connection alive; the server answers `pong`.
Send nothing else before `ready`: a message sent first closes the connection (4401). Messages are at most 16 KB (bigger ones close it with 1009). Signing out, a ban or a removed role closes it with 4401 `signed out`; a refused token with 4401 `bad token` (the app then gets a new token, or signs out).

**Signs of life and stale drivers.** The server pings drivers' connections every 20 s. The phone's answer, or any request from the driver's app, is a sign of life: a parked, online driver (whose phone sends a fix only after about 20 m of movement) stays matchable at the last position. Dispatch and the demand zones count a driver by the newer of their last fix and their last sign of life. Drivers with neither for 600 s leave the search set until their next fix. With the app in the background, an online driver's phone keeps sending fixes (Android: a foreground-service notice; iOS: background location), and stops when the driver goes offline or signs out.

**Notifications outbox.** Each message is sent at least once, one run at a time per server, with 15 s per send. A provider that answers after that may cause a repeat send.

## Providers (swap without touching business code)

`apps/api/src/providers/*.ts`. Each has one interface and several implementations, chosen in `.env`.

| Kind | Implementations | Status |
|---|---|---|
| Payments | `mock` (tested), `peach`, `paystack` | Peach and Paystack are written but **not yet run against their sandboxes** |
| SMS | `console` (tested), `clickatell`, `twilio` | Same |
| Road distance | `straight` (tested), `osrm`, `google` | Same |
| File storage | `local` (tested), `s3` | `s3` not yet run against a bucket |
| ID checks | `mock` (tested), `smileid` | Smile ID not yet run against its sandbox |
| Push | `console` (tested), `expo` | Needs FUO's EAS project |
| WhatsApp | `none`, `meta` | Meta not yet run; templates need Meta approval |
| Masked calls | `console` (tested), `twilio` | Twilio not yet run |
| Flights | `mock` (tested), `aerodatabox` | Not yet run against AeroDataBox |
| Payouts | `manual` CSV (tested), `paystack` | Paystack transfers not yet run |
| AI place matching | `none` = built-in matcher (tested), `anthropic` | Uses Claude (`claude-opus-5-5`) with refusal fallbacks on; not run here (no key) |

## Monitoring

`GET /health` reports the database, Redis and which provider each service uses. `GET /metrics` gives Prometheus numbers (trips in 24 h, drivers online, open incidents and tickets, payments, memory, database pool); it answers only when `METRICS_TOKEN` is set and sent as a Bearer token.

## Money

All amounts are **integer cents**. Floating-point numbers are never used for money. See [DATABASE.md](DATABASE.md#money-and-the-ledger).
