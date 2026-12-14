# FUO Rides platform

The working code behind the FUO app: the server (API), the database, the automated tests, the mobile app for Android and iOS, and the staff web console.
It follows the FUO prototype (`design-reference/prototype.html`). Outside providers run in test mode until FUO adds its own accounts and keys; see [docs/STATUS.md](docs/STATUS.md).

| Folder | What it is | Who works on it |
|---|---|---|
| `apps/api` | The server: sign-in, prices, booking, driver matching, PIN, payments, split fare, payouts, SOS, control room, help desk, ID checks, uploads, flights, admin, company accounts, background jobs | Backend developers |
| `db/migrations` | The database tables, in order (PostgreSQL 16 + PostGIS) | Database team |
| `db/seed` | Demo data taken from the prototype (places, ride classes, drivers, hotspots) | Database team |
| `apps/mobile` | Rider and driver app (Expo / React Native: one codebase for Android, iOS and web preview) | Mobile developers |
| `apps/console` | Staff web console: admin, control room, risk analyst, support and finance (plain HTML/JS, no build step) | Web developers |
| `design-reference` | The original prototype (open `prototype.html` in a browser) | Everyone |
| `docs` | Setup, architecture, database, API and **project status** | Everyone |

## Run it (one command)

You need Docker Desktop. Then:

```bash
cp .env.example .env
docker compose up --build
```

- API: http://localhost:8080/health
- API documentation, where you can try every endpoint: http://localhost:8080/docs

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
| Platform fee (commission) | `PUT /v1/admin/settings/platform-fee` (audited); default in `apps/api/src/lib/settings.ts` | 18% FUO / 82% driver |
| Tips and waiting fees | `apps/api/src/lib/money.ts` | 100% to driver |
| Card fees | ledger account `gateway_fees` | paid by FUO |
| Prices per class | table `ride_classes` and `price_rules` | from the prototype |
| FUO Getaway prices | `apps/api/src/modules/getaway/pricing.ts`; override with the `getaway_rules` platform setting | R7/km, R700 per driver day, R700 per accommodation night; book 5+ days ahead; max 700 km and 10 h a day |
| Driver matching: nearest first, widening circles | `.env`: `DISPATCH_RINGS_M`, `OFFER_TIMEOUT_S`, `SEARCH_TIMEOUT_S`, `DISPATCH_RADIUS_M` | 1.5 → 3 → 5 → 8 → 12 km; 15 s per driver; 180 s in total |
