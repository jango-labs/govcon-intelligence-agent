// Postgres-backed job queue: unique active jobs (no duplicate runs), retries with backoff, crash recovery.
import { q } from '../db/pool.ts';
import { logger } from '../util/log.ts';

export interface Job { id: number; kind: string; payload: any; attempts: number; max_attempts: number }

export async function enqueue(kind: string, payload: object = {}, o: { uniqueKey?: string; runAfter?: Date; maxAttempts?: number } = {}): Promise<number | null> {
  const key = o.uniqueKey ?? `${kind}:${JSON.stringify(payload)}`;
  const r = await q(`insert into job(kind, payload, unique_key, run_after, max_attempts) values ($1,$2,$3,coalesce($4, now()),$5) on conflict (unique_key) where status in ('queued','running') do nothing returning id`,
    [kind, JSON.stringify(payload), key, o.runAfter ?? null, o.maxAttempts ?? 4]);
  return r.rowCount ? Number(r.rows[0].id) : null;
}

export async function claim(worker: string, excludeKinds: string[] = []): Promise<Job | null> {
  const r = await q(`update job set status='running', locked_by=$1, locked_at=now(), attempts=attempts+1 where id = (select id from job where status='queued' and run_after <= now() and not (kind = any($2::text[])) order by run_after, id for update skip locked limit 1) returning id, kind, payload, attempts, max_attempts`, [worker, excludeKinds]);
  return (r.rows[0] as Job) ?? null;
}

export async function complete(id: number, result: unknown) { await q(`update job set status='done', finished_at=now(), result=$2, error=null where id=$1`, [id, JSON.stringify(result ?? null)]); }
export async function fail(job: Job, err: Error) {
  const dead = job.attempts >= job.max_attempts;
  const backoffSec = Math.min(3600, 30 * 2 ** (job.attempts - 1));
  await q(`update job set status=$2, error=$3, finished_at=case when $2='dead' then now() else null end, run_after=now() + ($4 || ' seconds')::interval, locked_by=null where id=$1`, [job.id, dead ? 'dead' : 'queued', err.message.slice(0, 500), String(backoffSec)]);
  logger.warn('job failed', { id: job.id, kind: job.kind, attempts: job.attempts, dead, err: err.message });
}
/** Re-queue jobs left 'running' by a crashed worker. */
export async function recoverStale(maxMinutes = 20): Promise<number> {
  const r = await q(`update job set status='queued', locked_by=null where status='running' and locked_at < now() - ($1 || ' minutes')::interval`, [String(maxMinutes)]);
  return r.rowCount ?? 0;
}

/** Long jobs call this periodically so recoverStale never mistakes a healthy long run for a crashed one. */
export async function heartbeat(id: number) { await q(`update job set locked_at=now() where id=$1 and status='running'`, [id]); }
