// One-off repair: re-apply the preferred GovWin record (tracked opportunity over agency-forecast/notice copies) for opportunities merged from several GovWin records.
import { q, closePool } from '../src/db/pool.ts';
import { upsert } from '../src/pipeline/store.ts';
import { fromGovWin } from '../src/pipeline/normalize.ts';
const run = (await q(`select max(id) id from pipeline_run`)).rows[0].id;
const multi = (await q(`select o.id from pipeline_opp o join pipeline_source_record s on s.opp_id=o.id and s.source='govwin' group by o.id having count(*)>1`)).rows;
let n = 0;
for (const m of multi) {
  const recs = (await q(`select source_id, payload from pipeline_source_record where opp_id=$1 and source='govwin' order by source_id`, [m.id])).rows;
  const best = recs.find((r: any) => r.source_id.startsWith('OPP')) ?? recs[0];
  const c = fromGovWin(best.payload); const cur = (await q(`select department, agency, subagency from pipeline_opp where id=$1`, [m.id])).rows[0];
  c.department = cur.department; c.agency = cur.agency; c.subagency = cur.subagency;
  await upsert({ query: (t, p) => q(t, p) as any }, c, run, { dateDays: 14, valuePct: 20 }); n++;
}
console.log('re-applied preferred GovWin record for', n, 'opportunities'); await closePool();
