// Backups: logical dump of the hub database + restricted raw store listing, rotated. Restore is exercised by tests/integration/backup.test.ts.
import { spawn } from 'node:child_process';
import { mkdir, readdir, stat, rm, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { STATE_DIR } from '../ingest/pipeline.ts';
import { getSecret } from '../secrets/keychain.ts';
import { logger } from '../util/log.ts';

const PGBIN = process.env.FIH_PG_BIN ?? '/opt/homebrew/opt/postgresql@17/bin';
const pgEnv = async (db: string) => ({ ...process.env, PGHOST: process.env.FIH_PG_HOST ?? '127.0.0.1', PGPORT: process.env.FIH_PG_PORT ?? '5440', PGUSER: process.env.FIH_PG_USER ?? 'fih_admin', PGPASSWORD: process.env.FIH_PG_PASSWORD ?? (await getSecret('postgres')) ?? '', PGDATABASE: db });
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((res, rej) => { const p = spawn(cmd, args, { env, stdio: ['ignore', 'ignore', 'pipe'] }); let e = ''; p.stderr.on('data', (d) => (e += d)); p.on('close', (c) => (c === 0 ? res() : rej(new Error(`${cmd} exited ${c}: ${e.slice(0, 300)}`)))); });
}

export async function runBackup(keep = 14): Promise<{ file: string; bytes: number; pruned: number }> {
  const dir = join(process.env.FIH_BACKUP_DIR ?? join(STATE_DIR, 'backups')); await mkdir(dir, { recursive: true, mode: 0o700 });
  const db = process.env.FIH_PG_DATABASE ?? 'fih';
  const file = join(dir, `${db}-${new Date().toISOString().replace(/[:.]/g, '-')}.dump`);
  await run(`${PGBIN}/pg_dump`, ['-Fc', '-f', file], await pgEnv(db));
  await chmod(file, 0o600); await chmod(dir, 0o700);
  const bytes = (await stat(file)).size;
  const files = (await readdir(dir)).filter((f) => f.startsWith(db + '-') && f.endsWith('.dump')).sort();
  let pruned = 0;
  for (const f of files.slice(0, Math.max(0, files.length - keep))) { await rm(join(dir, f)); pruned++; }
  logger.info('backup complete', { file, bytes, pruned });
  return { file, bytes, pruned };
}

/** Restore a dump into a scratch database and return table row counts (used for restore drills and tests). */
export async function restoreDrill(file: string, scratchDb = 'fih_restore_drill'): Promise<Record<string, number>> {
  const admin = await pgEnv('postgres');
  await run(`${PGBIN}/psql`, ['-qc', `drop database if exists ${scratchDb}`], admin);
  await run(`${PGBIN}/psql`, ['-qc', `create database ${scratchDb}`], admin);
  try {
    await run(`${PGBIN}/pg_restore`, ['--no-owner', '-d', scratchDb, file], await pgEnv(scratchDb));
    const pg = (await import('pg')).default;
    const c = new pg.Client({ host: admin.PGHOST, port: Number(admin.PGPORT), user: admin.PGUSER, password: admin.PGPASSWORD, database: scratchDb });
    await c.connect();
    const out: Record<string, number> = {};
    for (const t of ['development', 'development_source', 'source_document', 'entity', 'briefing', 'contract_record']) out[t] = Number((await c.query(`select count(*) n from ${t}`)).rows[0].n);
    await c.end();
    return out;
  } finally { await run(`${PGBIN}/psql`, ['-qc', `drop database if exists ${scratchDb}`], admin); }
}
