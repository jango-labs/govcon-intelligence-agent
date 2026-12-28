// Ask Intelligence → pipeline questions (keyword-matched DoD/DoW + DHS opportunities, 18–24 month views, GovWin-vs-SAM, changes, forecast accuracy, report generation).
// Answers come from the stored pipeline (never invented), and keep official facts, GovWin estimates and model interpretation apart.
import { q } from '../db/pool.ts';
import { enqueue } from '../jobs/queue.ts';
import { loadKeywords, compile, matchKeywords } from '../pipeline/keywords.ts';
import { forecastAccuracy } from '../pipeline/accuracy.ts';
import { fmtUsdShort, type Answer, type Citation, type Verification } from './types.ts';

export const PIPELINE_RE = /\b(pipeline|concentrat\w*|value distribution|largest opportunit\w*|my keywords|keyword list|govwin|months? \d+\s*(?:-|–|to)\s*\d+|\d+\s*(?:-|–)\s*\d+ months?|excel|workbook|spreadsheet|forecast(?:ed)? accuracy|forecast vs|became awards|not (?:yet )?visible in sam|capture priorit|approved .{0,40}past performances?)/i;
export async function pipelineHasData(): Promise<boolean> { return Number((await q(`select count(*) n from pipeline_opp where lifecycle='active'`)).rows[0].n) > 0; }

export interface PipelineCtx { cite(c: Omit<Citation, 'n'>): number; caveats: string[]; sources: Answer['sources']; trace: Answer['trace']; citations: Citation[] }

export async function answerPipeline(c: PipelineCtx, raw: string, agencyKeys: string[], minValue?: number): Promise<Omit<Answer, 'intent'>> {
  const t0 = Date.now(); const lower = raw.toLowerCase();
  const base = { citations: c.citations, caveats: c.caveats, trace: c.trace, sources: c.sources, followUps: [] as string[] };
  const status = (await q(`select status, started_at, coverage, report_file from pipeline_run where dry_run=false order by started_at desc limit 1`)).rows[0];
  if (status && status.status !== 'complete') c.caveats.push(`The latest pipeline run (${String(status.started_at).slice(0, 16)}) was ${status.status.toUpperCase()}: ` + (status.coverage ?? []).filter((x: any) => x.status !== 'ok').map((x: any) => `${x.source} ${x.status}`).join('; ') + '. Absent items may simply not have been retrieved.');
  c.sources.push({ name: 'Pipeline store (GovWin IQ / SAM notices / agency forecasts / FPDS expiring awards)', status: status ? 'used' : 'empty', refreshedAt: status?.started_at ? new Date(status.started_at).toISOString() : undefined });

  // Generate the report
  if (/\b(generate|build|create|export|run|produce)\b.*\b(report|workbook|excel|spreadsheet|pipeline)\b/.test(lower)) {
    const id = await enqueue('pipeline.run', { trigger: 'manual', dryRun: false }, { uniqueKey: `ask-pipeline:${new Date().toISOString().slice(0, 16)}` });
    c.trace.push({ tool: 'pipeline.enqueue', args: {}, ok: true, ms: Date.now() - t0 });
    return { ...base, direct: `I queued today's complete pipeline run${id ? '' : ' (an identical request was just queued)'}. The worker builds the seven-sheet Excel workbook (GovCon_Pipeline_YYYY-MM-DD.xlsx) in a few minutes; download it under Pipeline → Reports. For a filtered high-priority export, filter the Radar tab by priority and use the Master sheet's filters — the workbook always contains the complete population.`, facts: [], confidence: 'high', verification: 'analytical' };
  }
  // Forecast accuracy
  if (/\b(accura|forecast vs|became awards?|later became|reality)\b/.test(lower)) {
    const a = await forecastAccuracy();
    return { ...base, direct: `${a.note} History so far: ${a.opportunitiesWithHistory} opportunities, ${a.snapshotsTotal} snapshots; ${a.solicitation.sample} release forecasts and ${a.award.sample} award forecasts matched to government-confirmed dates; ${a.churn.opportunitiesWithDateChanges} opportunities have had their dates revised.`, facts: [], confidence: a.solicitation.sample >= 10 ? 'medium' : 'low', verification: 'analytical' };
  }
  // Value concentration
  if (/concentrat|value distribution|largest opportunit|share of (the )?(pipeline )?value|top \d+ opportunit/.test(lower)) {
    const { valueConcentration } = await import('../pipeline/concentration.ts'); const v = await valueConcentration({ query: (t, p) => q(t, p) as any });
    const t1 = v.topShares.find((x) => x.n === 10)!; const P = v.population;
    return { ...base, direct: `${P.withValue} of ${P.active} pipeline opportunities carry a value estimate, totalling ${fmtUsdShort(P.totalUsd)} (median ${P.medianUsd ? fmtUsdShort(P.medianUsd) : 'n/a'}). The ten largest hold ${t1.sharePct}% of it; ${P.megaCount} estimate(s) of $1B or more hold ${fmtUsdShort(P.megaUsd)}, and excluding them the total is ${fmtUsdShort(P.totalExMegaUsd)}. Agency concentration (HHI ${v.hhi.agency}): ${v.hhi.interpretation}.`,
      facts: [], confidence: 'medium', verification: 'analytical', table: { headers: ['Opportunity', 'Agency', 'Estimated value', 'Cumulative share'], rows: v.top.map((t) => [t.title.slice(0, 70), `${t.department} / ${t.agency}`, fmtUsdShort(t.valueUsd), `${t.cumulativePct}%`]) }, details: v.caveats };
  }
  // Changes
  if (/\b(changed|changes|new today|yesterday|since)\b/.test(lower)) {
    const days = /week|7 days/.test(lower) ? 7 : 1;
    const rows = (await q(`select c.kind, c.field, c.old_value, c.new_value, c.evidence, o.title, o.agency, o.primary_url from pipeline_change c join pipeline_opp o on o.id=c.opp_id where c.detected_at > now() - ($1 || ' days')::interval and (c.kind <> 'changed' or c.material) order by c.detected_at desc limit 40`, [String(days)])).rows;
    if (!rows.length) return { ...base, direct: `No new or materially changed pipeline opportunities in the last ${days === 1 ? '24 hours' : days + ' days'}${status ? '' : ' (no pipeline run has completed yet)'}.`, facts: [], confidence: status ? 'medium' : 'low', verification: 'analytical' };
    return { ...base, direct: `${rows.length} change(s) in the last ${days === 1 ? '24 hours' : days + ' days'}: ${rows.filter((r: any) => r.kind === 'new').length} new, ${rows.filter((r: any) => r.kind === 'changed').length} material field changes, ${rows.filter((r: any) => !['new', 'changed'].includes(r.kind)).length} status transitions.`, facts: [], confidence: 'medium', verification: 'analytical',
      table: { headers: ['Type', 'Opportunity', 'Agency', 'Change', 'Evidence'], rows: rows.map((r: any) => [r.kind.replace(/_/g, ' '), String(r.title).slice(0, 80), r.agency ?? '', r.field ? `${r.field}: ${r.old_value ?? '—'} → ${r.new_value ?? '—'}` : '', String(r.evidence ?? '').slice(0, 90)]) } };
  }

  // Opportunity search
  const where: string[] = [`lifecycle='active'`, `review_state not in ('review','dismissed')`]; const p: unknown[] = []; const desc: string[] = [];
  const add = (sql: string, v: unknown) => { p.push(v); where.push(sql.replace('?', '$' + p.length)); };
  if (/\bhhs\b|health and human|\bnih\b|\bcms\b|\bcdc\b|\bfda\b|\bhrsa\b|\bsamhsa\b|\baspr\b|medicare|medicaid|federal health/.test(lower)) { where.push(`department='HHS'`); desc.push('HHS'); } else if (/\bva\b|veterans|\bvha\b|\bvba\b/.test(lower)) { where.push(`department='VA'`); desc.push('VA'); } else if (/\bdoj\b|justice|\bfbi\b|\bdea\b|\batf\b|bureau of prisons/.test(lower)) { where.push(`department='DOJ'`); desc.push('DOJ'); } else if (/\bdhs|homeland\b/.test(lower)) { where.push(`department='DHS'`); desc.push('DHS'); } else if (/\b(dod|dow|defense|war department|army|navy|air force|marine|space force|disa|dla)\b/.test(lower)) { where.push(`department='DoD/DoW'`); desc.push('DoD/DoW'); }
  const compKey = agencyKeys.find((k) => !['DHS', 'DOD'].includes(k)); const AGN: Record<string, string> = { ARMY: 'Army', NAVY: 'Navy', USAF: 'Air Force', USSF: 'Space Force', USMC: 'Marine Corps', DISA: 'DISA', DLA: 'DLA', DHA: 'DHA', CBP: 'CBP', ICE: 'ICE', TSA: 'TSA', USCIS: 'USCIS', FEMA: 'FEMA', USCG: 'USCG', CISA: 'CISA', USSS: 'USSS' };
  if (compKey && AGN[compKey]) { add(`agency = ?`, AGN[compKey]); desc.push(AGN[compKey]); }
  const range = /months?\s+(\d+)\s*(?:-|–|to)\s*(\d+)|(\d+)\s*(?:-|–)\s*(\d+)\s*months?/.exec(lower); const next = /next\s+(\d+)\s+months/.exec(lower);
  let lo = 0, hi = 24; if (range) { lo = Number(range[1] ?? range[3]); hi = Number(range[2] ?? range[4]); } else if (next) hi = Number(next[1]);
  if (range || next) { add(`coalesce(sol_date, award_date) >= current_date + (?::int * 30)`, lo); add(`coalesce(sol_date, award_date) < current_date + (?::int * 30)`, hi); desc.push(`months ${lo}–${hi}`); }
  if (/\brecompete/.test(lower)) { where.push(`classification in ('confirmed_recompete','likely_recompete','possible_followon','expiring_no_followon')`); desc.push('recompetes'); }
  if (/(govwin).*(not|isn.t|aren.t).*(sam)|not (yet )?visible in sam/.test(lower)) { where.push(`'govwin' = any(sources) and not ('sam_notice' = any(sources))`); desc.push('in GovWin, not (yet) visible in SAM.gov'); }
  if (/high[- ]priority|top priorit/.test(lower)) { where.push(`priority like 'High%'`); desc.push('high priority'); }
  if (/past performances?|align|vehicles? available|approved|eligib/.test(lower)) c.caveats.push('Company-specific qualification (past performance, certifications, vehicles, prime/subcontractor eligibility) is switched off, so this answer ranks by the company-agnostic Opportunity Intelligence Priority instead.');
  if (minValue) { add(`coalesce(counted_value_usd, (incumbent->>'value')::numeric, 0) >= ?`, minValue); desc.push('≥ ' + fmtUsdShort(minValue)); }
  // dictionary terms mentioned in the question ("data fusion", "agentic AI") filter by matched keywords; otherwise the whole dictionary is the filter
  const kws = await loadKeywords(true); const ask = matchKeywords({ title: raw }, compile(kws), 0);
  if (ask.matched.length) { add(`matched_keywords && ?::text[]`, ask.matched); desc.push(ask.matched.join(' / ')); }
  const total = Number((await q(`select count(*) n from pipeline_opp where ${where.join(' and ')}`, p)).rows[0].n);
  const rows = (await q(`select id, title, department, agency, subagency, sol_date, sol_date_basis, award_date, counted_value_usd as value_usd, value_type, classification, incumbent, priority, confidence, matched_keywords, sources, primary_url, set_aside, (fields->>'fiscalYear') fy from pipeline_opp where ${where.join(' and ')} order by (priority_detail->>'total')::int desc nulls last limit 25`, p)).rows;
  c.trace.push({ tool: 'pipeline.search', args: { desc }, ok: true, count: total, ms: Date.now() - t0 });
  const label = desc.length ? desc.join(' · ') : 'all keyword-matched opportunities across DoD/DoW, DHS, DOJ, HHS and VA in the rolling window';
  if (!status) return { ...base, direct: 'The daily pipeline has not completed a run yet, so there is nothing to search. Start one with “generate today’s pipeline report”, or Pipeline → Reports → Run now.', facts: [], confidence: 'low', verification: 'unverified' };
  if (!rows.length) return { ...base, direct: `No pipeline opportunities match (${label}). ${status.status !== 'complete' ? 'The latest run was partial, so this is not proof that none exist.' : ''}`.trim(), facts: [], confidence: 'low', verification: 'analytical' };
  const top = rows[0]; const gov = rows.some((r: any) => r.sources.includes('govwin'));
  if (!gov) c.caveats.push('GovWin IQ is not connected, so these come from SAM.gov notices, agency forecasts (DHS) and FPDS expiring awards; GovWin forecasts, analyst dates and incumbents are not included.');
  const cites = rows.slice(0, 5).filter((r: any) => r.primary_url).map((r: any) => c.cite({ label: String(r.title).slice(0, 80), url: r.primary_url, source: r.sources.includes('govwin') ? 'GovWin IQ (licensed estimate)' : r.sources.includes('sam_notice') ? 'SAM.gov notice' : 'Agency forecast / FPDS', kind: r.sources.includes('sam_notice') ? 'government' : 'publisher' }));
  const verif: Verification = rows.every((r: any) => r.sources.includes('sam_notice') || r.sources.includes('g2x_expiring')) ? 'government_confirmed' : 'analytical';
  const date = (r: any) => (r.sol_date ? String(r.sol_date).slice(0, 10) + (r.sol_date_basis === 'deltek_estimate' ? ' (Deltek est.)' : r.sol_date_basis === 'government_estimate' ? ' (govt est.)' : '') : r.fy ? `FY${r.fy} (month n/a)` : '—');
  return { ...base, direct: `${total} opportunit${total === 1 ? 'y' : 'ies'} (${label}); highest priority: “${String(top.title).slice(0, 100)}” — ${top.agency}, ${top.priority ?? 'unranked'}, release ${date(top)}.`, confidence: status.status === 'complete' ? 'medium' : 'low', verification: verif,
    facts: [{ label: 'Top match', value: `${top.title} · ${top.department}/${top.agency} · ${date(top)}${top.value_usd ? ' · ' + fmtUsdShort(Number(top.value_usd)) + ' (' + (top.value_type ?? 'estimate') + ')' : ''}`, cite: cites.slice(0, 1), verification: verif }],
    table: { headers: ['Opportunity', 'Dept / Agency', 'Release', 'Est. value', 'Class', 'Incumbent', 'Priority', 'Keywords'], rows: rows.map((r: any) => [String(r.title).slice(0, 70), `${r.department} / ${r.agency}`, date(r), r.value_usd ? fmtUsdShort(Number(r.value_usd)) : '—', r.classification.replace(/_/g, ' '), r.incumbent?.name ?? '—', r.priority ?? '—', (r.matched_keywords ?? []).slice(0, 3).join('; ')]) },
    details: [total > 25 ? `Showing the top 25 of ${total} by capture priority; the Excel workbook lists all of them.` : '', 'Dates marked “est.” are analyst or agency estimates, not commitments; values are estimates (ceiling incl. options), never obligations.'].filter(Boolean) };
}
