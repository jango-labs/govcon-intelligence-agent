// Source discovery: GovWin IQ (primary), G2X forecasts / SAM notices / expiring awards (public-record complements).
// Every function returns candidates plus honest coverage; a failure never looks like "nothing found".
import { q } from '../db/pool.ts';
import { logger } from '../util/log.ts';
import { SetupRequired } from '../util/http.ts';
import { searchSam, samKeyPresent, SamError } from '../connectors/sam.ts';
import { g2xSearchRecords, g2xStatus, g2xExpiringAwards, type G2XRow } from '../connectors/g2x.ts';
import { toHolding } from '../research/holders.ts';
import * as gw from './govwin.ts';
import { getS } from './settings.ts';
import { normalizeOrg, G2X_DEPT_CODE, G2X_FORECAST_AGENCY, GOVWIN_ROOT_QUERIES, DEPT_FULL, ALL_DEPTS, type Dept } from './scope.ts';
export const enabledDepts = async (): Promise<Dept[]> => { const l = await getS('pipeline.scope.departments'); return ALL_DEPTS.filter((d) => l.includes(d)); };
import { fromGovWin, incumbentFromContracts, datesFromMilestones, dateBasis, instrumentOf, classHint, toDate } from './normalize.ts';
import type { Candidate, SourceCoverage } from './types.ts';
import type { Audit } from './audit.ts';

/** The first characters of a DoDAAC/office code identify the service (deterministic, e.g. N… Navy, W… Army, F… Air Force). Only applied to DoD records still lacking a component. */
export function dodaacService(code: unknown, org: { department: string | null; agency: string }): string | null {
  const c = String(code ?? '').toUpperCase(); if (org.department !== 'DoD/DoW' || !/unspecified/i.test(org.agency) || !c) return null;
  if (/^SP/.test(c)) return 'DLA'; if (/^HT/.test(c)) return 'DHA'; if (/^HC/.test(c)) return 'DISA';
  return ({ N: 'Navy', M: 'Marine Corps', W: 'Army', F: 'Air Force' } as Record<string, string>)[c[0]] ?? null;
}
export const iso = (d: Date) => d.toISOString().slice(0, 10);
export function windowFor(now: Date, months: number) { const to = new Date(now); to.setUTCMonth(to.getUTCMonth() + months); return { from: iso(now), to: iso(to) }; }
// G2X's expiring-awards tool accepts at most 5 NAICS codes and times out on broad multi-code month slices; single-code slices are fast and reliable.

// ───────── GovWin ─────────
interface Entity { id: number; title: string; path: string[]; dept: Dept }
async function scopeEntities(log: string[], calls: { n: number }): Promise<Entity[]> {
  const out: Entity[] = [];
  const on = await enabledDepts();
  for (const [qs, dept] of GOVWIN_ROOT_QUERIES.filter(([, d]) => on.includes(d))) {
    const roots = await gw.govEntities({ q: qs, type: 'federal', root: 1 });
    if (roots.error) log.push(`govEntities "${qs}": ${roots.error}`);
    for (const e of roots.items) {
      const org = normalizeOrg(e.title);
      if (org.department !== dept || (e.parentHierarchy?.length ?? 0) > 0 || out.some((x) => x.id === Number(e.id))) continue;
      const root: Entity = { id: Number(e.id), title: e.title, path: [e.title], dept };
      const kids = await gw.govEntityChildren(e.id);
      if (kids.error) log.push(`children of ${e.title}: ${kids.error}`);
      // children first: a search on the root already returns every descendant, so children give the component attribution and the root only adds records filed directly under it
      for (const c of kids.items) out.push({ id: Number(c.id), title: c.title, path: [e.title, c.title], dept });
      out.push(root);
    }
  }
  calls.n = gw.sessionCalls();
  return out;
}

export interface GovWinPlan { mode: 'backfill' | 'incremental'; from: string; to: string; since: string }
export async function discoverGovWin(plan: GovWinPlan, persist = true, terms: string[] = []): Promise<{ candidates: Candidate[]; coverage: SourceCoverage }> {
  const log: string[] = []; const cands = new Map<string, Candidate>();
  gw.resetSessionCalls();
  if (!(await gw.govwinConfigured())) return { candidates: [], coverage: { source: 'GovWin IQ', status: 'skipped', detail: 'GovWin credentials not configured; pipeline is built from G2X/SAM sources only. No GovWin forecasts, incumbents or analyst data are included.' } };
  if (!(await getS('pipeline.govwin.tested_ok_at'))) return { candidates: [], coverage: { source: 'GovWin IQ', status: 'skipped', detail: 'GovWin credentials are stored but discovery is OFF until a Test connection succeeds in Pipeline settings. No GovWin data is included.' } };
  let expected = 0, fetched = 0, incomplete = 0, failed = false, detail = '';
  const ck = ((await q(`select value from setting where key='pipeline.govwin.checkpoint'`)).rows[0]?.value ?? {}) as { mode?: string; since?: string; done?: string[] };
  const resume = plan.mode === 'backfill' && ck.mode === 'backfill' && ck.since === plan.since ? new Set(ck.done ?? []) : new Set<string>();
  const done = new Set(resume);
  const saveCk = () => !persist ? Promise.resolve() : q(`insert into setting(key,value) values ('pipeline.govwin.checkpoint',$1) on conflict (key) do update set value=excluded.value, updated_at=now()`, [JSON.stringify({ mode: plan.mode, since: plan.since, done: [...done] })]);
  try {
    const calls = { n: 0 };
    const entities = await scopeEntities(log, calls);
    if (!entities.length) { failed = true; detail = 'Could not resolve DoD/DoW or DHS in the GovWin govEntity hierarchy'; }
    const byDate: [string, string][] = [['solDate', 'sol'], ['pAwardDate', 'award']];
    const doneDepts = new Set(await getS('pipeline.govwin.backfilled_depts')); const newDepts = new Set<string>(); let deptIncomplete = new Set<string>();
    const run = async (key: string, params: gw.GwParams, org: string[], dept?: string) => {
      if (resume.has(key)) return;
      const full = !!dept && !doneDepts.has(dept); if (full && dept) newDepts.add(dept);              // a department seen for the first time gets its whole history; later runs are incremental
      const r = await gw.searchOpportunities({ market: 'Federal', oppType: 'ALL', oppSelectionDateFrom: full ? '01/01/1900' : plan.since, sort: 'updatedDate', order: 'desc', ...params });
      expected += r.totalCount; fetched += r.fetched;
      for (const o of r.items) { const c = fromGovWin(o, org); const prev = cands.get(c.sourceId); if (!prev) cands.set(c.sourceId, c); }
      if (!r.complete) { incomplete++; if (dept) deptIncomplete.add(dept); log.push(`${key}: ${r.error ?? 'incomplete'} (${r.fetched}/${r.totalCount})`); if (/budget|rate/i.test(r.error ?? '')) throw new gw.BudgetExceeded(r.error!); } else { done.add(key); await saveCk(); }
    };
    for (const e of entities) for (const [p, tag] of byDate) await run(`e${e.id}:${tag}:${plan.from}:${plan.to}`, { govEntityId: e.id, [`${p}From`]: plan.from, [`${p}To`]: plan.to }, e.path, e.dept);
    for (const id of await getS('pipeline.govwin.saved_search_ids')) await run(`ss${id}`, { savedSearchId: id }, []);
    if (persist && newDepts.size) { const ok = [...newDepts].filter((d) => !deptIncomplete.has(d)); if (ok.length) await q(`insert into setting(key,value) values ('pipeline.govwin.backfilled_depts',$1) on conflict (key) do update set value=excluded.value, updated_at=now()`, [JSON.stringify([...doneDepts, ...ok])]); log.push(`first full-history retrieval for ${[...newDepts].join(', ')}${deptIncomplete.size ? ' (incomplete for ' + [...deptIncomplete].join(', ') + ': will resume)' : ''}`); }
    // GovWin full-text index sweep: GovWin searches fields we do not receive (full requirement text, attachments), so a keyword hit there is evidence even when the title/description we hold is thin
    const sweepDays = await getS('pipeline.govwin.kw_sweep_days'); const lastSweep = (await q(`select value from setting where key='pipeline.govwin.kw_sweep_at'`)).rows[0]?.value as string | undefined;
    const sweptDepts = new Set(await getS('pipeline.govwin.kw_sweep_depts')); const needDept = entities.some((x) => x.path.length === 1 && !sweptDepts.has(x.dept));
    if (terms.length && (needDept || !lastSweep || Date.now() - new Date(lastSweep).getTime() > sweepDays * 864e5)) {
      const hits = new Map<string, Set<string>>(); let sweepOk = true, searches = 0;
      try {
        for (const root of entities.filter((x) => x.path.length === 1)) for (const [p, tag] of byDate) for (const term of terms) {
          const r = await gw.searchOpportunities({ market: 'Federal', oppType: 'ALL', oppSelectionDateFrom: '01/01/1900', govEntityId: root.id, q: `"${term.replace(/"/g, '')}"`, [`${p}From`]: plan.from, [`${p}To`]: plan.to }, { maxPages: 6 }); searches++;
          if (!r.complete) { sweepOk = false; log.push(`keyword sweep "${term}" ${tag}: ${r.error ?? 'incomplete'}`); if (/budget|rate/i.test(r.error ?? '')) throw new gw.BudgetExceeded(r.error!); }
          for (const o of r.items) { const id = String(o.id); (hits.get(id) ?? hits.set(id, new Set()).get(id)!).add(term); if (!cands.has(id)) cands.set(id, fromGovWin(o, root.path)); }
        }
      } finally {
        for (const [id, ts] of hits) { const c = cands.get(id); if (c) c.gwTerms = [...ts]; }
        if (sweepOk && persist && searches) await q(`insert into setting(key,value) values ('pipeline.govwin.kw_sweep_depts',$1) on conflict (key) do update set value=excluded.value, updated_at=now()`, [JSON.stringify([...new Set(entities.filter((x) => x.path.length === 1).map((x) => x.dept))])]);
        if (sweepOk && persist && searches) await q(`insert into setting(key,value) values ('pipeline.govwin.kw_sweep_at',$1) on conflict (key) do update set value=excluded.value, updated_at=now()`, [JSON.stringify(new Date().toISOString())]);
        log.push(`GovWin keyword-index sweep: ${searches} searches, ${hits.size} records with an index hit${sweepOk ? '' : ' (incomplete)'}`);
      }
    }
    detail = `${entities.length} govEntities (roots and children of the enabled departments), ${fetched} records of ${expected} reported`;
  } catch (e) {
    if (e instanceof SetupRequired) return { candidates: [...cands.values()], coverage: { source: 'GovWin IQ', status: 'failed', detail: e.message, fetched, expected, calls: gw.sessionCalls() } };
    failed = true; detail = (e instanceof gw.BudgetExceeded || e instanceof gw.RateLimited ? 'API budget/rate limit: ' : '') + (e as Error).message;
    logger.warn('govwin discovery stopped', { err: (e as Error).message });
  }
  // Roots overlap their children; "expected" double counts those, so completeness is judged by incomplete searches, not by the sum.
  const status: SourceCoverage['status'] = failed ? (cands.size ? 'partial' : 'failed') : incomplete ? 'partial' : 'ok';
  return { candidates: [...cands.values()], coverage: { source: 'GovWin IQ', status, detail: [detail, ...log.slice(0, 6)].filter(Boolean).join(' | '), fetched: cands.size, expected, calls: gw.sessionCalls() } };
}

/** Selective enrichment (contracts → incumbent, milestones → dates, contractVehicles). Skips records whose updateDate is unchanged. */
export async function enrichGovWin(items: Candidate[], max: number): Promise<{ enriched: number; skipped: number; errors: number; stopped?: string }> {
  let enriched = 0, errors = 0, skipped = 0, stopped: string | undefined;
  for (const c of items) {
    if (c.source !== 'govwin') continue;
    if (enriched >= max) { skipped++; continue; }
    try {
      const [ct, ms, cv] = await Promise.all([gw.oppExtended(c.sourceId, 'contracts'), gw.oppExtended(c.sourceId, 'milestones'), gw.oppExtended(c.sourceId, 'contractVehicles')]);
      const inc = incumbentFromContracts(ct.items);
      if (inc.incumbent) { c.incumbent = inc.incumbent; c.classHint = 'likely_recompete'; c.classEvidence = `GovWin links contract ${inc.incumbent.piid ?? ''} (${inc.incumbent.name ?? 'awardee not named'}) to this opportunity; upgraded to confirmed only with FPDS verification or analyst recompete language`; }
      const d = datesFromMilestones(ms.items);
      if (!c.solDate && d.sol?.date) { c.solDate = d.sol.date; c.solBasis = d.sol.basis; }
      if (!c.awardDate && d.award?.date) { c.awardDate = d.award.date; c.awardBasis = d.award.basis; }
      if (d.canceled) c.status = d.canceled;                               // source-stated (GovWin milestone "Deleted / Canceled")
      if (cv.items.length) c.vehicle = cv.items.map((v: any) => v.title).filter(Boolean).join('; ');
      c.raw = { ...(c.raw as object), _contracts: ct.items.length, _milestones: ms.items };
      c.enriched = true; enriched++;
    } catch (e) {
      errors++;
      if (e instanceof gw.BudgetExceeded || e instanceof gw.RateLimited) { stopped = (e as Error).message; break; }
    }
  }
  return { enriched, skipped, errors, stopped };
}

// ───────── G2X: forecasts (DHS, HHS and VA publish agency forecasts; DoD and DOJ have none in G2X), SAM notices, expiring awards ─────────
const fyOf = (d: string) => { const dt = new Date(d + 'T00:00:00Z'); return dt.getUTCMonth() >= 9 ? dt.getUTCFullYear() + 1 : dt.getUTCFullYear(); };
export async function discoverG2XForecasts(win: { from: string; to: string }, audit?: Audit, skipDepts: Dept[] = []): Promise<{ candidates: Candidate[]; coverage: SourceCoverage }> {
  const st = await g2xStatus().catch(() => null);
  if (!st?.signedIn) return { candidates: [], coverage: { source: 'G2X forecasts', status: 'skipped', detail: 'G2X CLI is not signed in' } };
  const out: Candidate[] = []; const failed: string[] = [], truncated: string[] = []; let units = 0, complete = 0, totalAll = 0; const none: string[] = [];
  const hardCap = await getS('pipeline.g2x.hard_page_cap') + 80;                       // exact fiscal-year totals are known, so a generous ceiling is safe
  const years: number[] = []; for (let y = fyOf(win.from); y <= fyOf(win.to); y++) years.push(y);
  for (const dept of (await enabledDepts()).filter((d) => !skipDepts.includes(d))) for (const y of years) {
    units++; const label = `${dept} FY${y}`; let cursor: string | undefined, pages = 0, got = 0, total: number | undefined, err = '';
    for (; pages < hardCap; pages++) {
      let r: Awaited<ReturnType<typeof g2xSearchRecords>> | null = null;
      for (let i = 0; i < 5 && !r; i++) { try { r = await g2xSearchRecords('forecasts', '', { filters: { agency: G2X_FORECAST_AGENCY[dept], fiscal_year: y }, limit: 50, cursor }); } catch (e) { err = (e as Error).message; await new Promise((res) => setTimeout(res, Number(process.env.FIH_G2X_RETRY_MS ?? 1500) * (i + 1))); } }
      if (!r) break; err = ''; total = r.total ?? total;
      for (const x of r.rows) { got++;
        const f = (x.facts ?? {}) as any; const org = normalizeOrg(DEPT_FULL[dept], f.office, f.agency);
        out.push({ source: 'g2x_forecast', sourceId: String(x.id), url: x.record_url, title: String(x.title ?? ''), description: String(x.summary ?? ''), department: dept, agency: org.agency, subagency: String(f.office ?? org.subagency ?? ''),
          fiscalYear: y, solBasis: 'unknown', awardBasis: 'unknown', setAside: f.set_aside, naics: f.naics_code ? String(f.naics_code) : undefined, status: f.status ? `${f.status} (FY${y} forecast)` : `FY${y} forecast`, stage: 'forecast', ...classHint(String(x.summary ?? '')), raw: x }); }
      cursor = r.nextCursor; if (!cursor) break;
    }
    totalAll += total ?? got;
    if (err) failed.push(`${label} (${got}/${total ?? '?'})`); else if (cursor) truncated.push(`${label} (${got}/${total ?? '?'})`); else { complete++; if (!got) none.push(label); }
  }
  audit?.completeness.push({ source: 'G2X forecasts', units, complete, failed: failed.length, truncated: truncated.length, failedUnits: failed, truncatedUnits: truncated });
  const status: SourceCoverage['status'] = !failed.length && !truncated.length ? 'ok' : complete === 0 ? 'failed' : 'partial';
  return { candidates: out, coverage: { source: 'G2X forecasts', status, detail: `${out.length} agency forecast records for fiscal years ${years.map((y) => 'FY' + y).join(', ')} (${totalAll} reported) across ${[...new Set(out.map((c) => c.department))].join(', ') || 'no department'}: ${units} units, ${complete} complete, ${failed.length} failed, ${truncated.length} truncated. G2X has no forecast dataset for ${none.length ? [...new Set(none.map((n) => n.split(' ')[0]))].join(', ') : 'DoD/DoW or DOJ'}; they rely on GovWin/SAM/expiring awards.${failed.length ? ' Failed: ' + failed.slice(0, 3).join(' | ') : ''}`, fetched: out.length, expected: totalAll } };
}

const SAM_ID = /\/opp\/([0-9a-f]{32})/i;
/** SAM.gov direct, with the key already stored for the app. One title search per dictionary keyword (SAM matches the title only); active notices posted in the last 12 months;
 *  department decided locally from SAM's own organisation path; relevance is then validated like every other source. */
export async function discoverSamDirect(terms: string[]): Promise<{ candidates: Candidate[]; coverage: SourceCoverage }> {
  const NAME = 'SAM.gov direct';
  if (!(await getS('pipeline.sources.sam'))) return { candidates: [], coverage: { source: NAME, status: 'skipped', detail: 'disabled in settings' } };
  if (!(await samKeyPresent())) return { candidates: [], coverage: { source: NAME, status: 'skipped', detail: 'no SAM.gov API key is stored (Settings → Data sources)' } };
  const max = await getS('pipeline.sam.max_calls'); const on = new Set(await enabledDepts()); const seen = new Map<string, Candidate>(); let calls = 0, failed = 0, capped = false, raw = 0; let stopped = '';
  const from = new Date(Date.now() - 364 * 864e5), to = new Date();
  outer: for (const term of terms) {
    for (let offset = 0; offset < 5000; offset += 1000) {
      if (calls >= max) { capped = true; break outer; }
      calls++;
      let r: Awaited<ReturnType<typeof searchSam>>;
      try { r = await searchSam({ keyword: term, postedFrom: from, postedTo: to, limit: 1000, offset }, { noCache: false }); }
      catch (e) { failed++; const se = e as SamError; if (se.status === 429 || se.status === 403 || se.status === 401) { stopped = se.status === 429 ? 'SAM.gov rate limit reached' : `SAM.gov rejected the key (HTTP ${se.status})`; break outer; } break; }
      raw += r.notices.length;
      for (const n of r.notices) {
        if (!n.active || seen.has(n.noticeId)) continue; const rd = n.responseDeadline ? new Date(n.responseDeadline) : null; if (rd && rd.getTime() < Date.now() - 864e5) continue;
        const path = String((n.raw as any)?.fullParentPathName ?? '').split('.').map((x) => x.trim()).filter(Boolean); const org = normalizeOrg(...path);
        if (!org.department || !on.has(org.department as Dept)) continue;
        const stage = String(n.type ?? n.baseType ?? ''); const released = /solicitation|combined/i.test(stage) ? toDate(n.postedDate) : null;
        seen.set(n.noticeId, { source: 'sam_notice', sourceId: n.noticeId, url: n.uiLink ?? undefined, updated: n.postedDate ?? null, solicitationNumber: n.solicitationNumber ?? undefined, title: n.title, description: '', department: org.department, agency: org.agency, subagency: org.subagency || (n.office ?? ''),
          solDate: released, solBasis: released ? 'government' : 'unknown', awardBasis: 'unknown', setAside: n.setAside ?? undefined, naics: n.naics ?? undefined, psc: n.psc ?? undefined, status: `${stage || 'Notice'}${rd ? ` – responses due ${toDate(n.responseDeadline)}` : ''}`, stage, raw: n.raw });
      }
      if (r.notices.length < 1000) break;
    }
  }
  const status: SourceCoverage['status'] = stopped || (capped && !seen.size) ? 'failed' : failed || capped ? 'partial' : 'ok';
  return { candidates: [...seen.values()], coverage: { source: NAME, status, detail: `${terms.length} keyword title searches, ${calls} request(s) (ceiling ${max}), ${raw} notices returned, ${seen.size} active in-scope notices before relevance validation${failed ? `, ${failed} failed` : ''}${capped ? '; stopped at the per-run request ceiling' : ''}${stopped ? '; ' + stopped : ''}. SAM matches titles only; the G2X notice summaries add description text.`, fetched: seen.size, calls } };
}

export async function discoverG2XNotices(kwTerms: string[]): Promise<{ candidates: Candidate[]; coverage: SourceCoverage }> {
  const st = await g2xStatus().catch(() => null);
  if (!st?.signedIn) return { candidates: [], coverage: { source: 'SAM notices via G2X', status: 'skipped', detail: 'G2X CLI is not signed in' } };
  const seen = new Map<string, Candidate>(); let failures = 0, queries = 0;
  const maxPages = 3;
  const g2xRetry = async <T,>(fn: () => Promise<T>): Promise<T> => { let last: unknown; for (let i = 0; i < 3; i++) { try { return await fn(); } catch (e) { last = e; if ((e as { retryable?: boolean }).retryable === false) break; await new Promise((r) => setTimeout(r, 1200 * (i + 1))); } } throw last; };
  const tasks = (await enabledDepts()).flatMap((dept) => kwTerms.map((term) => ({ dept, term })));
  const work = async ({ dept, term }: { dept: Dept; term: string }) => {
    queries++;
    let cursor: string | undefined;
    try {
      for (let p = 0; p < maxPages; p++) {
        const r = await g2xRetry(() => g2xSearchRecords('opportunities', term, { filters: { agency_code: G2X_DEPT_CODE[dept], active: true }, limit: 50, cursor }));
        for (const x of r.rows) {
          const f = (x.facts ?? {}) as any; const id = String(x.id); if (seen.has(id)) continue;
          const org = normalizeOrg(f.agency_name, f.office_name, f.office_code); const dod = dodaacService(f.office_code, org); const stage = String(f.notice_type ?? '');
          const released = /solicitation|combined/i.test(stage) && x.published_at ? toDate(x.published_at) : null;
          const samId = SAM_ID.exec(String(f.sam_url ?? ''))?.[1]; seen.set(id, { source: 'sam_notice', sourceId: samId ?? id, url: f.sam_url ?? x.record_url, updated: x.published_at ? String(x.published_at) : null, solicitationNumber: f.solicitation_number, title: String(x.title ?? ''), description: String(x.summary ?? ''),
            department: org.department ?? dept, agency: dod ?? org.agency, subagency: org.subagency || (f.office_code ? `Office code ${f.office_code}` : ''), solDate: released, solBasis: released ? 'government' : 'unknown', awardBasis: 'unknown',
            setAside: f.set_aside, naics: f.naics ? String(f.naics) : undefined, psc: f.psc ? String(f.psc) : undefined, status: `${stage || 'Notice'}${f.response_deadline ? ` – responses due ${toDate(f.response_deadline)}` : ''}`, stage, ...classHint(String(x.summary ?? '')), raw: x });
        }
        cursor = r.nextCursor; if (!cursor) break;
      }
    } catch { failures++; }
  };
  let ti = 0; await Promise.all(Array.from({ length: 3 }, async () => { while (ti < tasks.length) await work(tasks[ti++]); }));
  const status: SourceCoverage['status'] = failures === 0 ? 'ok' : failures >= queries ? 'failed' : 'partial';
  return { candidates: [...seen.values()], coverage: { source: 'SAM notices via G2X', status, detail: `${queries} keyword queries (all enabled departments, active notices), ${failures} failed; ${seen.size} distinct notices before relevance validation`, fetched: seen.size } };
}

/** One G2X expiring-awards query unit. Completeness is explicit: a unit is COMPLETE only when the cursor is exhausted. */
interface Unit { dept: Dept; naics: string | null; start: string; end: string; pages: number; attempt: number; floor?: number }
export interface UnitResult { rows: G2XRow[]; exhausted: boolean; error?: string }
async function pageUnit(u: Unit, maxPages: number): Promise<UnitResult> {
  const rows: G2XRow[] = []; let cursor: string | undefined;
  for (let p = 0; p < maxPages; p++) {
    let lastErr = ''; let page: Awaited<ReturnType<typeof g2xExpiringAwards>> | null = null;
    for (let i = 0; i < 5 && !page; i++) {           // up to five tries per page: "temporarily unavailable" is transient
      try { page = await g2xExpiringAwards({ agencyCode: G2X_DEPT_CODE[u.dept], start: u.start, end: u.end, naics: u.naics ? [u.naics] : undefined, obligatedMin: u.floor, cursor }); }
      catch (e) { lastErr = (e as Error).message; if ((e as { retryable?: boolean }).retryable === false) break; await new Promise((r) => setTimeout(r, Number(process.env.FIH_G2X_RETRY_MS ?? 1500) * (i + 1))); }
    }
    if (!page) return { rows, exhausted: false, error: lastErr || 'unavailable' };
    rows.push(...page.rows); cursor = page.nextCursor; if (!cursor) return { rows, exhausted: true };
  }
  return { rows, exhausted: false };
}

export async function discoverG2XExpiring(win: { from: string; to: string }, audit?: Audit): Promise<{ candidates: Candidate[]; coverage: SourceCoverage }> {
  const st = await g2xStatus().catch(() => null);
  if (!st?.signedIn) return { candidates: [], coverage: { source: 'G2X expiring awards', status: 'skipped', detail: 'G2X CLI is not signed in' } };
  const out = new Map<string, Candidate>();
  const maxPages = await getS('pipeline.g2x.max_pages'), hardCap = await getS('pipeline.g2x.hard_page_cap'); const mode = await getS('pipeline.g2x.naics_mode');
  const naicsList: (string | null)[] = mode === 'all' ? [null] : (await getS('pipeline.g2x.naics')).filter((x) => /^\d{2,6}$/.test(x));
  const months: { start: string; end: string }[] = [];
  for (let d = new Date(win.from + 'T00:00:00Z'); iso(d) < win.to;) { const n = new Date(d); n.setUTCMonth(n.getUTCMonth() + 1); const end = new Date(Math.min(n.getTime() - 864e5, new Date(win.to + 'T00:00:00Z').getTime())); months.push({ start: iso(d), end: iso(end) }); d = n; }
  const add = (r: G2XRow, dept: Dept) => {
    const h = toHolding(r, []); if (!h) return;
    const org = normalizeOrg(h.agency, DEPT_FULL[dept]);
    if (out.has(h.piid)) return; const desc = h.description || '';
    out.set(h.piid, { source: 'g2x_expiring', sourceId: h.piid, piid: h.piid, url: h.url, title: `Contract expiring: ${desc.slice(0, 110) || h.piid}`, description: desc,
      department: org.department ?? dept, agency: org.agency, subagency: org.subagency, solBasis: 'unknown', awardBasis: 'unknown', naics: h.naics, psc: h.psc, status: 'Contract expiring; no follow-on identified', stage: 'expiring',
      incumbent: { name: h.holder, uei: h.uei, piid: h.piid, parentVehicle: h.parentPiid, value: h.totalValue, valueType: 'total potential value (FPDS/G2X; ceiling, not obligations)', awardDate: h.awardDate, endDate: h.end, obligations: h.obligated, obligationsAsOf: iso(new Date()), obligationsSource: 'G2X (FPDS)', source: 'G2X (FPDS)', genId: h.genId, url: h.url },
      classHint: 'expiring_no_followon', classEvidence: 'contract expires in window; no solicitation, forecast or text evidence of a follow-on was found', raw: r });
  };
  const queue: Unit[] = (await enabledDepts()).flatMap((dept) => naicsList.flatMap((n) => months.map((m) => ({ dept, naics: n, start: m.start, end: m.end, pages: maxPages, attempt: 0 }))));
  const done = { complete: 0 }; const failedUnits: string[] = [], truncatedUnits: string[] = [], flooredUnits: string[] = []; let split = 0, retried = 0, queries = 0;
  const overflowMin = await getS('pipeline.g2x.overflow_min_obligated');
  const label = (u: Unit) => `${u.dept} ${u.naics ?? 'all NAICS'} ${u.start}..${u.end}${u.floor ? ` (obligated ≥ $${u.floor.toLocaleString('en-US')})` : ''}`;
  const retryLater: Unit[] = [];
  const work = async (u: Unit) => {
    queries++;
    const r = await pageUnit(u, u.pages);
    for (const row of r.rows) add(row, u.dept);
    if (r.exhausted) { done.complete++; if (u.floor) flooredUnits.push(label(u)); return; }
    if (r.error) { if (u.attempt < 3) { retryLater.push({ ...u, attempt: u.attempt + 1 }); retried++; } else failedUnits.push(label(u)); return; }
    // cursor not exhausted within the page budget → split (never silently truncate)
    const days = (new Date(u.end).getTime() - new Date(u.start).getTime()) / 864e5;
    if (days >= 1) { split++; const mid = iso(new Date(new Date(u.start).getTime() + Math.floor(days / 2) * 864e5)); queue.push({ ...u, end: mid, attempt: 0 }, { ...u, start: iso(new Date(new Date(mid).getTime() + 864e5)), attempt: 0 }); return; }
    if (u.pages < hardCap) { queue.push({ ...u, pages: Math.min(hardCap, u.pages * 4), attempt: 0 }); return; }
    // a single day larger than the page ceiling is almost entirely micro-purchases: re-query it for awards at/above a value floor, which is retrieved completely, and say so
    if (!u.floor && overflowMin > 0) { queue.push({ ...u, floor: overflowMin, pages: hardCap, attempt: 0 }); return; }
    truncatedUnits.push(label(u));
  };
  const drain = async () => { await Promise.all(Array.from({ length: 3 }, async () => { for (;;) { const u = queue.shift(); if (!u) return; await work(u); } })); };
  await drain();
  for (let pass = 0; pass < 3 && retryLater.length; pass++) { await new Promise((r) => setTimeout(r, Number(process.env.FIH_G2X_PASS_MS ?? 4000) * (pass + 1))); queue.push(...retryLater.splice(0)); await drain(); }
  const units = done.complete + failedUnits.length + truncatedUnits.length;
  audit?.completeness.push({ source: 'G2X expiring awards', units, complete: done.complete, failed: failedUnits.length, truncated: truncatedUnits.length, failedUnits: failedUnits.slice(0, 50), truncatedUnits: truncatedUnits.slice(0, 50), flooredUnits });
  const status: SourceCoverage['status'] = !failedUnits.length && !truncatedUnits.length ? 'ok' : done.complete === 0 ? 'failed' : 'partial';
  return { candidates: [...out.values()], coverage: { source: 'G2X expiring awards', status, detail: `${mode === 'all' ? 'all NAICS' : naicsList.length + ' NAICS codes (' + naicsList.join(', ') + ')'} × enabled departments × monthly slices: ${units} units — ${done.complete} complete, ${failedUnits.length} failed after retries, ${truncatedUnits.length} truncated, ${flooredUnits.length} complete only for awards ≥ $${overflowMin.toLocaleString('en-US')} (single days above the page ceiling${flooredUnits.length ? ': ' + flooredUnits.slice(0, 2).join(' | ') : ''}); ${split} slices split, ${retried} retried; ${out.size} distinct expiring awards before relevance validation${failedUnits.length ? '. Failed: ' + failedUnits.slice(0, 3).join(' | ') : ''}`, fetched: out.size } };
}
