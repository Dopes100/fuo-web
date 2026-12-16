/**
 * Setup check for developers: npm run doctor
 * Checks Node, the .env file, configuration, PostgreSQL (and PostGIS), migrations, seed data, Redis and the test database,
 * and lists which outside services are still in test mode. It changes nothing.
 */
import '../env.js';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Redis } from 'ioredis';
import { loadConfig } from '../config.js';
import { MIGRATIONS_DIR } from './migrate.js';

let bad = 0;
const ok = (m: string) => console.log(`  OK    ${m}`);
const warn = (m: string, fix?: string) => console.log(`  NOTE  ${m}${fix ? `\n        -> ${fix}` : ''}`);
const fail = (m: string, fix: string) => { bad++; console.log(`  FAIL  ${m}\n        -> ${fix}`); };
const short = (e: unknown) => String((e as Error)?.message ?? e).split('\n')[0];

async function main() {
  console.log('\nFUO backend setup check\n');

  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22) ok(`Node.js ${process.versions.node}`);
  else fail(`Node.js ${process.versions.node} is too old`, 'Install Node.js 22 or newer (https://nodejs.org).');

  const envFile = process.env.ENV_FILE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../.env');
  if (existsSync(envFile)) ok(`.env found (${envFile})`);
  else warn('No .env file: using built-in development defaults and your shell variables', 'Run: cp .env.example .env  (in the repository root)');

  let cfg: ReturnType<typeof loadConfig>;
  try { cfg = loadConfig(); ok(`configuration is valid (NODE_ENV=${cfg.NODE_ENV})`); }
  catch (e) {
    fail(`configuration refused: ${short(e)}`, process.env.NODE_ENV === 'production'
      ? 'Production mode refuses test-mode payments, SMS and ID checks on purpose. For development set NODE_ENV=development. For production connect the real providers in .env (see docs/SETUP.md).'
      : 'Fix the value named above in .env (compare with .env.example).');
    return;
  }

  const db = new pg.Pool({ connectionString: cfg.DATABASE_URL, max: 1, connectionTimeoutMillis: 4000 });
  const where = cfg.DATABASE_URL.replace(/\/\/[^@]*@/, '//***@');
  try {
    const v = (await db.query('SHOW server_version')).rows[0].server_version;
    ok(`PostgreSQL ${v} reachable at ${where}`);
    const ext = (await db.query("SELECT name, installed_version FROM pg_available_extensions WHERE name IN ('postgis','citext')")).rows;
    const gis = ext.find((r) => r.name === 'postgis');
    if (!gis) fail('PostGIS is not installed on this PostgreSQL server', 'Install PostGIS 3 (Ubuntu: apt install postgresql-16-postgis-3; macOS: brew install postgis; Windows: Stack Builder > PostGIS), or use docker compose up.');
    else ok(`PostGIS available${gis.installed_version ? ` (installed ${gis.installed_version})` : ' (the first migration installs it)'}`);
    const has = (await db.query("SELECT to_regclass('public.schema_migrations') AS t")).rows[0].t;
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    if (!has) fail('no migrations applied yet', 'Run: npm run db:migrate');
    else {
      const done = new Map((await db.query('SELECT name, checksum FROM schema_migrations')).rows.map((r) => [r.name, r.checksum]));
      const pending = files.filter((f) => !done.has(f));
      const edited = files.filter((f) => done.has(f) && done.get(f) !== createHash('sha256').update(readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8')).digest('hex'));
      if (edited.length) fail(`migrations changed after they were applied: ${edited.join(', ')}`, 'Usually an old copy of the database or Windows line endings. In development: npm run db:reset (wipes local data). Never edit an applied migration; add a new one.');
      if (pending.length) fail(`${pending.length} migration(s) not applied yet (${pending[0]} ...)`, 'Run: npm run db:migrate');
      if (!edited.length && !pending.length) ok(`all ${files.length} migrations applied`);
      const n = has ? Number((await db.query('SELECT count(*)::int AS n FROM ride_classes').catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n) : 0;
      if (n > 0) ok(`seed data present (${n} ride classes)`); else warn('no seed data', 'Run: npm run db:seed  (sample riders, drivers, places and staff logins)');
    }
  } catch (e) {
    const m = short(e);
    fail(`cannot use the database at ${where}: ${m}`, /does not exist/.test(m) ? 'Create it: createuser -s fuo && createdb -O fuo fuo  (or docker compose up -d db)'
      : /password|authentication/.test(m) ? 'Check the user and password in DATABASE_URL in .env.'
      : 'Start PostgreSQL 16 (or docker compose up -d db) and check DATABASE_URL in .env.');
  } finally { await db.end(); }

  const r = new Redis(cfg.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null, connectTimeout: 3000 });
  r.on('error', () => {});
  try { await r.connect(); await r.ping(); ok(`Redis reachable at ${cfg.REDIS_URL}`); }
  catch (e) { fail(`Redis not reachable at ${cfg.REDIS_URL}: ${short(e)}`, 'Start Redis 7 (redis-server, or docker compose up -d redis) and check REDIS_URL in .env.'); }
  finally { r.disconnect(); }

  const testUrl = process.env.TEST_DATABASE_URL ?? 'postgres://fuo:fuo@localhost:5432/fuo_test';
  const tdb = new pg.Pool({ connectionString: testUrl, max: 1, connectionTimeoutMillis: 3000 });
  try { await tdb.query('SELECT 1'); ok('test database fuo_test reachable (npm test can run)'); }
  catch { warn('test database fuo_test not reachable: only needed for npm test', 'Run: createdb -O fuo fuo_test'); }
  finally { await tdb.end(); }

  const testMode = ([['PAYMENT_PROVIDER', 'mock'], ['SMS_PROVIDER', 'console'], ['KYC_PROVIDER', 'mock'], ['PUSH_PROVIDER', 'console'], ['CALL_PROVIDER', 'console'], ['FLIGHT_PROVIDER', 'mock'], ['ROUTING_PROVIDER', 'straight'], ['STORAGE_PROVIDER', 'local'], ['EMAIL_PROVIDER', 'outbox']] as const)
    .filter(([k, v]) => (cfg as any)[k] === v).map(([k, v]) => `${k}=${v}`);
  if (testMode.length) warn(`test-mode services (fine for development, not for real customers): ${testMode.join(', ')}`,
    'Payments are not charged, SMS codes appear in the server log, ID checks always pass. Connect real accounts before launch (docs/SETUP.md).');

  console.log(bad ? `\n${bad} problem(s) found. Fix the FAIL lines above, then run npm run doctor again.\n` : '\nAll checks passed. Start the API with: npm run dev\n');
  process.exitCode = bad ? 1 : 0;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
