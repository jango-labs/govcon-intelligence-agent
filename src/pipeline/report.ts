// Excel deliverable: GovCon_Pipeline_YYYY-MM-DD.xlsx — seven worksheets, 42 required columns, typed dates/numbers, no macros, no formulas.
import { polishSheet, polishExecTables } from './polish.ts';
import { renderDashboard, type DashboardData } from './dashboard.ts';
import ExcelJS from 'exceljs';
import { mkdir, rename, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { STATE_DIR } from '../ingest/pipeline.ts';
import { getS } from './settings.ts';
import type { Db } from './store.ts';
import type { SourceCoverage } from './types.ts';
import { valueConcentration } from './concentration.ts';
import { VEHICLE_VALUE_TYPE } from './derive.ts';

export interface ReportMeta {
  runId: number; asOf: Date; status: 'complete' | 'partial' | 'failed'; coverage: SourceCoverage[]; windowFrom: string; windowTo: string; mode: string;
  baselineRunId: number | null; baselineStatus: string | null; dry: boolean; counts: Record<string, number>; exportRights: string; thresholds: { dateDays: number; valuePct: number }; audit?: any;
}
export const MASTER_COLUMNS = ['Opportunity Name', 'Department', 'Agency', 'Subagency / Buying Organization', 'Opportunity Description', 'Expected Solicitation Release Date', 'Approximate Award Date', 'Estimated Opportunity Value', 'Value Type', 'Competition Type / Set-Aside',
  'Procurement Instrument Type', 'Contract Vehicle', 'Contract Duration', 'Primary NAICS', 'PSC', 'New Contract / Recompete Classification', 'Incumbent Name', 'Incumbent UEI', 'Incumbent Contract Number / PIID', 'Incumbent Parent Contract / Vehicle',
  'Incumbent Contract Value', 'Incumbent Value Type', 'Incumbent Award Date', 'Incumbent Expected Completion Date', 'Incumbent Obligations (official source)', 'Options Remaining', 'GovWin Opportunity ID', 'Solicitation Number', 'Current Status',
  'Matched Keywords', 'Keyword Category', 'Relevance Score', 'Opportunity Intelligence Priority', 'Estimated Annual Value', 'Days Until Release', 'Source(s)', 'Primary Source Link', 'Last Source Updated', 'Date First Discovered', 'Change Since Previous Successful Report',
  'Data Confidence', 'Intelligence Gaps / Notes'] as const;
const EXTRA = ['Canonical ID', 'Lifecycle', 'Review State', 'Value Counted in Totals', 'Priority Score', 'Date Basis (release)', 'Date Basis (award)', 'Run ID', 'SAM.gov Notice ID', 'Agency Forecast ID (G2X)', 'Contract / Task Order No. (FPDS or imported list)', 'All Source IDs'];
export const SHEETS = ['01 Executive Summary', '02 Master Opportunities', '03 New & Changed', '04 Recompetes', '05 18-24 Month Outlook', '06 Capture Priorities', '07 Data Quality'];

const CLASS_LABEL: Record<string, string> = { confirmed_recompete: 'Confirmed recompete', likely_recompete: 'Likely recompete', possible_followon: 'Possible follow-on', expiring_no_followon: 'Contract expiring — no follow-on identified', new_requirement: 'New requirement', unknown: 'Unknown' };
const SRC_LABEL: Record<string, string> = { govwin: 'GovWin IQ', sam_notice: 'SAM.gov notice (via G2X)', g2x_forecast: 'Agency forecast (via G2X)', g2x_expiring: 'FPDS expiring award (via G2X)', imported_list: 'Imported list (GovWin export)', apfs_forecast: 'DHS APFS forecast', gsa_forecast: 'GSA Acquisition Gateway forecast' };
const NAVY = 'FF1F3A5F', TEAL = 'FF0F766E', GREY = 'FFF3F4F6', AMBER = 'FFFEF3C7', RED = 'FFFEE2E2';
const dt = (v: unknown): Date | null => { if (!v) return null; const d = new Date(v as any); return Number.isNaN(d.getTime()) ? null : d; };
const dOnly = (v: unknown): Date | null => { const d = dt(v); return d ? new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) : null; };
const ymd = (v: unknown) => { const d = dt(v); return d ? d.toISOString().slice(0, 10) : null; };
export const etDate = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const concise = (s: unknown, n = 420) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : t; };
const days = (a: string, b: string) => Math.round((new Date(b).getTime() - new Date(a).getTime()) / 864e5);
function annualValue(v: unknown, duration: unknown): number | null {
  const n = Number(v); if (!n || !duration) return null;
  const s = String(duration); const y = /(\d+(?:\.\d+)?)\s*(?:years?|yrs?)/i.exec(s); const m = /(\d+)\s*months?/i.exec(s);
  const yrs = y ? Number(y[1]) : m ? Number(m[1]) / 12 : null; return yrs && yrs > 0 ? Math.round(n / yrs) : null;
}
export function bucket(o: any, today: string): string {
  const d = ymd(o.sol_date) ?? ymd(o.award_date) ?? (o.fields?.derived_release ? String(o.fields.derived_release) : null);
  if (!d) {
    const ex = o.incumbent?.endDate ? String(o.incumbent.endDate).slice(0, 10) : null;          // no release/award date: the incumbent contract's expiration still dates the opportunity
    if (ex) { const em = days(today, ex) / 30.44; return em < 0 ? 'Contract expiry passed (no release date)' : em < 6 ? 'Contract expires 0–6 months (no release date)' : em < 12 ? 'Contract expires 6–12 months (no release date)' : em < 18 ? 'Contract expires 12–18 months (no release date)' : em <= 24 ? 'Contract expires 18–24 months (no release date)' : 'Contract expires beyond 24 months (no release date)'; }
    return o.fields?.fiscalYear ? 'FY-only (month not published)' : 'Date unknown';
  }
  const m = days(today, d) / 30.44;
  return m < 0 ? 'Already released / date passed' : m < 6 ? '0–6 months' : m < 12 ? '6–12 months' : m < 18 ? '12–18 months' : m <= 24 ? '18–24 months' : 'Beyond 24 months';
}
const BUCKETS = ['0–6 months', '6–12 months', '12–18 months', '18–24 months', 'Already released / date passed', 'Contract expires 0–6 months (no release date)', 'Contract expires 6–12 months (no release date)', 'Contract expires 12–18 months (no release date)', 'Contract expires 18–24 months (no release date)', 'Contract expiry passed (no release date)', 'Contract expires beyond 24 months (no release date)', 'FY-only (month not published)', 'Date unknown', 'Beyond 24 months'];
const quarter = (o: any) => { const d = ymd(o.sol_date) ?? ymd(o.award_date) ?? (o.fields?.derived_release ? String(o.fields.derived_release) : null) ?? (o.incumbent?.endDate ? String(o.incumbent.endDate).slice(0, 10) : null); const viaExpiry = !ymd(o.sol_date) && !ymd(o.award_date) && !o.fields?.derived_release && !!o.incumbent?.endDate; if (!d) return o.fields?.fiscalYear ? `FY${o.fields.fiscalYear} (month n/a)` : 'Unknown'; const dd = new Date(d); const fy = dd.getUTCMonth() >= 9 ? dd.getUTCFullYear() + 1 : dd.getUTCFullYear(); const q = Math.floor(((dd.getUTCMonth() + 3) % 12) / 3) + 1; return viaExpiry ? `Expires FY${fy} Q${q} (no release date)` : `FY${fy} Q${q}`; };
const COMPLETE_STATES = new Set(['ok']);
export interface DashboardInput { inWin: any[]; reviewCount: number; newToday: number; matChanged: number; hasBaseline: boolean; coverage: { source: string; status: string; detail?: string }[]; status: string; today: string }
/** KPI tiles and chart series for the Executive Summary image and the Pipeline tab: one computation so both always agree. */
export async function dashboardData(db: Db, c: DashboardInput): Promise<DashboardData> {
  const { inWin } = c;
  const vc0 = await valueConcentration(db, c.today); const money = (n: number) => n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : `$${Math.round(n / 1e3)}K`;
  const cnt = (keyf: (o: any) => string, order?: string[], limit = 7): [string, number][] => { const m = new Map<string, number>(); for (const o of inWin) { const k = keyf(o) || '(not stated)'; m.set(k, (m.get(k) ?? 0) + 1); } const l = [...m.entries()]; return order ? order.filter((k) => m.has(k)).map((k) => [k, m.get(k)!] as [string, number]) : l.sort((a, b) => b[1] - a[1]).slice(0, limit); };
  const tw = (o: any) => { const b = bucket(o, c.today); return /^Contract expires/.test(b) ? 'Dated by expiry' : /^(Already|Contract expiry passed)/.test(b) ? 'Date passed' : /^(FY-only|Date unknown)/.test(b) ? 'Date unknown' : b.replace(' months', ' mo'); };
  const TW = ['0–6 mo', '6–12 mo', '12–18 mo', '18–24 mo', 'Beyond 24 mo', 'Dated by expiry', 'Date passed', 'Date unknown'];
  const val0 = inWin.filter((o) => o.counted_value_usd != null); const high = inWin.filter((o) => /^High/.test(o.priority ?? '')).length; const med = inWin.filter((o) => /^Medium/.test(o.priority ?? '')).length;
  const okSrc = c.coverage.filter((c) => COMPLETE_STATES.has(c.status)).length;
  const dd: DashboardData = {
    tiles: [
      { label: 'Qualifying opportunities', value: inWin.length.toLocaleString('en-US'), sub: `${c.reviewCount.toLocaleString('en-US')} more in review queue` },
      { label: 'Recompete candidates', value: inWin.filter((o) => /^(confirmed_recompete|likely_recompete|possible_followon)$/.test(o.classification)).length.toLocaleString('en-US'), sub: 'confirmed + likely + possible' },
      { label: 'High priority', value: high.toLocaleString('en-US'), sub: `${med.toLocaleString('en-US')} medium`, tone: 'teal' },
      { label: 'New since last report', value: (c.hasBaseline ? c.newToday : inWin.length).toLocaleString('en-US'), sub: `${c.matChanged} materially changed` },
      { label: 'Counted value', value: money(val0.reduce((a, o) => a + Number(o.counted_value_usd), 0)), sub: `${val0.length} of ${inWin.length} valued · ceilings excluded`, tone: 'teal' },
      { label: 'Sources', value: `${okSrc}/${c.coverage.length}`, sub: c.status === 'complete' ? 'all complete' : 'PARTIAL — see coverage', tone: c.status === 'complete' ? 'navy' : 'amber' },
    ],
    timing: cnt(tw, TW), classes: cnt((o) => CLASS_LABEL[o.classification] ?? o.classification, undefined, 6), priority: cnt((o) => /^(High|Medium|Low|Watch)/.exec(o.priority ?? '')?.[1] ?? 'Unscored', ['High', 'Medium', 'Low', 'Watch', 'Unscored']),
    components: cnt((o) => `${o.department === 'DoD/DoW' ? 'DoD' : o.department} · ${String(o.agency).replace(/\s*\(unspecified component\)/, ' (other)')}`, undefined, 7), departments: cnt((o) => o.department, undefined, 7),
    valueByWindow: vc0.byWindow.filter((b) => b.valueUsd > 0).map((b) => [b.band.replace(/ \(no release date\)/, '').replace(' months', ' mo').replace('Contract expires', 'Expiry').replace('Already released / date passed', 'Date passed'), b.valueUsd] as [string, number]).slice(0, 7),
    note: 'Counts are distinct qualifying opportunities in the reporting window. Vehicle ceilings (GWAC/IDIQ/MAC) are not counted as value. Every figure is repeated as plain cells below.',
  };
  return dd;
}


function styleHeader(row: ExcelJS.Row, color = NAVY) { row.eachCell((c) => { c.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 }; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: color } }; c.alignment = { vertical: 'middle', wrapText: true }; c.border = { bottom: { style: 'thin', color: { argb: 'FF9CA3AF' } } }; }); row.height = 32; }
function banner(ws: ExcelJS.Worksheet, title: string, meta: ReportMeta, ncols: number) {
  ws.getCell('A1').value = title; ws.getCell('A1').font = { bold: true, size: 14, color: { argb: NAVY } };
  ws.getCell('A2').value = `As of ${meta.asOf.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })} ET  ·  Run ID ${meta.runId}  ·  Window ${meta.windowFrom} → ${meta.windowTo}  ·  Status: ${meta.status.toUpperCase()}${meta.status !== 'complete' ? ' (source coverage incomplete — see 07 Data Quality)' : ''}`;
  ws.getCell('A2').font = { size: 9, color: { argb: meta.status === 'complete' ? 'FF374151' : 'FFB45309' }, bold: meta.status !== 'complete' };
  ws.getCell('A3').value = 'Internal use only. Contains licensed GovWin IQ data when GovWin is connected — do not redistribute outside licence terms.'; ws.getCell('A3').font = { size: 8, italic: true, color: { argb: 'FF6B7280' } };
  void ncols;
}
function linkCell(c: ExcelJS.Cell, url?: string | null, text?: string) { if (url && /^https?:\/\//i.test(url)) { c.value = { text: text ?? url, hyperlink: url } as any; c.font = { color: { argb: 'FF0563C1' }, underline: true }; } }
function widths(ws: ExcelJS.Worksheet, w: number[]) { w.forEach((x, i) => { ws.getColumn(i + 1).width = x; }); }

/** Two restrained bar charts rendered to PNG (Playwright, local) and embedded in the Executive Summary. Failure is non-fatal and is noted in Data Quality. */
export async function renderCharts(series: { title: string; items: [string, number][] }[]): Promise<Buffer | null> {
  try {
    const esc = (t: string) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
    const panel = (s: { title: string; items: [string, number][] }, y: number) => {
      const max = Math.max(1, ...s.items.map((i) => i[1])); const rowH = 26; const h = 38 + s.items.length * rowH;
      return { h, svg: `<g transform="translate(0,${y})"><text x="0" y="18" font-size="13" font-weight="600" fill="#1f2937">${esc(s.title)}</text>${s.items.map(([k, v], i) => `<text x="0" y="${52 + i * rowH}" font-size="11" fill="#374151">${esc(k.slice(0, 30))}</text><rect x="190" y="${38 + i * rowH}" width="${Math.max(2, (v / max) * 300)}" height="16" rx="2" fill="#0f766e"/><text x="${196 + (v / max) * 300}" y="${52 + i * rowH}" font-size="11" fill="#374151">${v}</text>`).join('')}</g>` };
    };
    let y = 0; const parts = series.map((s) => { const p = panel(s, y); y += p.h + 18; return p.svg; });
    const html = `<html><body style="margin:0;background:#fff"><svg xmlns="http://www.w3.org/2000/svg" width="560" height="${y}" font-family="Helvetica,Arial,sans-serif">${parts.join('')}</svg></body></html>`;
    const { chromium } = await import('playwright-core'); const browser = await chromium.launch({ headless: true });
    try { const page = await browser.newPage({ viewport: { width: 560, height: Math.max(200, y) }, deviceScaleFactor: 2 }); await page.setContent(html); return await page.screenshot({ clip: { x: 0, y: 0, width: 560, height: y }, type: 'png' }); } finally { await browser.close(); }
  } catch { return null; }
}

export async function reportDir(dry: boolean) {
  const base = (await getS('pipeline.report_dir')) || join(STATE_DIR, 'pipeline-reports');
  const dir = dry ? join(base, 'dryrun') : base; await mkdir(dir, { recursive: true, mode: 0o700 }); return { base, dir };
}

export async function buildWorkbook(db: Db, meta: ReportMeta): Promise<{ file: string; bytes: number; rows: number; validation: { ok: boolean; problems: string[]; stats: Record<string, unknown> } }> {
  const today = etDate(meta.asOf);
  const withhold = meta.exportRights !== 'confirmed_internal';       // licensed GovWin data is not placed in a downloadable file until the owner confirms the subscription permits it
  const everything = (await db.query(`select * from pipeline_opp order by priority_score_sort desc nulls last, id`.replace('priority_score_sort', `coalesce((priority_detail->>'total')::int, 0)`))).rows;
  const all = withhold ? everything.filter((o) => !(o.sources ?? []).includes('govwin')) : everything;
  const withheldCount = everything.length - all.length; const allowedIds = new Set(all.map((o) => o.id));
  // identifiers per source, so every row can be traced back to its record in GovWin, SAM.gov, the agency forecast, FPDS or an imported list
  const srcRows = all.length ? (await db.query(`select opp_id, source, source_id, url from pipeline_source_record where opp_id = any($1::bigint[])`, [all.map((o) => o.id)])).rows : [];
  const idsBy = new Map<number, { govwin: string[]; sam: string[]; forecast: string[]; contract: string[]; g2x: string[] }>();
  for (const r of srcRows) { const m = idsBy.get(r.opp_id) ?? { govwin: [], sam: [], forecast: [], contract: [], g2x: [] }; idsBy.set(r.opp_id, m);
    if (r.source === 'govwin') m.govwin.push(r.source_id); else if (r.source === 'sam_notice') { m.sam.push(/\/opp\/([0-9a-f]{32})/i.exec(r.url ?? '')?.[1] ?? r.source_id); m.g2x.push(r.source_id); }
    else if (r.source === 'g2x_forecast') m.forecast.push(r.source_id); else m.contract.push(r.source_id); }
  const idText = (o: any) => { const m = idsBy.get(o.id) ?? { govwin: [], sam: [], forecast: [], contract: [], g2x: [] }; const gw = [...new Set([o.govwin_id, ...m.govwin].filter(Boolean))];
    return [gw.length ? `GovWin ${gw.join(', ')}` : '', m.sam.length ? `SAM.gov ${m.sam.join(', ')}` : '', m.forecast.length ? `Agency forecast (G2X) ${m.forecast.join(', ')}` : '', m.contract.length ? `Contract/TO ${[...new Set(m.contract)].join(', ')}` : '', o.solicitation_number ? `Solicitation ${o.solicitation_number}` : ''].filter(Boolean).join(' | '); };
  const idsOf = (o: any) => idsBy.get(o.id) ?? { govwin: [], sam: [], forecast: [], contract: [], g2x: [] };
  const inWin = all.filter((o) => o.lifecycle === 'active' && o.review_state !== 'review' && o.review_state !== 'dismissed');
  const review = all.filter((o) => o.lifecycle === 'active' && o.review_state === 'review');
  const changes = (await db.query(`select c.*, o.title, o.department, o.agency, o.primary_url from pipeline_change c left join pipeline_opp o on o.id=c.opp_id where c.run_id > $1 and c.run_id <= $2 order by c.detected_at, c.id`, [meta.baselineRunId ?? 0, meta.runId])).rows.filter((c: any) => !c.opp_id || allowedIds.has(c.opp_id));
  const chByOpp = new Map<number, any[]>(); for (const c of changes) { if (!c.opp_id) continue; if (!chByOpp.has(c.opp_id)) chByOpp.set(c.opp_id, []); chByOpp.get(c.opp_id)!.push(c); }
  const wb = new ExcelJS.Workbook(); wb.creator = 'Federal Intelligence Hub'; wb.created = meta.asOf; wb.title = `GovCon Pipeline ${today}`; wb.company = 'Internal';
  const g = (o: any, k: string) => o.incumbent?.[k];

  const ws1 = wb.addWorksheet(SHEETS[0], { properties: { tabColor: { argb: TEAL } } });   // filled last, listed first
  // ───── 02 Master ─────
  const wsM = wb.addWorksheet(SHEETS[1], { views: [{ state: 'frozen', ySplit: 5, xSplit: 1 }] });
  banner(wsM, 'Master Opportunities — complete daily view', meta, MASTER_COLUMNS.length);
  const changeText = (o: any) => { const cs = chByOpp.get(o.id) ?? []; if (!meta.baselineRunId) return 'New (first report; no baseline)'; if (!cs.length) return 'Unchanged'; return cs.map((c) => c.kind === 'new' ? 'NEW' : c.kind === 'changed' ? `${c.field}: ${c.old_value ?? '—'} → ${c.new_value ?? '—'}${c.material ? '' : ' (minor)'}` : c.kind.replace(/_/g, ' ')).join('; '); };
  const masterRow = (o: any) => {
    const derivedRel = !o.sol_date && !o.award_date && o.fields?.derived_release ? String(o.fields.derived_release) : null; const sol = dOnly(o.sol_date ?? derivedRel), aw = dOnly(o.award_date); const inc = o.incumbent ?? {}; const cap = o.priority_detail ?? {};
    return [o.title, o.department, o.agency, o.subagency || null, concise(o.description), sol, aw, o.value_usd == null ? null : Number(o.value_usd), o.value_kind === 'vehicle_ceiling' ? VEHICLE_VALUE_TYPE : o.value_type, o.set_aside, o.instrument, o.vehicle, o.duration, o.naics, o.psc, CLASS_LABEL[o.classification] ?? o.classification,
      g(o, 'name') ?? null, g(o, 'uei') ?? null, g(o, 'piid') ?? null, g(o, 'parentVehicle') ?? null, inc.value == null ? null : Number(inc.value), inc.valueType ?? null, dOnly(inc.awardDate), dOnly(inc.endDate), inc.obligations == null ? null : Number(inc.obligations), inc.optionsRemaining ?? null,
      o.govwin_id, o.solicitation_number, o.status, (o.matched_keywords ?? []).join('; '), o.keyword_category, o.relevance == null ? null : Number(o.relevance), o.priority, o.value_kind === 'vehicle_ceiling' ? null : annualValue(o.value_usd, o.duration), (o.sol_date ?? derivedRel) && ymd(o.sol_date ?? derivedRel)! >= today ? days(today, ymd(o.sol_date ?? derivedRel)!) : null,
      (o.sources ?? []).map((s: string) => SRC_LABEL[s] ?? s).join('; '), o.primary_url, dt(o.source_updated), dt(o.first_discovered), changeText(o), o.confidence, (o.gaps ?? []).join(' • ')];
  };
  const rowsM = inWin.map(masterRow).map((r, i) => [...r, `OPP-${inWin[i].id}`, inWin[i].lifecycle, inWin[i].review_state, inWin[i].counted_value_usd == null ? null : Number(inWin[i].counted_value_usd), inWin[i].priority_detail?.total ?? null, !inWin[i].sol_date && !inWin[i].award_date && inWin[i].fields?.derived_release ? `DERIVED: contract expiration − ${inWin[i].fields.derived_lead_months ?? 6} months (estimate)` : inWin[i].sol_date_basis, inWin[i].award_date_basis, meta.runId, idsOf(inWin[i]).sam.join(', ') || null, idsOf(inWin[i]).forecast.join(', ') || null, [...new Set(idsOf(inWin[i]).contract)].join(', ') || null, idText(inWin[i])]);
  const cols = [...MASTER_COLUMNS, ...EXTRA];
  if (rowsM.length) {
    wsM.addTable({ name: 'MasterOpportunities', ref: 'A5', headerRow: true, totalsRow: false, style: { theme: 'TableStyleMedium2', showRowStripes: true }, columns: cols.map((c) => ({ name: c, filterButton: true })), rows: rowsM as any });
  } else { cols.forEach((c, i) => { wsM.getCell(5, i + 1).value = c; }); styleHeader(wsM.getRow(5)); wsM.getCell('A6').value = zeroExplanation(meta); wsM.getCell('A6').font = { italic: true, color: { argb: 'FFB45309' } }; }
  styleHeader(wsM.getRow(5));
  const dateCols = [6, 7, 23, 24], moneyCols = [8, 21, 25, 34], dtCols = [38, 39];
  rowsM.forEach((_, i) => {
    const r = wsM.getRow(6 + i);
    if (!inWin[i].sol_date && !inWin[i].award_date && inWin[i].fields?.derived_release) r.getCell(6).font = { italic: true, color: { argb: 'FF7C3AED' } };       // derived estimate: italic purple
    for (const c of dateCols) r.getCell(c).numFmt = 'yyyy-mm-dd'; for (const c of moneyCols) r.getCell(c).numFmt = '$#,##0'; for (const c of dtCols) r.getCell(c).numFmt = 'yyyy-mm-dd hh:mm';
    linkCell(r.getCell(37), inWin[i].primary_url, 'Open source record');
    for (const c of [1, 5, 12, 30, 40, 42]) r.getCell(c).alignment = { wrapText: true, vertical: 'top' };
    const pr = String(inWin[i].priority ?? ''); if (/^High/.test(pr)) r.getCell(33).font = { bold: true, color: { argb: 'FF166534' } };
  });
  widths(wsM, [44, 12, 14, 24, 60, 16, 16, 16, 24, 22, 16, 26, 16, 10, 10, 20, 26, 14, 22, 22, 16, 24, 14, 16, 16, 16, 14, 18, 26, 34, 20, 10, 14, 14, 10, 26, 18, 18, 18, 40, 11, 60, 12, 12, 16, 22, 14, 14, 14, 8, 34, 22, 26, 60]);

  // ───── 03 New & Changed ─────
  const wsC = wb.addWorksheet(SHEETS[2], { views: [{ state: 'frozen', ySplit: 5 }] });
  banner(wsC, `New & Changed since ${meta.baselineRunId ? `run ${meta.baselineRunId} (${meta.baselineStatus})` : 'start (no baseline — everything is new)'}`, meta, 11);
  const cHead = ['Change Type', 'Opportunity', 'Department', 'Agency', 'Field', 'Previous Value', 'Current Value', 'Change Detected', 'Evidence', 'Material?', 'Link', 'Source IDs'];
  cHead.forEach((h, i) => { wsC.getCell(5, i + 1).value = h; }); styleHeader(wsC.getRow(5));
  const KIND: Record<string, string> = { new: 'New', changed: 'Changed', awarded: 'Status: awarded', cancelled: 'Status: cancelled (source-stated)', out_of_window: 'Moved outside window', no_longer_matched: 'No longer matches filters', disappeared_unverified: 'Absent — UNVERIFIED', source_removed: 'Source record no longer available', returned: 'Returned to active' };
  const visible = changes.filter((c) => c.opp_id && (c.kind !== 'changed' || c.material));
  visible.forEach((c, i) => {
    const r = wsC.getRow(6 + i); r.values = [KIND[c.kind] ?? c.kind, c.title, c.department, c.agency, c.field, c.old_value, c.new_value, dt(c.detected_at), c.evidence, c.material ? 'Yes' : 'No', ''];
    r.getCell(8).numFmt = 'yyyy-mm-dd hh:mm'; linkCell(r.getCell(11), c.primary_url, 'Open'); r.getCell(12).value = c.opp_id ? idText({ id: c.opp_id, govwin_id: null, solicitation_number: null }) : null; r.getCell(9).alignment = { wrapText: true, vertical: 'top' }; r.getCell(2).alignment = { wrapText: true, vertical: 'top' };
    if (['disappeared_unverified', 'source_removed', 'cancelled'].includes(c.kind)) r.eachCell((cell) => { cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AMBER } }; });
  });
  if (!visible.length) { wsC.getCell('A6').value = meta.baselineRunId ? 'No new or materially changed opportunities since the previous report.' : 'No changes recorded.'; wsC.getCell('A6').font = { italic: true }; }
  wsC.autoFilter = { from: { row: 5, column: 1 }, to: { row: 5, column: cHead.length } }; widths(wsC, [28, 50, 12, 14, 18, 26, 26, 17, 54, 9, 10, 50]);
  wsC.getCell(`A${8 + Math.max(visible.length, 1)}`).value = 'Disappearance is never reported as cancellation unless the source states it. “No longer matches filters”, “source record unavailable” and “unverified absence” are separate states.'; wsC.getCell(`A${8 + Math.max(visible.length, 1)}`).font = { italic: true, size: 9, color: { argb: 'FF6B7280' } };

  // ───── 04 Recompetes ─────
  const rec = all.filter((o) => o.lifecycle === 'active' && o.review_state !== 'dismissed' && ['confirmed_recompete', 'likely_recompete', 'possible_followon', 'expiring_no_followon'].includes(o.classification));
  const wsR = wb.addWorksheet(SHEETS[3], { views: [{ state: 'frozen', ySplit: 5 }] });
  banner(wsR, 'Recompetes & incumbent intelligence', meta, 16);
  const rHead = ['Opportunity', 'Classification', 'Classification Evidence', 'Department', 'Agency', 'Incumbent', 'Incumbent UEI', 'Incumbent Contract / PIID', 'Parent Contract / Vehicle', 'Original Award Date', 'Expiration / Completion', 'Options Remaining', 'Incumbent Value', 'Value Type', 'Obligations (official)', 'Obligations as of',
    'Follow-on Release (forecast)', 'Follow-on Award (forecast)', 'Follow-on Status', 'Vulnerability Indicators', 'Confidence', 'Link', 'Source IDs'];
  rHead.forEach((h, i) => { wsR.getCell(5, i + 1).value = h; }); styleHeader(wsR.getRow(5));
  rec.forEach((o, i) => {
    const inc = o.incumbent ?? {}; const r = wsR.getRow(6 + i);
    r.values = [o.title, CLASS_LABEL[o.classification], o.fields?.classEvidence ?? '', o.department, o.agency, inc.name ?? null, inc.uei ?? null, inc.piid ?? null, inc.parentVehicle ?? null, dOnly(inc.awardDate), dOnly(inc.endDate), inc.optionsRemaining ?? null, inc.value == null ? null : Number(inc.value), inc.valueType ?? null, inc.obligations == null ? null : Number(inc.obligations), inc.obligationsAsOf ? dOnly(inc.obligationsAsOf) : null,
      dOnly(o.sol_date), dOnly(o.award_date), o.status, (o.indicators ?? []).map((x: any) => `[${x.label}] ${x.text} (${x.source}, ${x.asOf})`).join('\n'), o.confidence, ''];
    for (const c of [10, 11, 16, 17, 18]) r.getCell(c).numFmt = 'yyyy-mm-dd'; for (const c of [13, 15]) r.getCell(c).numFmt = '$#,##0'; linkCell(r.getCell(22), o.primary_url, 'Open'); r.getCell(23).value = idText(o);
    for (const c of [1, 3, 20]) r.getCell(c).alignment = { wrapText: true, vertical: 'top' };
  });
  if (!rec.length) wsR.getCell('A6').value = 'No recompete or follow-on candidates in the current window.';
  wsR.autoFilter = { from: { row: 5, column: 1 }, to: { row: 5, column: rHead.length } }; widths(wsR, [44, 18, 36, 12, 14, 26, 14, 22, 22, 14, 14, 14, 16, 26, 16, 14, 14, 14, 26, 60, 11, 10, 50]);
  wsR.getCell(`A${8 + Math.max(rec.length, 1)}`).value = 'A contract expiring does not by itself prove a recompete: “Contract expiring — no follow-on identified” rows have no solicitation, forecast or notice citing them; “Possible follow-on” and “Likely” rows have some textual link; “Confirmed” rows have a GovWin incumbent flag or a notice citing the contract as incumbent/current. Obligations come from FPDS/G2X only; GovWin values are estimates.'; wsR.getCell(`A${8 + Math.max(rec.length, 1)}`).font = { italic: true, size: 9, color: { argb: 'FF6B7280' } };

  // ───── 05 18–24 month outlook ─────
  const out = inWin.filter((o) => ['18–24 months', 'Contract expires 18–24 months (no release date)'].includes(bucket(o, today)));   // derived release dates fall in the plain month windows
  const wsO = wb.addWorksheet(SHEETS[4], { views: [{ state: 'frozen', ySplit: 5 }] });
  banner(wsO, 'Months 18–24 outlook — early capture positioning', meta, 12);
  const oHead = ['Opportunity', 'Department', 'Agency', 'Milestone Used', 'Anticipated Date', 'Date Basis', 'Months Out', 'Est. Value', 'Classification', 'Incumbent', 'Priority', 'Relevance', 'Matched Keywords', 'Link', 'Source IDs'];
  oHead.forEach((h, i) => { wsO.getCell(5, i + 1).value = h; }); styleHeader(wsO.getRow(5));
  out.forEach((o, i) => {
    const derivedD = !o.sol_date && !o.award_date ? o.fields?.derived_release : null; const useSol = !!o.sol_date || !!derivedD; const viaExp = !o.sol_date && !o.award_date && !derivedD; const d = o.sol_date ?? derivedD ?? (viaExp ? o.incumbent?.endDate : o.award_date); const r = wsO.getRow(6 + i);
    r.values = [o.title, o.department, o.agency, useSol ? (derivedD ? 'Solicitation release (DERIVED)' : 'Solicitation release') : viaExp ? 'Incumbent contract expiration (no release/award date)' : 'Award', dOnly(d), derivedD ? `derived: contract expiration − ${o.fields.derived_lead_months ?? 6} months` : useSol ? o.sol_date_basis : viaExp ? 'contract end date (source record)' : o.award_date_basis, Number((days(today, ymd(d)!) / 30.44).toFixed(1)), o.value_usd == null ? null : Number(o.value_usd), CLASS_LABEL[o.classification], o.incumbent?.name ?? null, o.priority, o.relevance == null ? null : Number(o.relevance), (o.matched_keywords ?? []).join('; '), ''];
    r.getCell(5).numFmt = 'yyyy-mm-dd'; r.getCell(8).numFmt = '$#,##0'; linkCell(r.getCell(14), o.primary_url, 'Open'); r.getCell(15).value = idText(o); r.getCell(1).alignment = { wrapText: true, vertical: 'top' };
  });
  if (!out.length) wsO.getCell('A6').value = 'No opportunities with a dated milestone, or an incumbent contract expiring, in months 18–24. (FY-only forecasts without a published month are excluded here; see Master.)';
  wsO.autoFilter = { from: { row: 5, column: 1 }, to: { row: 5, column: oHead.length } }; widths(wsO, [48, 12, 14, 18, 14, 18, 10, 16, 20, 26, 18, 10, 34, 10, 50]);

  // ───── 06 Capture priorities (Opportunity Intelligence Priority — company-agnostic) ─────
  const ranked = [...inWin].sort((a, b) => (b.priority_detail?.total ?? 0) - (a.priority_detail?.total ?? 0));
  const wsP = wb.addWorksheet(SHEETS[5], { views: [{ state: 'frozen', ySplit: 5 }] });
  banner(wsP, 'Opportunity Intelligence Priority — objective, company-agnostic ranking (weights are configurable)', meta, 18);
  const pHead = ['Rank', 'Opportunity', 'Department', 'Agency', 'Priority', 'Score', 'Keyword & technical relevance (30%)', 'Opportunity value (20%)', 'Procurement timeline (15%)', 'Recompete & incumbent intelligence (15%)', 'Maturity & data confidence (10%)', 'Agency procurement activity (10%)',
    'Competition Type / Set-Aside (informational)', 'Primary NAICS (informational)', 'Contract Vehicle (informational)', 'Unknown inputs', 'Vulnerability Indicators', 'Intelligence Gaps', 'Link', 'Source IDs'];
  pHead.forEach((h, i) => { wsP.getCell(5, i + 1).value = h; }); styleHeader(wsP.getRow(5));
  ranked.forEach((o, i) => {
    const cap = o.priority_detail ?? {}; const comp = (k: string) => (cap.components ?? []).find((c: any) => c.key === k); const r = wsP.getRow(6 + i);
    const cell = (k: string) => { const c = comp(k); return c ? `${c.score}${c.known ? '' : ' ?'}` : null; };
    r.values = [i + 1, o.title, o.department, o.agency, o.priority, cap.total ?? null, cell('relevance'), cell('value'), cell('timeline'), cell('recompete'), cell('maturity'), cell('agency'), o.set_aside ?? null, o.naics ?? null, o.vehicle ?? null, (cap.unknowns ?? []).join(' • '), (o.indicators ?? []).map((x: any) => `[${x.label}] ${x.text}`).join('\n'), (o.gaps ?? []).join(' • '), ''];
    linkCell(r.getCell(19), o.primary_url, 'Open'); r.getCell(20).value = idText(o); for (const c of [2, 16, 17, 18]) r.getCell(c).alignment = { wrapText: true, vertical: 'top' };
  });
  wsP.autoFilter = { from: { row: 5, column: 1 }, to: { row: 5, column: pHead.length } }; widths(wsP, [6, 46, 12, 14, 10, 8, 14, 12, 12, 16, 14, 14, 26, 12, 26, 50, 60, 50, 10, 50]);
  wsP.getCell(`A${8 + Math.max(ranked.length, 1)}`).value = '? = the input was not available, so a neutral score was used (it lowers confidence, not the priority). Default weights: keyword/technical relevance 30%, opportunity value 20%, procurement timeline 15%, recompete/incumbent intelligence 15%, maturity & data confidence 10%, agency procurement activity 10%. Company qualifications (past performance, certifications, size status, vehicles) and prime/subcontractor eligibility are NOT used.'; wsP.getCell(`A${8 + Math.max(ranked.length, 1)}`).font = { italic: true, size: 9, color: { argb: 'FF6B7280' } };

  // ───── 07 Data quality ─────
  const wsD = wb.addWorksheet(SHEETS[6]); banner(wsD, 'Data quality, coverage and licensing caveats', meta, 6);
  let r0 = 5; const section = (t: string) => { wsD.getCell(r0, 1).value = t; wsD.getCell(r0, 1).font = { bold: true, size: 12, color: { argb: NAVY } }; r0++; };
  const table = (head: string[], rows: any[][], opt: { wrap?: number[] } = {}) => { head.forEach((h, i) => { wsD.getCell(r0, i + 1).value = h; }); styleHeader(wsD.getRow(r0)); r0++; for (const row of rows) { row.forEach((v, i) => { const c = wsD.getCell(r0, i + 1); c.value = v as any; if (opt.wrap?.includes(i)) c.alignment = { wrapText: true, vertical: 'top' }; }); r0++; } if (!rows.length) { wsD.getCell(r0, 1).value = '(none)'; r0++; } r0++; };
  section('A. Source coverage');
  table(['Source', 'Status', 'Records', 'Reported total', 'Detail'], meta.coverage.map((c) => [c.source, c.status.toUpperCase(), c.fetched ?? null, c.expected ?? null, c.detail]), { wrap: [4] });
  wsD.getCell(r0 - 1 - meta.coverage.length - 0, 1);
  const miss = (name: string, f: (o: any) => boolean) => [name, inWin.filter(f).length, inWin.length ? Math.round(100 * inWin.filter(f).length / inWin.length) + '%' : '—'];
  section('B. Missing fields (Master population)');
  table(['Field', 'Records missing', 'Share'], [miss('Solicitation release date', (o) => !o.sol_date), miss('Approximate award date', (o) => !o.award_date), miss('Estimated value', (o) => o.value_usd == null), miss('Set-aside / competition type', (o) => !o.set_aside), miss('Contract vehicle', (o) => !o.vehicle), miss('NAICS', (o) => !o.naics), miss('Release date is an estimate, not government-confirmed', (o) => o.sol_date_basis === 'deltek_estimate'), miss('Classification unknown', (o) => o.classification === 'unknown'), miss('Recompete without identified incumbent', (o) => ['likely_recompete', 'possible_followon', 'confirmed_recompete'].includes(o.classification) && !o.incumbent?.name)]);
  const conflictSeen = new Set<string>();       // organisation-name variants (agency/subagency spelling, case) are normalised elsewhere and are noise here; identical rows are shown once
  const conflicts = inWin.flatMap((o) => (o.fields?.conflicts ?? []).filter((c: any) => !['agency', 'subagency'].includes(c.field) && String(c.a.value).trim().toLowerCase() !== String(c.b.value).trim().toLowerCase()).map((c: any) => [o.title, c.field, `${c.a.source}: ${c.a.value}${c.a.basis ? ' (' + c.a.basis + ')' : ''}`, `${c.b.source}: ${c.b.value}${c.b.basis ? ' (' + c.b.basis + ')' : ''}`, o.primary_url])).filter((r: any[]) => { const k = r.slice(0, 4).join('|'); const rev = [r[0], r[1], r[3], r[2]].join('|'); if (conflictSeen.has(k) || conflictSeen.has(rev)) return false; conflictSeen.add(k); return true; });
  section('C. Source conflicts (both values retained; display value follows source precedence: official record > GovWin > forecast)'); table(['Opportunity', 'Field', 'Value A', 'Value B', 'Link'], conflicts, { wrap: [0] });
  section(`D. Low-confidence review queue (${review.length}) — relevant records below the relevance threshold, preserved for review`);
  table(['Opportunity', 'Department', 'Agency', 'Relevance', 'Matched', 'Rationale', 'Link'], review.slice(0, 500).map((o) => [o.title, o.department, o.agency, o.relevance == null ? null : Number(o.relevance), (o.matched_keywords ?? []).join('; '), o.relevance_detail?.rationale ?? '', o.primary_url]), { wrap: [0, 5] });
  const lr = (await db.query(`select l.*, o.title from pipeline_link_review l join pipeline_opp o on o.id=l.opp_id where l.status='open' order by l.score desc limit 300`)).rows;
  section('E. Probable matches awaiting review (never auto-merged)'); table(['Record', 'Candidate ID', 'Reason', 'Score'], lr.map((l) => [l.title, l.candidate, l.reason, Number(l.score)]), { wrap: [0, 2] });
  const stale = inWin.filter((o) => o.source_updated && days(ymd(o.source_updated)!, today) > 120);
  section('F. Stale records (source last updated > 120 days ago)'); table(['Opportunity', 'Last source update', 'Sources'], stale.slice(0, 300).map((o) => [o.title, dOnly(o.source_updated), (o.sources ?? []).join(', ')]), { wrap: [0] });
  if (withheldCount) { section('A0. Licensed data withheld'); table(['Item', 'Value'], [['GovWin-sourced opportunities not included in this workbook', withheldCount], ['Reason', 'Licence for internal Excel export and retention is not confirmed in Pipeline settings']], { wrap: [1] }); }
  const au = meta.audit ?? {};
  const fr = new Map<string, any>((au.freshness ?? []).map((f: any) => [f.source, f]));
  const ageOf = (iso2?: string | null) => (iso2 ? `${Math.max(0, Math.round((meta.asOf.getTime() - new Date(iso2).getTime()) / 36e5))} h ago` : '—');
  section('A2. Data freshness (stored records, all runs)');
  table(['Source', 'Stored records', 'Last retrieved', 'Newest source update'], [...fr.values()].map((f: any) => [SRC_LABEL[f.source] ?? f.source, f.records, `${f.lastRetrieved ? f.lastRetrieved.slice(0, 16).replace('T', ' ') + ' UTC (' + ageOf(f.lastRetrieved) + ')' : '—'}`, f.newestSourceUpdate ? f.newestSourceUpdate.slice(0, 10) : '—']));
  if ((au.completeness ?? []).length) { section('A3. Query completeness — a unit is complete only when its cursor was exhausted'); table(['Source', 'Units', 'Complete', 'Failed after retries', 'Truncated at page ceiling', 'Complete only above a value floor', 'Failed / truncated / value-floored units'], au.completeness.map((c: any) => [c.source, c.units, c.complete, c.failed, c.truncated, (c.flooredUnits ?? []).length, [...c.failedUnits.map((x: string) => 'FAILED ' + x), ...c.truncatedUnits.map((x: string) => 'TRUNCATED ' + x), ...(c.flooredUnits ?? []).map((x: string) => 'FLOORED ' + x)].join(' | ')]), { wrap: [6] }); }
  section('H. Pipeline funnel — how discovered records became opportunities');
  const fk = ['discovered', 'out_of_scope', 'excluded_component', 'duplicate_in_run', 'no_keyword_match', 'below_min_value', 'review_product_psc', 'review_weak_evidence', 'review_low_score', 'qualifying', 'new_opportunities', 'merged_into_existing', 'merged_cross_source'];
  const FL: Record<string, string> = { discovered: 'Discovered', out_of_scope: 'Outside the departments in scope', excluded_component: 'Excluded component (setting)', duplicate_in_run: 'Duplicate within run', no_keyword_match: 'No keyword evidence', below_min_value: 'Below minimum value', review_product_psc: 'Review: supply PSC, weak match', review_weak_evidence: 'Review: single description-only keyword mention', review_low_score: `Review: relevance < ${au.thresholds?.relevance ?? 25}`, qualifying: 'Qualifying', new_opportunities: 'New canonical opportunities', merged_into_existing: 'Merged into an existing opportunity', merged_cross_source: '… of which cross-source identity matches' };
  const srcs = Object.keys(au.bySource ?? {});
  table(['Stage', ...srcs.map((x) => SRC_LABEL[x] ?? x), 'Total'], fk.map((k) => [FL[k], ...srcs.map((x) => au.bySource[x][k] ?? 0), srcs.reduce((a, x) => a + (au.bySource[x][k] ?? 0), 0)]));
  section('I. By agency (discovered vs kept)'); table(['Department — agency', 'Discovered', 'Qualifying', 'Review'], Object.entries(au.byAgency ?? {}).sort((a: any, b: any) => b[1].discovered - a[1].discovered).map(([k, v]: any) => [k, v.discovered, v.qualifying, v.review]));
  section('J. Date windows (active, qualified opportunities)'); table(['Window', 'By release date', 'By approximate award date'], BUCKETS.map((b) => [b, au.byBucket?.[b] ?? 0, au.byAwardBucket?.[b] ?? 0]));
  const kwAll = (await db.query(`select term from pipeline_keyword where enabled order by term`)).rows.map((r: any) => r.term as string);
  section('K. Keyword hit counts this run (zero-hit keywords included)'); table(['Keyword', 'Records matched'], kwAll.map((k) => [k, au.byKeyword?.[k] ?? 0]).sort((a: any, b: any) => b[1] - a[1]));
  section(`L. Relevance distribution (threshold ${au.thresholds?.relevance ?? 25}; below → review queue)`); table(['Score band', 'Qualifying', 'Review'], Object.keys(au.histogram ?? {}).sort().map((k) => [k, au.histogram[k].qualifying, au.histogram[k].review]));
  section('M. Possible false negatives — records with no dictionary keyword that mention related words');
  const nm = au.nearMiss ?? { loose: {}, samples: [], acronymSuppressed: 0, noKeywordByNaics: {} };
  table(['Related word', 'Records without a keyword hit'], Object.entries(nm.loose).sort((a: any, b: any) => b[1] - a[1]).map(([k, v]) => [k, v as number]));
  table(['Source', 'Example title (not matched)', 'Related word'], nm.samples.map((x: any) => [x.source, x.title, x.term]), { wrap: [1] });
  table(['Check', 'Count'], [['Acronym-only matches suppressed because the text is ALL CAPS', nm.acronymSuppressed], ...Object.entries(nm.noKeywordByNaics).sort((a: any, b: any) => b[1] - a[1]).slice(0, 12).map(([k, v]) => [`Expiring awards in NAICS ${k} with no dictionary keyword (not listed; set “NAICS-only to review” to list them)`, v as number])]);
  section('G. Licensing, export and interpretation caveats');
  table(['Topic', 'Note'], [
    ['GovWin licence', meta.exportRights === 'confirmed_internal' ? 'Internal Excel export and retention confirmed by the account owner.' : 'Rights to generate and retain internal Excel exports have NOT been confirmed in Settings; automated email/distribution is disabled until they are. Do not forward this workbook outside the organisation.'],
    ['Money', 'GovWin oppValue and estimatedValue are in thousands of dollars and are estimates (ceiling incl. options). They are never added to obligations or awards. Official obligations come from FPDS via G2X with an as-of date.'],
    ['Dates', 'Release/award dates carry a basis: government, government estimate, or Deltek estimate. FY-only forecasts have no month and are not placed in month buckets. Reporting context is US Eastern.'],
    ['Forecast vs SAM', 'An opportunity missing from SAM.gov is not proof that a forecast is false.'],
    ['CPARS', 'CPARS and other restricted evaluations are not accessed; no performance judgement is made about any contractor.'],
    ['Coverage', 'DoD/DoW (incl. DoW aliases), DHS, DOJ, HHS (NIH, CMS, CDC, FDA and other operating divisions) and VA with subordinate components. DoD and DOJ have no forecast dataset in G2X; their forecast coverage depends on GovWin. DHS, HHS and VA forecasts are read per fiscal year with exact totals.'],
    ['Priority', 'Opportunity Intelligence Priority is company-agnostic. Company-specific qualification (past performance, certifications, size status, vehicles) and prime/subcontractor eligibility are disabled and are not inferred; competition type, set-aside, NAICS and vehicle are informational only.'],
  ], { wrap: [1] });
  widths(wsD, [46, 22, 30, 34, 70, 40, 14]);

  // ───── 01 Executive summary (first sheet) ─────
  banner(ws1, 'GovCon Pipeline — Executive Summary (DoD/DoW, DHS, DOJ, HHS and VA, rolling window)', meta, 6);
  ws1.mergeCells('A1:F1'); { const t = ws1.getCell('A1'); t.value = 'GovCon Pipeline — Executive Summary'; t.font = { bold: true, size: 20, color: { argb: 'FFFFFFFF' }, name: 'Calibri' }; t.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: NAVY } }; t.alignment = { vertical: 'middle', indent: 1 }; ws1.getRow(1).height = 40; }
  ws1.mergeCells('A2:F2'); { const t = ws1.getCell('A2'); t.value = `DoD/DoW · DHS · DOJ · HHS · VA   |   As of ${meta.asOf.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })} ET   |   Run ${meta.runId}   |   Window ${meta.windowFrom} → ${meta.windowTo}   |   ${meta.status === 'complete' ? 'All sources complete' : 'PARTIAL — see coverage'}`; t.font = { size: 10, color: { argb: 'FFFFFFFF' }, bold: meta.status !== 'complete' }; t.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: TEAL } }; t.alignment = { vertical: 'middle', indent: 1 }; ws1.getRow(2).height = 22; }
  ws1.mergeCells('A3:F3');
  let dashFailed = false; ws1.views = [{ showGridLines: false }]; let e = 5; const kv = (k: string, v: any, note = '') => { ws1.getCell(e, 1).value = k; ws1.getCell(e, 1).font = { bold: true }; ws1.getCell(e, 2).value = v; if (note) { ws1.getCell(e, 3).value = note; ws1.getCell(e, 3).font = { italic: true, size: 9, color: { argb: 'FF6B7280' } }; } e++; };
  if (meta.status !== 'complete') { ws1.mergeCells(e, 1, e, 6); const c = ws1.getCell(e, 1); c.value = `PARTIAL REPORT — ${meta.coverage.filter((x) => !COMPLETE_STATES.has(x.status)).map((x) => `${x.source}: ${x.status}`).join('; ')}. Counts below reflect only the sources that responded; absence of an opportunity here is not evidence that it does not exist.`; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AMBER } }; c.alignment = { wrapText: true, vertical: 'top' }; c.font = { bold: true, color: { argb: 'FF92400E' } }; ws1.getRow(e).height = 48; e += 2; }
  if (withheldCount) { ws1.mergeCells(e, 1, e, 6); const c = ws1.getCell(e, 1); c.value = `GovWin-licensed data WITHHELD: ${withheldCount} opportunities that include GovWin IQ data are not in this workbook because the licence setting (internal Excel export & retention) is not confirmed. They remain visible inside the app. Confirm the licence in Pipeline settings and regenerate the report to include them.`; c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: RED } }; c.alignment = { wrapText: true, vertical: 'top' }; c.font = { bold: true, color: { argb: 'FF991B1B' } }; ws1.getRow(e).height = 48; e += 2; }
  if (!inWin.length) { ws1.mergeCells(e, 1, e, 6); const c = ws1.getCell(e, 1); c.value = zeroExplanation(meta); c.alignment = { wrapText: true }; ws1.getRow(e).height = 50; e += 2; }
  const val = inWin.filter((o) => o.counted_value_usd != null); const vehOpps = inWin.filter((o) => o.value_kind === 'vehicle_ceiling' && o.value_usd != null);
  const newToday = changes.filter((c) => c.kind === 'new').length; const matChanged = new Set(changes.filter((c) => c.kind === 'changed' && c.material).map((c) => c.opp_id)).size;
  if (inWin.length) {       // dashboard image: KPI tiles + charts, then every figure again as ordinary cells below
    const dd = await dashboardData(db, { inWin, reviewCount: review.length, newToday, matChanged, hasBaseline: !!meta.baselineRunId, coverage: meta.coverage, status: meta.status, today });
    const dash = await renderDashboard(dd);
    if (dash) { const id = wb.addImage({ buffer: dash.png as any, extension: 'png' }); ws1.addImage(id, { tl: { col: 0, row: e - 1 }, ext: { width: dash.width, height: dash.height } }); e += Math.ceil(dash.height / 20) + 1; }
    else dashFailed = true;
  }
  kv('Distinct qualifying opportunities', inWin.length); kv('Recompete / follow-on candidates', rec.length, 'confirmed + likely + possible'); kv('High-priority opportunities', inWin.filter((o) => /^High/.test(o.priority ?? '')).length);
  kv('New since previous report', meta.baselineRunId ? newToday : inWin.length, meta.baselineRunId ? '' : 'first report — everything is new'); kv('Materially changed', matChanged); kv('Low-confidence (review queue)', review.length);
  kv('Aggregate estimated value (counted)', val.reduce((a, o) => a + Number(o.counted_value_usd), 0), `${val.length} of ${inWin.length} have a counted value. Forecast estimates only (GovWin total incl. options). NOT additive with awards/obligations; scopes may overlap.`);
  ws1.getCell(e - 1, 2).numFmt = '$#,##0'; kv('Vehicle ceilings NOT counted', vehOpps.reduce((a, o) => a + Number(o.value_usd), 0), `${vehOpps.length} GWAC/IDIQ/multiple-award vehicle ceilings, shown for reference only: value exists only when task orders are won.`);
  ws1.getCell(e - 1, 2).numFmt = '$#,##0'; kv('Reporting window', `${meta.windowFrom} → ${meta.windowTo}`); kv('Baseline', meta.baselineRunId ? `Run ${meta.baselineRunId} (${meta.baselineStatus})` : 'none');
  e++;
  { const au2 = meta.audit ?? {}; const fr2 = new Map<string, any>((au2.freshness ?? []).map((f: any) => [f.source, f]));
    ws1.getCell(e, 1).value = 'Source coverage & freshness'; ws1.getCell(e, 1).font = { bold: true, size: 12, color: { argb: NAVY } }; e++;
    ['Source', 'Status', 'Detail / gap'].forEach((h2, i) => { ws1.getCell(e, i + 1).value = h2; }); styleHeader(ws1.getRow(e), TEAL); e++;
    for (const c of meta.coverage) { ws1.getCell(e, 1).value = c.source; ws1.getCell(e, 2).value = c.status.toUpperCase(); ws1.getCell(e, 3).value = c.detail; ws1.getCell(e, 3).alignment = { wrapText: true, vertical: 'top' }; ws1.getRow(e).height = Math.min(90, 15 * Math.ceil(c.detail.length / 70)); if (c.status !== 'ok') ws1.getCell(e, 2).font = { bold: true, color: { argb: 'FFB45309' } }; e++; }
    const fy = inWin.filter((o) => (o.sources ?? []).includes('g2x_forecast')); const gaps: string[] = [];
    if (!meta.coverage.some((c) => c.source === 'GovWin IQ' && c.status === 'ok')) gaps.push('GovWin IQ coverage is MISSING: no GovWin forecasts, analyst dates, incumbents or milestones are included.');
    if (fy.length) gaps.push(`Agency forecasts (DHS, HHS, VA) are incomplete for planning: ${fy.filter((o) => !o.sol_date).length} of ${fy.length} carry only a fiscal year (no month). DoD and DOJ publish no forecast dataset in G2X; DHS, HHS and VA forecasts are fiscal-year only.`);
    for (const c of au2.completeness ?? []) { if (c.failed || c.truncated) gaps.push(`${c.source}: ${c.failed} query unit(s) failed after retries and ${c.truncated} truncated — results for those date slices are incomplete.`); if ((c.flooredUnits ?? []).length) gaps.push(`${c.source}: ${(c.flooredUnits ?? []).length} single-day slice(s) exceeded the page ceiling and were retrieved completely only for awards at or above a value floor (${(c.flooredUnits ?? []).slice(0, 2).join('; ')}); smaller awards in those slices were not retrieved.`); }
    const st = [...fr2.values()]; if (st.length) gaps.push('Freshness (last retrieved): ' + st.map((f: any) => `${SRC_LABEL[f.source] ?? f.source} ${f.lastRetrieved ? f.lastRetrieved.slice(0, 16).replace('T', ' ') + 'Z' : 'never'}`).join('; '));
    gaps.push('This workbook does not claim comprehensive DoD/DoW or DHS coverage unless every source above is OK and no query unit failed or was truncated.');
    for (const g2 of gaps) { ws1.mergeCells(e, 1, e, 6); ws1.getCell(e, 1).value = '• ' + g2; ws1.getCell(e, 1).alignment = { wrapText: true, vertical: 'top' }; ws1.getRow(e).height = Math.max(18, 15 * Math.ceil(g2.length / 110)); e++; }
  }
  e++;
  const tally = (title: string, keyf: (o: any) => string, order?: string[], limit = 15) => {
    const m = new Map<string, number>(); for (const o of inWin) { const k = keyf(o) || '(not stated)'; m.set(k, (m.get(k) ?? 0) + 1); }
    let ent = [...m.entries()]; ent = order ? order.filter((k) => m.has(k)).map((k) => [k, m.get(k)!] as [string, number]).concat(ent.filter(([k]) => !order.includes(k))) : ent.sort((a, b) => b[1] - a[1]).slice(0, limit);
    ws1.getCell(e, 1).value = title; ws1.getCell(e, 2).value = 'Count'; ws1.getCell(e, 3).value = 'Share'; styleHeader(ws1.getRow(e), TEAL); ws1.getRow(e).height = 20; e++;
    const start = e; for (const [k, n] of ent) { ws1.getCell(e, 1).value = k; ws1.getCell(e, 2).value = n; ws1.getCell(e, 3).value = inWin.length ? n / inWin.length : 0; ws1.getCell(e, 3).numFmt = '0%'; e++; }
    if (ent.length) ws1.addConditionalFormatting({ ref: `B${start}:B${e - 1}`, rules: [{ type: 'dataBar', priority: 1, cfvo: [{ type: 'num', value: 0 }, { type: 'max' }], color: { argb: 'FF5EA9A3' } } as any] });
    e++;
  };
  { const vc = await valueConcentration(db, today); const usd0 = (n: number) => '$' + Math.round(n).toLocaleString('en-US');
    ws1.getCell(e, 1).value = 'Pipeline value concentration'; ws1.getCell(e, 1).font = { bold: true, size: 12, color: { argb: NAVY } }; e++;
    ws1.mergeCells(e, 1, e, 6); ws1.getCell(e, 1).value = `${vc.population.withValue} of ${vc.population.active} opportunities carry a value estimate (total ${usd0(vc.population.totalUsd)}; median ${vc.population.medianUsd ? usd0(vc.population.medianUsd) : '—'}). ${vc.population.megaCount} mega-vehicle estimate(s) ≥ $1B hold ${usd0(vc.population.megaUsd)}; excluding them the total is ${usd0(vc.population.totalExMegaUsd)}. Agency concentration (HHI ${vc.hhi.agency}): ${vc.hhi.interpretation}. Estimates include option years, can overlap, and are not additive with obligations.`; ws1.getCell(e, 1).alignment = { wrapText: true, vertical: 'top' }; ws1.getRow(e).height = 62; e++;
    ['Top share', '% of total value', '% excluding ≥$1B'].forEach((h2, i) => { ws1.getCell(e, i + 1).value = h2; }); styleHeader(ws1.getRow(e), TEAL); ws1.getRow(e).height = 20; e++;
    for (const t of vc.topShares) { ws1.getCell(e, 1).value = `Top ${t.n} opportunit${t.n === 1 ? 'y' : 'ies'}`; ws1.getCell(e, 2).value = t.sharePct / 100; ws1.getCell(e, 2).numFmt = '0.0%'; ws1.getCell(e, 3).value = t.sharePctExMega / 100; ws1.getCell(e, 3).numFmt = '0.0%'; e++; }
    e++; ['Ten largest by estimated value', 'Value', 'Cumulative share'].forEach((h2, i) => { ws1.getCell(e, i + 1).value = h2; }); styleHeader(ws1.getRow(e), TEAL); ws1.getRow(e).height = 20; e++;
    for (const t of vc.top) { ws1.getCell(e, 1).value = `${t.title} — ${t.department}/${t.agency}`; ws1.getCell(e, 1).alignment = { wrapText: true }; ws1.getCell(e, 2).value = t.valueUsd; ws1.getCell(e, 2).numFmt = '$#,##0'; ws1.getCell(e, 3).value = t.cumulativePct / 100; ws1.getCell(e, 3).numFmt = '0.0%'; e++; }
    e++; ['Value by size band', 'Opportunities', 'Share of value'].forEach((h2, i) => { ws1.getCell(e, i + 1).value = h2; }); styleHeader(ws1.getRow(e), TEAL); ws1.getRow(e).height = 20; e++;
    for (const b of vc.bySize) { ws1.getCell(e, 1).value = b.band; ws1.getCell(e, 2).value = b.n; ws1.getCell(e, 3).value = b.sharePct / 100; ws1.getCell(e, 3).numFmt = '0.0%'; e++; }
    e++; ['Value by timing window', 'Opportunities', 'Share of value'].forEach((h2, i) => { ws1.getCell(e, i + 1).value = h2; }); styleHeader(ws1.getRow(e), TEAL); ws1.getRow(e).height = 20; e++;
    for (const b of vc.byWindow) { ws1.getCell(e, 1).value = b.band; ws1.getCell(e, 2).value = b.n; ws1.getCell(e, 3).value = b.sharePct / 100; ws1.getCell(e, 3).numFmt = '0.0%'; e++; }
    e++; }
  tally('By department', (o) => o.department); tally('By component (agency)', (o) => `${o.department} — ${o.agency}`, undefined, 20); tally('By timing window', (o) => bucket(o, today), BUCKETS); tally('Release date basis', (o) => o.sol_date ? ({ government: 'Government-confirmed', government_estimate: 'Government estimate', deltek_estimate: 'Deltek (GovWin analyst) estimate' } as Record<string, string>)[o.sol_date_basis] ?? 'Source date' : o.award_date ? 'No release date (award date only)' : o.fields?.derived_release ? `DERIVED: contract expiration − ${o.fields.derived_lead_months ?? 6} months` : o.incumbent?.endDate ? 'No release date (contract expiration only)' : o.fields?.fiscalYear ? 'Fiscal year only' : 'No date at all'); tally('By release quarter (US federal FY)', quarter, undefined, 14);
  tally('By set-aside / competition', (o) => o.set_aside ?? ''); tally('By contract vehicle', (o) => o.vehicle ?? '', undefined, 10); tally('By procurement instrument', (o) => o.instrument ?? ''); tally('New vs recompete', (o) => CLASS_LABEL[o.classification] ?? o.classification); tally('By capture priority', (o) => o.priority ?? '');
  tally('By primary source', (o) => (o.sources ?? []).map((s: string) => SRC_LABEL[s] ?? s).join(' + '));
  widths(ws1, [52, 16, 60, 14, 14, 14]); ws1.views = [{ state: 'frozen', ySplit: 2, showGridLines: false }];
  const countBy = (keyf: (o: any) => string, order?: string[]) => { const m = new Map<string, number>(); for (const o of inWin) { const k = keyf(o) || '(not stated)'; m.set(k, (m.get(k) ?? 0) + 1); } const e = [...m.entries()]; return (order ? order.filter((k) => m.has(k)).map((k) => [k, m.get(k)!] as [string, number]) : e.sort((a, b) => b[1] - a[1]).slice(0, 8)); };

  // ───── write (archive existing; never overwrite history) ─────
  void dashFailed;
  const sub = `As of ${meta.asOf.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' })} ET   |   Run ${meta.runId}   |   Window ${meta.windowFrom} → ${meta.windowTo}   |   ${meta.status === 'complete' ? 'All sources complete' : 'PARTIAL — see Executive Summary'}`;
  polishExecTables(ws1, 4);
  polishSheet(wsM, { title: 'Master Opportunities', subtitle: sub, description: `${inWin.length.toLocaleString('en-US')} qualifying opportunities, one row each. Filter on any column; freeze panes keep the title and header in view. Purple italic dates are derived estimates.`, lastCol: cols.length, lastData: 5 + rowsM.length, table: true, priorityCol: 33, classCol: 16 });
  polishSheet(wsC, { title: 'New & Changed', subtitle: sub, description: 'What is new, and what moved materially, since the previous report. Amber rows are cancellations or absences that need checking.', lastCol: cHead.length, lastData: 5 + Math.max(visible.length, 1), zebra: true });
  polishSheet(wsR, { title: 'Recompetes & Incumbent Intelligence', subtitle: sub, description: 'Expiring and follow-on contracts with the evidence behind each classification. Confirmed rows have a verified incumbent contract; others are hypotheses to check.', lastCol: rHead.length, lastData: 5 + Math.max(rec.length, 1), zebra: true, classCol: 2 });
  polishSheet(wsO, { title: 'Months 18–24 Outlook', subtitle: sub, description: 'Opportunities expected to reach the market in 18–24 months, for early capture positioning. Date basis shows whether the date is stated, estimated or derived.', lastCol: oHead.length, lastData: 5 + Math.max(out.length, 1), zebra: true, priorityCol: 11 });
  polishSheet(wsP, { title: 'Capture Priorities', subtitle: sub, description: 'Opportunities ranked by the company-agnostic Opportunity Intelligence Priority. A “?” means an input was unknown, so a neutral score was used.', lastCol: pHead.length, lastData: 5 + Math.max(ranked.length, 1), zebra: true, priorityCol: 5, scoreCol: 6 });
  polishSheet(wsD, { title: 'Data Quality & Coverage', subtitle: sub, description: 'Which sources responded, what is missing or conflicting, and what was filtered out and why. Read this before relying on any count.', lastCol: 7, headerRow: 0, firstData: 5, lastData: wsD.rowCount, statusCol: 2 });
  styleDataQuality(wsD);
  for (let r = 6; r < 6 + ranked.length; r++) for (const c of [1, 5, 6, 7, 8, 9, 10, 11, 12]) wsP.getRow(r).getCell(c).alignment = { vertical: 'top', horizontal: 'center' };
  const { dir } = await reportDir(meta.dry);
  const file = join(dir, `GovCon_Pipeline_${today}.xlsx`);
  if (!meta.dry && existsSync(file)) { const arch = join(dir, 'archive'); await mkdir(arch, { recursive: true, mode: 0o700 }); const m = await stat(file); await rename(file, join(arch, `GovCon_Pipeline_${today}_${m.mtime.toISOString().replace(/[:.]/g, '').slice(0, 15)}.xlsx`)); }
  const buf = Buffer.from(await wb.xlsx.writeBuffer()); await writeFile(file, buf, { mode: 0o600 });
  const validation = await validateWorkbook(file, { masterRows: rowsM.length, runId: meta.runId, withLinks: inWin.filter((o) => o.primary_url).length });
  return { file, bytes: buf.length, rows: inWin.length, validation };
}

function zeroExplanation(meta: ReportMeta) {
  const bad = meta.coverage.filter((c) => c.status !== 'ok');
  return bad.length ? `No qualifying opportunities are listed, but source coverage was INCOMPLETE (${bad.map((b) => `${b.source}: ${b.status}`).join('; ')}). This does not mean there are none.` : 'No qualifying opportunities were found; all configured sources responded completely, so this is a true zero result for the current keywords and window.';
}

/** Re-open the written file and check structure, counts, typed values and links. */
export async function validateWorkbook(file: string, exp: { masterRows: number; runId: number; withLinks: number }) {
  const problems: string[] = []; const stats: Record<string, unknown> = {};
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(file);
  const names = wb.worksheets.map((w) => w.name); stats.sheets = names;
  if (JSON.stringify(names) !== JSON.stringify(SHEETS)) problems.push(`worksheet names/order differ: ${names.join(' | ')}`);
  const m = wb.getWorksheet(SHEETS[1]);
  if (m) {
    const head = m.getRow(5).values as any[]; const got = head.slice(1, 1 + MASTER_COLUMNS.length).map((v) => (typeof v === 'object' && v ? (v as any).text ?? String(v) : v));
    MASTER_COLUMNS.forEach((c, i) => { if (got[i] !== c) problems.push(`column ${i + 1} is "${got[i]}", expected "${c}"`); });
    let n = 0, links = 0, badDate = 0, formulas = 0, errors = 0;
    for (let r = 6; r <= m.rowCount; r++) { const row = m.getRow(r); if (!row.getCell(1).value) continue; n++;
      for (const c of [6, 7, 23, 24]) { const v = row.getCell(c).value; if (v != null && !(v instanceof Date)) badDate++; }
      if (row.getCell(37).value && typeof row.getCell(37).value === 'object' && (row.getCell(37).value as any).hyperlink) links++;
      row.eachCell((cell) => { const v: any = cell.value; if (v && typeof v === 'object' && 'formula' in v) formulas++; if (typeof v === 'string' && /^#(REF|VALUE|DIV|NAME|N\/A)/.test(v)) errors++; }); }
    stats.masterRows = n; stats.links = links;
    if (exp.masterRows && n !== exp.masterRows) problems.push(`Master has ${n} rows, expected ${exp.masterRows}`);
    if (badDate) problems.push(`${badDate} date cells are not typed dates`); if (formulas) problems.push('unexpected formulas found'); if (errors) problems.push('error values found');
    if (links < exp.withLinks) problems.push(`only ${links} of ${exp.withLinks} rows carry hyperlinks`);
  } else problems.push('Master worksheet missing');
  return { ok: problems.length === 0, problems, stats };
}

/** Data Quality has many small tables on one sheet: style each one by the header fills the table() helper already set. */
function styleDataQuality(ws: ExcelJS.Worksheet) {
  const line = { bottom: { style: 'thin' as const, color: { argb: 'FFE1E6ED' } } }; let zebra = 0;
  for (let r = 5; r <= ws.rowCount; r++) {
    const row = ws.getRow(r); const a = row.getCell(1); const argb = (a.fill as any)?.fgColor?.argb;
    const section = a.font?.bold && a.font?.size === 12;
    if (section) { for (let c = 1; c <= 7; c++) row.getCell(c).border = { bottom: { style: 'medium', color: { argb: 'FF0F766E' } } }; row.height = 26; a.alignment = { vertical: 'middle' }; zebra = 0; continue; }
    if (argb === 'FF0F766E' || argb === 'FF1F3A5F') { row.height = 26; row.eachCell((c) => { c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }; }); zebra = 0; continue; }
    let any = false; row.eachCell((c) => { if (c.value != null && c.value !== '') any = true; });
    if (!any) continue; zebra++;
    row.eachCell((c) => { const f = c.font ?? {}; c.font = { ...f, name: 'Calibri', size: 10, color: f.color ?? { argb: 'FF1F2937' } }; c.border = line; c.alignment = { vertical: 'top', ...(c.alignment ?? {}), horizontal: typeof c.value === 'number' ? 'right' : c.alignment?.horizontal }; if (zebra % 2 === 0 && !c.fill) c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7F9FC' } }; });
  }
}
