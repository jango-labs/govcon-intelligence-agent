// Pipeline settings: every tunable lives in the `setting` table (key prefix "pipeline.") so nothing needs a code edit.
import { q } from '../db/pool.ts';

export const DEFAULTS = {
  'pipeline.window_months': 24,
  'pipeline.schedule.cron': '0 6 * * *',
  'pipeline.schedule.timezone': 'America/New_York',
  'pipeline.schedule.enabled': true,
  'pipeline.govwin.budget_per_hour': 2500,          // conservative share of the organisation-wide 4,000 calls / rolling hour
  'pipeline.govwin.enrich_per_run': 150,            // max opportunities enriched (3 detail calls each) per run
  'pipeline.govwin.tested_ok_at': null as string | null,    // set by a successful Test connection; GovWin discovery stays off until this AND export rights are set
  'pipeline.govwin.backfilled_depts': [] as string[],        // departments whose full GovWin history has been retrieved; a department not listed here is back-filled from 1900 on its next run (incremental runs only see recent changes)
  'pipeline.govwin.kw_sweep_depts': [] as string[],
  'pipeline.govwin.kw_sweep_days': 7,                       // GovWin full-text index sweep (one search per keyword per department per date axis) repeats at most this often
  'pipeline.review.long_range_tech': true,                  // GovWin forecasts 12–24 months out with an IT NAICS/requirement but thin text go to the review queue instead of being dropped
  'pipeline.govwin.saved_search_ids': [] as number[],
  'pipeline.govwin.max_pages_per_search': 60,
  'pipeline.sources.g2x': true,
  'pipeline.sources.sam': true,                           // SAM.gov direct (the stored SAM key): one title search per keyword, active notices from the last 12 months, validated locally
  'pipeline.sam.max_calls': 150,                         // per-run ceiling on SAM.gov requests (the public key allows about 1,000 a day)
  'pipeline.sources.gsa': true,                           // GSA Acquisition Gateway Forecast Tool (nationwide agency forecasts; public JSON listing behind the page)
  'pipeline.gsa.max_pages': 160,                         // safety ceiling on listing pages per run (100 records a page; about 125 pages today)
  'pipeline.scope.other_agency_forecasts': true,         // keep keyword-matching Acquisition Gateway forecasts from agencies outside the five tracked departments (department shown as the agency)
  'pipeline.sources.apfs': true,                          // DHS APFS public forecast list (no API: its public JSON feed); when it answers, it replaces the G2X copy of DHS forecasts
  'pipeline.g2x.max_pages': 12,                           // pages (25 rows each) fetched per query before the slice is split
  'pipeline.g2x.hard_page_cap': 120,                      // absolute per-slice ceiling after splitting to single days; beyond it the slice is reported TRUNCATED
  'pipeline.g2x.overflow_min_obligated': 25000,           // a single day that still exceeds the page ceiling is re-queried for awards obligated >= this (explicitly reported as value-floored, never silently truncated)
  'pipeline.g2x.naics_mode': 'listed' as 'listed' | 'all', // 'all' = no NAICS filter (far slower; G2X times out on broad slices)
  'pipeline.g2x.naics': ['541511', '541512', '541513', '541519', '518210', '541330', '541690', '541715'] as string[],   // expiring-award NAICS codes; each is queried singly (the tool accepts at most 5 and times out on broad multi-code slices)
  'pipeline.review.naics_only': false,              // true = expiring awards in the configured IT NAICS but without a dictionary keyword go to the review queue (large) instead of only being counted in the audit
  'pipeline.review.forecast_naics': true,           // agency forecasts (APFS, Acquisition Gateway, G2X) in the configured IT NAICS but without a dictionary keyword go to the review queue, never the report body
  'pipeline.derive.rfp_lead_months': 6,                     // no release date + an incumbent contract expiring on/after min_expiry → estimated RFP release = expiration minus this many months (0 disables); shown as DERIVED, never as a source date
  'pipeline.derive.min_expiry': '2027-01-01',
  'pipeline.relevance.evidence': 'strong' as 'strong' | 'any',   // strong = a keyword in the title, or 2+ distinct keywords, or score >= 40; a lone description-only mention goes to the review queue
  'pipeline.relevance_threshold': 25,               // below this a record goes to the review queue instead of the report body
  'pipeline.min_value_usd': null as number | null,  // no default minimum
  'pipeline.thresholds.date_shift_days': 14,
  'pipeline.thresholds.value_change_pct': 20,
  'pipeline.report_dir': '',                        // empty = <state dir>/pipeline-reports
  'pipeline.export_rights': 'unconfirmed' as 'unconfirmed' | 'confirmed_internal',          // unconfirmed | confirmed_internal  (GovWin licence: internal Excel export + retention)
  'pipeline.publish.onedrive_dir': '',                      // absolute folder inside ~/Library/CloudStorage (a synced OneDrive folder); '' = off. The finished workbook is copied there after every run
  'pipeline.publish.teams': false,                          // post a summary (counts and coverage, no opportunity details) to the Teams webhook after every run
  'pipeline.email.enabled': false,
  'pipeline.email.recipients': [] as string[],
  'pipeline.company.certifications': [] as string[],    // e.g. ["8(a)","SDVOSB"]; empty = unknown
  'pipeline.company.vehicles': [] as string[],          // verified vehicles from approved company documents only
  'pipeline.company.past_performance': [] as { title: string; agency?: string; keywords?: string[] }[],
  'pipeline.priority.weights': { relevance: 30, value: 20, timeline: 15, recompete: 15, maturity: 10, agency: 10 },   // Opportunity Intelligence Priority (company-agnostic); weights are normalised
  'pipeline.priority.thresholds': { high: 76, medium: 64, low: 52 },       // calibrated on the first live pipeline (scores 24–89, median 66): High ≈ top 13%, Medium ≈ next 37%
  'pipeline.company_fit.enabled': false,                    // company-specific qualification is DISABLED until explicitly requested
  'pipeline.weights': { pastPerformance: 25, missionFit: 20, vehicle: 15, competitive: 15, value: 10, timing: 10, setAside: 5 },   // legacy company-fit weights (used only when company_fit is enabled)
  'pipeline.watchlist.terms': [] as string[],               // terms (agency, program, company) whose changes are called out in the daily notification
  'pipeline.scope.departments': ['DoD/DoW', 'DHS', 'DOJ', 'HHS', 'VA'] as string[],   // departments discovered each run; a department added later is back-filled automatically
  'pipeline.scope.exclude': [] as string[],                 // component names to leave out (e.g. "USCG"); DoD/DoW and DHS are always the scope
};
export type PipelineKey = keyof typeof DEFAULTS;

export async function getS<K extends PipelineKey>(key: K): Promise<(typeof DEFAULTS)[K]> {
  const r = await q(`select value from setting where key=$1`, [key]);
  return (r.rowCount ? r.rows[0].value : DEFAULTS[key]) as (typeof DEFAULTS)[K];
}
export async function setS(key: PipelineKey, value: unknown) {
  await q(`insert into setting(key,value) values ($1,$2) on conflict (key) do update set value=excluded.value, updated_at=now()`, [key, JSON.stringify(value)]);
}
export async function allS(): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { ...DEFAULTS };
  for (const r of (await q(`select key, value from setting where key like 'pipeline.%'`)).rows) out[r.key] = r.value;
  return out;
}
