# Setup

## Option A: Docker (recommended, one command)

Requirements: Docker Desktop (Windows / Mac) or Docker Engine with Compose (Linux).

```bash
cp .env.example .env
docker compose up --build
```

What happens:

1. `db` starts PostgreSQL 16 with PostGIS and creates the databases `fuo` and `fuo_test`.
2. `redis` starts Redis 7, used for live driver positions, matching and real-time updates.
3. `setup` creates all tables and loads the prototype's demo data, then stops.
4. `api` starts the server on port 8080.

Check it: open http://localhost:8080/health. It should say `"ok": true`.
Try the endpoints: open http://localhost:8080/docs.

To start again from empty data: `docker compose down -v && docker compose up --build`.

> Honest note: the Docker image build was not run end to end where this package was made, because the Docker registry rate-limited the build machine. Each step in the `Dockerfile` was run by hand and worked: install, build, migrate, seed, production start and the health check. If `docker compose up --build` fails on your machine, send the error to the backend lead. It will be a packaging issue, not a code issue.

## Private test server for phones (HTTPS, test mode)

Phones need an HTTPS address. `sudo bash deploy/test-server/install.sh` sets up the API, the
staff console and HTTPS on one Ubuntu cloud server, in test mode, and ends with a full trip check.
See [deploy/test-server/README.md](../deploy/test-server/README.md), then the two-phone checklist
[deploy/test-server/LIVE_TEST.md](../deploy/test-server/LIVE_TEST.md). It is not the production
setup: going live needs the changes in *Going live* below.

## Option B: Without Docker (for backend developers)

Requirements: Node.js 22+, PostgreSQL 16 with PostGIS 3, and Redis 7.

```bash
# 1. Database (once)
createuser -s fuo   # or: CREATE ROLE fuo LOGIN SUPERUSER PASSWORD 'fuo';
createdb -O fuo fuo
createdb -O fuo fuo_test

# 2. Code
cp .env.example .env
npm install
npm run db:migrate
npm run db:seed
npm run dev          # http://localhost:8080, restarts when you save a file
```

`npm run db:reset` drops all FUO tables and loads the demo data again. It is for development only. The seed script refuses to run when `NODE_ENV=production`.

## Tests

```bash
npm test
```

The tests run against a real PostgreSQL database (`fuo_test`) and Redis database 15. They never touch your `fuo` data.
Expected result: **553 passed** in 68 files under `apps/api/test` (unit, integration, coverage, payments, cancellation, Route Lock, parcels, Getaway, VIP Escort, launch offer, pre-launch sign-ups, email verification and more).

If anything fails, run `npm run doctor` first: it checks every part of the setup and prints the fix.

## Load test

With the API running:

```bash
node apps/api/scripts/load-test.mjs http://localhost:8080
```

It signs in as the demo rider and runs four endpoints for 15 seconds each, then prints requests per second, latency and errors. Results from the last run are in [STATUS.md](STATUS.md#proof).

**Booking rush** (many riders booking at once, with drivers online). Never run it against production data:

```bash
cd apps/api
# riders, API address(es), bookings a second (0 = all at the same instant), drivers online
DATABASE_URL=postgres://fuo:fuo@localhost:5432/fuo npx tsx scripts/booking-load-test.ts 3000 http://localhost:8080 100 1000
```

It creates test riders with a test card and test drivers (copies of an approved demo driver), puts the drivers online, books, then checks that every booking was stored once and no driver holds two offers or two trips, and removes everything it made. Several API copies: give their addresses separated by commas. Each API copy opens up to `PG_POOL_MAX` database connections (default 20); keep copies × `PG_POOL_MAX` below PostgreSQL's `max_connections`.

To use other databases: `TEST_DATABASE_URL=... TEST_REDIS_URL=... npm test`.

## Demo accounts (development only)

| Who | How to sign in |
|---|---|
| Rider Amahle Zulu | Phone `082 555 0101`. The SMS code appears in the API response (`devCode`) and in the API log, because `OTP_DEV_ECHO=true` and `SMS_PROVIDER=console`. |
| Driver Thabo Mokoena (Saver, VW Polo Vivo, HX 42 KL GP) | Phone `079 555 0111` |
| Other riders and drivers (26 more drivers) | `db/seed/prototype-data.json` |
| Admin | `admin@fuo.test` |
| Risk analyst (hotspots) | `analyst@fuo.test` |
| Control room operator | `control@fuo.test` |
| Company travel manager (Acme Holdings demo) | `corporate@fuo.test` |

Staff password: `Fuo#2026-ChangeMe`, or whatever you set in `SEED_STAFF_PASSWORD`. Staff sign in with `POST /v1/auth/password/login`.

## Mobile app

```bash
cd apps/mobile
npm install
npx expo start
```

- **On a phone:** install *Expo Go* and scan the QR code. Then set the API address to your computer's network IP, because `localhost` on a phone means the phone itself:
  `EXPO_PUBLIC_API_URL=http://192.168.1.20:8080 npx expo start`
- **In a browser:** press `w`. Maps show a placeholder on web.
- **Android emulator:** press `a`. The API address is `http://10.0.2.2:8080`.

The quickest way to test a full trip on one computer is two browser windows. Sign in as the rider in one and as the driver in the other, using the phone numbers in the table above. Then:

1. As the driver, go online.
2. As the rider, add a test card on the Account tab, then book.
3. As the driver, accept the offer, tap "I have arrived", type the rider's PIN and complete the trip.

Store builds use EAS: `npx eas-cli@latest build -p android` and `-p ios`. You need FUO's own Expo account, Apple developer account and Google Play account first.

## Going live: what must change in `.env`

The server **refuses to start** with `NODE_ENV=production` if any of these is still a development value:

- `JWT_SECRET` and `OTP_PEPPER`: generate each with
  `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`
- `OTP_DEV_ECHO` must be `false`.
- `SMS_PROVIDER` cannot be `console`. Use `clickatell` or `twilio`, with keys.
- `PAYMENT_PROVIDER` cannot be `mock`. Use `peach` or `adyen` (both can hold card funds). `paystack` is refused for rides because it cannot place a hold; it can still be the payout provider.
- **Sandbox and live never mix** (checked in every environment, not only production): with `PAYMENT_MODE=sandbox` the server refuses to start if a live gateway address or live key is set. `PAYMENT_MODE=live` refuses the mock gateway and test addresses, and stays off until `PAYMENTS_LIVE_APPROVED=yes`. Set that only after the gateway integration, security testing, reconciliation and regulatory review are signed off.
- Gateway webhooks: point the gateway at `https://<api>/v1/payments/webhooks/peach` (or `/adyen`) and set `PEACH_WEBHOOK_KEY` or `ADYEN_HMAC_KEY`. Unsigned or wrongly signed events are refused.
- `KYC_PROVIDER` cannot be `mock`. Use `smileid`, with keys.
- `DATA_ENCRYPTION_KEY` must be a new random 32-byte key (it encrypts bank account numbers): `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`
- Emails are kept in the database, not sent, until `EMAIL_PROVIDER=postmark` is set (allowed, but logs a warning). Until then the website's pre-register form stays closed, because nobody could verify their email. When it is set, `PUBLIC_URL` must be the server's `https://` address. Steps: [EMAIL_VERIFICATION.md](EMAIL_VERIFICATION.md).
- `ROUTING_PROVIDER=straight` is allowed but logs a warning. Use `osrm` or `google` so prices use road distance.
- `CORS_ORIGINS` should list your real web addresses, not `*`.
- `TRUST_PROXY`: set it to your load balancer's addresses or CIDRs (comma-separated), for example `10.0.0.0/8`. It says which proxy may report the client's address. Left off behind a load balancer, every person looks like the balancer to the per-address limits, so 20 sign-in codes an hour would block everyone. The server warns at start-up when it is off in production.

These are allowed but log a warning, because they are test mode: `STORAGE_PROVIDER=local` (use `s3`), `PUSH_PROVIDER=console` (use `expo`), `CALL_PROVIDER=console` (use `twilio`), `FLIGHT_PROVIDER=mock` (use `aerodatabox`). Also set `WHATSAPP_PROVIDER=meta`, `PAYOUT_PROVIDER=paystack` and `METRICS_TOKEN` when you have them. Every variable is explained in `.env.example`.

## Staff web console

`apps/console` is plain HTML and JavaScript with no build step. Serve the folder with any web server and set the API address in `apps/console/config.js`; add the console's address to `CORS_ORIGINS`. Sign in with the staff accounts above.
