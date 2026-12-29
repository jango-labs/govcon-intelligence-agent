import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const store = new Map<string, string>();
const pgPw = () => process.env.FIH_PG_PASSWORD || execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'fih.postgres', '-a', 'fih', '-w']).toString().trim();
vi.mock('../../src/secrets/keychain.ts', () => ({
  getSecret: async (n: string) => (n === 'postgres' ? pgPw() : store.get(n) ?? null), setSecret: async (n: string, v: string) => { store.set(n, v); }, deleteSecret: async (n: string) => { store.delete(n); }, hasSecret: async (n: string) => store.has(n),
}));
import { resetDb, closePool } from '../helpers.ts';
import { buildApp } from '../../src/server/app.ts';
import { createUser } from '../../src/server/auth.ts';
import { q } from '../../src/db/pool.ts';
import { startFakeGovWin, type FakeGw } from '../fixtures/fake-govwin.ts';
import { runPipeline } from '../../src/pipeline/run.ts';
import { setS } from '../../src/pipeline/settings.ts';
import { seedSchedules, schedulerTick, runOne } from '../../src/jobs/worker.ts';
import { HANDLERS } from '../../src/jobs/handlers.ts';
import { enqueue } from '../../src/jobs/queue.ts';
import { isDueTz, nextRuns, wallClock } from '../../src/jobs/cron.ts';
import { notifyRun } from '../../src/pipeline/notify.ts';
import { forecastAccuracy } from '../../src/pipeline/accuracy.ts';
import { ask } from '../../src/research/engine.ts';

let app: Awaited<ReturnType<typeof buildApp>>; let cookie = ''; let fake: FakeGw;
const H = { 'x-fih': '1', 'content-type': 'application/json' };
const call = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => app.inject({ method: method as any, url, payload: payload === undefined ? undefined : JSON.stringify(payload), headers: { ...H, ...(cookie ? { cookie } : {}), ...headers } });

beforeAll(async () => {
  await resetDb(); await createUser('tester', 'Test-Horse-Pass-9'); fake = await startFakeGovWin(40);
  process.env.FIH_GOVWIN_BASE = fake.url; process.env.FIH_GOVWIN_MIN_MS = '0'; process.env.FIH_GOVWIN_BACKOFF_MS = '2';
  store.set('govwin_client_id', 'c'); store.set('govwin_client_secret', 's'); store.set('govwin_username', 'u'); store.set('govwin_password', 'pw');
  await setS('pipeline.report_dir', mkdtempSync(join(tmpdir(), 'fih-rep2-'))); await setS('pipeline.export_rights', 'confirmed_internal'); await setS('pipeline.govwin.tested_ok_at', new Date().toISOString());
  app = await buildApp();
  const l = await call('POST', '/api/login', { username: 'tester', password: 'Test-Horse-Pass-9' }); cookie = String(l.headers['set-cookie']).split(';')[0];
  await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
});
afterAll(async () => { await app.close(); await fake.close(); await closePool(); });

describe('pipeline API', () => {
  it('requires authentication and the CSRF header', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/pipeline/status' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/pipeline/run', headers: { cookie }, payload: '{}' })).statusCode).toBe(403);
  });
  it('an in-progress run (jsonb columns still {}) never breaks the status or audit views', async () => {
    const id = (await q(`insert into pipeline_run(trigger, status) values ('schedule','running') returning id`)).rows[0].id;
    try {
      const s = (await call('GET', '/api/pipeline/status')).json(); expect(s.running.id).toBe(id); expect(Array.isArray(s.latest.coverage)).toBe(true); expect(s.latest.status).not.toBe('running');
      expect((await call('GET', '/api/pipeline/audit')).json().run.status).not.toBe('running');
      expect(Array.isArray((await call('GET', '/api/pipeline/runs')).json().runs.find((r: any) => r.id === id).coverage)).toBe(false);   // the raw row is {}; the UI guards it
    } finally { await q(`delete from pipeline_run where id=$1`, [id]); }
  });
  it('reports status, runs, and a downloadable Excel report behind auth', async () => {
    const s = (await call('GET', '/api/pipeline/status')).json(); expect(s.latest.status).toMatch(/partial|complete/); expect(s.govwin.configured).toBe(true); expect(s.counts.active).toBeGreaterThan(5); expect(s.keywords).toBe(30);
    const runs = (await call('GET', '/api/pipeline/runs')).json().runs; expect(runs.length).toBeGreaterThan(0);
    const rep = await call('GET', `/api/pipeline/runs/${runs[0].id}/report`);
    expect(rep.statusCode).toBe(200); expect(String(rep.headers['content-type'])).toContain('spreadsheetml'); expect(String(rep.headers['content-disposition'])).toMatch(/GovCon_Pipeline_\d{4}-\d{2}-\d{2}\.xlsx/); expect(rep.rawPayload.subarray(0, 2).toString()).toBe('PK');
    expect((await app.inject({ method: 'GET', url: `/api/pipeline/runs/${runs[0].id}/report` })).statusCode).toBe(401);
    const lat = await call('GET', '/api/pipeline/reports/latest'); expect(lat.statusCode).toBe(200); expect(lat.rawPayload.subarray(0, 2).toString()).toBe('PK');
  });
  it('filters opportunities and returns provenance for one', async () => {
    const all = (await call('GET', '/api/pipeline/opportunities?limit=500')).json(); expect(all.total).toBeGreaterThan(5);
    const dhs = (await call('GET', '/api/pipeline/opportunities?dept=DHS')).json(); expect(dhs.rows.every((r: any) => r.department === 'DHS')).toBe(true);
    const kw = (await call('GET', '/api/pipeline/opportunities?keyword=DevSecOps')).json(); expect(kw.rows.length).toBeGreaterThan(0);
    const srch = (await call('GET', "/api/pipeline/opportunities?q=" + encodeURIComponent("Agentic"))).json(); expect(srch.rows.length).toBeGreaterThan(0);
    const one = (await call('GET', `/api/pipeline/opportunities/${all.rows[0].id}`)).json(); expect(one.sources[0].source).toBe('govwin'); expect(one.opp.priority_detail.components).toHaveLength(6); expect(one.opp.priority_detail.eligibility).toBeUndefined(); expect(['High', 'Medium', 'Low', 'Watch']).toContain(one.opp.priority);
    expect((await call('GET', '/api/pipeline/opportunities?q=' + encodeURIComponent("'; drop table pipeline_opp;--"))).statusCode).toBe(200);
    expect((await q(`select count(*) n from pipeline_opp`)).rows[0].n).toBeGreaterThan(5);
    const rc = (await call('GET', '/api/pipeline/recompetes?minValue=1000000')).json(); expect(rc.rows.every((r: any) => ['confirmed_recompete', 'likely_recompete', 'possible_followon', 'expiring_no_followon'].includes(r.classification))).toBe(true);
  });
  it('manages keywords without losing DOCX terms and validates settings', async () => {
    expect((await call('POST', '/api/pipeline/keywords', { term: 'Zero Trust Architecture', synonyms: ['ZTA'], weight: 1.5 })).statusCode).toBe(200);
    const ks = (await call('GET', '/api/pipeline/keywords')).json().keywords; const zt = ks.find((k: any) => k.term === 'Zero Trust Architecture'); expect(zt.synonyms).toEqual(['ZTA']);
    const d = ks.find((k: any) => k.term === 'AWS'); await call('DELETE', `/api/pipeline/keywords/${d.id}`);
    expect((await call('GET', '/api/pipeline/keywords')).json().keywords.find((k: any) => k.term === 'AWS').enabled).toBe(false);
    expect((await call('PUT', '/api/pipeline/settings/pipeline.window_months', { value: 99 })).statusCode).toBe(400);
    expect((await call('PUT', '/api/pipeline/settings/pipeline.window_months', { value: 18 })).statusCode).toBe(200);
    expect((await call('PUT', '/api/pipeline/settings/pipeline.govwin.budget_per_hour', { value: 99999 })).statusCode).toBe(400);
    expect((await call('PUT', '/api/pipeline/settings/pipeline.report_dir', { value: '/etc' })).statusCode).toBe(400);      // not writable via API
    await call('PUT', '/api/pipeline/settings/pipeline.window_months', { value: 24 });
  });
  it('queues Run Now / dry-run once and refuses a second concurrent request', async () => {
    const a = (await call('POST', '/api/pipeline/run', { dryRun: true })).json(); expect(a.ok).toBe(true);
    const b = (await call('POST', '/api/pipeline/run', { dryRun: true })).json(); expect(b.jobId == null || b.note).toBeTruthy();
    expect((await q(`select count(*) n from job where kind='pipeline.run'`)).rows[0].n).toBe(1);
  });
  it('GovWin secrets are write-only and never echoed', async () => {
    const s = (await call('GET', '/api/pipeline/settings')).json(); expect(s.secrets.govwin_password).toBe(true); expect(JSON.stringify(s)).not.toContain('pw"');
    expect((await call('POST', '/api/pipeline/govwin/test')).json().ok).toBe(true);
  });
  it('forecast accuracy refuses to draw conclusions from a tiny sample', async () => {
    const a = await forecastAccuracy(); expect(a.solicitation.sample).toBeLessThan(10); expect(a.note).toMatch(/no accuracy conclusion/);
    expect((await call('GET', '/api/pipeline/forecast-accuracy')).statusCode).toBe(200);
  });
});

describe('scheduler (6:00 AM America/New_York, survives restarts, no duplicates)', () => {
  it('seeds exactly one daily schedule and evaluates it in Eastern time', async () => {
    await q(`delete from schedule`); await seedSchedules(); await seedSchedules();
    const s = (await q(`select cron, payload, enabled from schedule where name='pipeline-daily'`)).rows; expect(s).toHaveLength(1); expect(s[0].cron).toBe('0 6 * * *'); expect(s[0].payload.tz).toBe('America/New_York');
    // 10:00 UTC on 2026-10-22 is 06:00 EDT; 10:00 UTC in winter (EST) is 05:00 and must NOT fire
    expect(isDueTz('0 6 * * *', new Date('2026-10-21T10:00:30Z'), new Date('2026-10-22T10:00:30Z'), 'America/New_York')).toBe(true);
    expect(isDueTz('0 6 * * *', new Date('2027-01-15T09:59:30Z'), new Date('2027-01-15T10:00:50Z'), 'America/New_York')).toBe(false);
    expect(isDueTz('0 6 * * *', new Date('2027-01-15T10:59:30Z'), new Date('2027-01-15T11:00:50Z'), 'America/New_York')).toBe(true);
  });
  it('fires exactly once on every day of the year, including the DST change days', () => {
    const fires = (day: string) => { let n = 0; for (let t = Date.parse(day + 'T00:00:00Z') - 24 * 3600e3; t < Date.parse(day + 'T00:00:00Z') + 48 * 3600e3; t += 60e3) { const w = wallClock(new Date(t), 'America/New_York'); if (w.getHours() === 6 && w.getMinutes() === 0 && `${w.getFullYear()}-${String(w.getMonth() + 1).padStart(2, '0')}-${String(w.getDate()).padStart(2, '0')}` === day) n++; } return n; };
    for (const d of ['2026-11-01', '2027-03-14', '2026-11-02', '2027-03-13', '2026-07-04']) expect(fires(d), d).toBe(1);
    // wall-clock firing instants: 06:00 EST = 11:00Z in winter, 06:00 EDT = 10:00Z in summer
    const w = nextRuns('0 6 * * *', 'America/New_York', new Date('2026-10-31T12:00:00Z'), 3).map((d) => d.toISOString());
    expect(w).toEqual(['2026-11-01T11:00:00.000Z', '2026-11-02T11:00:00.000Z', '2026-11-03T11:00:00.000Z']);       // fall-back is at 02:00 on Nov 1, so 06:00 that day is already EST (11:00Z)
    expect(nextRuns('0 6 * * *', 'America/New_York', new Date('2027-03-12T12:00:00Z'), 3).map((d) => d.toISOString())).toEqual(['2027-03-13T11:00:00.000Z', '2027-03-14T10:00:00.000Z', '2027-03-15T10:00:00.000Z']);   // spring-forward: 06:00 EDT = 10:00Z from the 14th
  });
  it('fires once per day even if the worker restarts, and catches up after downtime', async () => {
    await q(`delete from job`); await q(`update schedule set last_run_at=$1 where name='pipeline-daily'`, ['2026-10-21T10:00:30Z']);
    const t = new Date('2026-10-22T10:00:40Z'); const a = await schedulerTick(t); const b = await schedulerTick(new Date(t.getTime() + 20_000));
    expect(a).toContain('pipeline-daily'); expect(b).not.toContain('pipeline-daily');
    expect((await q(`select count(*) n from job where kind='pipeline.run'`)).rows[0].n).toBe(1);
    await q(`update schedule set last_run_at=$1 where name='pipeline-daily'`, ['2026-10-20T10:00:30Z']);        // worker was down; next tick still fires (once)
    expect(await schedulerTick(new Date('2026-10-22T14:00:00Z'))).toContain('pipeline-daily');
  });
});

describe('long pipeline jobs do not block other scheduled work', () => {
  it('a running pipeline job lets unrelated jobs run, and only one pipeline job runs at a time', async () => {
    await q(`delete from job`); const orig = HANDLERS['pipeline.run']; let release!: () => void; const gate = new Promise<void>((r) => (release = r));
    HANDLERS['pipeline.run'] = async () => { await gate; return { slow: true }; };
    try {
      await enqueue('pipeline.run', {}, { uniqueKey: 'p1' }); await enqueue('pipeline.run', {}, { uniqueKey: 'p2' }); await enqueue('maintenance', {}, { uniqueKey: 'm1' });
      expect(await runOne()).toBe(true);                                                     // claims p1 and returns immediately (runs in the background)
      expect((await q(`select status from job where unique_key='p1'`)).rows[0].status).toBe('running');
      expect(await runOne()).toBe(true);                                                     // skips p2 (one long job at a time) and runs maintenance
      expect((await q(`select status from job where unique_key='m1'`)).rows[0].status).toBe('done');
      expect((await q(`select status from job where unique_key='p2'`)).rows[0].status).toBe('queued');
      expect(await runOne()).toBe(false);
      release(); await new Promise((r) => setTimeout(r, 200));
      expect((await q(`select status from job where unique_key='p1'`)).rows[0].status).toBe('done');
    } finally { HANDLERS['pipeline.run'] = orig; await q(`delete from job`); }
  });
});

describe('publishing after a run (OneDrive folder copy, Teams summary)', () => {
  it('is off by default, blocked until the licence is confirmed, restricted to synced folders, and posts counts only', async () => {
    const run = (await q(`select id from pipeline_run where dry_run=false and report_file is not null order by id desc limit 1`)).rows[0].id; const { publishReport } = await import('../../src/pipeline/notify.ts');
    expect(await publishReport(run)).toEqual({ onedrive: 'off', teams: 'off' });
    const cs = join(homedir(), 'Library', 'CloudStorage', 'fih-test-' + process.pid); const sent: any[] = []; const realFetch = globalThis.fetch;
    try {
      expect((await call('PUT', '/api/pipeline/settings/pipeline.publish.onedrive_dir', { value: '/tmp/elsewhere' })).statusCode).toBe(400);            // outside ~/Library/CloudStorage
      expect((await call('PUT', '/api/pipeline/settings/pipeline.publish.onedrive_dir', { value: cs })).statusCode).toBe(200); expect((await call('PUT', '/api/pipeline/settings/pipeline.publish.teams', { value: true })).statusCode).toBe(200);
      await setS('pipeline.export_rights', 'unconfirmed'); expect((await publishReport(run)).onedrive).toMatch(/blocked/); expect(existsSync(cs)).toBe(false);
      await setS('pipeline.export_rights', 'confirmed_internal'); store.set('teams_webhook', 'https://example.invalid/hook');
      globalThis.fetch = (async (u: any, o: any) => { if (new URL(String(u)).hostname === 'example.invalid') { sent.push(JSON.parse(o.body)); return new Response('1', { status: 200 }); } return realFetch(u, o); }) as any;
      const out = await publishReport(run); expect(out.onedrive).toMatch(/copied to/); expect(out.teams).toBe('posted'); expect(readdirSync(cs).some((f) => /^GovCon_Pipeline_.*\.xlsx$/.test(f))).toBe(true);
      expect(sent[0].text).toMatch(/GovCon pipeline/); expect(sent[0].text).toMatch(/Internal use only/); expect(sent[0].text).not.toMatch(/Agentic|Cloud Migration/);          // counts and coverage only, no opportunity details
      store.delete('teams_webhook'); expect((await publishReport(run)).teams).toMatch(/no Teams webhook/);
    } finally { globalThis.fetch = realFetch; rmSync(cs, { recursive: true, force: true }); await setS('pipeline.publish.onedrive_dir', ''); await setS('pipeline.publish.teams', false); }
  });
});

describe('notifications', () => {
  it('notifies once per run and blocks email until export rights are confirmed', async () => {
    const run = (await q(`select id from pipeline_run where dry_run=false order by id desc limit 1`)).rows[0].id;
    await setS('pipeline.export_rights', 'unconfirmed'); await setS('pipeline.email.enabled', true); await setS('pipeline.email.recipients', ['me@example.com']);
    const a = await notifyRun(run); expect(a.notified).toBe(true); expect(a.email).toMatch(/rights not confirmed/);
    const b = await notifyRun(run); expect(b.notified).toBe(false);
    expect((await q(`select count(*) n from audit_log where action='report_ready'`)).rows[0].n).toBe(1);
  });
});

describe('Ask Intelligence → pipeline questions', () => {
  it('answers the specified question types from the stored pipeline, with honest caveats', async () => {
    const a = await ask('Which DHS or DoD/DoW opportunities match my keywords in the next 24 months?'); expect(a.answer.intent).toBe('pipeline'); expect(a.answer.direct).toMatch(/opportunit/); expect(a.answer.table!.rows.length).toBeGreaterThan(1);
    expect(a.answer.caveats.join(' ')).toMatch(/PARTIAL|partial/);                                    // G2X was unavailable in this test run
    const w = await ask('Show opportunities released in months 18-24'); expect(w.answer.intent).toBe('pipeline'); expect(w.answer.direct).toMatch(/months 18–24/);
    const k = await ask('Which Army opportunities involve data fusion or agentic AI?'); expect(k.answer.intent).toBe('pipeline'); expect(k.answer.direct).toMatch(/Army|No pipeline/);
    const g = await ask('Which opportunities are forecasted in GovWin but not yet visible in SAM.gov?'); expect(g.answer.direct).toMatch(/GovWin, not \(yet\) visible in SAM/);
    const c = await ask("What changed in yesterday's GovWin forecasts?"); expect(c.answer.intent).toBe('pipeline'); expect(c.answer.direct).toMatch(/change|No new/);
    const f = await ask('Which GovWin forecasts later became awards, and how accurate were the forecasts?'); expect(f.answer.direct).toMatch(/no accuracy conclusion|slip/i);
    const al = await ask('Which opportunities align with approved Example Co past performances and available vehicles?'); expect(al.answer.intent).toBe('pipeline'); expect(al.answer.caveats.join(' ')).toMatch(/Company-specific qualification .* switched off/); expect(al.answer.table?.rows.length ?? 0).toBeGreaterThan(0);   // ranks by the company-agnostic priority instead of returning nothing
    const cc = await ask('What is the value concentration of the pipeline?'); expect(cc.answer.intent).toBe('pipeline'); expect(cc.answer.direct).toMatch(/ten largest hold/);
  });
  it('queues the report on request and does not hijack ordinary award questions', async () => {
    await q(`delete from job where kind='pipeline.run'`);
    const r = await ask("Generate today's complete Excel report"); expect(r.answer.direct).toMatch(/queued/); expect((await q(`select count(*) n from job where kind='pipeline.run'`)).rows[0].n).toBe(1);
    const o = await ask('Show me upcoming DHS recompetes over $25 million'); expect(o.answer.intent).not.toBe('pipeline');
  });
});
