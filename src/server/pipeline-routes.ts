// Pipeline API (DoD/DoW + DHS opportunity discovery). Same auth/CSRF as the rest of the app; licensed GovWin data is never served publicly.
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { z } from 'zod';
import { createReadStream, existsSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { q } from '../db/pool.ts';
import { enqueue } from '../jobs/queue.ts';
import { isDueTz, nextRuns } from '../jobs/cron.ts';
import { allS, setS, getS, DEFAULTS, type PipelineKey } from '../pipeline/settings.ts';
import { budgetStatus, govwinConfigured, testGovWin } from '../pipeline/govwin.ts';
import { importKeywordDoc, loadKeywords, defaultCategory } from '../pipeline/keywords.ts';
import { KEYWORD_DOC_DEFAULT } from '../pipeline/run.ts';
import { forecastAccuracy } from '../pipeline/accuracy.ts';
import { valueConcentration } from '../pipeline/concentration.ts';
import { dashboardData, etDate } from '../pipeline/report.ts';
import { reportDir } from '../pipeline/report.ts';
import { publishReport } from '../pipeline/notify.ts';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';

type Helpers = { audit: (req: FastifyRequest, action: string, subject?: string, detail?: object) => Promise<unknown>; parse: <T extends z.ZodTypeAny>(s: T, d: unknown, r: FastifyReply) => z.infer<T> | null };
const WRITABLE = new Set<PipelineKey>(['pipeline.window_months', 'pipeline.govwin.budget_per_hour', 'pipeline.govwin.enrich_per_run', 'pipeline.govwin.saved_search_ids', 'pipeline.govwin.max_pages_per_search', 'pipeline.sources.g2x', 'pipeline.g2x.max_pages', 'pipeline.relevance_threshold', 'pipeline.min_value_usd', 'pipeline.thresholds.date_shift_days', 'pipeline.thresholds.value_change_pct',
  'pipeline.export_rights', 'pipeline.email.enabled', 'pipeline.email.recipients', 'pipeline.priority.weights', 'pipeline.priority.thresholds', 'pipeline.watchlist.terms', 'pipeline.scope.exclude', 'pipeline.scope.departments', 'pipeline.relevance.evidence', 'pipeline.derive.rfp_lead_months', 'pipeline.derive.min_expiry', 'pipeline.publish.onedrive_dir', 'pipeline.publish.teams']);
const num = (v: unknown, d: number) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
const OPP_COLS = `id, canon_key, govwin_id, solicitation_number, piid, title, department, agency, subagency, left(description, 600) description, sol_date, sol_date_basis, award_date, award_date_basis, value_usd, counted_value_usd, value_kind, value_type, set_aside, instrument, vehicle, duration, naics, psc, status, classification, incumbent, matched_keywords, keyword_category, relevance, priority, confidence, gaps, sources, primary_url, source_updated, first_discovered, lifecycle, review_state, (priority_detail->>'total')::int score, (fields->>'fiscalYear') fiscal_year, (fields->>'derived_release') derived_release`;

export function registerPipelineRoutes(app: FastifyInstance, { audit, parse }: Helpers) {
  app.get('/api/pipeline/status', async () => {
    const run = (await q(`select id, trigger, dry_run, started_at, finished_at, status, mode, window_from, window_to, coverage, counts, report_file, report_bytes, error from pipeline_run where dry_run=false and status <> 'running' order by started_at desc limit 1`)).rows[0] ?? null;   // latest FINISHED run; an in-progress run is reported separately
    const running = (await q(`select id, started_at, dry_run from pipeline_run where status='running' and started_at > now() - interval '3 hours' order by started_at desc limit 1`)).rows[0] ?? null;
    const queued = (await q(`select id, payload from job where kind='pipeline.run' and status in ('queued','running') order by id desc limit 3`)).rows;
    const sched = (await q(`select name, cron, enabled, last_run_at, payload from schedule where name='pipeline-daily'`)).rows[0] ?? null;
    const counts = (await q(`select count(*) filter (where lifecycle='active' and review_state not in ('review','dismissed')) active, count(*) filter (where review_state='review' and lifecycle='active') review, count(*) filter (where lifecycle='active' and classification in ('confirmed_recompete','likely_recompete','possible_followon','expiring_no_followon')) recompetes, count(*) filter (where lifecycle='active' and priority like 'High%') high from pipeline_opp`)).rows[0];
    const s = await allS();
    return { latest: run, running, queued, schedule: sched && { ...sched, timezone: sched.payload?.tz ?? 'America/New_York', nextRuns: sched.enabled ? nextRuns(sched.cron, sched.payload?.tz ?? 'America/New_York', new Date(), 3).map((d) => d.toISOString()) : [] }, counts,
      govwin: { configured: await govwinConfigured(), testedAt: s['pipeline.govwin.tested_ok_at'], discoveryEnabled: !!s['pipeline.govwin.tested_ok_at'] && s['pipeline.export_rights'] === 'confirmed_internal', budget: await budgetStatus().catch(() => null), exportRights: s['pipeline.export_rights'] }, keywords: Number((await q(`select count(*) n from pipeline_keyword where enabled`)).rows[0].n), windowMonths: s['pipeline.window_months'] };
  });
  app.get('/api/pipeline/runs', async (req) => {
    const lim = Math.min(200, num((req.query as any).limit, 30));
    return { runs: (await q(`select id, trigger, dry_run, started_at, finished_at, status, mode, window_from, window_to, counts, coverage, report_file is not null has_report, report_bytes, error from pipeline_run order by started_at desc limit $1`, [lim])).rows };
  });
  app.get('/api/pipeline/runs/:id', async (req, reply) => {
    const r = (await q(`select * from pipeline_run where id=$1`, [num((req.params as any).id, 0)])).rows[0]; if (!r) return reply.code(404).send({ error: 'not found' });
    const ch = (await q(`select kind, count(*) n from pipeline_change where run_id=$1 group by kind`, [r.id])).rows;
    return { run: { ...r, report_file: r.report_file ? basename(r.report_file) : null }, changes: ch };
  });
  const sendReport = async (req: FastifyRequest, reply: FastifyReply, runId: number) => {
    const r = (await q(`select report_file, dry_run from pipeline_run where id=$1`, [runId])).rows[0];
    if (!r?.report_file || !existsSync(r.report_file)) return reply.code(404).send({ error: 'report not available (dry-run reports are not retained once their run record is rolled back)' });
    const { base } = await reportDir(false);
    if (!String(r.report_file).startsWith(base)) return reply.code(403).send({ error: 'report outside the report directory' });
    await audit(req, 'pipeline_report_download', basename(r.report_file));
    reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('Content-Disposition', `attachment; filename="${basename(r.report_file)}"`).header('Cache-Control', 'no-store');
    return reply.send(createReadStream(r.report_file));
  };
  app.get('/api/pipeline/runs/:id/report', async (req, reply) => sendReport(req, reply, num((req.params as any).id, 0)));
  app.get('/api/pipeline/reports/latest', async (req, reply) => {      // streamed, not redirected, so the download works from any front end
    const r = (await q(`select id from pipeline_run where dry_run=false and report_file is not null order by started_at desc limit 1`)).rows[0];
    if (!r) return reply.code(404).send({ error: 'no report yet' });
    return sendReport(req, reply, r.id);
  });
  app.post('/api/pipeline/report/regenerate', async (req, reply) => {
    if ((await q(`select 1 from pipeline_run where status='running' and started_at > now() - interval '3 hours'`)).rowCount) return reply.code(409).send({ error: 'a pipeline run is in progress' });
    const id = await enqueue('pipeline.run', { regenerate: true, trigger: 'regenerate' }, { uniqueKey: `regen-pipeline:${new Date().toISOString().slice(0, 16)}` }); await audit(req, 'pipeline_regenerate', String(id));
    return { ok: true, jobId: id, note: 'Queued; the workbook is rebuilt from stored data (no source is queried).' };
  });
  app.post('/api/pipeline/publish', async (req, reply) => {
    const r = (await q(`select id from pipeline_run where dry_run=false and report_file is not null order by started_at desc limit 1`)).rows[0]; if (!r) return reply.code(404).send({ error: 'no report yet' });
    const out = await publishReport(r.id); await audit(req, 'pipeline_publish_now', String(r.id), { ...out, onedrive: out.onedrive.replace(homedir(), '~') }); return { ok: true, runId: r.id, ...out };
  });
  app.post('/api/pipeline/run', async (req, reply) => {
    const b = parse(z.object({ dryRun: z.boolean().optional() }), req.body ?? {}, reply); if (!b) return;
    const active = (await q(`select id from pipeline_run where status='running' limit 1`)).rowCount;
    if (active) return reply.code(409).send({ error: 'a pipeline run is already in progress' });
    const id = await enqueue('pipeline.run', { trigger: 'manual', dryRun: !!b.dryRun }, { uniqueKey: `manual-pipeline:${new Date().toISOString().slice(0, 16)}:${b.dryRun ? 'dry' : 'real'}` });
    await audit(req, b.dryRun ? 'pipeline_dry_run' : 'pipeline_run_now', String(id));
    return { ok: true, jobId: id, note: id ? 'Queued; the background worker starts it within seconds.' : 'An identical request was just queued.' };
  });

  app.get('/api/pipeline/opportunities', async (req) => {
    const x = req.query as Record<string, string>; const where: string[] = []; const p: unknown[] = [];
    const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace('?', '$' + p.length)); };
    where.push(x.lifecycle ? `lifecycle = '${/^[a-z_]+$/.test(x.lifecycle) ? x.lifecycle : 'active'}'` : `lifecycle = 'active'`);
    if (x.review === '1') where.push(`review_state='review'`); else if (x.review !== 'all') where.push(`review_state not in ('review','dismissed')`);
    if (x.dept) add(`department = ?`, x.dept === 'DoD' ? 'DoD/DoW' : x.dept === 'Justice' ? 'DOJ' : x.dept === 'Health' ? 'HHS' : x.dept);
    if (x.agency) add(`agency ilike ?`, `%${x.agency}%`);
    if (x.priority) add(`priority ilike ?`, `${x.priority}%`);
    if (x.cls) add(`classification = ?`, x.cls);
    if (x.source) add(`? = any(sources)`, x.source);
    if (x.keyword) add(`? = any(matched_keywords)`, x.keyword);
    if (x.minValue) add(`counted_value_usd >= ?`, num(x.minValue, 0));
    if (x.q) { p.push(`%${x.q}%`); const n = p.length; where.push(`(title ilike $${n} or description ilike $${n} or solicitation_number ilike $${n} or incumbent->>'name' ilike $${n})`); }
    if (x.from) add(`coalesce(sol_date, award_date) >= ?`, x.from); if (x.to) add(`coalesce(sol_date, award_date) <= ?`, x.to);
    if (x.months) { const [a, b] = x.months.split('-').map(Number); add(`coalesce(sol_date, award_date) >= current_date + (?::int * 30)`, a); add(`coalesce(sol_date, award_date) < current_date + (?::int * 30)`, b); }
    const lim = Math.min(500, num(x.limit, 100)), off = Math.max(0, num(x.offset, 0));
    const order = x.sort === 'date' ? `coalesce(sol_date, award_date) asc nulls last` : x.sort === 'value' ? `counted_value_usd desc nulls last` : x.sort === 'new' ? `first_discovered desc` : `(priority_detail->>'total')::int desc nulls last, relevance desc nulls last`;
    const sql = `from pipeline_opp where ${where.join(' and ')}`;
    const total = Number((await q(`select count(*) n ${sql}`, p)).rows[0].n);
    return { total, rows: (await q(`select ${OPP_COLS} ${sql} order by ${order} limit ${lim} offset ${off}`, p)).rows };
  });
  app.get('/api/pipeline/opportunities/:id', async (req, reply) => {
    const id = num((req.params as any).id, 0); const o = (await q(`select * from pipeline_opp where id=$1`, [id])).rows[0]; if (!o) return reply.code(404).send({ error: 'not found' });
    const sources = (await q(`select source, source_id, url, update_date, fetched_at from pipeline_source_record where opp_id=$1 order by source`, [id])).rows;
    const changes = (await q(`select run_id, kind, field, old_value, new_value, evidence, material, detected_at from pipeline_change where opp_id=$1 order by detected_at desc limit 60`, [id])).rows;
    const snaps = (await q(`select taken_at, run_id, fields from pipeline_snapshot where opp_id=$1 order by taken_at`, [id])).rows;
    const links = (await q(`select id, candidate, candidate_url, reason, score, status from pipeline_link_review where opp_id=$1`, [id])).rows;
    return { opp: o, sources, changes, snapshots: snaps, linkReviews: links };
  });
  app.post('/api/pipeline/opportunities/:id/review', async (req, reply) => {
    const b = parse(z.object({ state: z.enum(['none', 'review', 'dismissed']) }), req.body, reply); if (!b) return;
    await q(`update pipeline_opp set review_state=$2, updated_at=now() where id=$1`, [num((req.params as any).id, 0), b.state]); await audit(req, 'pipeline_review_state', String((req.params as any).id), b); return { ok: true };
  });
  app.get('/api/pipeline/changes', async (req) => {
    const x = req.query as Record<string, string>; const runId = x.runId ? num(x.runId, 0) : null; const d = Math.min(90, num(x.days, 1));
    const rows = (await (runId ? q(`select c.*, o.title, o.department, o.agency, o.primary_url from pipeline_change c left join pipeline_opp o on o.id=c.opp_id where c.run_id=$1 order by c.detected_at limit 1000`, [runId])
      : q(`select c.*, o.title, o.department, o.agency, o.primary_url from pipeline_change c left join pipeline_opp o on o.id=c.opp_id where c.detected_at > now() - ($1 || ' days')::interval order by c.detected_at desc limit 1000`, [String(d)]))).rows;
    return { changes: rows };
  });
  app.get('/api/pipeline/recompetes', async (req) => {
    const x = req.query as Record<string, string>; const min = num(x.minValue, 0);
    return { rows: (await q(`select ${OPP_COLS} from pipeline_opp where lifecycle='active' and classification in ('confirmed_recompete','likely_recompete','possible_followon','expiring_no_followon') and review_state <> 'dismissed' and (coalesce(counted_value_usd, (incumbent->>'value')::numeric, 0) >= $1) order by coalesce((incumbent->>'endDate'), '9999') asc limit 500`, [min])).rows };
  });
  app.get('/api/pipeline/audit', async (req, reply) => {
    const id = (req.query as any).runId ? num((req.query as any).runId, 0) : null;
    const r = (await q(id ? `select id, started_at, status, mode, window_from, window_to, counts, coverage, audit from pipeline_run where id=$1` : `select id, started_at, status, mode, window_from, window_to, counts, coverage, audit from pipeline_run where dry_run=false and status <> 'running' order by started_at desc limit 1`, id ? [id] : [])).rows[0];
    return r ? { run: r } : reply.code(404).send({ error: 'no run yet' });
  });
  app.get('/api/pipeline/imports', async () => ({ imports: (await q(`select i.id, i.name, i.filename, i.imported_at, i.row_count, i.enabled, (select count(*) from pipeline_source_record s where s.source='imported_list' and s.source_id in (select piid from pipeline_import_row where import_id=i.id)) in_pipeline from pipeline_import i order by i.id`)).rows }));
  app.put('/api/pipeline/imports/:id', async (req, reply) => {
    const b = parse(z.object({ enabled: z.boolean() }), req.body, reply); if (!b) return;
    await q(`update pipeline_import set enabled=$2 where id=$1`, [num((req.params as any).id, 0), b.enabled]); await audit(req, 'pipeline_import_toggle', String((req.params as any).id), b); return { ok: true, note: b.enabled ? 'Included in every daily pull.' : 'Excluded from the next pull; its records are marked no-longer-matched, not deleted.' };
  });
  app.get('/api/pipeline/dashboard', async () => {       // same KPI tiles and chart series as the Executive Summary sheet of the latest workbook, computed from the live pipeline
    const run = (await q(`select id, started_at, status, coverage, baseline_run_id from pipeline_run where dry_run=false and status <> 'running' order by started_at desc limit 1`)).rows[0] ?? null;
    const inWin = (await q(`select * from pipeline_opp where lifecycle='active' and review_state not in ('review','dismissed')`)).rows;
    const reviewCount = Number((await q(`select count(*) n from pipeline_opp where lifecycle='active' and review_state='review'`)).rows[0].n);
    const ch = run ? (await q(`select kind, material, opp_id from pipeline_change where run_id > $1 and run_id <= $2`, [run.baseline_run_id ?? 0, run.id])).rows : [];
    const coverage = Array.isArray(run?.coverage) ? run.coverage : [];
    const dash = await dashboardData({ query: (t: string, p?: unknown[]) => q(t, p as any) as any }, { inWin, reviewCount, newToday: ch.filter((c: any) => c.kind === 'new').length, matChanged: new Set(ch.filter((c: any) => c.kind === 'changed' && c.material).map((c: any) => c.opp_id)).size, hasBaseline: !!run?.baseline_run_id, coverage, status: run?.status ?? 'none', today: etDate(new Date()) });
    return { asOf: run?.started_at ?? null, runId: run?.id ?? null, status: run?.status ?? 'none', ...dash, note: 'Counts are distinct qualifying opportunities in the reporting window. Vehicle ceilings (GWAC/IDIQ/MAC) are not counted as value. The daily workbook carries the same dashboard on its first sheet.' };
  });
  app.get('/api/pipeline/concentration', async () => valueConcentration({ query: (t, p) => q(t, p) as any }));
  app.get('/api/pipeline/forecast-accuracy', async () => forecastAccuracy());
  app.get('/api/pipeline/link-reviews', async () => ({ rows: (await q(`select l.*, o.title, o.agency, o.primary_url from pipeline_link_review l join pipeline_opp o on o.id=l.opp_id where l.status='open' order by l.score desc limit 300`)).rows }));
  app.post('/api/pipeline/link-reviews/:id', async (req, reply) => {
    const b = parse(z.object({ status: z.enum(['confirmed', 'rejected']) }), req.body, reply); if (!b) return;
    await q(`update pipeline_link_review set status=$2 where id=$1`, [num((req.params as any).id, 0), b.status]); await audit(req, 'pipeline_link_review', String((req.params as any).id), b); return { ok: true };
  });

  // keywords (the DOCX stays the authoritative term list; edits here never delete DOCX terms)
  app.get('/api/pipeline/keywords', async () => ({ keywords: await loadKeywords(false) }));
  const KW = z.object({ term: z.string().min(2).max(80), category: z.string().max(60).optional(), synonyms: z.array(z.string().max(80)).max(30).optional(), exclusions: z.array(z.string().max(80)).max(30).optional(), weight: z.number().min(0).max(5).optional(), enabled: z.boolean().optional() });
  app.post('/api/pipeline/keywords', async (req, reply) => {
    const b = parse(KW, req.body, reply); if (!b) return;
    await q(`insert into pipeline_keyword(term, category, synonyms, exclusions, weight, enabled, origin) values ($1,$2,$3,$4,$5,$6,'user') on conflict (term) do update set category=excluded.category, synonyms=excluded.synonyms, exclusions=excluded.exclusions, weight=excluded.weight, enabled=excluded.enabled, updated_at=now()`,
      [b.term.trim(), b.category ?? defaultCategory(b.term), b.synonyms ?? [], b.exclusions ?? [], b.weight ?? 1, b.enabled ?? true]);
    await audit(req, 'pipeline_keyword_saved', b.term); return { ok: true };
  });
  app.put('/api/pipeline/keywords/:id', async (req, reply) => {
    const b = parse(KW.partial(), req.body, reply); if (!b) return;
    await q(`update pipeline_keyword set term=coalesce($2,term), category=coalesce($3,category), synonyms=coalesce($4,synonyms), exclusions=coalesce($5,exclusions), weight=coalesce($6,weight), enabled=coalesce($7,enabled), updated_at=now() where id=$1`,
      [num((req.params as any).id, 0), b.term ?? null, b.category ?? null, b.synonyms ?? null, b.exclusions ?? null, b.weight ?? null, b.enabled ?? null]);
    await audit(req, 'pipeline_keyword_updated', String((req.params as any).id), b); return { ok: true };
  });
  app.delete('/api/pipeline/keywords/:id', async (req) => { await q(`update pipeline_keyword set enabled=false, updated_at=now() where id=$1`, [num((req.params as any).id, 0)]); await audit(req, 'pipeline_keyword_disabled', String((req.params as any).id)); return { ok: true, note: 'disabled (history preserved)' }; });
  app.post('/api/pipeline/keywords/import', async (req) => { const r = await importKeywordDoc(KEYWORD_DOC_DEFAULT); await audit(req, 'pipeline_keywords_imported', undefined, r); return r; });

  // settings (whitelisted) + schedule
  app.get('/api/pipeline/settings', async () => {
    const s = await allS(); const out: Record<string, unknown> = {}; for (const k of Object.keys(DEFAULTS)) out[k] = s[k];
    const sched = (await q(`select cron, enabled, payload from schedule where name='pipeline-daily'`)).rows[0];
    return { settings: out, schedule: { cron: sched?.cron ?? '0 6 * * *', enabled: sched?.enabled ?? true, timezone: sched?.payload?.tz ?? 'America/New_York' }, secrets: { govwin_client_id: !!(await (await import('../secrets/keychain.ts')).getSecret('govwin_client_id')), govwin_client_secret: !!(await (await import('../secrets/keychain.ts')).getSecret('govwin_client_secret')), govwin_username: !!(await (await import('../secrets/keychain.ts')).getSecret('govwin_username')), govwin_password: !!(await (await import('../secrets/keychain.ts')).getSecret('govwin_password')) } };
  });
  app.put('/api/pipeline/settings/:key', async (req, reply) => {
    const key = String((req.params as any).key) as PipelineKey; if (!WRITABLE.has(key)) return reply.code(400).send({ error: 'unknown or read-only setting' });
    const v = (req.body as { value: unknown })?.value;
    const schema: Partial<Record<PipelineKey, z.ZodTypeAny>> = { 'pipeline.window_months': z.number().int().min(1).max(60), 'pipeline.govwin.budget_per_hour': z.number().int().min(10).max(3800), 'pipeline.govwin.enrich_per_run': z.number().int().min(0).max(1000), 'pipeline.export_rights': z.enum(['unconfirmed', 'confirmed_internal']), 'pipeline.min_value_usd': z.number().min(0).nullable(), 'pipeline.relevance_threshold': z.number().min(0).max(100), 'pipeline.priority.weights': z.object({ relevance: z.number().min(0).max(100), value: z.number().min(0).max(100), timeline: z.number().min(0).max(100), recompete: z.number().min(0).max(100), maturity: z.number().min(0).max(100), agency: z.number().min(0).max(100) }).refine((w) => Object.values(w).reduce((a, b) => a + b, 0) > 0, 'weights must not all be zero'), 'pipeline.priority.thresholds': z.object({ high: z.number().min(0).max(100), medium: z.number().min(0).max(100), low: z.number().min(0).max(100) }).refine((t) => t.high > t.medium && t.medium > t.low, 'thresholds must descend'), 'pipeline.govwin.saved_search_ids': z.array(z.number().int().positive()).max(50), 'pipeline.email.recipients': z.array(z.string().email()).max(20), 'pipeline.email.enabled': z.boolean(), 'pipeline.relevance.evidence': z.enum(['strong', 'any']), 'pipeline.publish.teams': z.boolean(), 'pipeline.publish.onedrive_dir': z.string().max(400).refine((v) => v === '' || resolve(v.startsWith('~/') ? homedir() + v.slice(1) : v).startsWith(resolve(homedir(), 'Library', 'CloudStorage') + sep), 'the folder must be inside ~/Library/CloudStorage (your synced OneDrive)'), 'pipeline.derive.rfp_lead_months': z.number().int().min(0).max(24), 'pipeline.derive.min_expiry': z.string().regex(/^\d{4}-\d{2}-\d{2}$/), 'pipeline.scope.departments': z.array(z.enum(['DoD/DoW', 'DHS', 'DOJ', 'HHS', 'VA'])).min(1).max(5), 'pipeline.sources.g2x': z.boolean() };
    const sc = schema[key]; if (sc) { const ok = sc.safeParse(v); if (!ok.success) return reply.code(400).send({ error: 'invalid value', issues: ok.error.issues.slice(0, 3).map((i) => i.message) }); }
    await setS(key, v); await audit(req, 'pipeline_setting', key, { value: key.includes('recipients') ? '[redacted]' : v }); return { ok: true };
  });
  app.put('/api/pipeline/schedule', async (req, reply) => {
    const b = parse(z.object({ cron: z.string().max(60).optional(), timezone: z.string().max(64).optional(), enabled: z.boolean().optional() }), req.body, reply); if (!b) return;
    if (b.timezone) { try { new Intl.DateTimeFormat('en-US', { timeZone: b.timezone }); } catch { return reply.code(400).send({ error: 'unknown time zone' }); } }
    if (b.cron) { try { isDueTz(b.cron, null, new Date(), b.timezone ?? 'America/New_York'); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); } }
    await q(`update schedule set cron=coalesce($1,cron), enabled=coalesce($2,enabled), payload = case when $3::text is null then payload else jsonb_set(payload, '{tz}', to_jsonb($3::text)) end where name='pipeline-daily'`, [b.cron ?? null, b.enabled ?? null, b.timezone ?? null]);
    await audit(req, 'pipeline_schedule', 'pipeline-daily', b); return { ok: true };
  });
  app.post('/api/pipeline/govwin/test', async (req) => { const r = await testGovWin(); await audit(req, 'govwin_test', undefined, { ok: r.ok }); return r; });
  app.get('/api/pipeline/healthz', async () => ({ ok: true, dir: dirname(KEYWORD_DOC_DEFAULT) ? 'ok' : 'ok', rightsConfirmed: (await getS('pipeline.export_rights')) === 'confirmed_internal' }));
}
