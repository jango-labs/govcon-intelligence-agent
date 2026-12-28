// Market-sizing and vehicle-order lookups answered from USAspending (public, independent of G2X): "which agencies obligated the most under NAICS X
// in FY2025", "task orders under IDV <PIID>". Both mirror recipes in the G2X GovCon AI Cookbook.
import { fetchJson } from '../util/http.ts';
import { IDV_TYPES, CONTRACT_TYPES, usaspendingAgency } from '../connectors/usaspending.ts';
import type { AgencyDef } from '../intel/agencies.ts';

const BASE = 'https://api.usaspending.gov/api/v2';
export const SPEND_RE = /\b(obligated|spent|spend|spending)\b/i;
export const NAICS_RE = /\bnaics\s*(?:code\s*)?(\d{6})\b|\b(\d{6})\s*naics\b/i;
export const PIID_RE = /\b(?=[0-9A-Z-]*\d)(?=[0-9A-Z-]*[A-Z])[0-9A-Z]{2}[0-9A-Z-]{9,16}\b/;
export const naicsOf = (text: string): string | undefined => { const m = NAICS_RE.exec(text); return m?.[1] ?? m?.[2]; };

export interface SpendRow { name: string; code?: string; amount: number; parent?: string }
/** Obligations by awarding agency (or sub-agency inside one department) for a NAICS code and period. */
export async function spendByAgency(o: { naics?: string; psc?: string; start: string; end: string; within?: AgencyDef; limit?: number }): Promise<{ rows: SpendRow[]; level: 'agency' | 'subagency'; hasMore: boolean }> {
  const level = o.within ? 'subagency' : 'agency';
  const filters: Record<string, unknown> = { award_type_codes: [...CONTRACT_TYPES], time_period: [{ start_date: o.start, end_date: o.end }] };
  if (o.naics) filters.naics_codes = [o.naics]; if (o.psc) filters.psc_codes = [o.psc];
  if (o.within) { const a = usaspendingAgency(o.within); filters.agencies = [{ type: 'awarding', tier: a.tier, name: a.name }]; }
  const r = await fetchJson<any>(`${BASE}/search/spending_by_category/${level === 'agency' ? 'awarding_agency' : 'awarding_subagency'}/`, { method: 'POST', body: { filters, limit: o.limit ?? 10, page: 1 }, cacheTtlSec: 3600, minIntervalMs: 300 });
  return { rows: (r.data.results ?? []).map((x: any) => ({ name: x.name, code: x.code, amount: Number(x.amount ?? 0), parent: x.agency_abbreviation })), level, hasMore: !!r.data.page_metadata?.hasNext };
}

export interface VehicleOrder { piid: string; description?: string; awarded?: string; end?: string; obligated: number; genId?: string }
/** The IDV with this contract number and the orders USAspending links to it. */
export async function ordersUnderIdv(piid: string): Promise<{ idv: { piid: string; holder: string; agency: string; genId: string; ceiling: number | null; obligated: number | null } | null; orders: VehicleOrder[] }> {
  const s = await fetchJson<any>(`${BASE}/search/spending_by_award/`, { method: 'POST', body: { filters: { award_ids: [piid], award_type_codes: [...IDV_TYPES], time_period: [{ start_date: '2007-10-01', end_date: new Date().toISOString().slice(0, 10) }] }, fields: ['Award ID', 'Recipient Name', 'Awarding Agency', 'Award Amount', 'generated_internal_id'], limit: 5, page: 1 }, cacheTtlSec: 3600, minIntervalMs: 300 });
  const hit = (s.data.results ?? [])[0]; if (!hit) return { idv: null, orders: [] };
  const genId = String(hit.generated_internal_id); const orders: VehicleOrder[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await fetchJson<any>(`${BASE}/idvs/awards/`, { method: 'POST', body: { award_id: genId, type: 'child_awards', limit: 100, page }, cacheTtlSec: 3600, minIntervalMs: 300 });
    for (const x of r.data.results ?? []) orders.push({ piid: x.piid, description: x.description, awarded: x.period_of_performance_start_date ?? x.award_date ?? undefined, end: x.period_of_performance_current_end_date ?? undefined, obligated: Number(x.obligated_amount ?? x.award_amount ?? 0), genId: x.generated_unique_award_id });
    if (!r.data.page_metadata?.hasNext) break;
  }
  return { idv: { piid, holder: hit['Recipient Name'], agency: hit['Awarding Agency'], genId, ceiling: null, obligated: null }, orders };
}

/** USAspending's internal id for an award (any contract type) by its contract number, or null. */
export async function awardIdByPiid(piid: string): Promise<string | null> {
  for (const types of [CONTRACT_TYPES, IDV_TYPES]) {       // USAspending accepts one award-type group per query
    const r = await fetchJson<any>(`${BASE}/search/spending_by_award/`, { method: 'POST', body: { filters: { award_ids: [piid], award_type_codes: [...types], time_period: [{ start_date: '2007-10-01', end_date: new Date().toISOString().slice(0, 10) }] }, fields: ['Award ID', 'generated_internal_id'], limit: 3, page: 1 }, cacheTtlSec: 3600, minIntervalMs: 300 });
    const id = (r.data.results ?? [])[0]?.generated_internal_id; if (id) return id;
  }
  return null;
}
