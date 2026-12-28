import { g2xStatus } from '../connectors/g2x.ts';
// The daily pipeline run: discover → validate relevance → reconcile → compare with baseline → score → report → notify.
// A source outage yields a clearly labelled PARTIAL run; absence caused by an outage is never read as disappearance.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { q, getPool } from '../db/pool.ts';
import { logger } from '../util/log.ts';
import { SetupRequired } from '../util/http.ts';
import { g2xSearchRecords } from '../connectors/g2x.ts';
import { toHolding } from '../research/holders.ts';
import { findAgencies } from '../intel/agencies.ts';
import * as gw from './govwin.ts';
import { getS, setS } from './settings.ts';
import { importKeywordDoc, loadKeywords, compile, matchKeywords, isStrong, defaultCategory, defaultSynonyms } from './keywords.ts';
import { discoverGovWin, discoverG2XForecasts, discoverG2XNotices, discoverG2XExpiring, discoverSamDirect, enrichGovWin, windowFor, iso } from './sources.ts';
import { upsert, unchangedInGovWin, type Db } from './store.ts';
import { assess, type CaptureConfig } from './capture.ts';
import { scoreOpportunity, type AgencyStat } from './priority.ts';
import { fromGovWin } from './normalize.ts';
import { normalizeOrg } from './scope.ts';
import { buildWorkbook, type ReportMeta } from './report.ts';
import { Audit } from './audit.ts';
import { deriveRelease, isVehicleCeiling } from './derive.ts';
import { discoverAPFS } from './apfs.ts';
import { discoverGsaForecast } from './gsa.ts';
import { loadImportCandidates } from './imports.ts';
import { linkPredecessors } from './predecessor.ts';
import { enrichFboNotices, suggestPredecessors } from './enrich-extra.ts';
import { vulnerabilityIndicators } from './indicators.ts';
import { bucket as bucketLabel } from './report.ts';
import type { Candidate, SourceCoverage } from './types.ts';

export const KEYWORD_DOC_DEFAULT = process.env.FIH_KEYWORDS_DOCX ?? '';
const LOCK = 727001;

export interface RunOpts { trigger?: string; dryRun?: boolean; now?: Date; skipGovWinVerify?: boolean; only?: ('govwin' | 'g2x')[]; enrichCap?: number }
export interface RunSummary { runId: number | null; status: 'complete' | 'partial' | 'failed'; dryRun: boolean; file: string | null; counts: Record<string, number>; coverage: SourceCoverage[]; log: string[]; validation?: unknown }

async function ensureKeywords(log: string[]) {
  const n = Number((await q(`select count(*) n from pipeline_keyword`)).rows[0].n);
  if (n) return;
  if (!existsSync(KEYWORD_DOC_DEFAULT)) {   // no keyword document supplied: start from the example list, then edit it under Pipeline → Keywords
    for (const term of readFileSync(join(import.meta.dirname, '../../config/keywords.example.txt'), 'utf8').split('\n').map((t) => t.trim()).filter(Boolean)) await q(`insert into pipeline_keyword(term, category, synonyms) values ($1,$2,$3) on conflict (term) do nothing`, [term, defaultCategory(term), defaultSynonyms(term)]);
    return;
  }
  const r = await importKeywordDoc(KEYWORD_DOC_DEFAULT); log.push(`Imported ${r.read} keywords from the DOCX (${r.added} new)`);
}

const textOf = (o: any) => [o.title, o.description, o.fields?.other].filter(Boolean).join(' \n ');

export async function runPipeline(o: RunOpts = {}): Promise<RunSummary> {
  const now = o.now ?? new Date(); const today = iso(now); const dry = !!o.dryRun;
  const log: string[] = []; const L = (m: string) => { log.push(`${new Date().toISOString().slice(11, 19)} ${m}`); logger.info('pipeline: ' + m); };
  const pool = await getPool();
  const lockClient = await pool.connect();
  const got = (await lockClient.query(`select pg_try_advisory_lock($1) ok`, [LOCK])).rows[0].ok;
  if (!got) { lockClient.release(); throw new Error('a pipeline run is already in progress'); }
  // holding the lock proves no other run is alive, so any row still 'running' is left over from a crashed/stopped process
  const stale = await lockClient.query(`update pipeline_run set status='failed', finished_at=now(), error='abandoned: the process stopped before this run finished' where status='running' returning id`);
  if (stale.rowCount) logger.warn('pipeline: marked abandoned runs failed', { ids: stale.rows.map((r: any) => r.id) });
  const txClient = dry ? await pool.connect() : null;
  if (txClient) await txClient.query('begin');
  const db: Db = txClient ? { query: (t, p) => txClient.query(t, p as any[]) as any } : { query: (t, p) => q(t, p) as any };
  let runId = 0; const coverage: SourceCoverage[] = []; const counts: Record<string, number> = {};
  try {
    await ensureKeywords(log);
    const months = await getS('pipeline.window_months'); const win = windowFor(now, months);
    const lastSync = (await q(`select value from setting where key='pipeline.govwin.last_sync'`)).rows[0]?.value as string | undefined;
    const mode: 'backfill' | 'incremental' = lastSync ? 'incremental' : 'backfill';
    const baseline = (await db.query(`select id, status from pipeline_run where dry_run=false and status in ('complete','partial') order by (status='complete') desc, started_at desc limit 1`)).rows[0];
    runId = (await db.query(`insert into pipeline_run(trigger, dry_run, window_from, window_to, mode, baseline_run_id) values ($1,$2,$3,$4,$5,$6) returning id`, [o.trigger ?? 'manual', dry, win.from, win.to, mode, baseline?.id ?? null])).rows[0].id;
    L(`Run ${runId} (${dry ? 'DRY RUN' : o.trigger ?? 'manual'}) window ${win.from} → ${win.to}; GovWin mode ${mode}${baseline ? `; baseline run ${baseline.id} (${baseline.status})` : '; no baseline yet'}`);

    const kws = await loadKeywords(true); const compiled = compile(kws); const threshold = await getS('pipeline.relevance_threshold');
    L(`${kws.length} enabled keywords`);
    const since = lastSync ? iso(new Date(new Date(lastSync).getTime() - 864e5)) : '01/01/1900';

    // ── discovery (GovWin and G2X in parallel; each reports its own coverage) ──
    const audit0 = new Audit();
    const apfs = !o.only?.length ? await discoverAPFS(win) : { candidates: [] as Candidate[], coverage: { source: 'APFS forecast', status: 'skipped' as const, detail: 'not selected for this run (batch run)' } };
    const useGov = !o.only?.length || o.only.includes('govwin'), useG2x = !o.only?.length || o.only.includes('g2x');
    const govP = !useGov ? Promise.resolve({ candidates: [] as Candidate[], coverage: { source: 'GovWin IQ', status: 'skipped' as const, detail: 'not selected for this run (batch run)' } }) : discoverGovWin({ mode, from: win.from, to: win.to, since }, !dry, kws.map((k) => k.term));
    const g2xP = (async () => {
      const out: Candidate[] = []; const cov: SourceCoverage[] = [];
      // G2X is an optional, bring-your-own subscription: without a sign-in the source is skipped, not reported as a failure.
      if (useG2x && await getS('pipeline.sources.g2x') && !(await g2xStatus()).signedIn) cov.push({ source: 'G2X', status: 'skipped', detail: 'not connected (optional): run `npx govcon login` with your own G2X account' });
      else if (useG2x && await getS('pipeline.sources.g2x')) {
        const f = await discoverG2XForecasts(win, audit0, apfs.coverage.status === 'ok' ? ['DHS'] : []); out.push(...f.candidates); cov.push(f.coverage);
        const n = await discoverG2XNotices(kws.map((k) => k.term)); out.push(...n.candidates); cov.push(n.coverage);
        const e = await discoverG2XExpiring(win, audit0); out.push(...e.candidates); cov.push(e.coverage);
      } else cov.push({ source: 'G2X', status: 'skipped', detail: useG2x ? 'disabled in settings' : 'not selected for this run (GovWin batch run)' });
      return { out, cov };
    })();
    const [gwr, g2x] = await Promise.all([govP, g2xP]);
    coverage.push(gwr.coverage, apfs.coverage, ...g2x.cov);
    let importCands: Candidate[] = [];
    if (!o.only?.length) {
      const imp = await loadImportCandidates(); importCands = imp.candidates;
      coverage.push({ source: 'Imported lists', status: 'ok', detail: imp.lists.length ? `${imp.candidates.length} task orders from ${imp.lists.length} supplied list(s): ${imp.lists.map((l) => `${l.name} (imported ${l.importedAt.slice(0, 10)})`).join('; ')}` : 'no lists imported', fetched: imp.candidates.length });
    }
    const samDirect = !o.only?.length ? await discoverSamDirect(kws.map((k) => k.term)) : { candidates: [] as Candidate[], coverage: { source: 'SAM.gov direct', status: 'skipped' as const, detail: 'not selected for this run (batch run)' } };
    coverage.push(samDirect.coverage);
    const gsa = !o.only?.length ? await discoverGsaForecast() : { candidates: [] as Candidate[], coverage: { source: 'GSA Acquisition Gateway forecast', status: 'skipped' as const, detail: 'not selected for this run (batch run)' } };
    coverage.push(gsa.coverage);
    const all = [...gwr.candidates, ...apfs.candidates, ...gsa.candidates, ...g2x.out, ...samDirect.candidates, ...importCands];
    counts.discovered = all.length;
    for (const c of coverage) L(`${c.source}: ${c.status} — ${c.detail}`);

    // ── scope + relevance validation ──
    const th = { dateDays: await getS('pipeline.thresholds.date_shift_days'), valuePct: await getS('pipeline.thresholds.value_change_pct') };
    const keep: { c: Candidate; m: ReturnType<typeof matchKeywords> }[] = [];
    const audit = audit0; audit.thresholds = { relevance: threshold, minValue: (await getS('pipeline.min_value_usd')) ?? null, productPscScore: 60 };
    let outOfScope = 0, noMatch = 0, droppedDup = 0; const seenKey = new Set<string>();
    const strongOnly = (await getS('pipeline.relevance.evidence')) === 'strong'; const longRange = await getS('pipeline.review.long_range_tech'); const naicsOnly = await getS('pipeline.review.naics_only'); const naicsList = new Set(await getS('pipeline.g2x.naics'));
    const otherForecasts = await getS('pipeline.scope.other_agency_forecasts'); const forecastNaics = await getS('pipeline.review.forecast_naics');
    const exclude = ((await getS('pipeline.scope.exclude')) as string[]).map((x) => x.toLowerCase());
    // one prefetch instead of a lookup per record: records already stored as active, keyed by source
    const stored = new Map<string, number>(); for (const r of (await db.query(`select s.source, s.source_id, o.id from pipeline_source_record s join pipeline_opp o on o.id=s.opp_id where o.lifecycle='active'`)).rows) stored.set(`${r.source}:${r.source_id}`, r.id);
    for (const c of all) {
      const f = audit.funnel(c.source); f.discovered++;
      const org = normalizeOrg(c.department ?? '', c.agency, c.subagency);
      audit.agency({ department: org.department, agency: org.agency || c.agency }).discovered++;
      const otherAgency = !org.department && c.source === 'gsa_forecast' && !!c.department && otherForecasts;     // another agency's own forecast: kept (department = the agency) but only if it matches the keywords
      if (!org.department && !otherAgency) { outOfScope++; f.out_of_scope++; continue; }
      if (org.department && exclude.includes(org.agency.toLowerCase())) { outOfScope++; f.excluded_component++; continue; }
      if (org.department) c.department = org.department;
      const k = `${c.source}:${c.sourceId}`; if (seenKey.has(k)) { droppedDup++; f.duplicate_in_run++; continue; } seenKey.add(k);
      let m = matchKeywords({ title: c.title, description: c.description, other: c.other }, compiled, threshold);
      if (m.tier === 'qualifying' && strongOnly && !c.userRelevant && !isStrong(m)) { m = { ...m, tier: 'review', rationale: `${m.rationale}; a single description-only mention is weak evidence — kept for review` }; f.review_weak_evidence++; keep.push({ c, m }); continue; }
      if (c.userRelevant && m.tier !== 'qualifying') { m = { ...m, tier: 'qualifying', score: Math.max(m.score, 45), rationale: `${m.matched.length ? m.rationale + '; ' : ''}flagged "Keyword Mentioned = Y" in the supplied list` }; }
      if (m.tier === 'none' && naicsOnly && c.source === 'g2x_expiring' && c.naics && naicsList.has(c.naics)) { m = { ...m, tier: 'review', score: 0, rationale: `NAICS ${c.naics} (configured IT/professional services) but no dictionary keyword in the award description` }; f.review_low_score++; keep.push({ c, m }); continue; }
      if (m.tier === 'none' && forecastNaics && /^(apfs_forecast|gsa_forecast|g2x_forecast)$/.test(c.source) && c.naics && naicsList.has(c.naics) && !(otherAgency)) { m = { ...m, tier: 'review', score: 0, rationale: `forecast in configured IT NAICS ${c.naics} but no dictionary keyword in its title or description — kept for review, not in the report body` }; f.review_low_score++; keep.push({ c, m }); continue; }
      if (m.tier === 'none' && c.source === 'govwin') {
        const idx = c.gwTerms?.length ?? 0;
        const d = c.solDate ?? c.awardDate; const monthsOut = d ? (new Date(d).getTime() - now.getTime()) / (30.44 * 864e5) : -1;
        const techSig = /^(5415\d\d|518210|541330|541690|541715)$/.test(c.naics ?? '') || /information technology/i.test(c.other ?? '');
        if (idx) { m = { ...m, tier: 'review', score: 20, rationale: `GovWin full-text index matched ${(c.gwTerms ?? []).map((t) => `"${t}"`).join(', ')} (not found in the title/description held)` }; f.review_low_score++; keep.push({ c, m }); continue; }
        if (longRange && techSig && monthsOut >= 12) { m = { ...m, tier: 'review', score: 15, rationale: 'long-range forecast (12–24 months) with an IT NAICS/requirement but thin text; kept for review' }; f.review_low_score++; keep.push({ c, m }); continue; }
      }
      if (m.tier === 'none') {
        noMatch++; f.no_keyword_match++; audit.noteNearMiss(c.source, c.title, `${c.title} ${c.description ?? ''}`, !!m.suppressedAcronym, c.naics);
        const exId = stored.get(k);
        if (exId) { await db.query(`update pipeline_opp set lifecycle='no_longer_matched', updated_at=now() where id=$1 and lifecycle='active'`, [exId]); await db.query(`insert into pipeline_change(run_id, opp_id, kind, evidence) values ($1,$2,'no_longer_matched','record is still returned by its source but no longer matches any enabled keyword')`, [runId, exId]); }
        continue;
      }
      if (/^\d{2,4}$/.test(String(c.psc ?? '')) && m.score < 60) { m.tier = 'review'; f.review_product_psc++; }        // numeric PSC = supplies; a single keyword mention is not enough
      else if (m.tier === 'review') f.review_low_score++;
      else f.qualifying++;
      keep.push({ c, m });
    }
    const minV = await getS('pipeline.min_value_usd');
    const filtered = minV ? keep.filter((x) => { const ok = x.c.valueUsd == null || x.c.valueUsd >= minV; if (!ok) audit.funnel(x.c.source).below_min_value++; return ok; }) : keep;
    for (const { c, m } of filtered) { const a = audit.agency(c); if (m.tier === 'qualifying') a.qualifying++; else a.review++; audit.bin(m.score, m.tier === 'qualifying' ? 'qualifying' : 'review'); for (const t of m.matched) audit.byKeyword[t] = (audit.byKeyword[t] ?? 0) + 1; }
    counts.out_of_scope = outOfScope; counts.no_keyword_match = noMatch; counts.matched = filtered.length;
    L(`${all.length} discovered → ${outOfScope} outside DoD/DoW+DHS, ${noMatch} without keyword evidence, ${filtered.length} candidates`);

    // ── selective enrichment (GovWin quota-aware) ──
    const toEnrich: Candidate[] = [];
    for (const { c } of filtered) if (c.source === 'govwin' && !(await unchangedInGovWin(db, c))) toEnrich.push(c);
    // backlog: stored GovWin records never enriched (deferred by the per-run call cap on an earlier run), oldest first
    const cap = o.enrichCap ?? await getS('pipeline.govwin.enrich_per_run');
    if (toEnrich.length < cap && gwr.coverage.status !== 'failed' && gwr.coverage.status !== 'skipped') {
      const have = new Set(filtered.map((x) => x.c.sourceId));
      const back = (await db.query(`select s.source_id, s.payload, o.department, o.agency, o.subagency from pipeline_opp o join pipeline_source_record s on s.opp_id=o.id and s.source='govwin' where o.lifecycle='active' and (o.fields->>'enriched_at') is null order by o.first_discovered limit $1`, [cap - toEnrich.length])).rows;
      for (const b of back) { if (have.has(b.source_id)) continue; const c = fromGovWin(b.payload); c.department = b.department; c.agency = b.agency; c.subagency = b.subagency; const m = matchKeywords({ title: c.title, description: c.description, other: c.other }, compiled, threshold); if (m.tier === 'none') continue; filtered.push({ c, m }); toEnrich.push(c); }
    }
    if (toEnrich.length) {
      const e = await enrichGovWin(toEnrich, cap);
      counts.govwin_enriched = e.enriched; counts.govwin_enrich_deferred = e.skipped; counts.govwin_enrich_errors = e.errors;
      L(`GovWin enrichment: ${e.enriched} enriched, ${e.skipped} deferred to later runs (call cap), ${e.errors} errors${e.stopped ? '; stopped: ' + e.stopped : ''}`);
      if (e.stopped) { const g = coverage.find((x) => x.source === 'GovWin IQ'); if (g && g.status === 'ok') { g.status = 'partial'; g.detail += ` | enrichment stopped: ${e.stopped}`; } }
    }

    // ── reconcile + store ──
    let created = 0, changed = 0; const touched = new Set<number>();
    for (const { c, m } of filtered) {
      const already = (await db.query(`select 1 from pipeline_opp where id = (select opp_id from pipeline_source_record where source=$1 and source_id=$2) and last_seen_run=$3`, [c.source, c.sourceId, runId])).rowCount;
      const r = await upsert(db, c, runId, th);
      { const f = audit.funnel(c.source); if (r.created) f.new_opportunities++; else { f.merged_into_existing++; if (r.via !== 'source id') f.merged_cross_source++; } }
      const mergedInRun = touched.has(r.id); touched.add(r.id);
      if (r.created) created++;
      for (const ch of mergedInRun || already ? [] : r.changes) { if (ch.field !== 'record') changed++; await db.query(`insert into pipeline_change(run_id, opp_id, kind, field, old_value, new_value, evidence, material) values ($1,$2,$3,$4,$5,$6,$7,$8)`, [runId, r.id, ch.field === 'record' ? 'new' : 'changed', ch.field === 'record' ? null : ch.field, ch.old, ch.new, `${c.source} record ${c.sourceId}${c.updated ? ' updated ' + c.updated : ''}`, ch.material]); }
      await db.query(`update pipeline_opp set review_state = case when $2 = 'review' and review_state <> 'dismissed' then 'review' when $2 = 'qualifying' and review_state = 'review' then 'none' else review_state end where id=$1`, [r.id, m.tier]);
    }
    counts.new = created; counts.changed_fields = changed; counts.touched = touched.size;

    counts.predecessor_checked = 0;
    if (useG2x && await getS('pipeline.sources.g2x')) { const pl = await linkPredecessors(db, 40); counts.predecessor_checked = pl.checked; counts.predecessor_linked = pl.linked; counts.predecessor_confirmed = pl.confirmed; L(`Predecessor contracts cited in notices: ${pl.checked} looked up in FPDS, ${pl.linked} found, ${pl.confirmed} confirmed as incumbent/current`); }

    // ── GovWin-linked SAM notices (maturity) and explainable possible-predecessor suggestions ──
    if (useGov && coverage.find((c) => c.source === 'GovWin IQ')?.status === 'ok') { const fb = await enrichFboNotices(db, Math.min(120, await getS('pipeline.govwin.enrich_per_run'))); counts.fbo_checked = fb.checked; counts.fbo_with_notices = fb.withNotices; if (fb.checked) L(`GovWin-linked SAM notices: ${fb.checked} opportunities checked, ${fb.withNotices} have notices${fb.stopped ? '; stopped: ' + fb.stopped : ''}`); }
    if (useG2x && await getS('pipeline.sources.g2x')) { const sp = await suggestPredecessors(db, 40); counts.predecessor_suggestions_checked = sp.checked; counts.predecessor_suggestions = sp.suggested; if (sp.checked) L(`Possible predecessors for opportunities without an identified incumbent: ${sp.checked} searched in FPDS, ${sp.suggested} suggested for review`); }

    // ── official obligations for incumbents (G2X/FPDS) ──
    { const f = await fillOfficialObligations(db, (await getS('pipeline.sources.g2x')) && !o.only?.length || o.only?.includes('g2x') ? 150 : 0); counts.fpds_looked_up = f.looked; counts.obligations_filled = f.found; counts.fpds_confirmed = f.confirmed; if (f.looked) L(`FPDS verification of GovWin-linked contracts: ${f.looked} looked up, ${f.found} found, ${f.confirmed} upgraded to confirmed recompete`); }

    // ── rescore every active opportunity (timing depends on today; keywords on the merged text) ──
    const rescored = await rescoreAll(db, today, compiled, threshold);
    counts.rescored = rescored;

    // ── probable matches for human review (never auto-merged) ──
    counts.link_reviews = await probableMatches(db, runId);

    // ── lifecycle, disappearance logic, verification sweep ──
    const lc = await updateLifecycle(db, runId, win.to, today, coverage, !!o.skipGovWinVerify);
    Object.assign(counts, lc);

    // ── snapshots (only when forecast-relevant fields changed) ──
    counts.snapshots = await snapshots(db, runId);

    // ── status, report ──
    const bad = coverage.filter((c) => c.status !== 'ok' && !/disabled in settings|not selected for this run/.test(c.detail));
    const status: RunSummary['status'] = coverage.every((c) => c.status === 'failed' || c.status === 'skipped') ? 'failed' : bad.length ? 'partial' : 'complete';
    audit.freshness = (await db.query(`select source, max(fetched_at) last, max(update_date) newest, count(*) n from pipeline_source_record group by source`)).rows.map((r: any) => ({ source: r.source, lastRetrieved: r.last ? new Date(r.last).toISOString() : null, newestSourceUpdate: r.newest ? new Date(r.newest).toISOString() : null, records: Number(r.n) }));
    for (const o of (await db.query(`select sol_date, award_date, fields, incumbent from pipeline_opp where lifecycle='active' and review_state not in ('review','dismissed')`)).rows) { audit.byBucket[bucketLabel(o, today)] = (audit.byBucket[bucketLabel(o, today)] ?? 0) + 1; const ab = bucketLabel({ sol_date: o.award_date, award_date: null, fields: {}, incumbent: {} }, today); audit.byAwardBucket[ab] = (audit.byAwardBucket[ab] ?? 0) + 1; }
    const meta: ReportMeta = { runId, asOf: now, status, coverage, windowFrom: win.from, windowTo: win.to, mode, baselineRunId: baseline?.id ?? null, baselineStatus: baseline?.status ?? null, dry, counts, exportRights: await getS('pipeline.export_rights'), thresholds: th, audit: audit.toJSON() };
    const rep = await buildWorkbook(db, meta);
    counts.report_rows = rep.rows;
    L(`Report ${rep.file} (${rep.rows} opportunities, ${(rep.bytes / 1024).toFixed(0)} KB); validation ${rep.validation.ok ? 'passed' : 'FAILED: ' + rep.validation.problems.join('; ')}`);
    await db.query(`update pipeline_run set finished_at=now(), status=$2, coverage=$3, counts=$4, report_file=$5, report_bytes=$6, log=$7, audit=$8 where id=$1`, [runId, status, JSON.stringify(coverage), JSON.stringify(counts), rep.file, rep.bytes, JSON.stringify(log), JSON.stringify(audit.toJSON())]);
    if (!dry) {
      const gov = coverage.find((c) => c.source === 'GovWin IQ');
      if (gov?.status === 'ok') await setS('pipeline.govwin.last_sync' as any, now.toISOString());
      if (gov?.status === 'ok' && mode === 'backfill') await q(`delete from setting where key='pipeline.govwin.checkpoint'`);
    }
    const summary: RunSummary = { runId, status, dryRun: dry, file: rep.file, counts, coverage, log, validation: rep.validation };
    if (txClient) { await txClient.query('rollback'); }
    return summary;
  } catch (e) {
    if (txClient) await txClient.query('rollback').catch(() => {});
    if (runId && !dry) await q(`update pipeline_run set finished_at=now(), status='failed', error=$2, log=$3, coverage=$4 where id=$1`, [runId, (e as Error).message.slice(0, 500), JSON.stringify(log), JSON.stringify(coverage)]).catch(() => {});
    throw e;
  } finally {
    txClient?.release();
    await lockClient.query(`select pg_advisory_unlock($1)`, [LOCK]).catch(() => {}); lockClient.release();
  }
}

export async function captureConfig(): Promise<CaptureConfig> {
  return { weights: await getS('pipeline.weights'), certifications: await getS('pipeline.company.certifications'), vehicles: await getS('pipeline.company.vehicles'), pastPerformance: await getS('pipeline.company.past_performance'), companyName: 'the company' };
}

function gapsFor(o: any): string[] {
  const g: string[] = [];
  if (!o.sol_date && o.fields?.derived_release) g.push(`Release date is DERIVED (${o.fields.derived_release} = incumbent contract expiration − ${o.fields.derived_lead_months ?? 6} months); not a government or analyst date`);
  else if (!o.sol_date) g.push(o.fields?.fiscalYear ? `Only fiscal year known (FY${o.fields.fiscalYear}); release month not published` : 'Solicitation release date unknown');
  else if (o.sol_date_basis === 'deltek_estimate') g.push('Release date is a Deltek analyst estimate, not government-confirmed');
  if (!o.award_date) g.push('Approximate award date unknown');
  if (o.value_kind === 'vehicle_ceiling') g.push('Value is a contract-vehicle ceiling (GWAC/IDIQ/multiple-award): shown for reference, not counted in pipeline totals');
  else if (o.value_usd == null) g.push('Estimated opportunity value not available');
  if (!o.set_aside) g.push('Competition type / set-aside not stated (informational)');
  if (!o.vehicle && /task|order|bpa/i.test(o.instrument ?? '')) g.push('Contract vehicle not identified for a task/delivery order (informational)');
  if (o.classification === 'unknown') g.push('New vs recompete not determinable from available sources');
  if (['possible_followon', 'likely_recompete'].includes(o.classification) && !o.incumbent?.name) g.push('Recompete suspected but incumbent not identified');
  if (o.fields?.possible_predecessors?.length) { const p = o.fields.possible_predecessors[0]; g.push(`Possible predecessor (unconfirmed hypothesis): ${p.holder}, contract ${p.piid}, ends ${p.end ?? 'unknown'}`); }
  if (o.classification === 'expiring_no_followon') g.push('Contract approaching expiration; no solicitation, forecast or notice citing it was found (expiration alone does not prove a recompete)');
  if (o.incumbent?.name && o.incumbent.obligations == null) g.push('Incumbent obligations not retrieved from an official source');
  if ((o.fields?.conflicts?.length ?? 0) > 0) g.push(`${o.fields.conflicts.length} source conflict(s) retained — see Data Quality`);
  if (!(o.sources ?? []).includes('govwin')) g.push('Not (yet) visible in GovWin; GovWin forecast/analyst data absent');
  if ((o.sources ?? []).includes('govwin') && !(o.sources ?? []).includes('sam_notice')) g.push('Not visible in SAM.gov notices (absence does not prove the forecast is false)');
  return g;
}
function confidenceOf(o: any): string {
  const src: string[] = o.sources ?? [];
  if (src.length >= 2 && (o.sol_date_basis === 'government' || o.sol_date_basis === 'government_estimate' || (o.fields?.conflicts?.length ?? 0) === 0)) return 'High';
  if (src.includes('govwin') && o.sol_date) return o.sol_date_basis === 'deltek_estimate' ? 'Medium' : 'High';
  if (src.includes('sam_notice')) return 'Medium';
  return 'Low';
}

/** FPDS verification (via G2X) of the contract(s) GovWin links to an opportunity: fills official obligations/UEI/end date, and upgrades a
 *  "likely" recompete to "confirmed" when the official record exists and agrees with GovWin on the awardee or the end date. */
export async function fillOfficialObligations(db: Db, cap: number): Promise<{ looked: number; found: number; confirmed: number }> {
  const rows = (await db.query(`select id, incumbent, classification, fields from pipeline_opp where lifecycle='active' and incumbent ? 'piid' and (incumbent->>'obligationsSource') is null and incumbent->>'source' ~ '^(GovWin|APFS)' and coalesce((fields->>'fpds_checked_at'),'') = '' order by first_discovered desc limit $1`, [cap])).rows;
  let found = 0, confirmed = 0;
  for (const r of rows) {
    let h: ReturnType<typeof toHolding> = null;
    for (const key of [String(r.incumbent.piid).split(' / ')[0], r.incumbent.parentVehicle].filter(Boolean) as string[]) {
      try { const res = await g2xSearchRecords('contracts', key, { limit: 5 }); h = res.rows.map((x) => toHolding(x, [])).find((x) => x && x.piid === key) ?? null; } catch { h = null; }
      if (h) break;
    }
    await db.query(`update pipeline_opp set fields = jsonb_set(fields, '{fpds_checked_at}', to_jsonb($2::text)) where id=$1`, [r.id, new Date().toISOString()]);
    if (!h) continue;
    found++;
    await db.query(`update pipeline_opp set incumbent = incumbent || $2::jsonb where id=$1`, [r.id, JSON.stringify({ obligations: h.obligated, obligationsAsOf: iso(new Date()), obligationsSource: 'G2X (FPDS)', uei: r.incumbent.uei ?? h.uei, genId: h.genId, fpdsHolder: h.holder, fpdsEnd: h.end ?? null, endDate: r.incumbent.endDate ?? h.end })]);
    const nameOk = !!r.incumbent.name && String(r.incumbent.name).toLowerCase().split(/;\s*/).some((n) => { const t = n.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 3)[0]; return !!t && h!.holder.toLowerCase().includes(t); });
    if (r.classification === 'likely_recompete' && (nameOk || (h.end && r.incumbent.endDate && h.end === r.incumbent.endDate))) {
      await db.query(`update pipeline_opp set classification='confirmed_recompete', fields = jsonb_set(fields, '{classEvidence}', to_jsonb($2::text)) where id=$1`, [r.id, `GovWin links contract ${r.incumbent.piid}; the official FPDS record exists and agrees (${nameOk ? 'awardee ' + h.holder : 'end date ' + h.end})`]); confirmed++;
    }
  }
  return { looked: rows.length, found, confirmed };
}

const tok = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((t) => t.length > 3 && !STOP.has(t)));
const STOP = new Set(['services', 'support', 'system', 'systems', 'contract', 'program', 'solution', 'solutions', 'recompete', 'candidate', 'enterprise', 'technology', 'information', 'department', 'federal', 'management']);
async function probableMatches(db: Db, runId: number): Promise<number> {
  const a = (await db.query(`select id, title, agency, naics, sources, department from pipeline_opp where first_discovered > now() - interval '3 days' or last_seen_run=$1`, [runId])).rows;
  let n = 0;
  for (const x of a) {
    if (!(x.sources ?? []).every((s: string) => s === 'g2x_expiring' || s === 'g2x_forecast')) continue;
    const cands = (await db.query(`select id, title, primary_url from pipeline_opp where id <> $1 and agency=$2 and ('govwin' = any(sources) or 'sam_notice' = any(sources)) and not (sources && $3::text[])`, [x.id, x.agency, x.sources])).rows;
    const tx = tok(x.title);
    for (const c of cands) {
      const tc = tok(c.title); const inter = [...tx].filter((t) => tc.has(t)).length; const j = inter / Math.max(1, new Set([...tx, ...tc]).size);
      if (inter >= 3 && j >= 0.35) {
        const ex = await db.query(`select 1 from pipeline_link_review where opp_id=$1 and candidate=$2`, [x.id, String(c.id)]);
        if (!ex.rowCount) { await db.query(`insert into pipeline_link_review(opp_id, candidate, candidate_url, reason, score) values ($1,$2,$3,$4,$5)`, [x.id, String(c.id), c.primary_url, `Title overlap ${(j * 100).toFixed(0)}% with "${String(c.title).slice(0, 90)}" in the same agency; not merged — needs identifier evidence (PIID/solicitation number)`, j]); n++; }
      }
    }
  }
  return n;
}

async function updateLifecycle(db: Db, runId: number, windowTo: string, today: string, coverage: SourceCoverage[], skipVerify: boolean): Promise<Record<string, number>> {
  const out: Record<string, number> = { awarded: 0, cancelled: 0, out_of_window: 0, returned: 0, no_longer_matched: 0, unverified_absent: 0, source_removed: 0, verified: 0 };
  const log = async (id: number, kind: string, evidence: string, field?: string, o?: string | null, n?: string | null) => db.query(`insert into pipeline_change(run_id, opp_id, kind, field, old_value, new_value, evidence) values ($1,$2,$3,$4,$5,$6,$7)`, [runId, id, kind, field ?? 'lifecycle', o ?? null, n ?? kind, evidence]);
  // derive lifecycle from source-stated status and dates
  const rows = (await db.query(`select id, status, lifecycle, sol_date, award_date, fields from pipeline_opp where lifecycle in ('active','awarded','cancelled','out_of_window')`)).rows;
  for (const r of rows) {
    let next = 'active'; const st = String(r.status ?? '');
    if (/cancel/i.test(st)) next = 'cancelled'; else if (/\bawarded\b|\bwon\b/i.test(st)) next = 'awarded';
    else { const ds = [r.sol_date, r.award_date].filter(Boolean).map((d: any) => iso(new Date(d))); if (ds.length && ds.every((d: string) => d > windowTo)) next = 'out_of_window'; }
    if (next !== r.lifecycle) {
      await db.query(`update pipeline_opp set lifecycle=$2, updated_at=now() where id=$1`, [r.id, next]);
      const kind = next === 'active' ? 'returned' : next; out[kind] = (out[kind] ?? 0) + 1;
      await log(r.id, kind, next === 'out_of_window' ? 'all known milestone dates now fall after the reporting window (not a cancellation)' : `source status is "${st}"`, 'lifecycle', r.lifecycle, next);
    }
  }
  // G2X-only records absent from a COMPLETE source listing → "no longer matches"; absent from a partial one → unverified, status unchanged
  for (const [src, name] of [['g2x_expiring', 'G2X expiring awards'], ['g2x_forecast', 'G2X forecasts'], ['apfs_forecast', 'APFS forecast'], ['gsa_forecast', 'GSA Acquisition Gateway forecast'], ['imported_list', 'Imported lists']] as const) {
    const cov = coverage.find((c) => c.source === name || c.source.startsWith(name.split(' ')[0] + ' ' + name.split(' ')[1]));
    const absent = (await db.query(`select id from pipeline_opp where lifecycle='active' and sources = array[$1]::text[] and (last_seen_run is distinct from $2)`, [src, runId])).rows;
    for (const r of absent) {
      if (cov?.status === 'ok') { await db.query(`update pipeline_opp set lifecycle='no_longer_matched', updated_at=now() where id=$1`, [r.id]); await log(r.id, 'no_longer_matched', `not returned by ${name} although that source listing completed; this is not evidence of cancellation`); out.no_longer_matched++; }
      else out.unverified_absent++;
    }
  }
  if (skipVerify) return out;
  // GovWin verification sweep: re-read the stalest active records directly (10 per call) before concluding anything
  if (coverage.find((c) => c.source === 'GovWin IQ')?.status === 'ok' || coverage.find((c) => c.source === 'GovWin IQ')?.status === 'partial') {
    const stale = (await db.query(`select id, govwin_id from pipeline_opp where govwin_id is not null and lifecycle in ('active','out_of_window') order by coalesce((fields->>'last_verified')::timestamptz, 'epoch') asc limit 100`)).rows;
    for (let i = 0; i < stale.length; i += 10) {
      const batch = stale.slice(i, i + 10);
      try {
        const got = await gw.getOpportunities(batch.map((b: any) => b.govwin_id));
        const byId = new Map(got.map((g: any) => [String(g.id), g]));
        for (const b of batch) {
          const g = byId.get(String(b.govwin_id));
          if (g) { const c = fromGovWin(g); const th = { dateDays: await getS('pipeline.thresholds.date_shift_days'), valuePct: await getS('pipeline.thresholds.value_change_pct') }; const r = await upsert(db, { ...c, department: undefined as any }, runId, th).catch(() => null); void r; out.verified++; }
          else { await log(b.id, 'disappeared_unverified', 'record not returned by direct GovWin ID lookup; reason unconfirmed (no access, removal or transient)'); out.unverified_absent++; }
          await db.query(`update pipeline_opp set fields = jsonb_set(fields,'{last_verified}', to_jsonb($2::text)) where id=$1`, [b.id, new Date().toISOString()]);
        }
      } catch (e) {
        if (e instanceof gw.BudgetExceeded || e instanceof gw.RateLimited) break;
        if (e instanceof gw.GovWinError && /noAccess|not found/i.test(`${e.logref} ${e.message}`)) { for (const b of batch) { await db.query(`update pipeline_opp set lifecycle='unavailable', updated_at=now() where id=$1`, [b.id]); await log(b.id, 'source_removed', `GovWin reports no access / record unavailable (${e.logref ?? e.message})`); out.source_removed++; } }
      }
    }
  }
  return out;
}

async function snapshots(db: Db, runId: number): Promise<number> {
  const rows = (await db.query(`select id, sol_date, sol_date_basis, award_date, award_date_basis, value_usd, set_aside, vehicle, instrument, status, classification, fields->>'fiscalYear' fy from pipeline_opp where lifecycle in ('active','awarded','out_of_window')`)).rows;
  let n = 0;
  for (const r of rows) {
    const f = { sol_date: r.sol_date ? iso(new Date(r.sol_date)) : null, sol_basis: r.sol_date_basis, award_date: r.award_date ? iso(new Date(r.award_date)) : null, award_basis: r.award_date_basis, value_usd: r.value_usd == null ? null : Number(r.value_usd), set_aside: r.set_aside, vehicle: r.vehicle, instrument: r.instrument, status: r.status, classification: r.classification, fiscal_year: r.fy ? Number(r.fy) : null };
    const h = createHash('sha1').update(JSON.stringify(f)).digest('hex');
    const last = (await db.query(`select fields from pipeline_snapshot where opp_id=$1 order by taken_at desc limit 1`, [r.id])).rows[0];
    if (last && createHash('sha1').update(JSON.stringify(last.fields)).digest('hex') === h) continue;
    await db.query(`insert into pipeline_snapshot(opp_id, run_id, fields) values ($1,$2,$3) on conflict (opp_id, run_id) do nothing`, [r.id, runId, JSON.stringify(f)]); n++;
  }
  return n;
}

/** Rebuild the workbook from stored data and the latest run's coverage, without touching any source (no API calls). Used after a settings change such as confirming the licence. */
export async function regenerateReport(trigger = 'regenerate'): Promise<RunSummary> {
  const pool = await getPool(); const lock = await pool.connect();
  if (!(await lock.query(`select pg_try_advisory_lock($1) ok`, [LOCK])).rows[0].ok) { lock.release(); throw new Error('a pipeline run is already in progress'); }
  try {
    const prev = (await q(`select * from pipeline_run where dry_run=false and trigger <> 'regenerate' order by started_at desc limit 1`)).rows[0];
    if (!prev) throw new Error('no pipeline run exists yet to regenerate from');
    const now = new Date(); const db: Db = { query: (t, p) => q(t, p) as any };
    const runId = (await q(`insert into pipeline_run(trigger, dry_run, window_from, window_to, mode, baseline_run_id, coverage, counts, audit, status) values ($1,false,$2,$3,$4,$5,$6,$7,$8,$9) returning id`, [trigger, prev.window_from, prev.window_to, prev.mode, prev.baseline_run_id, JSON.stringify(prev.coverage), JSON.stringify(prev.counts), JSON.stringify(prev.audit), prev.status])).rows[0].id;
    const kws = await loadKeywords(true); await rescoreAll(db, iso(now), compile(kws), await getS('pipeline.relevance_threshold'));   // picks up changed priority weights/thresholds
    const th = { dateDays: await getS('pipeline.thresholds.date_shift_days'), valuePct: await getS('pipeline.thresholds.value_change_pct') };
    const au2 = prev.audit ?? {}; au2.byBucket = {}; au2.byAwardBucket = {}; for (const o of (await db.query(`select sol_date, award_date, fields, incumbent from pipeline_opp where lifecycle='active' and review_state not in ('review','dismissed')`)).rows) { au2.byBucket[bucketLabel(o, iso(now))] = (au2.byBucket[bucketLabel(o, iso(now))] ?? 0) + 1; const ab = bucketLabel({ sol_date: o.award_date, award_date: null, fields: {}, incumbent: {} }, iso(now)); au2.byAwardBucket[ab] = (au2.byAwardBucket[ab] ?? 0) + 1; }
    const meta: ReportMeta = { runId, asOf: now, status: prev.status, coverage: prev.coverage, windowFrom: new Date(prev.window_from).toISOString().slice(0, 10), windowTo: new Date(prev.window_to).toISOString().slice(0, 10), mode: prev.mode, baselineRunId: prev.baseline_run_id, baselineStatus: prev.baseline_run_id ? (await q(`select status from pipeline_run where id=$1`, [prev.baseline_run_id])).rows[0]?.status ?? null : null, dry: false, counts: prev.counts, exportRights: await getS('pipeline.export_rights'), thresholds: th, audit: au2 };
    const rep = await buildWorkbook(db, meta);
    await q(`update pipeline_run set finished_at=now(), report_file=$2, report_bytes=$3, log=$4 where id=$1`, [runId, rep.file, rep.bytes, JSON.stringify([`Regenerated from stored data of run ${prev.id}; no source was queried.`])]);
    return { runId, status: prev.status, dryRun: false, file: rep.file, counts: prev.counts, coverage: prev.coverage, log: [], validation: rep.validation };
  } finally { await lock.query(`select pg_advisory_unlock($1)`, [LOCK]).catch(() => {}); lock.release(); }
}

/** Recompute keyword evidence, Opportunity Intelligence Priority, gaps and indicators for every active opportunity (timing depends on today; agency activity on the whole store). */
export async function rescoreAll(db: Db, today: string, compiled: ReturnType<typeof compile>, threshold: number): Promise<number> {
    const rows = (await db.query(`select * from pipeline_opp where lifecycle in ('active','out_of_window','awarded') order by id`)).rows;
    const pw = await getS('pipeline.priority.weights'), pth = await getS('pipeline.priority.thresholds'); const fitOn = await getS('pipeline.company_fit.enabled');
    const cfg = fitOn ? await captureConfig() : null;
    const agencies = new Map<string, AgencyStat>();
    for (const o of rows) { if (o.lifecycle !== 'active' || o.review_state === 'review' || o.review_state === 'dismissed') continue; const k = `${o.department}|${o.agency}`; const a = agencies.get(k) ?? { n: 0, valueUsd: 0 }; a.n++; a.valueUsd += o.value_usd == null ? 0 : Number(o.value_usd); agencies.set(k, a); }
    const lead = await getS('pipeline.derive.rfp_lead_months'), minExp = await getS('pipeline.derive.min_expiry');
    let rescored = 0;
    for (const o of rows) {
      const m = matchKeywords({ title: o.title, description: o.description, other: o.fields?.other }, compiled, threshold);
      const gwTerms: string[] = o.fields?.gw_terms ?? [];
      const strongOnly = (await getS('pipeline.relevance.evidence')) === 'strong'; const userFlag = !!o.fields?.user_relevant;
      const weakEv = m.tier === 'qualifying' && strongOnly && !userFlag && !isStrong(m);
      if (o.review_state !== 'dismissed' && !userFlag) {          // keep stored review_state in step with the evidence rule (also for records not touched this run)
        const target = weakEv || m.tier === 'review' ? 'review' : m.tier === 'qualifying' ? 'none' : null;
        if (target && target !== o.review_state && (target === 'review' || (o.fields?.gw_terms ?? []).length === 0)) await db.query(`update pipeline_opp set review_state=$2 where id=$1`, [o.id, target]);
      } const relevance = Math.max(m.score, gwTerms.length ? 20 : 0, userFlag ? 45 : 0);
      const rationale = m.tier === 'none' && userFlag ? 'flagged "Keyword Mentioned = Y" in the supplied list' : m.tier === 'none' && gwTerms.length ? `GovWin full-text index matched ${gwTerms.map((t) => `"${t}"`).join(', ')} (not found in the title or description we hold)`   : weakEv ? `${m.rationale}; a single description-only mention is weak evidence — kept for review` : m.rationale;
      const cats = new Set(m.hits.map((h) => h.category)).size;
      const derived = deriveRelease(o, lead, minExp); const vehicle = isVehicleCeiling(o); const counted = vehicle || o.value_usd == null ? null : Number(o.value_usd);
      const cap: any = scoreOpportunity({ relevance, categories: cats, naics: o.naics, text: textOf(o), valueUsd: counted, vehicleCeiling: vehicle, incumbentValue: vehicle || o.incumbent?.value == null ? null : Number(o.incumbent.value),
        solDate: o.sol_date ? iso(new Date(o.sol_date)) : derived, solBasis: o.sol_date_basis, awardDate: o.award_date ? iso(new Date(o.award_date)) : null, fiscalYear: o.fields?.fiscalYear ?? null, today,
        classification: o.classification, incumbent: o.incumbent, status: o.status, notices: o.fields?.fbo_notices ?? [], confidence: confidenceOf(o), agencyKey: `${o.department}|${o.agency}` }, pw, pth, agencies);
      if (cfg) { const org = findAgencies(`${o.agency} ${o.subagency}`).map((x) => x.key); cap.companyFit = assess({ title: o.title, text: textOf(o), relevance: m.score, agencyKeys: org, solDate: o.sol_date ? iso(new Date(o.sol_date)) : null, awardDate: o.award_date ? iso(new Date(o.award_date)) : null, fiscalYear: o.fields?.fiscalYear ?? undefined, valueUsd: o.value_usd == null ? null : Number(o.value_usd), setAside: o.set_aside, instrument: o.instrument, vehicle: o.vehicle, classification: o.classification, incumbentName: o.incumbent?.name, today }, cfg); }
      const gaps = gapsFor({ ...o, value_kind: vehicle ? 'vehicle_ceiling' : 'procurement', fields: { ...o.fields, derived_release: derived ?? undefined, derived_lead_months: lead } }); const ind = vulnerabilityIndicators(o, today); const conf = confidenceOf(o);
      await db.query(`update pipeline_opp set matched_keywords=$2, keyword_category=$3, relevance=$4, relevance_detail=$5, priority=$6, priority_detail=$7, gaps=$8, indicators=$9, confidence=$10, value_kind=$13, counted_value_usd=$14, fields = case when $11::text is null then fields - 'derived_release' else fields || jsonb_build_object('derived_release', $11::text, 'derived_lead_months', $12::int) end where id=$1`,
        [o.id, m.matched, m.category, relevance, JSON.stringify({ hits: m.hits, rationale, tier: m.tier, gwTerms }), cap.priority, JSON.stringify(cap), gaps, JSON.stringify(ind), conf, derived, lead, vehicle ? 'vehicle_ceiling' : 'procurement', counted]);
      rescored++;
    }
  return rescored;
}
