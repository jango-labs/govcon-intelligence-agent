// DHS Acquisition Planning Forecast System (APFS) public forecast list. The public page (apfs-era.dhs.gov, which replaced apfs-cloud.dhs.gov in November 2026) loads its
// table from a JSON feed (/api/apfs-public/forecasts); there is no documented API, so this reads exactly that public feed once per run, politely (one request,
// identifying User-Agent), and never touches the government-only side of the site. A feed that stops answering is reported as such, never as "no forecasts".
import { logger } from '../util/log.ts';
import { normalizeOrg } from './scope.ts';
import { classHint } from './normalize.ts';
import type { Candidate, SourceCoverage } from './types.ts';
import { getS } from './settings.ts';

export const apfsBase = () => (process.env.FIH_APFS_URL ?? 'https://apfs-era.dhs.gov').replace(/\/$/, '');
const isoDay = (v: unknown): string | null => /^\d{4}-\d{2}-\d{2}/.exec(String(v ?? '').trim())?.[0] ?? null;
const clean = (s: unknown) => String(s ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f­]/g, '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
/** "$2M to $5M" → 2,000,000 (the lower bound: a conservative figure, labelled as such); "Over $100M" → 100,000,000. */
export function rangeLowerBound(label: unknown): number | null {
  const m = /\$\s*([\d.,]+)\s*([KMB])?/i.exec(String(label ?? '')); if (!m) return null; const n = Number(m[1].replace(/,/g, '')); if (!Number.isFinite(n)) return null;
  return Math.round(n * ({ K: 1e3, M: 1e6, B: 1e9 } as Record<string, number>)[(m[2] ?? '').toUpperCase()] || n);
}
const instrumentOf = (v: string) => /to\/do|task order/i.test(v) ? 'Task Order' : /gwac/i.test(v) ? 'GWAC' : /bpa/i.test(v) ? 'BPA' : /idiq|indefinite/i.test(v) ? 'IDIQ' : /schedule/i.test(v) ? 'Schedule order' : /definitive|standalone/i.test(v) ? 'Standalone contract' : /\bpo\b|purchase order/i.test(v) ? 'Purchase order' : undefined;

/** The agency's contract-number field is free text ("Current task order 70Z..."): use the single number when there is exactly one, else keep the text as stated. */
const piidOf = (v: string) => { const hits = v.match(/\b(?=[A-Z0-9-]*\d)[A-Z0-9-]{10,}\b/gi) ?? []; return hits.length === 1 ? hits[0] : v; };

export function candidateFromApfs(r: any): Candidate | null {
  const num = clean(r.apfsNumber); if (!num) return null;
  const component = clean(r.component); const org = normalizeOrg('Department of Homeland Security', component); const st = clean(r.contractStatus);
  const cancelled = /no longer required/i.test(st);
  const vehicle = clean(r.contractVehicle) || undefined; const sbp = clean(r.smallBusinessProgram); const sbSet = clean(r.smallBusinessSetAside).toLowerCase();
  const range = clean(r.dollarRange); const lower = rangeLowerBound(range);
  const rec = /follow[- ]on|recompete/i.test(st); const isNew = /new requirement/i.test(st); const text = clean(r.description);
  const contractor = clean(r.contractor).replace(/^(none|n\/a|tbd)$/i, ''); const contractNo = clean(r.contractNumber).replace(/^(none|n\/a|tbd)$/i, '');
  const updated = isoDay(r.forecastPublished); const popStart = isoDay(r.periodOfPerformanceStart), popEnd = isoDay(r.periodOfPerformanceEnd);
  return {
    source: 'apfs_forecast', sourceId: num, solicitationNumber: num, url: `${apfsBase()}/public-view/${r.forecastId}`, updated: updated ? updated + 'T00:00:00Z' : null,
    title: clean(r.title) || num, description: text, department: 'DHS', agency: org.agency, subagency: component.split('/').slice(1).join('/') || org.subagency,
    solDate: isoDay(r.estimatedSolicitationRelease), solBasis: 'government_estimate', awardDate: isoDay(r.awardDate), awardBasis: 'government_estimate', fiscalYear: Number(r.fiscalYearEstimatedAward) || undefined,
    valueUsd: lower, valueType: lower == null ? undefined : `agency dollar range, lower bound ("${range}")`, valueNote: range ? `APFS dollar range "${range}"; the figure counted is its lower bound` : undefined,
    setAside: [sbp && !/^(none|tbd)$/i.test(sbp) ? sbp : '', sbSet === 'full' ? 'set-aside' : sbSet === 'partial' ? 'partial set-aside' : ''].filter(Boolean).join(' ') || (sbp ? sbp : undefined), instrument: vehicle ? instrumentOf(vehicle) : undefined, vehicle,
    duration: popStart && popEnd ? `${popStart} to ${popEnd}` : undefined,
    naics: /^\d{4,6}/.exec(clean(r.naics))?.[0], status: cancelled ? 'Cancelled — no longer required (agency-stated)' : `${st || 'Forecast'}; award quarter ${clean(r.awardQuarter) || 'n/a'}`, stage: 'forecast',
    incumbent: rec && (contractor || contractNo) ? { name: contractor || undefined, piid: contractNo ? piidOf(contractNo) : undefined, source: 'APFS (agency-stated)' } : undefined,
    classHint: rec ? 'confirmed_recompete' : isNew ? 'new_requirement' : classHint(text).classHint,
    classEvidence: rec ? `the agency states "${st}"${contractNo ? ' naming contract ' + contractNo : ''}` : isNew ? `the agency states "${st}"` : undefined,
    other: [r.requirementsOffice ? `Requirements office: ${clean(r.requirementsOffice)}` : '', r.anticipatedAwardType ? `Anticipated award type: ${clean(r.anticipatedAwardType)}` : ''].filter(Boolean).join(' • '), raw: r,
  };
}

export async function discoverAPFS(win: { from: string; to: string }): Promise<{ candidates: Candidate[]; coverage: SourceCoverage }> {
  const NAME = 'APFS forecast';
  if (!(await getS('pipeline.sources.apfs'))) return { candidates: [], coverage: { source: NAME, status: 'skipped', detail: 'disabled in settings' } };
  let body: any = null, err = '';
  for (let i = 0; i < 3 && !body; i++) {
    try {
      const res = await fetch(`${apfsBase()}/api/apfs-public/forecasts/all`, { signal: AbortSignal.timeout(60000), headers: { accept: 'application/json', 'user-agent': 'FederalIntelligenceHub/0.1 (internal research; once per day)' } });
      const ct = res.headers.get('content-type') ?? ''; if (!res.ok || !/json/i.test(ct)) { err = `HTTP ${res.status} ${ct.split(';')[0]}`; if (res.status === 404 || /html/i.test(ct)) break; await new Promise((r) => setTimeout(r, Number(process.env.FIH_APFS_RETRY_MS ?? 1500) * (i + 1))); continue; }
      body = await res.json();
    } catch (e) { err = (e as Error).message; await new Promise((r) => setTimeout(r, Number(process.env.FIH_APFS_RETRY_MS ?? 1500) * (i + 1))); }
  }
  const rows: any[] = Array.isArray(body) ? body : body && typeof body === 'object' ? Object.values(body).filter((v) => v && typeof v === 'object' && 'apfsNumber' in (v as object)) : [];
  if (!rows.length) {
    logger.warn('apfs feed unavailable', { err });
    return { candidates: [], coverage: { source: NAME, status: 'failed', detail: `The APFS public feed did not return forecast records (${err || 'empty response'}). If apfs-era.dhs.gov has moved or changed its feed, the connector needs updating. Previously stored APFS records are kept and nothing is marked gone.` } };
  }
  const out: Candidate[] = []; const seen = new Set<string>();
  for (const r of rows) { const c = candidateFromApfs(r); if (!c || seen.has(c.sourceId)) continue; seen.add(c.sourceId); out.push(c); }
  const cancelled = out.filter((c) => /^Cancelled/.test(c.status ?? '')).length; const rec = out.filter((c) => c.classHint === 'confirmed_recompete').length;
  const dates = out.map((c) => c.solDate).filter(Boolean) as string[];
  return { candidates: out, coverage: { source: NAME, status: 'ok', detail: `${out.length} DHS forecast records from the APFS public list (${rec} agency-stated follow-ons with incumbent, ${cancelled} marked no longer required); release dates ${dates.sort()[0] ?? '?'} → ${dates.sort().slice(-1)[0] ?? '?'}. Replaces the G2X copy of DHS forecasts, which only carried a fiscal year.`, fetched: out.length, expected: rows.length } };
}
