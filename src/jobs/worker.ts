// Background worker + scheduler (separate launchd service; independent of any Claude Code session).
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { q, closePool } from '../db/pool.ts';
import { migrate } from '../db/migrate.ts';
import { logger } from '../util/log.ts';
import { claim, complete, fail, enqueue, recoverStale, heartbeat } from './queue.ts';
import { HANDLERS, DEFAULT_SCHEDULES } from './handlers.ts';
import { isDue, isDueTz } from './cron.ts';

const WORKER = `${hostname()}:${process.pid}`;

export async function seedSchedules() {
  for (const s of DEFAULT_SCHEDULES) await q(`insert into schedule(name, job_kind, cron, payload) values ($1,$2,$3,$4) on conflict (name) do nothing`, [s.name, s.job_kind, s.cron, JSON.stringify(s.payload ?? {})]);
}

/** Enqueue jobs for schedules that have come due. Unique keys include the minute so a restart cannot double-fire. */
export async function schedulerTick(now = new Date()): Promise<string[]> {
  const fired: string[] = [];
  const rows = (await q(`select name, job_kind, cron, payload, last_run_at from schedule where enabled`)).rows;
  for (const s of rows) {
    let due = false;
    try { const tz = s.payload?.tz as string | undefined; due = tz ? isDueTz(s.cron, s.last_run_at ? new Date(s.last_run_at) : null, now, tz) : isDue(s.cron, s.last_run_at ? new Date(s.last_run_at) : null, now); } catch (e) { logger.error('bad schedule', { name: s.name, err: (e as Error).message }); continue; }
    if (!due) continue;
    const stamp = now.toISOString().slice(0, 16);
    const id = await enqueue(s.job_kind, s.payload ?? {}, { uniqueKey: `sched:${s.name}:${stamp}` });
    await q(`update schedule set last_run_at=$2 where name=$1`, [s.name, now]);
    if (id) fired.push(s.name);
  }
  return fired;
}

const LONG_KINDS = ['pipeline.run'];       // multi-minute jobs run beside the loop so briefings, mail polling and the scheduler are never held up
let longRunning = 0;

async function execute(job: Awaited<ReturnType<typeof claim>> & object): Promise<void> {
  const h = HANDLERS[job.kind]; const t0 = Date.now();
  try {
    if (!h) throw new Error(`no handler for ${job.kind}`);
    const result = await h(job.payload);
    await complete(job.id, result);
    logger.info('job done', { id: job.id, kind: job.kind, ms: Date.now() - t0 });
  } catch (e) { await fail(job, e as Error); }
}

export async function runOne(): Promise<boolean> {
  const job = await claim(WORKER, longRunning ? LONG_KINDS : []);
  if (!job) return false;
  if (LONG_KINDS.includes(job.kind)) {
    longRunning++;
    const beat = setInterval(() => { heartbeat(job.id).catch(() => {}); }, 60_000);
    void execute(job).finally(() => { clearInterval(beat); longRunning--; });
    return true;
  }
  await execute(job);
  return true;
}

export async function main() {
  await migrate(() => {});
  await seedSchedules();
  logger.info('worker started', { worker: WORKER });
  let stop = false;
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => { stop = true; });
  let lastTick = 0, lastRecover = 0;
  while (!stop) {
    try {
      const now = Date.now();
      if (now - lastTick >= 30_000) { lastTick = now; const f = await schedulerTick(); if (f.length) logger.info('scheduled', { jobs: f }); }
      if (now - lastRecover >= 300_000) { lastRecover = now; const n = await recoverStale(); if (n) logger.warn('recovered stale jobs', { n }); }
      const did = await runOne();
      if (!did) await new Promise((r) => setTimeout(r, 2000));
    } catch (e) { logger.error('worker loop error', { err: (e as Error).message }); await new Promise((r) => setTimeout(r, 5000)); }
  }
  await closePool();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
