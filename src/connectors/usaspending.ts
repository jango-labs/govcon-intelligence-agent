// USAspending.gov (official federal award data). Public API, no key required.
// Docs: https://api.usaspending.gov/  — endpoints verified against live responses on 2026-10-15.
import { fetchJson } from '../util/http.ts';
import { q } from '../db/pool.ts';

const BASE = 'https://api.usaspending.gov/api/v2';
export const USASPENDING_AWARD_URL = (genId: string) => `https://www.usaspending.gov/award/${encodeURIComponent(genId)}`;

export interface AwardSearchHit {
  internalId: number; generatedId: string; piid: string; recipient: string; agency: string; subAgency: string;
  amount: number | null; description: string; start: string | null; end: string | null; awardType: string | null;
}
export interface SearchParams {
  keywords?: string[]; agency?: { name: string; tier: 'toptier' | 'subtier' }; recipient?: string;
  start?: string; end?: string; awardTypes?: string[]; naics?: string[]; psc?: string[]; limit?: number; page?: number;
  sort?: 'Award Amount' | 'End Date' | 'Start Date'; order?: 'asc' | 'desc';
}
const CONTRACT_TYPES = ['A', 'B', 'C', 'D'];            // contracts (BPA calls, purchase orders, delivery orders, definitive)
const IDV_TYPES = ['IDV_A', 'IDV_B', 'IDV_B_A', 'IDV_B_B', 'IDV_B_C', 'IDV_C', 'IDV_D', 'IDV_E'];

export async function searchAwards(p: SearchParams): Promise<{ hits: AwardSearchHit[]; hasNext: boolean; fetchedAt: Date; query: unknown }> {
  const filters: Record<string, unknown> = {
    award_type_codes: p.awardTypes ?? CONTRACT_TYPES,
    time_period: [{ start_date: p.start ?? '2007-10-01', end_date: p.end ?? new Date().toISOString().slice(0, 10) }],
  };
  if (p.keywords?.length) filters.keywords = p.keywords;
  if (p.agency) filters.agencies = [{ type: 'awarding', tier: p.agency.tier, name: p.agency.name }];
  if (p.recipient) filters.recipient_search_text = [p.recipient];
  if (p.naics?.length) filters.naics_codes = p.naics;
  if (p.psc?.length) filters.psc_codes = p.psc;
  const body = {
    filters, limit: p.limit ?? 10, page: p.page ?? 1, sort: p.sort ?? 'Award Amount', order: p.order ?? 'desc',
    fields: ['Award ID', 'Recipient Name', 'Awarding Agency', 'Awarding Sub Agency', 'Award Amount', 'Description', 'Start Date', 'End Date', 'generated_internal_id', 'Contract Award Type'],
  };
  const r = await fetchJson<any>(`${BASE}/search/spending_by_award/`, { method: 'POST', body, cacheTtlSec: 3600, minIntervalMs: 300 });
  const hits: AwardSearchHit[] = (r.data.results ?? []).map((x: any) => ({
    internalId: x.internal_id, generatedId: x.generated_internal_id, piid: x['Award ID'], recipient: x['Recipient Name'], agency: x['Awarding Agency'],
    subAgency: x['Awarding Sub Agency'], amount: x['Award Amount'], description: x['Description'], start: x['Start Date'], end: x['End Date'], awardType: x['Contract Award Type'],
  }));
  return { hits, hasNext: !!r.data.page_metadata?.hasNext, fetchedAt: r.fetchedAt, query: body };
}

export interface AwardDetail {
  generatedId: string; piid: string; category: string; typeDescription: string; description: string;
  totalObligation: number | null; baseExercised: number | null; baseAndAllOptions: number | null; dateSigned: string | null;
  recipient: string; uei: string | null; parentRecipient: string | null;
  agency: string; subAgency: string; office: string | null;
  popStart: string | null; popEnd: string | null; potentialEnd: string | null; lastModified: string | null;
  extentCompeted: string | null; extentCompetedCode: string | null; setAside: string | null; offers: string | null; solicitation: string | null; procedures: string | null;
  otherThanFullOpen: string | null; pricing: string | null; naics: string | null; naicsDesc: string | null; psc: string | null; pscDesc: string | null;
  parentAward: { piid: string | null; agency: string | null; genId: string | null } | null; vehicle: string | null;
  fetchedAt: Date; url: string; raw: any;
}
export async function getAward(genId: string): Promise<AwardDetail> {
  const r = await fetchJson<any>(`${BASE}/awards/${encodeURIComponent(genId)}/`, { cacheTtlSec: 3600, minIntervalMs: 300 });
  const d = r.data, t = d.latest_transaction_contract_data ?? {}, pop = d.period_of_performance ?? {};
  const pa = d.parent_award;
  return {
    generatedId: d.generated_unique_award_id, piid: d.piid, category: d.category, typeDescription: d.type_description, description: d.description,
    totalObligation: d.total_obligation ?? null, baseExercised: d.base_exercised_options ?? null, baseAndAllOptions: d.base_and_all_options ?? null, dateSigned: d.date_signed ?? null,
    recipient: d.recipient?.recipient_name, uei: d.recipient?.recipient_uei ?? null, parentRecipient: d.recipient?.parent_recipient_name ?? null,
    agency: d.awarding_agency?.toptier_agency?.name, subAgency: d.awarding_agency?.subtier_agency?.name, office: d.awarding_agency?.office_agency_name ?? null,
    popStart: pop.start_date ?? null, popEnd: pop.end_date ?? null, potentialEnd: pop.potential_end_date ? String(pop.potential_end_date).slice(0, 10) : null, lastModified: pop.last_modified_date ?? null,
    extentCompeted: t.extent_competed_description ?? null, extentCompetedCode: t.extent_competed ?? null, setAside: t.type_set_aside_description ?? null, offers: t.number_of_offers_received ?? null,
    solicitation: t.solicitation_identifier ?? null, procedures: t.solicitation_procedures_description ?? null, otherThanFullOpen: t.other_than_full_and_open_description ?? null, pricing: t.type_of_contract_pricing_description ?? null,
    naics: t.naics ?? null, naicsDesc: t.naics_description ?? null, psc: t.product_or_service_code ?? null, pscDesc: t.product_or_service_description ?? null,
    parentAward: pa ? { piid: pa.piid ?? null, agency: pa.awarding_agency?.toptier_agency?.name ?? null, genId: pa.generated_unique_award_id ?? null } : null,
    vehicle: pa?.piid ? `IDV ${pa.piid}` : (t.idv_type_description ?? null),
    fetchedAt: r.fetchedAt, url: USASPENDING_AWARD_URL(d.generated_unique_award_id), raw: { type: d.type, parent_award: pa ? { piid: pa.piid } : null },
  };
}

export interface Txn { id: string; modNumber: string | null; actionDate: string | null; actionType: string | null; obligation: number; description: string | null }
export async function getTransactions(genId: string, limit = 100): Promise<{ txns: Txn[]; fetchedAt: Date }> {
  const r = await fetchJson<any>(`${BASE}/transactions/`, { method: 'POST', body: { award_id: genId, limit, sort: 'action_date', order: 'desc' }, cacheTtlSec: 3600, minIntervalMs: 300 });
  return {
    fetchedAt: r.fetchedAt,
    txns: (r.data.results ?? []).map((x: any) => ({ id: x.id, modNumber: x.modification_number, actionDate: x.action_date, actionType: x.action_type_description, obligation: x.federal_action_obligation ?? 0, description: x.description })),
  };
}

/** Persist an award (and its transactions) in contract_record; returns the row id. */
export async function persistAward(a: AwardDetail, txns: Txn[]): Promise<number> {
  const cum = txns.length ? txns.reduce((s, t) => s + t.obligation, 0) : null;
  const asOf = txns[0]?.actionDate ?? a.lastModified;
  const r = await q(
    `insert into contract_record(piid, parent_piid, source_id, agency, sub_agency, awarding_office, awardee, awardee_uei, vehicle, description, base_value, ceiling_value,
       cumulative_obligation, obligation_as_of, start_date, end_date, potential_end_date, naics, psc, competition, url, raw, retrieved_at)
     values ($1,$2,'usaspending',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21, now())
     on conflict (source_id, piid) do update set cumulative_obligation=excluded.cumulative_obligation, obligation_as_of=excluded.obligation_as_of, end_date=excluded.end_date,
       potential_end_date=excluded.potential_end_date, ceiling_value=excluded.ceiling_value, base_value=excluded.base_value, raw=excluded.raw, retrieved_at=now() returning id`,
    [a.piid, a.parentAward?.piid ?? null, a.agency, a.subAgency, a.office, a.recipient, a.uei, a.vehicle, a.description, a.baseExercised, a.baseAndAllOptions,
     a.totalObligation ?? cum, asOf, a.popStart, a.popEnd, a.potentialEnd, a.naics, a.psc, a.extentCompeted, a.url, JSON.stringify({ ...a.raw, generatedId: a.generatedId, dateSigned: a.dateSigned })]);
  const id = Number(r.rows[0].id);
  for (const t of txns) {
    await q(`insert into contract_transaction(contract_id, mod_number, action_date, action_type, federal_action_obligation, description) values ($1,$2,$3,$4,$5,$6) on conflict do nothing`,
      [id, t.modNumber, t.actionDate, t.actionType, t.obligation, t.description]);
  }
  return id;
}

export { IDV_TYPES, CONTRACT_TYPES };

// ───────── agency name mapping for the USAspending filter vocabulary ─────────
import { getAgency, type AgencyDef } from '../intel/agencies.ts';
const NAME_OVERRIDE: Record<string, string> = {
  DOD: 'Department of Defense', ARMY: 'Department of the Army', NAVY: 'Department of the Navy', USAF: 'Department of the Air Force', TREASURY: 'Department of the Treasury',
  CMS: 'Centers for Medicare and Medicaid Services', USMC: 'Department of the Navy', USSF: 'Department of the Air Force', DOI: 'Department of the Interior',
  STATE: 'Department of State', DOC: 'Department of Commerce', USDA: 'Department of Agriculture', ED: 'Department of Education', USCG: 'U.S. Coast Guard',
  CBP: 'U.S. Customs and Border Protection', ICE: 'U.S. Immigration and Customs Enforcement', USCIS: 'U.S. Citizenship and Immigration Services', FBI: 'Federal Bureau of Investigation',
  'DHS S&T': 'Science and Technology', CENSUS: 'Census Bureau', 'ARPA-H': 'Advanced Research Projects Agency for Health',
};
export function usaspendingAgency(def: AgencyDef): { name: string; tier: 'toptier' | 'subtier' } {
  const name = NAME_OVERRIDE[def.key] ?? def.name.replace(/&/g, 'and');
  const parent = def.parent ? getAgency(def.parent) : undefined;
  const isTop = !parent || ['DOJ'].includes(def.key) && false;
  return { name, tier: isTop && !['USMC', 'USSF'].includes(def.key) ? 'toptier' : 'subtier' };
}
