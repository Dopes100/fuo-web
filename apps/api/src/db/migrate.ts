/**
 * Applies db/migrations/*.sql in order, once each, inside a transaction.
 * Usage: npm run db:migrate            (apply pending)
 *        npm run db:migrate -- --reset (DROP everything first: development only)
 */
import '../env.js';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createPool, Db } from './pool.js';

export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../db/migrations');

export async function migrate(db: Db, opts: { reset?: boolean; log?: (s: string) => void } = {}) {
  const log = opts.log ?? (() => {});
  if (opts.reset) {
    if (process.env.NODE_ENV === 'production') throw new Error('Refusing to reset the database in production');
    await db.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    log('schema reset');
  }
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const done = new Map((await db.query('SELECT name, checksum FROM schema_migrations')).rows.map((r) => [r.name, r.checksum]));
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, f), 'utf8');
    const sum = createHash('sha256').update(sql).digest('hex');
    if (done.has(f)) {
      if (done.get(f) !== sum) throw new Error(`Migration ${f} was edited after it was applied. Add a new migration instead.`);
      continue;
    }
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations (name, checksum) VALUES ($1,$2)', [f, sum]);
      await c.query('COMMIT');
      log(`applied ${f}`);
    } catch (e) {
      await c.query('ROLLBACK');
      throw new Error(`Migration ${f} failed: ${(e as Error).message}`);
    } finally {
      c.release();
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const db = createPool(process.env.DATABASE_URL ?? 'postgres://fuo:fuo@localhost:5432/fuo');
  migrate(db, { reset: process.argv.includes('--reset'), log: console.log })
    .then(() => { console.log('migrations up to date'); return db.end(); })
    .catch((e) => { console.error(e.message); process.exit(1); });
}
