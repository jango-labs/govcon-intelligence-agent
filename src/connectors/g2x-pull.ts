// Scheduled G2X retrieval through the official CLI (authenticated session in ~/.govcon). Maps G2X records to developments.
// NOTE: field names are discovered defensively because response shapes are only verifiable with a signed-in account;
// scripts/g2x-discover.ts records the real shapes in docs/G2X_CAPABILITIES.md once login has happened.
import { createHash } from 'node:crypto';
import { g2xSearch, g2xExpiring, g2xRecompetes, type G2XRow, type Dataset } from './g2x.ts';
import { registerSourceDocument, ingestCandidates } from '../intel/store.ts';
import { findAgencies } from '../intel/agencies.ts';
import { findIds, parseMoney, pickAgencies, type Candidate, type EventType } from '../ingest/extract.ts';
import { logger } from '../util/log.ts';
import { getS } from '../pipeline/settings.ts';

const KEYWORDS = ['artificial intelligence', 'cybersecurity', 'cloud modernization', 'data analytics', 'application modernization', 'health IT', 'border security', 'DevSecOps'];

function pick(row: G2XRow, keys: string[]): string | undefined {
  const pools = [row as Record<string, unknown>, (row.facts ?? {}) as Record<string, unknown>];
  for (const k of keys) for (const pl of pools) { const v = pl[k]; if (v !== undefined && v !== null && String(v).trim() !== '') return String(v); }
  return undefined;
}

export function rowToCandidate(dataset: Dataset | 'expiring' | 'recompetes', row: G2XRow, day: string): Candidate | null {
  const title = pick(row, ['title', 'name', 'description', 'solicitation_title']);
  if (!title) return null;
  const agencyText = pick(row, ['agency', 'funding_agency', 'awarding_agency', 'agency_code', 'department', 'sub_agency', 'office']);
  const agencies = pickAgencies(agencyText ?? '').length ? pickAgencies(agencyText ?? '') : findAgencies(`${agencyText ?? ''} ${title}`.slice(0, 200));
  const amount = pick(row, ['total_contract_value', 'current_contract_value', 'obligations_to_date', 'total_value', 'obligated', 'total_obligation', 'award_amount', 'value', 'amount', 'ceiling']);
  const money = amount ? { value: Number(String(amount).replace(/[^0-9.]/g, '')) || undefined } : parseMoney(title);
  const type: EventType = dataset === 'opportunities' ? 'opportunity' : dataset === 'forecasts' ? 'forecast' : dataset === 'protests' ? 'protest' : dataset === 'contracts' || dataset === 'idvs' ? 'award' : dataset === 'expiring' || dataset === 'recompetes' ? 'recompete' : 'other';
  const url = row.record_url ? String(row.record_url) : undefined;
  const ids = [...new Set([...findIds(title), ...[pick(row, ['piid', 'solicitation_number', 'notice_id', 'award_id', 'docket'])].filter(Boolean) as string[]])];
  const awardee = pick(row, ['awardee', 'recipient_name', 'recipient', 'vendor', 'company']);
  return {
    sourceId: 'g2x_cli', section: 'other', headline: title.slice(0, 240), rawText: title, url, publishedAt: pick(row, ['posted_date', 'published_at', 'action_date', 'date_signed', 'filed_date', 'date'])?.slice(0, 10) ?? day,
    eventType: type, agencyKeys: agencies.map((a) => a.key), agencyText, awardee, value: money?.value, valueKind: money?.value ? 'headline_unspecified' : 'none', identifiers: ids,
    titleText: title, itemHash: createHash('sha256').update(['g2x_cli', dataset, url ?? title, ids.join(',')].join('|')).digest('hex').slice(0, 32),
  };
}

/** `recompetes` needs a scope and takes at most 5 NAICS codes per call: the configured codes, in groups of 5. */
export const recompeteScopes = (codes: string[]): string[] => Array.from({ length: Math.ceil(codes.length / 5) }, (_, i) => codes.slice(i * 5, i * 5 + 5).join(','));

export async function pullG2X(o: { days?: number } = {}): Promise<{ queries: number; rows: number; created: number; merged: number; errors: string[] }> {
  const day = new Date().toISOString().slice(0, 10);
  const batches: { dataset: Dataset | 'expiring' | 'recompetes'; rows: G2XRow[] }[] = [];
  const errors: string[] = [];
  let queries = 0;
  const run = async (dataset: Dataset | 'expiring' | 'recompetes', fn: () => Promise<{ rows: G2XRow[] }>) => {
    queries++;
    try { batches.push({ dataset, rows: (await fn()).rows }); } catch (e) { errors.push(`${dataset}: ${(e as Error).message}`); logger.warn('g2x pull query failed', { dataset, err: (e as Error).message }); }
  };
  for (const k of KEYWORDS) await run('opportunities', () => g2xSearch('opportunities', k, { limit: 25 }));
  await run('forecasts', () => g2xSearch('forecasts', 'IT modernization', { limit: 25 }));
  await run('protests', () => g2xSearch('protests', 'protest', { limit: 25 }));
  const soon = new Date(Date.now() + 540 * 864e5).toISOString().slice(0, 10);
  await run('expiring', () => g2xExpiring({ endsAfter: day, endsBefore: soon, minObligated: 25_000_000, limit: 50 }));
  for (const naics of recompeteScopes(await getS('pipeline.g2x.naics'))) await run('recompetes', () => g2xRecompetes({ naics, fromMonth: 0, toMonth: 12, limit: 50 }));
  const cands = batches.flatMap((b) => b.rows.map((r) => rowToCandidate(b.dataset, r, day))).filter((c): c is Candidate => !!c);
  const parse = { provider: 'g2x', sourceId: 'g2x_cli', editionDate: day, items: [], dropped: [], warnings: [] } as any;
  const doc = await registerSourceDocument(parse, { externalId: `g2x_cli:${day}:${Date.now()}`, title: `G2X pull ${day}` });
  const stats = await ingestCandidates(cands, doc);
  return { queries, rows: cands.length, created: stats.created, merged: stats.merged, errors };
}
