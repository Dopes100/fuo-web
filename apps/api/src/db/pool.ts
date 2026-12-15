import pg from 'pg';

// bigint (int8) columns come back as JS numbers. Safe for cents up to R90 trillion.
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v)); // numeric

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Q = pg.Pool | pg.PoolClient;

export function createPool(url: string): Db {
  // PG_POOL_MAX: connections per API copy (default 20). Keep copies × pool below Postgres max_connections.
  return new pg.Pool({ connectionString: url, max: Number(process.env.PG_POOL_MAX ?? 20), idleTimeoutMillis: 30000 });
}

/** Run fn inside a transaction; rolls back on any error. */
export async function tx<T>(db: Db, fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function one<T = any>(q: Q, sql: string, params: unknown[] = []): Promise<T | null> {
  const r = await q.query(sql, params);
  return (r.rows[0] as T) ?? null;
}
export async function many<T = any>(q: Q, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await q.query(sql, params)).rows as T[];
}
