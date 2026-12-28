// Controlled, resumable GovWin backfill: bounded batches that respect the local hourly call budget (itself a conservative share of the shared 4,000/h org limit).
// Each batch is a GovWin-only pipeline run; discovery progress is checkpointed and the un-enriched backlog is worked off oldest-first. Safe to stop and re-run.
import { runPipeline } from '../src/pipeline/run.ts';
import { budgetStatus } from '../src/pipeline/govwin.ts';
import { q, closePool } from '../src/db/pool.ts';

const MAX_BATCHES = Number(process.argv[2] ?? 12); let lastBack = -1;
try {
  for (let i = 1; i <= MAX_BATCHES; i++) {
    const b = await budgetStatus();
    if (b.remaining < 400) { console.log(`PAUSED: local budget ${b.used}/${b.budget} used in the last hour; re-run later to resume`); process.exitCode = 3; break; }
    const cap = Math.max(10, Math.min(150, Math.floor((b.remaining - 200) / 3)));
    console.log(`BATCH ${i}: budget remaining ${b.remaining}, enrichment cap ${cap}`);
    const r = await runPipeline({ trigger: 'backfill', only: ['govwin'], enrichCap: cap, skipGovWinVerify: i > 1 });
    const back = Number((await q(`select count(*) n from pipeline_opp where lifecycle='active' and 'govwin' = any(sources) and (fields->>'enriched_at') is null`)).rows[0].n);
    const gov = r.coverage.find((c) => c.source === 'GovWin IQ');
    console.log(`  run ${r.runId} ${r.status}: GovWin ${gov?.status} — ${gov?.detail.slice(0, 160)} | candidates ${r.counts.matched}, enriched ${r.counts.govwin_enriched ?? 0}, backlog left ${back}`);
    if (gov?.status === 'failed') { console.log('STOPPED: GovWin discovery failed'); process.exitCode = 2; break; }
    if (back === 0 && gov?.status === 'ok') { console.log('DONE: backfill complete, no un-enriched records remain'); break; }
    if (back === lastBack) { console.log(`DONE: the ${back} remaining record(s) cannot be enriched (not progressing); stopping to save API calls`); break; }
    lastBack = back;
  }
} catch (e) { console.log('ERROR', (e as Error).message); process.exitCode = 1; }
console.log('BUDGET', JSON.stringify(await budgetStatus().catch(() => null)));
await closePool();
