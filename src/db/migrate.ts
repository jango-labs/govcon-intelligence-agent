import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { getPool, closePool } from './pool.ts';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(log: (m: string) => void = console.log): Promise<string[]> {
  const pool = await getPool();
  await pool.query(`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
  const done = new Set((await pool.query('select name from schema_migrations')).rows.map((r) => r.name));
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = await readFile(join(dir, f), 'utf8');
    const c = await pool.connect();
    try {
      await c.query('begin');
      await c.query(sql);
      await c.query('insert into schema_migrations(name) values ($1)', [f]);
      await c.query('commit');
      applied.push(f);
      log('applied ' + f);
    } catch (e) {
      await c.query('rollback').catch(() => {});
      throw new Error(`migration ${f} failed: ${(e as Error).message}`);
    } finally { c.release(); }
  }
  if (!applied.length) log('database up to date');
  return applied;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  migrate().then(() => closePool()).catch((e) => { console.error(e.message); process.exit(1); });
}
