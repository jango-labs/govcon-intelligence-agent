// Job handlers. Each handler is idempotent: re-running produces no duplicate records.
import { q } from '../db/pool.ts';
import { SetupRequired } from '../util/http.ts';
import { logger } from '../util/log.ts';
import { pollYahoo } from '../connectors/yahoo.ts';
import { g2xStatus } from '../connectors/g2x.ts';
import { pullG2X } from '../connectors/g2x-pull.ts';
import { verifyRecentAwards } from '../intel/verify.ts';
import { buildDaily, buildWeekly } from '../briefing/build.ts';
import { createBriefing } from '../briefing/service.ts';
import { runBackup } from '../ops/backup.ts';
import { watchlistSweep } from '../intel/watchlist.ts';
import { pullGaoProtests } from '../connectors/gao.ts';
import { enrichFromPublicSources } from '../intel/enrich.ts';
import { runPipeline, regenerateReport } from '../pipeline/run.ts';
import { notifyRun } from '../pipeline/notify.ts';

export type Handler = (payload: any) => Promise<unknown>;

async function track<T>(sourceId: string, trigger: string, fn: () => Promise<T>): Promise<T> {
  const run = (await q(`insert into ingest_run(source_id, trigger) values ($1,$2) returning id`, [sourceId, trigger])).rows[0].id;
  await q(`update source set last_attempt_at=now() where id=$1`, [sourceId]);
  try {
    const stats = await fn();
    await q(`update ingest_run set finished_at=now(), status='ok', stats=$2 where id=$1`, [run, JSON.stringify(stats ?? {})]);
    await q(`update source set last_success_at=now(), last_error=null, consecutive_failures=0 where id=$1`, [sourceId]);
    return stats;
  } catch (e) {
    if (e instanceof SetupRequired) {
      await q(`update ingest_run set finished_at=now(), status='partial', error=$2 where id=$1`, [run, 'setup required: ' + e.message]);
      await q(`update source set last_error=$2 where id=$1`, [sourceId, 'setup required: ' + e.message.slice(0, 300)]);
      return { skipped: e.message } as T;
    }
    await q(`update ingest_run set finished_at=now(), status='failed', error=$2 where id=$1`, [run, (e as Error).message.slice(0, 500)]);
    await q(`update source set last_error=$2, consecutive_failures=consecutive_failures+1 where id=$1`, [sourceId, (e as Error).message.slice(0, 500)]);
    throw e;
  }
}
const today = () => new Date().toLocaleDateString('en-CA');          // local calendar date (YYYY-MM-DD)

export const HANDLERS: Record<string, Handler> = {
  'yahoo.poll': (p) => track('orange_slices', p?.trigger ?? 'schedule', async () => { const r = await pollYahoo({ sinceDate: p?.since ? new Date(p.since) : undefined }); return { fetched: r.fetched, ingested: r.ingested, rejected: r.rejected.length, errors: r.errors.length }; }),
  'g2x.pull': (p) => track('g2x_cli', p?.trigger ?? 'schedule', async () => { const st = await g2xStatus(); if (!st.signedIn) throw new SetupRequired(st.detail); return pullG2X({ days: p?.days ?? 3 }); }),
  'gao.pull': (p) => track('gao_reports', p?.trigger ?? 'schedule', () => pullGaoProtests({ days: p?.days ?? 14 })),
  'verify.awards': async () => { const r = await verifyRecentAwards(25); return { checked: r.length, confirmed: r.filter((x) => x.status === 'confirmed').length }; },
  'enrich.public': () => enrichFromPublicSources(),
  'watchlist.sweep': () => watchlistSweep(),
  'briefing.daily': async (p) => { const date = p?.date ?? today(); const c = await buildDaily(date); const id = await createBriefing(c, 'ready_for_review'); return { briefingId: id, date }; },
  'briefing.weekly': async (p) => { const date = p?.date ?? today(); const c = await buildWeekly(date); const id = await createBriefing(c, 'ready_for_review'); return { briefingId: id, date }; },
  'pipeline.run': (p) => track('govwin_wsapi', p?.trigger ?? 'schedule', async () => {
    if (p?.regenerate) { const g = await regenerateReport(); return { runId: g.runId, status: g.status, file: g.file, regenerated: true }; }
    const r = await runPipeline({ trigger: p?.trigger ?? 'schedule', dryRun: !!p?.dryRun, only: p?.only, enrichCap: p?.enrichCap });
    if (!p?.dryRun && r.runId) await notifyRun(r.runId).catch((e) => logger.warn('pipeline notify failed', { err: (e as Error).message }));
    return { runId: r.runId, status: r.status, file: r.file, counts: r.counts };
  }),
  'backup.run': () => runBackup(),
  'maintenance': async () => {
    const a = await q(`delete from api_cache where expires_at < now() - interval '1 day'`);
    const b = await q(`delete from app_session where expires_at < now()`);
    const c = await q(`delete from job where status in ('done','dead') and finished_at < now() - interval '30 days'`);
    await q('analyze');
    logger.info('maintenance', { cache: a.rowCount, sessions: b.rowCount, jobs: c.rowCount });
    return { cache: a.rowCount, sessions: b.rowCount, jobs: c.rowCount };
  },
};

/** Default schedules (local time). Newsletters arrive ~8–10 AM ET, so processing starts at 10:30 and retries hourly. */
export const DEFAULT_SCHEDULES: { name: string; job_kind: string; cron: string; payload?: object }[] = [
  { name: 'yahoo-poll', job_kind: 'yahoo.poll', cron: '*/30 6-20 * * *' },
  { name: 'g2x-pull', job_kind: 'g2x.pull', cron: '15 7,11,15 * * 1-5' },
  { name: 'gao-protests', job_kind: 'gao.pull', cron: '30 6 * * 1-5' },
  { name: 'verify-awards', job_kind: 'verify.awards', cron: '45 10,14 * * 1-5' },
  { name: 'enrich-public', job_kind: 'enrich.public', cron: '0 12 * * 1-5' },
  { name: 'watchlist', job_kind: 'watchlist.sweep', cron: '50 10,14 * * 1-5' },
  { name: 'daily-briefing', job_kind: 'briefing.daily', cron: '30 10 * * 1-5' },
  { name: 'weekly-briefing', job_kind: 'briefing.weekly', cron: '0 7 * * 1' },
  { name: 'pipeline-daily', job_kind: 'pipeline.run', cron: '0 6 * * *', payload: { tz: 'America/New_York', trigger: 'schedule' } },
  { name: 'backup', job_kind: 'backup.run', cron: '15 2 * * *' },
  { name: 'maintenance', job_kind: 'maintenance', cron: '30 3 * * *' },
];
