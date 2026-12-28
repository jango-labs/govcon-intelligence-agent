import pg from 'pg';
import { getSecret } from '../secrets/keychain.ts';

pg.types.setTypeParser(20, (v: string) => Number(v));   // bigint ids/counts fit in a JS number
let pool: pg.Pool | null = null;

export async function getPool(): Promise<pg.Pool> {
  if (pool) return pool;
  const host = process.env.FIH_PG_HOST ?? '127.0.0.1';
  const port = Number(process.env.FIH_PG_PORT ?? 5440);
  const database = process.env.FIH_PG_DATABASE ?? 'fih';
  const user = process.env.FIH_PG_USER ?? 'fih_admin';
  // The Postgres password lives in Keychain under service "fih.postgres" (account "fih").
  const password = process.env.FIH_PG_PASSWORD ?? (await getSecret('postgres')) ?? undefined;
  pool = new pg.Pool({ host, port, database, user, password, max: 10, idleTimeoutMillis: 30000 });
  pool.on('error', () => { /* connection-level errors surface on next query */ });
  return pool;
}

export async function q<T extends pg.QueryResultRow = any>(text: string, params: unknown[] = []): Promise<pg.QueryResult<T>> {
  return (await getPool()).query<T>(text, params as any[]);
}

export async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await (await getPool()).connect();
  try {
    await c.query('begin');
    const r = await fn(c);
    await c.query('commit');
    return r;
  } catch (e) {
    await c.query('rollback').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function closePool(): Promise<void> {
  if (pool) { await pool.end(); pool = null; }
}
