// Federal Intelligence Hub web server: JSON API + static single-page app. Binds to loopback only; remote access is via Tailscale Serve.
import Fastify, { type FastifyInstance, type FastifyRequest, type FastifyReply } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fstatic from '@fastify/static';
import { z } from 'zod';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { q } from '../db/pool.ts';
import { logger } from '../util/log.ts';
import { login, logout, sessionUser, throttled, noteFailure, clearFailures, createUser, verifyPassword, passwordProblem, hashPassword } from './auth.ts';
import { ask, renderAnswer } from '../research/engine.ts';
import { searchDevelopments, getDevelopment } from '../intel/query.ts';
import { AGENCIES, getAgency } from '../intel/agencies.ts';
import { DEFAULT_WEIGHTS } from '../intel/score.ts';
import { getSecret, setSecret, deleteSecret, type SecretName } from '../secrets/keychain.ts';
import { testSam, searchSam, persistNotices } from '../connectors/sam.ts';
import { g2xStatus } from '../connectors/g2x.ts';
import { ingestPdf, ingestEml, ingestHtmlEmail } from '../ingest/pipeline.ts';
import { buildDaily, buildWeekly } from '../briefing/build.ts';
import { createBriefing, getBriefing, edit, regenerate, setStatus, complianceFor, ensureFiles, previewHtml, publish, type EditOp } from '../briefing/service.ts';
import { enqueue } from '../jobs/queue.ts';
import { DEFAULT_SCHEDULES } from '../jobs/handlers.ts';
import { isDue } from '../jobs/cron.ts';
import { loadRights } from '../compliance/review.ts';
import { exportObsidian } from '../ops/obsidian.ts';
import { COMPANY } from '../intel/profile.ts';
import { getAward, getTransactions, persistAward } from '../connectors/usaspending.ts';
import { registerPipelineRoutes } from './pipeline-routes.ts';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
const COOKIE = 'fih_session';
const SECRET_NAMES = new Set<SecretName>(['sam_gov_api_key', 'yahoo_app_password', 'anthropic_api_key', 'teams_webhook', 'smtp_password', 'govwin_client_id', 'govwin_client_secret', 'govwin_username', 'govwin_password']);
const SETTING_KEYS = new Set(['scoring.weights', 'distribution.rights', 'distribution.scope', 'yahoo.username', 'feeds.g2x.enabled', 'feeds.g2x.folder', 'feeds.g2x.allowlist', 'feeds.osai.enabled', 'feeds.osai.folder', 'feeds.osai.allowlist', 'yahoo.trusted_forwarders', 'storage.keep_raw',
  'publication.email.enabled', 'publication.teams.enabled', 'publication.email.recipients', 'publication.email.smtp', 'obsidian.enabled', 'obsidian.path', 'llm.provider', 'llm.model', 'llm.monthly_cost_cap_usd', 'profile.company']);

export interface AppOpts { secureCookies?: boolean; logRequests?: boolean; rateLimitPerMinute?: number }

export async function buildApp(opts: AppOpts = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, bodyLimit: 12 * 1024 * 1024, trustProxy: true });
  // Browsers send content-type: application/json on body-less DELETE/POST; accept an empty body as {} instead of a 400
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => { try { done(null, body && String(body).trim() ? JSON.parse(String(body)) : {}); } catch { const e = new Error('invalid JSON') as Error & { statusCode: number }; e.statusCode = 400; done(e, undefined); } });
  // Per-client request ceiling, far above normal use of the pages. Sign-in also has its own failed-attempt lockout.
  await app.register(rateLimit, { max: opts.rateLimitPerMinute ?? 600, timeWindow: '1 minute' });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 5 } });

  // ───────── security headers + CSRF + auth ─────────
  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer').header('X-Frame-Options', 'SAMEORIGIN').header('Cross-Origin-Opener-Policy', 'same-origin');
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'");
    if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  });
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req, reply) => {
    const url = req.url.split('?')[0];
    const unsafe = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
    if (unsafe && url.startsWith('/api/')) {
      // CSRF: SameSite=Strict cookie + required custom header + same-origin Origin when present
      if (req.headers['x-fih'] !== '1') return reply.code(403).send({ error: 'missing x-fih header' });
      const origin = req.headers.origin; const host = req.headers.host;
      if (origin && host && new URL(origin).host !== host) return reply.code(403).send({ error: 'cross-origin request refused' });
    }
    if (!url.startsWith('/api/') || url === '/api/login' || url === '/api/health') return;
    const user = await sessionUser((req.cookies as any)?.[COOKIE]);
    if (!user) return reply.code(401).send({ error: 'authentication required' });
    (req as any).user = user;
  });
  const audit = (req: FastifyRequest, action: string, subject?: string, detail: object = {}) =>
    q(`insert into audit_log(actor, action, subject, detail) values ($1,$2,$3,$4)`, [(req as any).user?.username ?? 'anonymous', action, subject ?? null, JSON.stringify(detail)]).catch(() => {});
  const parse = <T extends z.ZodTypeAny>(schema: T, data: unknown, reply: FastifyReply): z.infer<T> | null => {
    const r = schema.safeParse(data);
    if (!r.success) { reply.code(400).send({ error: 'invalid input', issues: r.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`) }); return null; }
    return r.data;
  };
  const num = (v: unknown, d: number) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

  // ───────── auth routes ─────────
  app.post('/api/login', async (req, reply) => {
    const b = parse(z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) }), req.body, reply); if (!b) return;
    const key = `${req.ip}:${b.username}`;
    if (throttled(key)) return reply.code(429).send({ error: 'too many attempts; wait 15 minutes' });
    const r = await login(b.username, b.password);
    if (!r) { noteFailure(key); await audit(req, 'login_failed', b.username); return reply.code(401).send({ error: 'invalid credentials' }); }
    clearFailures(key);
    reply.setCookie(COOKIE, r.token, { httpOnly: true, sameSite: 'strict', secure: !!opts.secureCookies || req.protocol === 'https', path: '/', maxAge: 12 * 3600 });
    await q(`insert into audit_log(actor, action) values ($1,'login')`, [b.username]);
    return { ok: true };
  });
  app.post('/api/logout', async (req, reply) => { await logout((req.cookies as any)?.[COOKIE]); reply.clearCookie(COOKIE, { path: '/' }); return { ok: true }; });
  app.get('/api/me', async (req) => ({ user: (req as any).user }));
  app.post('/api/password', async (req, reply) => {
    const b = parse(z.object({ current: z.string(), next: z.string() }), req.body, reply); if (!b) return;
    const u = (req as any).user; const row = (await q('select password_hash from app_user where id=$1', [u.id])).rows[0];
    if (!(await verifyPassword(b.current, row.password_hash))) return reply.code(403).send({ error: 'current password incorrect' });
    const bad = passwordProblem(b.next); if (bad) return reply.code(400).send({ error: bad });
    await q('update app_user set password_hash=$2 where id=$1', [u.id, await hashPassword(b.next)]);
    await q('delete from app_session where user_id=$1', [u.id]);
    await audit(req, 'password_changed');
    return { ok: true };
  });

  // ───────── health ─────────
  app.get('/api/health', async () => {
    const t0 = Date.now();
    try { await q('select 1'); } catch { return { ok: false, db: false }; }
    return { ok: true, db: true, ms: Date.now() - t0, time: new Date().toISOString() };
  });
  app.get('/api/status', async () => {
    const sources = (await q(`select s.id, s.name, s.kind, s.editorial_class, s.license_class, s.enabled, s.last_attempt_at, s.last_success_at, s.last_error, s.consecutive_failures,
        (select count(*) from source_document d where d.source_id=s.id)::int docs, (select max(published_at) from source_document d where d.source_id=s.id) latest_doc,
        (select count(*) from development_source ds where ds.source_id=s.id)::int items from source s order by s.id`)).rows;
    const jobs = (await q(`select status, count(*)::int n from job where created_at > now() - interval '7 days' group by status`)).rows;
    const lastJobs = (await q(`select id, kind, status, attempts, error, finished_at, created_at from job order by id desc limit 15`)).rows;
    const counts = (await q(`select (select count(*) from development where status='active')::int developments, (select count(*) from contract_record)::int contracts, (select count(*) from briefing)::int briefings, (select max(first_seen_at) from development) last_ingest`)).rows[0];
    const worker = (await q(`select max(locked_at) last_job_at from job`)).rows[0];
    return { sources, jobs, lastJobs, counts, worker };
  });

  // ───────── overview ─────────
  app.get('/api/overview', async () => {
    const latest = (await q(`select max(coalesce(occurred_at, first_seen_at::date)) d from development where event_type <> 'event'`)).rows[0].d;
    const day = latest ? String(latest.toISOString?.().slice(0, 10) ?? latest).slice(0, 10) : null;
    const top = day ? (await searchDevelopments({ since: day, until: day, minScore: 20, limit: 8, orderBy: 'score' })).rows : [];
    const alerts = (await q(`select a.id, a.reason, a.created_at, d.headline, d.id dev_id from alert a join development d on d.id=a.development_id where a.acknowledged_at is null order by a.id desc limit 8`)).rows;
    const briefing = (await q(`select id, kind, title, status, period_end, generated_at from briefing order by generated_at desc limit 4`)).rows;
    const deadlines = (await q(`select d.id, d.headline, d.occurred_at, d.event_type, d.agency_text from development d where d.event_type='event' and d.status='active' order by d.occurred_at desc limit 6`)).rows;
    const expiring = (await q(`select piid, awardee, sub_agency, agency, end_date, cumulative_obligation from contract_record where end_date between current_date and current_date + 180 order by end_date limit 8`)).rows;
    const g2x = await g2xStatus();
    // Weekday-only pulls (G2X, GAO, Daily Takes) are not overdue on a weekend, so the limit widens Sat–Mon. Sources that are never polled (analysis, manual, imported lists) are excluded; the pipeline source is judged by its latest finished run.
    const stale = (await q(`select id, name, last_success_at, last_error from (select id, name, last_error, case when id='g2x_forecasts' then greatest(last_success_at, (select max(finished_at) from pipeline_run where status in ('complete','partial'))) else last_success_at end as last_success_at from source where enabled and id not in ('analysis','manual','imported_list')) s where last_error is not null or last_success_at is null or last_success_at < now() - (case when extract(dow from now() at time zone 'America/New_York') in (0,1,6) then interval '84 hours' else interval '36 hours' end) order by id`)).rows;
    const odDir = (await q(`select value from setting where key='pipeline.publish.onedrive_dir'`)).rows[0]?.value;
    const { oneDriveRunning, ONEDRIVE_WARNING } = await import('../pipeline/onedrive.ts');
    const warnings = String(odDir ?? '').trim() && !(await oneDriveRunning()) ? [ONEDRIVE_WARNING] : [];
    return { day, top, alerts, briefing, deadlines, expiring, g2x, stale, warnings };
  });

  // ───────── ask intelligence ─────────
  app.post('/api/ask', async (req, reply) => {
    const b = parse(z.object({ question: z.string().min(2).max(2000), sessionId: z.number().int().positive().optional() }), req.body, reply); if (!b) return;
    const r = await ask(b.question, b.sessionId);
    await audit(req, 'ask', String(r.sessionId));
    return r;
  });
  app.get('/api/sessions', async (req) => {
    const search = String((req.query as any).q ?? '').trim();
    return (await q(`select s.id, s.title, s.created_at, s.updated_at, (select count(*) from research_message m where m.session_id=s.id)::int msgs from research_session s
                      ${search ? `where s.title ilike '%'||$1||'%' or exists (select 1 from research_message m where m.session_id=s.id and m.content ilike '%'||$1||'%')` : ''} order by s.updated_at desc limit 100`, search ? [search] : [])).rows;
  });
  app.get('/api/sessions/:id', async (req, reply) => {
    const id = num((req.params as any).id, 0);
    const s = (await q('select * from research_session where id=$1', [id])).rows[0]; if (!s) return reply.code(404).send({ error: 'not found' });
    const messages = (await q('select id, role, content, answer, created_at from research_message where session_id=$1 order by id', [id])).rows;
    return { session: s, messages };
  });
  app.delete('/api/sessions', async (req) => { const r = await q('delete from research_session'); await audit(req, 'sessions_cleared', undefined, { deleted: r.rowCount }); return { ok: true, deleted: r.rowCount }; });
  app.delete('/api/sessions/:id', async (req) => { await q('delete from research_session where id=$1', [num((req.params as any).id, 0)]); return { ok: true }; });
  app.get('/api/sessions/:id/export', async (req, reply) => {
    const id = num((req.params as any).id, 0);
    const format = String((req.query as any).format ?? 'md');
    const s = (await q('select title from research_session where id=$1', [id])).rows[0]; if (!s) return reply.code(404).send({ error: 'not found' });
    const msgs = (await q('select role, content, answer from research_message where session_id=$1 order by id', [id])).rows;
    // Exports: government-sourced answers export in full; newsletter-sourced lines are marked private and stripped unless rights allow.
    const rights = await loadRights();
    const scrub = (md: string) => md.split('\n').filter((l) => !/Publisher-reported:|\(private licensed\)|Newsletter \(publisher-reported/.test(l) || Object.values(rights).includes('internal') || Object.values(rights).includes('public')).join('\n');
    const md = `# ${s.title}\n\n_Exported ${new Date().toISOString().slice(0, 16)}Z from Federal Intelligence Hub. Licensed newsletter excerpts are removed unless distribution rights are recorded._\n\n` + msgs.map((m) => m.role === 'user' ? `## Q: ${m.content}\n` : scrub(m.content)).join('\n\n');
    if (format === 'pdf') {
      const { chromium } = await import('playwright-core');
      const html = `<!doctype html><meta charset=utf-8><style>body{font:11pt Georgia;max-width:7in;margin:auto}table{border-collapse:collapse;font:9pt sans-serif}td,th{border:1px solid #ccc;padding:3px 6px}</style><pre style="white-space:pre-wrap;font:10pt/1.4 Georgia">${md.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</pre>`;
      const br = await chromium.launch({ headless: true });
      try { const pg = await br.newPage(); await pg.setContent(html); const pdf = await pg.pdf({ format: 'Letter', margin: { top: '0.6in', bottom: '0.6in', left: '0.7in', right: '0.7in' } }); reply.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="research-${id}.pdf"`); return reply.send(pdf); } finally { await br.close(); }
    }
    reply.header('content-type', 'text/markdown; charset=utf-8').header('content-disposition', `attachment; filename="research-${id}.md"`);
    return md;
  });

  // ───────── feed / developments ─────────
  app.get('/api/feed', async (req) => {
    const x = req.query as Record<string, string>;
    const types = x.types ? x.types.split(',') : undefined;
    const agencyKeys = x.agency ? x.agency.split(',').map((a) => a.toUpperCase()) : undefined;
    const r = await searchDevelopments({ text: x.q || undefined, types, agencyKeys, market: x.market || undefined, categories: x.category ? [x.category] : undefined, editorial: x.editorial || undefined, source: x.source || undefined,
      since: x.since || undefined, until: x.until || undefined, minScore: x.minScore ? Number(x.minScore) : undefined, orderBy: (x.order as any) || 'date', limit: Math.min(num(x.limit, 40), 200), offset: num(x.offset, 0), awardee: x.awardee || undefined });
    const refreshed = (await q(`select max(last_success_at) t from source`)).rows[0].t;
    return { ...r, refreshed };
  });
  app.get('/api/developments/:id', async (req, reply) => {
    const id = num((req.params as any).id, 0);
    const d = await getDevelopment(id); if (!d) return reply.code(404).send({ error: 'not found' });
    const versions = (await q('select version, changed_at, changed_by, reason from development_version where development_id=$1 order by version desc limit 20', [id])).rows;
    const links = (await q(`select l.relation, l.basis, d2.id, d2.headline, d2.event_type, d2.occurred_at from development_link l join development d2 on d2.id = case when l.from_id=$1 then l.to_id else l.from_id end where l.from_id=$1 or l.to_id=$1`, [id])).rows;
    const contracts = d.identifiers?.length ? (await q(`select piid, awardee, cumulative_obligation, obligation_as_of, ceiling_value, end_date, url from contract_record where piid = any($1)`, [d.identifiers])).rows : [];
    return { development: d, versions, links, contracts };
  });
  app.patch('/api/developments/:id', async (req, reply) => {
    const id = num((req.params as any).id, 0);
    const b = parse(z.object({ summary: z.string().max(2000).optional(), implications: z.string().max(2000).optional(), event_type: z.string().max(40).optional(), agency_text: z.string().max(200).optional(), awardee_text: z.string().max(200).optional(), reason: z.string().max(300).optional(), status: z.enum(['active', 'suppressed']).optional() }), req.body, reply); if (!b) return;
    const cur = (await q('select * from development where id=$1', [id])).rows[0]; if (!cur) return reply.code(404).send({ error: 'not found' });
    const { reason, ...fields } = b; const cols = Object.keys(fields);
    if (!cols.length) return { ok: true };
    await q(`update development set ${cols.map((c, i) => `${c}=$${i + 2}`).join(', ')} where id=$1`, [id, ...cols.map((c) => (fields as any)[c])]);
    const v = Number((await q('select coalesce(max(version),0)+1 v from development_version where development_id=$1', [id])).rows[0].v);
    await q(`insert into development_version(development_id, version, changed_by, reason, snapshot) values ($1,$2,$3,$4,$5)`, [id, v, (req as any).user.username, reason ?? 'manual correction', JSON.stringify(Object.fromEntries(cols.map((c) => [c, { from: cur[c], to: (fields as any)[c] }])))]);
    await audit(req, 'development_corrected', String(id), { cols });
    return { ok: true, version: v };
  });

  // ───────── opportunities / awards / agencies / companies ─────────
  app.get('/api/opportunities', async (req) => {
    const x = req.query as Record<string, string>;
    const types = x.type ? [x.type] : ['opportunity', 'forecast', 'market_research', 'recompete'];
    const r = await searchDevelopments({ types, text: x.q || undefined, agencyKeys: x.agency ? x.agency.split(',') : undefined, orderBy: (x.order as any) || 'score', limit: 100, since: x.since || undefined });
    const sam = (await q(`select notice_id, solicitation_number, title, notice_type, agency, posted_date, response_deadline, url, stage from opportunity order by posted_date desc nulls last limit 50`)).rows;
    const fit = r.rows.map((d) => ({ id: d.id, fit: d.company_fit }));
    return { ...r, sam, fit };
  });
  // One award in full: official USAspending record, every transaction (modifications), competition and vehicle facts, plus newsletter mentions.
  app.get('/api/awards/detail', async (req, reply) => {
    const id = String((req.query as any).id ?? '');
    if (!/^CONT_(AWD|IDV)_[A-Za-z0-9_\-.]{4,160}$/.test(id)) return reply.code(400).send({ error: 'invalid award id' });
    try {
      const [a, tx] = await Promise.all([getAward(id), getTransactions(id, 100)]);
      persistAward(a, tx.txns).catch(() => {});
      const mentions = await searchDevelopments({ text: a.piid, limit: 5, orderBy: 'date' }).catch(() => ({ rows: [] as any[] }));
      const { raw: _raw, ...award } = a;
      return { award, txns: tx.txns, g2xUrl: `https://g2x.com/app/awards/contracts/${id}`, mentions: mentions.rows.map((d: any) => ({ id: d.id, headline: d.headline, date: d.occurred_at, sources: d.sources.map((s: any) => s.source_id) })), retrievedAt: tx.fetchedAt };
    } catch (e) { return reply.code(502).send({ error: `USAspending could not return this award: ${(e as Error).message.slice(0, 120)}` }); }
  });
  app.get('/api/awards', async (req) => {
    const x = req.query as Record<string, string>;
    const r = await searchDevelopments({ types: ['award', 'modification'], text: x.q || undefined, agencyKeys: x.agency ? x.agency.split(',') : undefined, awardee: x.awardee || undefined, orderBy: (x.order as any) || 'date', limit: 100, minValue: x.minValue ? Number(x.minValue) : undefined });
    const contracts = (await q(`select id, raw->>'generatedId' as gen_id, piid, awardee, agency, sub_agency, description, ceiling_value, base_value, cumulative_obligation, obligation_as_of, start_date, end_date, competition, url from contract_record
        ${x.q ? `where description ilike '%'||$1||'%' or awardee ilike '%'||$1||'%' or piid ilike '%'||$1||'%'` : ''} order by obligation_as_of desc nulls last limit 50`, x.q ? [x.q] : [])).rows;
    return { ...r, contracts };
  });
  app.get('/api/agencies', async () => {
    const rows = (await q(`select k as key, count(*)::int n, count(*) filter (where event_type in ('award','modification'))::int awards, count(*) filter (where event_type in ('opportunity','forecast','market_research','recompete'))::int opps,
                 max(coalesce(occurred_at, first_seen_at::date)) latest from development, unnest(agency_keys[1:1]) k where status='active' group by k order by n desc`)).rows;
    return rows.map((r) => ({ ...r, name: getAgency(r.key)?.name ?? r.key, parent: getAgency(r.key)?.parent ?? null, market: getAgency(r.key)?.market ?? null }));
  });
  app.get('/api/agencies/:key', async (req, reply) => {
    const key = String((req.params as any).key).toUpperCase(); const def = getAgency(key); if (!def) return reply.code(404).send({ error: 'unknown agency' });
    const recent = await searchDevelopments({ agencyKeys: [key], limit: 30, orderBy: 'date' });
    const awardees = (await q(`select awardee_text name, count(*)::int n, coalesce(sum(headline_value),0) total from development where $1 = any(agency_keys) and event_type='award' and awardee_text is not null group by awardee_text order by n desc, total desc limit 12`, [key])).rows;
    const contracts = (await q(`select piid, awardee, description, cumulative_obligation, end_date, url from contract_record where sub_agency ilike '%'||$1||'%' or agency ilike '%'||$1||'%' order by end_date limit 10`, [def.name])).rows;
    const opps = await searchDevelopments({ agencyKeys: [key], types: ['opportunity', 'forecast', 'market_research', 'recompete'], limit: 15, orderBy: 'score' });
    return { agency: def, children: AGENCIES.filter((a) => a.parent === key).map((a) => a.key), recent: recent.rows, awardees, contracts, opps: opps.rows };
  });
  app.get('/api/companies', async (req) => {
    const search = String((req.query as any).q ?? '');
    return (await q(`select e.id, e.name, count(d.id)::int n, coalesce(sum(d.headline_value),0) total, max(coalesce(d.occurred_at, d.first_seen_at::date)) latest
                       from entity e join development d on d.awardee_id=e.id where e.kind='contractor' ${search ? `and e.name ilike '%'||$1||'%'` : ''} group by e.id order by n desc, total desc limit 100`, search ? [search] : [])).rows;
  });
  app.get('/api/companies/:id', async (req, reply) => {
    const id = num((req.params as any).id, 0);
    const e = (await q(`select * from entity where id=$1 and kind='contractor'`, [id])).rows[0]; if (!e) return reply.code(404).send({ error: 'not found' });
    const devs = await searchDevelopments({ awardee: e.name, limit: 50, orderBy: 'date' });
    const contracts = (await q(`select piid, agency, sub_agency, description, cumulative_obligation, obligation_as_of, end_date, url from contract_record where awardee ilike $1 order by obligation_as_of desc nulls last limit 25`, [e.name.slice(0, 18) + '%'])).rows;
    const byAgency = (await q(`select agency_text a, count(*)::int n from development where awardee_id=$1 group by agency_text order by n desc limit 10`, [id])).rows;
    return { company: e, developments: devs.rows, contracts, byAgency };
  });

  // ───────── watchlists ─────────
  app.get('/api/watchlists', async () => {
    const lists = (await q('select * from watchlist order by name')).rows;
    const items = (await q(`select i.*, (select count(*) from alert a where a.watchlist_item_id=i.id and a.acknowledged_at is null)::int open_alerts from watchlist_item i order by i.id`)).rows;
    const alerts = (await q(`select a.id, a.reason, a.created_at, a.acknowledged_at, d.id dev_id, d.headline, d.event_type, d.agency_text from alert a join development d on d.id=a.development_id order by a.id desc limit 60`)).rows;
    return { lists, items, alerts };
  });
  app.post('/api/watchlists', async (req, reply) => { const b = parse(z.object({ name: z.string().min(1).max(80) }), req.body, reply); if (!b) return; const r = await q('insert into watchlist(name) values ($1) on conflict (name) do update set name=excluded.name returning id', [b.name]); return { id: r.rows[0].id }; });
  app.post('/api/watchlists/:id/items', async (req, reply) => {
    const b = parse(z.object({ kind: z.enum(['agency', 'contractor', 'program', 'contract', 'opportunity', 'keyword']), value: z.string().min(1).max(200), note: z.string().max(300).optional() }), req.body, reply); if (!b) return;
    const r = await q(`insert into watchlist_item(watchlist_id, kind, value, note) values ($1,$2,$3,$4) on conflict do nothing returning id`, [num((req.params as any).id, 0), b.kind, b.value, b.note ?? null]);
    await enqueue('watchlist.sweep', {}, { uniqueKey: 'watchlist.sweep:manual' });
    return { id: r.rows[0]?.id ?? null };
  });
  app.delete('/api/watchlist-items/:id', async (req) => { await q('delete from watchlist_item where id=$1', [num((req.params as any).id, 0)]); return { ok: true }; });
  app.post('/api/alerts/:id/ack', async (req) => { await q('update alert set acknowledged_at=now() where id=$1', [num((req.params as any).id, 0)]); return { ok: true }; });

  // ───────── briefings ─────────
  app.get('/api/briefings', async (req) => {
    const kind = (req.query as any).kind;
    return (await q(`select id, kind, title, status, period_start, period_end, generated_at, updated_at, published_at, version, profile from briefing ${kind ? 'where kind=$1' : ''} order by period_end desc, id desc limit 100`, kind ? [kind] : [])).rows;
  });
  app.post('/api/briefings/generate', async (req, reply) => {
    const b = parse(z.object({ kind: z.enum(['daily', 'weekly']), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), profile: z.enum(['neutral', 'company']).optional() }), req.body, reply); if (!b) return;
    const date = b.date ?? new Date().toLocaleDateString('en-CA');
    const c = b.kind === 'daily' ? await buildDaily(date, { profile: b.profile }) : await buildWeekly(date, { profile: b.profile });
    const id = await createBriefing(c, 'draft', (req as any).user.username);
    await audit(req, 'briefing_generated', String(id));
    return { id };
  });
  app.get('/api/briefings/:id', async (req, reply) => {
    const b = await getBriefing(num((req.params as any).id, 0)); if (!b) return reply.code(404).send({ error: 'not found' });
    const events = (await q('select at, actor, action, detail from briefing_event where briefing_id=$1 order by id desc limit 50', [b.id])).rows;
    const pubs = (await q('select channel, status, at, detail from publication where briefing_id=$1 order by id desc limit 20', [b.id])).rows;
    return { briefing: b, events, publications: pubs };
  });
  app.post('/api/briefings/:id/edit', async (req, reply) => {
    const b = parse(z.object({ ops: z.array(z.any()).max(50) }), req.body, reply); if (!b) return;
    try { const c = await edit(num((req.params as any).id, 0), b.ops as EditOp[], (req as any).user.username); return { content: c }; } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.post('/api/briefings/:id/regenerate', async (req, reply) => { try { return { content: await regenerate(num((req.params as any).id, 0), (req as any).user.username) }; } catch (e) { return reply.code(400).send({ error: (e as Error).message }); } });
  app.post('/api/briefings/:id/status', async (req, reply) => {
    const b = parse(z.object({ to: z.enum(['draft', 'ready_for_review', 'approved', 'published', 'rejected']), note: z.string().max(300).optional() }), req.body, reply); if (!b) return;
    try { await setStatus(num((req.params as any).id, 0), b.to, (req as any).user.username, b.note); await audit(req, 'briefing_status', (req.params as any).id, { to: b.to }); return { ok: true }; } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
  });
  app.post('/api/briefings/:id/compliance', async (req, reply) => {
    const b = parse(z.object({ channel: z.enum(['web', 'html', 'pdf', 'email', 'teams']).default('web'), cleared: z.array(z.number()).optional() }), req.body ?? {}, reply); if (!b) return;
    return complianceFor(num((req.params as any).id, 0), b.channel, b.cleared);
  });
  app.post('/api/briefings/:id/publish', async (req, reply) => {
    const b = parse(z.object({ channel: z.enum(['web', 'html', 'pdf', 'email', 'teams']), cleared: z.array(z.number()).optional(), autoRedact: z.boolean().optional() }), req.body, reply); if (!b) return;
    const r = await publish(num((req.params as any).id, 0), b.channel, { actor: (req as any).user.username, cleared: b.cleared, autoRedact: b.autoRedact });
    await audit(req, 'briefing_publish', (req.params as any).id, { channel: b.channel, status: r.status });
    return reply.code(r.ok ? 200 : 409).send(r);
  });
  app.get('/api/briefings/:id/:fmt', async (req, reply) => {
    const { id, fmt } = req.params as any; const b = await getBriefing(num(id, 0)); if (!b) return reply.code(404).send({ error: 'not found' });
    if (!['html', 'pdf', 'png'].includes(fmt)) return reply.code(404).send({ error: 'unknown format' });
    // licensing gate: downloads are owner-only (private scope); the compliance review for the chosen channel governs wider distribution
    const buf = fmt === 'html' ? Buffer.from(previewHtml(b)) : await readFile((await ensureFiles(b.id))[fmt as 'pdf' | 'png']);
    reply.header('content-type', fmt === 'html' ? 'text/html; charset=utf-8' : fmt === 'pdf' ? 'application/pdf' : 'image/png');
    if (fmt === 'html') reply.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; sandbox allow-popups allow-popups-to-escape-sandbox");
    if (req.query && (req.query as any).download) reply.header('content-disposition', `attachment; filename="${b.kind}-${String(b.period_end).slice(0, 10)}.${fmt}"`);
    return reply.send(buf);
  });

  // ───────── sources / import / jobs ─────────
  app.post('/api/import', async (req, reply) => {
    const parts = req.parts(); const results: unknown[] = [];
    for await (const part of parts) {
      if (part.type !== 'file') continue;
      const buf = await part.toBuffer(); const name = part.filename.toLowerCase();
      try {
        const r = name.endsWith('.pdf') ? await (async () => { const { writeFile, mkdtemp } = await import('node:fs/promises'); const { tmpdir } = await import('node:os'); const dir = await mkdtemp(join(tmpdir(), 'fih-')); const p = join(dir, 'in.pdf'); await writeFile(p, buf); return ingestPdf(p); })()
          : name.endsWith('.eml') ? await ingestEml(buf)
          : name.endsWith('.html') || name.endsWith('.htm') ? await ingestHtmlEmail(buf.toString('utf8'), { from: String((req.query as any).from ?? 'unknown'), subject: String((req.query as any).subject ?? '') })
          : null;
        results.push(r ?? { error: `unsupported or unrecognized file: ${part.filename}` });
      } catch (e) { results.push({ error: (e as Error).message, file: part.filename }); }
    }
    await audit(req, 'import', undefined, { files: results.length });
    return { results };
  });
  app.post('/api/sources/:id/run', async (req, reply) => {
    const id = String((req.params as any).id);
    const kind = ({ orange_slices: 'yahoo.poll', g2x_cli: 'g2x.pull', gao_reports: 'gao.pull' } as Record<string, string>)[id];
    if (!kind) return reply.code(400).send({ error: 'source has no scheduled connector' });
    const jid = await enqueue(kind, { trigger: 'manual' }, { uniqueKey: `${kind}:manual` });
    return { queued: !!jid, jobId: jid };
  });
  app.post('/api/jobs/run', async (req, reply) => {
    const b = parse(z.object({ kind: z.string().max(60), payload: z.record(z.string(), z.any()).optional() }), req.body, reply); if (!b) return;
    const known = new Set(DEFAULT_SCHEDULES.map((s) => s.job_kind)); if (!known.has(b.kind)) return reply.code(400).send({ error: 'unknown job kind' });
    const id = await enqueue(b.kind, { ...(b.payload ?? {}), trigger: 'manual' }, { uniqueKey: `${b.kind}:manual:${Date.now() - (Date.now() % 60000)}` });
    await audit(req, 'job_run', b.kind);
    return { jobId: id };
  });
  app.get('/api/jobs', async () => ({ jobs: (await q(`select id, kind, status, attempts, error, created_at, finished_at, result from job order by id desc limit 60`)).rows, schedules: (await q('select * from schedule order by name')).rows }));
  app.put('/api/schedules/:name', async (req, reply) => {
    const b = parse(z.object({ cron: z.string().max(60).optional(), enabled: z.boolean().optional() }), req.body, reply); if (!b) return;
    if (b.cron) { try { isDue(b.cron, null, new Date()); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); } }
    await q(`update schedule set cron=coalesce($2,cron), enabled=coalesce($3,enabled) where name=$1`, [(req.params as any).name, b.cron ?? null, b.enabled ?? null]);
    await audit(req, 'schedule_changed', (req.params as any).name, b);
    return { ok: true };
  });

  // ───────── settings (secrets are write-only) ─────────
  app.get('/api/settings', async () => {
    const rows = (await q('select key, value from setting')).rows; const s: Record<string, unknown> = {};
    for (const r of rows) s[r.key] = r.value;
    const secrets: Record<string, boolean> = {};
    for (const n of SECRET_NAMES) secrets[n] = !!(await getSecret(n));
    return { settings: { 'scoring.weights': DEFAULT_WEIGHTS, 'distribution.scope': 'private', 'storage.keep_raw': true, 'feeds.g2x.enabled': false, 'feeds.g2x.folder': 'Newsletters', 'feeds.g2x.allowlist': ['g2xchange.com', 'g2x.com'], 'feeds.osai.enabled': false, 'feeds.osai.folder': 'Newsletters', 'feeds.osai.allowlist': ['orangeslices.ai'], 'obsidian.enabled': false, 'llm.provider': 'deterministic', 'llm.monthly_cost_cap_usd': 0, ...s }, secrets, defaults: { weights: DEFAULT_WEIGHTS }, profile: { name: COMPANY.name, capabilities: COMPANY.capabilities.map((c) => c.label), targetAgencies: COMPANY.targetAgencies, verifiedVehicles: COMPANY.verifiedVehicles } };
  });
  app.put('/api/settings/:key', async (req, reply) => {
    const key = String((req.params as any).key);
    if (!SETTING_KEYS.has(key)) return reply.code(400).send({ error: 'unknown setting' });
    const b = req.body as { value: unknown };
    if (key === 'scoring.weights') { const w = z.record(z.string(), z.number().min(0).max(100)).safeParse(b.value); if (!w.success) return reply.code(400).send({ error: 'weights must be numbers 0–100' }); }
    await q(`insert into setting(key,value) values ($1,$2) on conflict (key) do update set value=excluded.value, updated_at=now()`, [key, JSON.stringify(b.value)]);
    await audit(req, 'setting_changed', key);
    return { ok: true };
  });
  app.put('/api/secrets/:name', async (req, reply) => {
    const name = String((req.params as any).name) as SecretName;
    if (!SECRET_NAMES.has(name)) return reply.code(400).send({ error: 'unknown secret' });
    const b = parse(z.object({ value: z.string().min(4).max(512) }), req.body, reply); if (!b) return;
    try { await setSecret(name, b.value); } catch (e) { return reply.code(400).send({ error: (e as Error).message }); }
    await audit(req, 'secret_set', name);                      // the value itself is never logged or returned
    return { ok: true, set: true };
  });
  app.delete('/api/secrets/:name', async (req, reply) => { const name = String((req.params as any).name) as SecretName; if (!SECRET_NAMES.has(name)) return reply.code(400).send({ error: 'unknown secret' }); await deleteSecret(name); await audit(req, 'secret_deleted', name); return { ok: true }; });
  app.post('/api/sam/test', async (req) => { const r = await testSam(); await audit(req, 'sam_test', undefined, { ok: r.ok }); return r; });
  app.post('/api/sam/search', async (req, reply) => {
    const b = parse(z.object({ keyword: z.string().max(200).optional(), ncode: z.string().max(10).optional(), deptname: z.string().max(100).optional(), solnum: z.string().max(60).optional(), days: z.number().int().min(1).max(365).default(30), limit: z.number().int().min(1).max(100).default(25) }), req.body, reply); if (!b) return;
    try { const r = await searchSam({ keyword: b.keyword, ncode: b.ncode, deptname: b.deptname, solnum: b.solnum, limit: b.limit, postedFrom: new Date(Date.now() - b.days * 864e5) }); await persistNotices(r.notices); return { total: r.total, notices: r.notices.map((n) => ({ ...n, raw: undefined })) }; } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  });
  app.get('/api/g2x/status', async () => g2xStatus());
  app.post('/api/obsidian/export', async (req, reply) => { try { const r = await exportObsidian(); await audit(req, 'obsidian_export', undefined, r); return r; } catch (e) { return reply.code(400).send({ error: (e as Error).message }); } });
  app.get('/api/audit', async () => (await q('select at, actor, action, subject, detail from audit_log order by id desc limit 100')).rows);
  app.get('/api/coverage', async () => (await q(`select * from setting where key like 'coverage.%'`)).rows);

  registerPipelineRoutes(app, { audit, parse });

  // ───────── static SPA ─────────
  await app.register(fstatic, { root: WEB, prefix: '/', wildcard: false, cacheControl: false, setHeaders: (res) => { res.header('Cache-Control', 'no-cache'); } });   // always revalidate: the app has no build step/hashes
  app.setNotFoundHandler((req, reply) => { if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'not found' }); return reply.header('Cache-Control', 'no-cache').sendFile('index.html'); });
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    logger.error('request error', { url: req.url.split('?')[0], err: err.message });
    reply.code(err.statusCode && err.statusCode < 500 ? err.statusCode : 500).send({ error: err.statusCode && err.statusCode < 500 ? err.message : 'internal error' });
  });
  void renderAnswer; void createUser;
  return app;
}
