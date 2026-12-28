// Import a user-supplied workbook (e.g. a GovWin task-order export) so every daily pipeline pull includes it.  usage: node scripts/pipeline-import-list.ts <file.xlsx> [name]
import { importWorkbook } from '../src/pipeline/imports.ts';
import { closePool } from '../src/db/pool.ts';
import { migrate } from '../src/db/migrate.ts';
const [file, name] = process.argv.slice(2);
try {
  if (!file) throw new Error('usage: node scripts/pipeline-import-list.ts <file.xlsx> [name]');
  await migrate(() => {}); const r = await importWorkbook(file, name);
  console.log(r.created ? `imported ${r.rows} task orders as list #${r.id}` : `already imported (list #${r.id}, ${r.rows} rows) — nothing changed`);
} catch (e) { console.error((e as Error).message); process.exitCode = 1; } finally { await closePool(); }
