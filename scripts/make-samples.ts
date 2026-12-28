import { buildDaily, buildWeekly } from '../src/briefing/build.ts';
import { createBriefing, ensureFiles } from '../src/briefing/service.ts';
import { closePool } from '../src/db/pool.ts';
for (const [k, d] of [['daily', '2026-10-14'], ['daily', '2026-10-15'], ['weekly', '2026-10-15']] as const) {
  const c = k === 'daily' ? await buildDaily(d) : await buildWeekly(d); const id = await createBriefing(c, 'ready_for_review', 'sample'); const f = await ensureFiles(id);
  console.log(id, k, d, JSON.stringify(c.stats), f.pdf);
}
await closePool();
