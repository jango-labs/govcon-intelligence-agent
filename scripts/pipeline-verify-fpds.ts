// Verify GovWin-linked contracts against FPDS (via G2X) in batches until none remain unchecked. Uses no GovWin API calls.
import { fillOfficialObligations } from '../src/pipeline/run.ts';
import { q, closePool } from '../src/db/pool.ts';
const db = { query: (t: string, p?: unknown[]) => q(t, p) as any };
for (let i = 1; i <= 10; i++) {
  const left = Number((await q(`select count(*) n from pipeline_opp where lifecycle='active' and incumbent ? 'piid' and (incumbent->>'obligationsSource') is null and incumbent->>'source' ~ '^(GovWin|APFS)' and coalesce(fields->>'fpds_checked_at','')=''`)).rows[0].n);
  if (!left) { console.log('DONE: no unchecked GovWin-linked contracts'); break; }
  const r = await fillOfficialObligations(db, 60);
  console.log(`BATCH ${i}: ${left} unchecked → looked up ${r.looked}, found ${r.found}, upgraded to confirmed ${r.confirmed}`);
}
await closePool();
