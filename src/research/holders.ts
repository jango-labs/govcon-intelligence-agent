// "Who holds contracts at <agency/office>?" — answered from G2X contract-award records (FPDS-derived, with obligation and period of
// performance) plus USAspending, merged by contract number. Office-level terms (e.g. TASPD) are matched against award descriptions
// because the award feed carries no office field; the answer says so.
import { g2xSearchRecords, g2xExpiringAwards, g2xSearchCompanies, companyName, companyUei, type G2XRow } from '../connectors/g2x.ts';
import type { AgencyDef } from '../intel/agencies.ts';
import { getAgency } from '../intel/agencies.ts';
import { q } from '../db/pool.ts';
import { searchAwards, IDV_TYPES, usaspendingAgency } from '../connectors/usaspending.ts';
import { fetchJson } from '../util/http.ts';

export interface Holding { piid: string; holder: string; uei?: string; agency: string; obligated: number | null; totalValue: number | null; start?: string; end?: string; naics?: string; psc?: string; description: string; url?: string; source: 'G2X'; officeMatch: boolean; parentPiid?: string; genId?: string; awardDate?: string }
/** active = period of performance not ended; with no end date, an award signed in the last 3 years is "unknown", older ones are treated as ended (stale records). */
export function statusOf(h: Holding, today: string): 'active' | 'unknown' | 'ended' {
  if (h.end) return h.end >= today ? 'active' : 'ended';
  const cutoff = new Date(new Date(today).getTime() - 3 * 365 * 864e5).toISOString().slice(0, 10);
  return (h.awardDate ?? h.start ?? '') >= cutoff ? 'unknown' : 'ended';
}
export const IT_NAICS = ['541511', '541512', '541513', '541519', '518210'];
export const TRACKED_DEFAULT = ['Science Applications International', 'Leidos', 'ManTech', 'Peraton', 'Accenture Federal Services', 'Booz Allen Hamilton', 'General Dynamics Information Technology', 'CACI', 'Deloitte', 'IBM'];

const OFFICE_SYN: Record<string, string[]> = { TASPD: ['TASPD', 'TARGETING AND ANALYSIS SYSTEMS PROGRAM', 'TARGETING & ANALYSIS SYSTEMS'] };
export const officeNeedles = (terms: string[]) => terms.flatMap((t) => OFFICE_SYN[t.toUpperCase()] ?? [t.toUpperCase()]);

// Top-level department codes (CGAC) are fixed federal identifiers; sub-agencies are looked up in G2X.
const DEPT_CODES: Record<string, string> = { DHS: '7000', DOD: '9700', VA: '3600', HHS: '7500', DOJ: '1500', TREASURY: '2000', STATE: '1900', DOT: '6900', DOC: '1300', DOE: '8900', DOL: '1600', USDA: '1200', DOI: '1400', ED: '9100', EPA: '6800', SSA: '2800', HUD: '8600', GSA: '4700', NASA: '8000', OPM: '2400', SBA: '7300' };
const codeCache = new Map<string, string | null>();
export async function g2xAgencyCode(def: AgencyDef): Promise<string | null> {
  if (codeCache.has(def.key)) return codeCache.get(def.key)!;
  let code: string | null = !def.parent ? DEPT_CODES[def.key] ?? null : null;
  if (code) { codeCache.set(def.key, code); return code; }
  const NAME_FIX: Record<string, string> = { DOD: 'Department of Defense' };
  for (const name of [NAME_FIX[def.key], def.name.split(' / ')[0], def.aliases[0]].filter(Boolean) as string[]) {
    const r = await g2xSearchRecords('agencies', name, { limit: 50 }).catch(() => null);
    const want = name.toLowerCase(); const hit = r?.rows.find((x) => String(x.title ?? '').toLowerCase() === want) ?? r?.rows.find((x) => String(x.title ?? '').toLowerCase().includes(want.replace(/^u\.s\. /, '')));
    if (hit?.id) { code = String(hit.id); break; }
  }
  codeCache.set(def.key, code);
  return code;
}

/** G2X sends dollars as numbers, or the text "not available"; only a real number counts. */
export const money = (v: unknown): number | null => { if (typeof v === 'number') return Number.isFinite(v) ? v : null; if (typeof v === 'string' && /^-?[\d,]+(\.\d+)?$/.test(v.trim())) return Number(v.replace(/,/g, '')); return null; };
const f = (r: G2XRow) => (r.facts ?? {}) as Record<string, any>;
export function toHolding(r: G2XRow, needles: string[]): Holding | null {
  const x = f(r); if (!x.piid || !x.recipient_name) return null;
  const desc = String(r.summary ?? '');
  return { piid: x.piid, holder: x.recipient_name, uei: x.recipient_uei, agency: x.agency_name ?? x.agency_code ?? '', obligated: money(x.obligations_to_date) ?? money(x.obligated), totalValue: money(x.total_contract_value) ?? money(x.current_contract_value) ?? money(x.total_value), start: x.pop_start_date, end: x.pop_end_date, naics: x.naics, psc: x.psc, description: desc,
    url: r.record_url ?? undefined, source: 'G2X', officeMatch: needles.length > 0 && needles.some((n) => desc.toUpperCase().includes(n)), parentPiid: x.parent_award_piid, awardDate: x.award_date, genId: /^CONT_(AWD|IDV)_/.test(String(r.id ?? '')) ? String(r.id) : undefined };
}

/** G2X occasionally answers "temporarily unavailable"; retry retryable failures twice with a short pause. */
async function retry<T>(fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 4; i++) { try { return await fn(); } catch (e) { last = e; if ((e as { retryable?: boolean }).retryable === false) break; await new Promise((r) => setTimeout(r, 1500 * (i + 1))); } }
  throw last;
}
async function pool<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []; let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } }));
  return out;
}
const familyNames = (def: AgencyDef): string[] => {
  const names = new Set<string>([def.name.toLowerCase()]);
  const walk = (key: string) => { for (const a of [...(getAgencyChildren(key))]) { names.add(a.name.toLowerCase()); walk(a.key); } };
  walk(def.key); return [...names];
};
import { AGENCIES } from '../intel/agencies.ts';
const getAgencyChildren = (key: string) => AGENCIES.filter((a) => a.parent === key);

export interface HoldersQuery { agency: AgencyDef; theme?: string; officeTerms: string[]; keywords: string[]; tracked?: string[]; activeOnly?: boolean; minObligated?: number }
export interface HoldersResult { holdings: Holding[]; trace: { step: string; ok: boolean; n?: number; note?: string }[]; agencyCode: string | null }

export async function findHolders(qy: HoldersQuery): Promise<HoldersResult> {
  const trace: HoldersResult['trace'] = []; const today = new Date().toISOString().slice(0, 10);
  const needles = officeNeedles(qy.officeTerms); const byPiid = new Map<string, Holding>();
  const add = (h: Holding | null) => { if (!h) return; const k = `${h.piid}`; const ex = byPiid.get(k); if (!ex || (h.officeMatch && !ex.officeMatch)) byPiid.set(k, ex ? { ...ex, ...h } : h); };
  const code = await g2xAgencyCode(qy.agency);
  trace.push({ step: 'g2x.agency_code', ok: !!code, note: code ?? 'not found' });
  const fam = familyNames(qy.agency);
  const inFamily = (h: Holding) => !!h.agency && fam.some((n) => h.agency.toLowerCase().includes(n.replace(/^u\.s\. /, '').replace(/^department of /, ''))) || fam.includes(h.agency.toLowerCase());

  // 1) active IT-coded awards for the agency (period of performance not yet ended)
  if (code && (qy.theme === 'it' || !qy.theme)) {
    const far = new Date(Date.now() + 5 * 365 * 864e5).toISOString().slice(0, 10);
    const rs = await pool(IT_NAICS, 3, async (naics) => { try { const rows = await pageAllExpiring({ agencyCode: code, start: today, end: far, obligatedMin: qy.minObligated ?? 500000, naics: [naics] }); trace.push({ step: `g2x_expiring_awards naics=${naics}`, ok: true, n: rows.length }); return rows; } catch (e) { trace.push({ step: `g2x_expiring_awards naics=${naics}`, ok: false, note: (e as Error).message.slice(0, 80) }); return []; } });
    for (const rows of rs) for (const r of rows) add(toHolding(r, needles));
  }
  // 2) text search for the office / program / keywords (pages through the cursor)
  const terms = [...new Set([...officeNeedles(qy.officeTerms).slice(0, 2), ...qy.keywords])].filter(Boolean).slice(0, 4);
  await pool(terms, 2, async (term) => {
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      try { const r = await retry(() => g2xSearchRecords('contracts', term, { limit: 50, cursor })); for (const row of r.rows) { const h = toHolding(row, needles); if (h && inFamily(h)) add(h); } trace.push({ step: `g2x.contracts "${term}" p${page + 1}`, ok: true, n: r.rows.length }); cursor = r.nextCursor; if (!cursor) break; }
      catch (e) { trace.push({ step: `g2x.contracts "${term}"`, ok: false, note: (e as Error).message.slice(0, 80) }); break; }
    }
  });
  // 3) tracked competitors: their awards at this agency family
  const names = qy.tracked ?? TRACKED_DEFAULT;
  await pool(names, 2, async (name) => {
    try { const r = await retry(() => g2xSearchRecords('contracts', name, { limit: 50 })); let n = 0; for (const row of r.rows) { const h = toHolding(row, needles); if (h && inFamily(h) && h.holder.toUpperCase().includes(name.split(' ')[0].toUpperCase())) { add(h); n++; } } trace.push({ step: `g2x.contracts company=${name}`, ok: true, n }); }
    catch (e) { trace.push({ step: `g2x.contracts company=${name}`, ok: false, note: (e as Error).message.slice(0, 80) }); }
  });
  let holdings = [...byPiid.values()];
  if (qy.activeOnly !== false) holdings = holdings.filter((h) => statusOf(h, today) !== 'ended');
  return { holdings, trace, agencyCode: code };
}



// ───────── G2X MCP helpers ─────────
/** Page a G2X MCP listing by cursor (true cursor paging; soonest-ending first for expiring awards). */
export async function pageAllExpiring(o: { agencyCode?: string | null; start: string; end: string; obligatedMin?: number; naics?: string[]; recipientUei?: string[]; maxPages?: number }): Promise<G2XRow[]> {
  const rows: G2XRow[] = []; let cursor: string | undefined;
  for (let i = 0; i < (o.maxPages ?? 40); i++) {
    const r = await retry(() => g2xExpiringAwards({ agencyCode: o.agencyCode ?? undefined, start: o.start, end: o.end, obligatedMin: o.obligatedMin, naics: o.naics, recipientUei: o.recipientUei, cursor }));
    rows.push(...r.rows); cursor = r.nextCursor; if (!cursor) break;
  }
  return rows;
}

// ───────── expiring awards (recompete radar) ─────────
/** Resolve a company name to G2X entity UEIs (g2x_search_companies; the entity id is the UEI). */
export async function g2xUeis(name: string, max = 10): Promise<{ uei: string; name: string }[]> {
  const toks = name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((t) => t && !STOPW.has(t));
  const r = await retry(() => g2xSearchCompanies(toks.join(' ')));
  const picked = r.rows.filter((x) => /^[A-Z0-9]{12}$/.test(companyUei(x)) && toks.every((t) => (companyName(x) + ' ' + String((x as any).dba_name ?? '')).toLowerCase().includes(t))).slice(0, max).map((x) => ({ uei: companyUei(x), name: companyName(x) }));
  if (picked.length) return picked;
  const r2 = await retry(() => g2xSearchRecords('entities', toks.join(' '), { limit: 25 }));      // directory fallback
  return r2.rows.filter((x) => /^[A-Z0-9]{12}$/.test(String(x.id)) && toks.every((t) => String(x.title ?? '').toLowerCase().includes(t))).slice(0, max).map((x) => ({ uei: String(x.id), name: String(x.title) }));
}
const STOPW = new Set(['and', '&', 'inc', 'llc', 'corp', 'corporation', 'co', 'the', 'ltd', 'lp', 'llp']);
export const g2xUeisFlexible = g2xUeis;

export interface ExpiringQuery { agency?: AgencyDef; ueis?: string[]; from: string; to: string; minObligated?: number; naics?: string }
export async function findExpiring(qy: ExpiringQuery): Promise<{ holdings: Holding[]; trace: HoldersResult['trace']; truncated: boolean; code: string | null }> {
  const trace: HoldersResult['trace'] = []; const code = qy.agency ? await g2xAgencyCode(qy.agency) : null;
  trace.push({ step: 'g2x.agency_code', ok: !qy.agency || !!code, note: code ?? undefined });
  if (qy.agency && !code) return { holdings: [], trace, truncated: false, code };
  let rows: G2XRow[] = [];
  try { rows = await pageAllExpiring({ agencyCode: code, start: qy.from, end: qy.to, obligatedMin: qy.minObligated, naics: qy.naics ? [qy.naics] : undefined, recipientUei: qy.ueis }); trace.push({ step: 'g2x_expiring_awards (cursor-paged)', ok: true, n: rows.length }); }
  catch (e) { trace.push({ step: 'g2x_expiring_awards', ok: false, note: (e as Error).message.slice(0, 80) }); }
  const out = new Map<string, Holding>(); for (const r of rows) { const h = toHolding(r, []); if (h) out.set(h.piid, h); }
  return { holdings: [...out.values()].sort((x, y) => (x.end ?? '').localeCompare(y.end ?? '')), trace, truncated: false, code };
}

// ───────── a named contract / program ("who holds the CMS Enterprise Portal Services contract?") ─────────
export interface NamedMatch extends Holding { score: number; exact: boolean; active: boolean }
export async function findNamedAwards(o: { topic: string; acronyms: string[]; agency?: AgencyDef }): Promise<{ matches: NamedMatch[]; trace: HoldersResult['trace'] }> {
  const trace: HoldersResult['trace'] = []; const today = new Date().toISOString().slice(0, 10);
  const topicU = o.topic.toUpperCase(); const toks = [...sigTokensOf(o.topic)]; const byPiid = new Map<string, Holding>();
  const acode = o.agency ? await g2xAgencyCode(o.agency) : null; trace.push({ step: 'g2x.agency_code', ok: !o.agency || !!acode, note: acode ?? undefined });
  const queries = [...new Set([o.topic, o.agency ? `${o.agency.aliases[0] ?? o.agency.key} ${o.topic}` : '', ...o.acronyms.map((a) => `${a} ${o.topic}`)].filter(Boolean))].slice(0, 4);
  await pool(queries, 2, async (qq) => {
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      try { const r = await retry(() => g2xSearchRecords('contracts', qq, { limit: 50, cursor, filters: acode ? { agency_code: acode } : undefined })); for (const row of r.rows) { const h = toHolding(row, []); if (h) byPiid.set(h.piid, h); } trace.push({ step: `g2x_search_records contracts "${qq}" p${page + 1}`, ok: true, n: r.rows.length }); cursor = r.nextCursor; if (!cursor) break; }
      catch (e) { trace.push({ step: `g2x_search_records contracts "${qq}"`, ok: false, note: (e as Error).message.slice(0, 80) }); break; }
    }
  });
  const matches: NamedMatch[] = [];
  for (const h of byPiid.values()) {
    const d = h.description.toUpperCase(); if (!d) continue;
    const exact = d.includes(topicU) || o.acronyms.some((a) => d.includes(`(${a})`));
    const hit = toks.filter((t) => d.includes(t.toUpperCase())).length / Math.max(1, toks.length);
    if (!exact && hit < 0.99) continue;
    matches.push({ ...h, exact, score: (exact ? 1 : 0) + hit, active: !h.end || h.end >= today });
  }
  matches.sort((a, b) => Number(b.active) - Number(a.active) || b.score - a.score || (b.end ?? '').localeCompare(a.end ?? ''));
  return { matches, trace };
}
function sigTokensOf(s: string): Set<string> { return new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((t) => t.length > 2 && !['the', 'and', 'for', 'program', 'contract'].includes(t))); }

// ───────── awards by topic / agency / period ─────────
const TOPIC_TERMS: Record<string, string[]> = { it: ['information technology', 'IT services'], cyber: ['cyber', 'cybersecurity', 'information security', 'security operations center', 'zero trust', 'information assurance'], ai: ['artificial intelligence', 'machine learning', 'AI'], cloud: ['cloud', 'FedRAMP', 'AWS', 'Azure'], data: ['data analytics', 'data platform', 'data management'] };
export interface AwardsQuery { agency?: AgencyDef; theme?: string; keywords: string[]; company?: string; since?: string; until?: string; minValue?: number }
const THEME_RE: Record<string, RegExp> = { cyber: /cyber|information security|information assurance|security operations|zero trust|vulnerab|penetration|SOC\b|ATO\b|FISMA/i, ai: /artificial intelligence|machine learning|\bAI\b|\bML\b|neural|large language|generative|computer vision/i, cloud: /cloud|AWS|azure|FedRAMP|IaaS|PaaS|SaaS|hosting/i, data: /data (platform|analytics|warehouse|lake|science|management)|analytics|business intelligence|dashboard/i, it: /./ };
const fyOf = (d: string) => { const y = Number(d.slice(0, 4)), m = Number(d.slice(5, 7)); return m >= 10 ? y + 1 : y; };
export async function findAwardsG2X(qy: AwardsQuery): Promise<{ holdings: Holding[]; trace: HoldersResult['trace'] }> {
  const trace: HoldersResult['trace'] = []; const byPiid = new Map<string, Holding>();
  const code = qy.agency ? await g2xAgencyCode(qy.agency) : null; trace.push({ step: 'g2x.agency_code', ok: !qy.agency || !!code, note: code ?? undefined });
  const terms = [...new Set([...(qy.keywords ?? []), ...(qy.theme ? TOPIC_TERMS[qy.theme] ?? [] : []), ...(qy.company ? [qy.company] : [])])].filter(Boolean).slice(0, 6);
  const years: number[] = []; if (qy.since) for (let y = fyOf(qy.since); y <= fyOf(qy.until ?? new Date().toISOString().slice(0, 10)); y++) years.push(y);
  const jobs: { term: string; fy?: number }[] = []; for (const t of terms.length ? terms : [qy.agency?.key ?? '']) for (const fy of years.length ? years : [undefined]) jobs.push({ term: t, fy });
  await pool(jobs, 3, async ({ term, fy }) => {
    let cursor: string | undefined;
    for (let page = 0; page < 4; page++) {
      try {
        const filters: Record<string, unknown> = { ...(code ? { agency_code: code } : {}), ...(fy ? { fiscal_year: fy } : {}) };
        const r = await retry(() => g2xSearchRecords('contracts', term, { limit: 50, cursor, filters: Object.keys(filters).length ? filters : undefined }));
        for (const row of r.rows) { const h = toHolding(row, []); if (h) byPiid.set(h.piid, h); }
        trace.push({ step: `g2x_search_records contracts "${term}"${fy ? ` FY${fy}` : ''} p${page + 1}`, ok: true, n: r.rows.length }); cursor = r.nextCursor; if (!cursor) break;
      } catch (e) { trace.push({ step: `g2x_search_records contracts "${term}"`, ok: false, note: (e as Error).message.slice(0, 80) }); break; }
    }
  });
  let holdings = [...byPiid.values()];
  const rel = qy.theme ? THEME_RE[qy.theme] : null; if (rel && qy.theme !== 'it') holdings = holdings.filter((h) => rel.test(h.description));
  else if (!qy.theme && qy.keywords.length) holdings = holdings.filter((h) => qy.keywords.some((k) => k.toLowerCase().split(/\s+/).every((w) => h.description.toLowerCase().includes(w))));
  if (qy.since) holdings = holdings.filter((h) => !h.awardDate || h.awardDate >= qy.since!);
  if (qy.until) holdings = holdings.filter((h) => !h.awardDate || h.awardDate <= qy.until!);
  if (qy.minValue) holdings = holdings.filter((h) => (h.obligated ?? h.totalValue ?? 0) >= qy.minValue!);
  if (qy.company) holdings = holdings.filter((h) => h.holder.toUpperCase().includes(qy.company!.toUpperCase().split(' ')[0]));
  return { holdings: holdings.sort((a, b) => (b.obligated ?? 0) - (a.obligated ?? 0)), trace };
}

// ───────── everything one company holds (by UEI, per requested agency) ─────────
export interface CompanyAwards { incomplete: boolean; ueis: { uei: string; name: string }[]; byAgency: { agency: AgencyDef | null; code: string | null; holdings: Holding[]; total: number }[]; trace: HoldersResult['trace'] }
export async function findCompanyAwards(o: { company: string; agencies: AgencyDef[] }): Promise<CompanyAwards> {
  const trace: HoldersResult['trace'] = []; const ueis = await g2xUeis(o.company); trace.push({ step: 'g2x_search_companies', ok: ueis.length > 0, n: ueis.length, note: ueis.map((u) => u.uei).join(',') });
  const targets: (AgencyDef | null)[] = o.agencies.length ? o.agencies : [null];
  const byAgency: CompanyAwards['byAgency'] = []; let incomplete = false;
  for (const agency of targets) {
    const code = agency ? await g2xAgencyCode(agency) : null; trace.push({ step: `g2x.agency_code ${agency?.key ?? 'all'}`, ok: !agency || !!code, note: code ?? undefined });
    const map = new Map<string, Holding>();
    if (!agency || code) await pool(ueis, 2, async ({ uei }) => {
      let cursor: string | undefined;
      for (let page = 0; page < 12; page++) {
        try { const r = await retry(() => g2xSearchRecords('contracts', '', { limit: 50, cursor, filters: { recipient_uei: uei, ...(code ? { agency_code: code } : {}) } })); for (const row of r.rows) { const h = toHolding(row, []); if (h) map.set(h.piid, h); } trace.push({ step: `g2x_search_records contracts uei=${uei}${code ? ' agency=' + code : ''} p${page + 1}`, ok: true, n: r.rows.length }); cursor = r.nextCursor; if (!cursor) break; if (page === 11) incomplete = true; }
        catch (e) { incomplete = true; trace.push({ step: `g2x_search_records contracts uei=${uei}`, ok: false, note: (e as Error).message.slice(0, 80) }); break; }
      }
    });
    const holdings = [...map.values()].sort((a, b) => (b.end ?? '9999').localeCompare(a.end ?? '9999'));
    byAgency.push({ agency, code, holdings, total: holdings.length });
  }
  return { incomplete, ueis, byAgency, trace };
}

// ───────── contract-vehicle holders ("who are the CBP ESB vehicle contractors, how many task orders have they won") ─────────
/** Program acronyms that award descriptions spell out. ESB = Enterprise Small Business BPA (CBP), confirmed by the user. */
const PROGRAM_SYN: Record<string, string[]> = { ESB: ['enterprise small business', 'enterprise services bpa'] };
export const VEHICLE_RE = /\b(task orders?|delivery orders?|orders? (?:won|awarded)|vehicle|bpa|idiq)\b/i;
const GENERIC = /\b(vehicles?|contracts?|contractors?|bpas?|idiqs?|programs?)\b/gi;
export interface VehicleHolder { piid: string; holder: string; uei?: string; scope: string; awarded?: string; orders: number; obligated: number; genId: string }
/** Holders of IDV/BPA awards whose description names the program, with the number of orders issued under each (USAspending parent-award links). */
export async function findVehicleHolders(o: { topic: string; agency: AgencyDef }): Promise<{ holders: VehicleHolder[]; trace: HoldersResult['trace'] }> {
  const trace: HoldersResult['trace'] = []; const agency = usaspendingAgency(o.agency);
  const words = o.topic.replace(GENERIC, ' ').replace(/\s+/g, ' ').trim();
  const terms = [...new Set(words.split(/\s+/).flatMap((w) => PROGRAM_SYN[w.toUpperCase()] ?? []).concat(words && !PROGRAM_SYN[words.toUpperCase()] ? [words.toLowerCase()] : []))];
  if (!terms.length) return { holders: [], trace };
  const byPiid = new Map<string, VehicleHolder>();
  for (const term of terms) {
    try {
      const r = await searchAwards({ keywords: [term], agency, awardTypes: [...IDV_TYPES], limit: 50, start: '2015-10-01' });
      const toks = term.split(' ');
      for (const h of r.hits) if (toks.every((t) => (h.description ?? '').toLowerCase().includes(t))) byPiid.set(h.piid, { piid: h.piid, holder: h.recipient, scope: h.description ?? '', awarded: h.start ?? undefined, orders: 0, obligated: 0, genId: h.generatedId });
      trace.push({ step: `usaspending.idv_search "${term}"`, ok: true, n: r.hits.length });
    } catch (e) { trace.push({ step: `usaspending.idv_search "${term}"`, ok: false, note: (e as Error).message.slice(0, 80) }); }
  }
  await pool([...byPiid.values()], 3, async (v) => {
    try {
      for (let page = 1; page <= 5; page++) {
        const r = await fetchJson<any>('https://api.usaspending.gov/api/v2/idvs/awards/', { method: 'POST', body: { award_id: v.genId, type: 'child_awards', limit: 100, page }, cacheTtlSec: 3600, minIntervalMs: 300 });
        for (const x of r.data.results ?? []) { v.orders++; v.obligated += Number(x.obligated_amount ?? x.award_amount ?? 0); }
        if (!r.data.page_metadata?.hasNext) break;
      }
    } catch (e) { trace.push({ step: `usaspending.idv_orders ${v.piid}`, ok: false, note: (e as Error).message.slice(0, 80) }); }
  });
  trace.push({ step: 'usaspending.idv_orders', ok: true, n: [...byPiid.values()].reduce((a, v) => a + v.orders, 0) });
  return { holders: [...byPiid.values()].sort((a, b) => b.obligated - a.obligated || a.holder.localeCompare(b.holder)), trace };
}
