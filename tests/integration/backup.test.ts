import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { resetDb, closePool } from '../helpers.ts';
import { q } from '../../src/db/pool.ts';
import { ingestHtmlEmail } from '../../src/ingest/pipeline.ts';
import { runBackup, restoreDrill } from '../../src/ops/backup.ts';

describe('backup and restore', () => {
  beforeAll(async () => { await resetDb(); await ingestHtmlEmail(readFileSync('tests/fixtures/synthetic-g2x.html', 'utf8'), { from: 'G2X <admin@g2xchange.com>', subject: 'Health Daily Take', date: new Date('2026-03-03T14:44:00Z'), messageId: '<b@x>' }); });
  afterAll(closePool);
  it('creates a dump, restores it into a scratch database and finds identical data', async () => {
    process.env.FIH_BACKUP_DIR = await mkdtemp(join(tmpdir(), 'fih-bk-'));
    const b = await runBackup(3); expect((await stat(b.file)).size).toBeGreaterThan(1000);
    const counts = await restoreDrill(b.file);
    const live = (await q(`select (select count(*) from development)::int d, (select count(*) from development_source)::int ds, (select count(*) from source_document)::int sd`)).rows[0];
    expect(counts.development).toBe(live.d); expect(counts.development_source).toBe(live.ds); expect(counts.source_document).toBe(live.sd); expect(live.d).toBeGreaterThan(5);
  });
  it('rotates old backups', async () => {
    for (let i = 0; i < 3; i++) await runBackup(2);
    const { readdirSync } = await import('node:fs'); expect(readdirSync(process.env.FIH_BACKUP_DIR!).filter((f) => f.endsWith('.dump')).length).toBe(2);
  });
});
