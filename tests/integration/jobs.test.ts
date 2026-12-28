import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { resetDb, closePool } from '../helpers.ts';
import { q } from '../../src/db/pool.ts';
import { enqueue, claim, complete, fail, recoverStale } from '../../src/jobs/queue.ts';
import { matches, isDue, parseEvery } from '../../src/jobs/cron.ts';
import { schedulerTick, seedSchedules, runOne } from '../../src/jobs/worker.ts';
import { HANDLERS } from '../../src/jobs/handlers.ts';

beforeEach(resetDb); afterAll(closePool);

describe('cron', () => {
  it('matches lists, ranges, steps and weekdays in local time', () => {
    const d = new Date(2026, 9, 14, 10, 30);                          // Wed Oct 14 2026 10:30 local
    expect(matches('30 10 * * 1-5', d)).toBe(true); expect(matches('30 10 * * 0,6', d)).toBe(false); expect(matches('*/15 6-20 * * *', d)).toBe(true); expect(matches('0 7 * * 1', d)).toBe(false);
    expect(() => matches('bad', d)).toThrow();
  });
  it('detects due schedules after a missed window and supports @every', () => {
    const now = new Date(2026, 9, 14, 10, 45);
    expect(isDue('30 10 * * *', new Date(2026, 9, 14, 9, 0), now)).toBe(true);        // missed 10:30 while asleep
    expect(isDue('30 10 * * *', new Date(2026, 9, 14, 10, 31), now)).toBe(false);
    expect(parseEvery('@every 30m')).toBe(1800000); expect(isDue('@every 30m', new Date(now.getTime() - 40 * 60e3), now)).toBe(true);
  });
});

describe('queue', () => {
  it('prevents duplicate active jobs and allows re-queue after completion', async () => {
    const a = await enqueue('maintenance', {}, { uniqueKey: 'k1' }); const b = await enqueue('maintenance', {}, { uniqueKey: 'k1' });
    expect(a).toBeTruthy(); expect(b).toBeNull();
    const j = await claim('t'); await complete(j!.id, { ok: 1 });
    expect(await enqueue('maintenance', {}, { uniqueKey: 'k1' })).toBeTruthy();
  });
  it('retries with backoff, then marks dead; recovers stale running jobs', async () => {
    await enqueue('x', {}, { uniqueKey: 'r', maxAttempts: 2 });
    let j = (await claim('t'))!; await fail(j, new Error('boom1')); expect((await q('select status from job where id=$1', [j.id])).rows[0].status).toBe('queued');
    await q('update job set run_after=now() where id=$1', [j.id]); j = (await claim('t'))!; await fail(j, new Error('boom2'));
    expect((await q('select status, error from job where id=$1', [j.id])).rows[0]).toMatchObject({ status: 'dead', error: 'boom2' });
    await enqueue('y', {}, { uniqueKey: 'stale' }); const s = (await claim('t'))!; await q(`update job set locked_at=now() - interval '1 hour' where id=$1`, [s.id]);
    expect(await recoverStale(20)).toBe(1); expect((await q('select status from job where id=$1', [s.id])).rows[0].status).toBe('queued');
  });
});

describe('scheduler and worker', () => {
  it('fires due schedules exactly once per minute and runs handlers without any CLI session', async () => {
    await seedSchedules(); await q(`update schedule set enabled=false`); await q(`update schedule set enabled=true, cron='* * * * *', job_kind='maintenance' where name='maintenance'`);
    const t = new Date(2026, 9, 14, 12, 0, 5);
    expect(await schedulerTick(t)).toEqual(['maintenance']); expect(await schedulerTick(new Date(t.getTime() + 20000))).toEqual([]);   // same minute: no duplicate
    expect(await runOne()).toBe(true); expect((await q(`select status from job where kind='maintenance'`)).rows[0].status).toBe('done');
    expect(await schedulerTick(new Date(t.getTime() + 61000))).toEqual(['maintenance']);
  });
  it('shows unconfigured connectors as "needs setup" instead of failing or retrying forever', async () => {
    await enqueue('yahoo.poll', {}, { uniqueKey: 'y' }); await runOne();
    const s = (await q(`select last_error, consecutive_failures from source where id='orange_slices'`)).rows[0];
    expect(s.last_error).toMatch(/^setup required/); expect(s.consecutive_failures).toBe(0);
    expect((await q(`select status from job where kind='yahoo.poll'`)).rows[0].status).toBe('done');
  });
  it('records real connector failures visibly on the source and keeps the job retryable', async () => {
    await enqueue('gao.pull', {}, { uniqueKey: 'g' });
    const orig = globalThis.fetch; globalThis.fetch = (async () => { throw new Error('network down'); }) as any;
    try { await runOne(); } finally { globalThis.fetch = orig; }
    const s = (await q(`select last_error, consecutive_failures from source where id='gao_reports'`)).rows[0];
    expect(s.consecutive_failures).toBe(1); expect(s.last_error).toMatch(/network down/);
    expect((await q(`select status from job where kind='gao.pull'`)).rows[0].status).toBe('queued'); void HANDLERS;
  });
});
