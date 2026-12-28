import { buildDaily, buildWeekly } from '../src/briefing/build.ts';
import { renderFiles } from '../src/briefing/render.ts';
import { closePool } from '../src/db/pool.ts';
const [kind = 'daily', date = '2026-10-14'] = process.argv.slice(2);
const c = kind === 'weekly' ? await buildWeekly(date) : await buildDaily(date);
const f = await renderFiles(c, 0, { status: 'DRAFT' });
console.log(JSON.stringify({ stats: c.stats, sections: c.sections.map((s) => [s.id, s.items?.length ?? s.bullets?.length ?? s.table?.rows.length ?? 0]), files: f }, null, 1));
await closePool();
