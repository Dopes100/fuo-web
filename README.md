# FUO Rides platform

The working code behind the FUO app: the server (API), the database, the automated tests, the mobile app for Android and iOS, and the staff web console.
It follows the FUO prototype (`apps/prototype`). Outside providers run in test mode until FUO adds its own accounts and keys; see [docs/STATUS.md](docs/STATUS.md).

| Folder | What it is | Who works on it |
|---|---|---|
| `apps/api` | The server: sign-in, prices, booking, driver matching, PIN, payments, split fare, payouts, SOS, control room, help desk, ID checks, uploads, flights, admin, company accounts, background jobs | Backend developers |
| `db/migrations` | The database tables, in order (PostgreSQL 16 + PostGIS) | Database team |
| `db/seed` | Demo data taken from the prototype (places, ride classes, drivers, hotspots) | Database team |
| `apps/mobile` | Rider and driver app (Expo / React Native: one codebase for Android, iOS and web preview) | Mobile developers |
| `apps/console` | Staff web console: admin, control room, risk analyst, support and finance (plain HTML/JS, no build step) | Web developers |
| `apps/prototype` | The complete clickable FUO prototype (all portals) with every asset it loads: car images, map tiles, road graph, fonts, 3D model. Same files as the published demo | Everyone |
| `design-reference` | Design source: product specification PDF, logos, a copy of the prototype page and the car images | Everyone |
| `assets` | Source vehicle images and 3D model notes | Design / mobile |
| `scripts` | Image tools used to prepare vehicle photos | Design |
| `docs` | Setup, architecture, database, API and **project status** | Everyone |

## Run it (one command)

You need Docker Desktop. Then:

```bash
cp .env.example .env
docker compose up --build
```

- API: http://localhost:8080/health
- API documentation, where you can try every endpoint: http://localhost:8080/docs

To test on real phones, put a private test server with HTTPS on a cloud server with one command:
[deploy/test-server/README.md](deploy/test-server/README.md). Then follow the two-phone checklist,
[deploy/test-server/LIVE_TEST.md](deploy/test-server/LIVE_TEST.md).

## Install without Docker

You need Node.js 22 or newer, PostgreSQL 16 with PostGIS 3, and Redis 7.

```bash
git clone https://github.com/Takarima/fuo-platform.git
cd fuo-platform

# Database (once)
createuser -s fuo
createdb -O fuo fuo
createdb -O fuo fuo_test

# Server
cp .env.example .env        # development values only; never commit .env
npm install
npm run db:migrate
npm run db:seed
npm run dev                 # http://localhost:8080/health and /docs
```

Check the setup in one go: `npm run doctor`. It checks Node, `.env`, PostgreSQL and PostGIS, migrations, seed data, Redis and the test database, and says how to fix anything that fails.

Run the tests (needs the `fuo_test` database and Redis): `npm test`. Expected: 316 passed in 20 files.

### If the backend "does not work"

Run `npm run doctor` first and send its output. Common causes:

- PostgreSQL without the PostGIS extension (`CREATE EXTENSION postgis` fails).
- Node older than 22.
- PostgreSQL or Redis not running, or `DATABASE_URL` / `REDIS_URL` pointing somewhere else.
- Migrations not applied (`npm run db:migrate`) or seed not run (`npm run db:seed`).
- `NODE_ENV=production` with test providers (mock payments, console SMS) or development secrets. The server refuses to start on purpose: production needs real provider keys. Use `NODE_ENV=development` until they exist.
- Test-mode providers mean no real SMS, payments or ID checks happen yet. That is expected, not a fault.

## Pre-launch website sign-ups

`POST /v1/prelaunch/signups` stores driver, rider and partner pre-registrations in `prelaunch_signups` and emails each person a link to verify their email address. Admin endpoints give counts, a list, CSV export and deletion. The website brief, with page layouts and images, is in [docs/website/index.html](docs/website/index.html). Add the website's address to `CORS_ORIGINS`.

## Email verification

[docs/EMAIL_VERIFICATION.md](docs/EMAIL_VERIFICATION.md) explains the "Verify your email" email for the app and the website, its button and the page it opens, and how to switch sending on. No email goes out until an email service is connected, and until then the website's pre-register form stays closed. All its code is also in one folder: [email-verification/](email-verification/).

## Mobile app (riders and drivers)

To build an Android APK, follow [docs/ANDROID_BUILD.md](docs/ANDROID_BUILD.md). An APK needs an HTTPS API address and a Google Maps Android key.

```bash
cd apps/mobile
npm install
EXPO_PUBLIC_API_URL=http://localhost:8080 npx expo start   # press w for the browser, or scan with Expo Go
```

On a phone, use your computer's network IP instead of `localhost`.

## Staff web console

`apps/console` needs no build. Set the API address in `apps/console/config.js`, then serve the folder, for example `npx serve apps/console`. Add its address to `CORS_ORIGINS` in `.env`.

## Prototype

```bash
npx serve apps/prototype     # then open the address it prints
```

Open it through a web server (not by double-clicking the file), because it loads its map data with `fetch`. Data stays in the browser; it is a design reference, not the real app.

## Secrets

`.env` is ignored by git and is never committed. `.env.example` lists every setting with safe development values. Before going live, every key, password and secret must be set in the server's environment, not in the code; the server refuses to start in production with development values. The demo staff password in [docs/SETUP.md](docs/SETUP.md) is for local development only.

Full instructions, including running without Docker, tests and the mobile app: **[docs/SETUP.md](docs/SETUP.md)**.

## Read first

1. **[docs/STATUS.md](docs/STATUS.md)**: what is finished and tested, what runs in test mode, and what is still to build. Read it before planning.
2. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the parts fit together.
3. [docs/DATABASE.md](docs/DATABASE.md): tables, money rules and the ledger.
4. [docs/API.md](docs/API.md): every endpoint, grouped by portal.
5. Load test: `node apps/api/scripts/load-test.mjs http://localhost:8080` (see SETUP.md).

## Business rules in one place

| Rule | Where | Default |
|---|---|---|
| Platform fee (commission) | `PUT /v1/admin/settings/platform-fee` (audited); default in `apps/api/src/lib/settings.ts` | 20% FUO / 80% driver |
| Tips and waiting fees | `apps/api/src/lib/money.ts` | 100% to driver |
| Card fees | ledger account `gateway_fees` | paid by FUO |
| Prices per class | table `ride_classes` and `price_rules` | from the prototype |
| FUO Getaway prices | `apps/api/src/modules/getaway/pricing.ts`; override with the `getaway_rules` platform setting | R7/km, R700 per driver day, R700 per accommodation night; book 5+ days ahead; max 700 km and 10 h a day |
| Driver matching: nearest first, widening circles | `.env`: `DISPATCH_RINGS_M`, `OFFER_TIMEOUT_S`, `SEARCH_TIMEOUT_S`, `DISPATCH_RADIUS_M` | 1.5 → 3 → 5 → 8 → 12 km; 15 s per driver; 180 s in total |
