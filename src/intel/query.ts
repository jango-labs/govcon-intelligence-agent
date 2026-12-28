// Read-side queries over consolidated developments (used by Ask Intelligence, the feed, briefings).
import { q } from '../db/pool.ts';

export interface DevFilter {
  text?: string; agencyKeys?: string[]; types?: string[]; categories?: string[]; market?: string; editorial?: string; source?: string;
  since?: string; until?: string; minScore?: number; minValue?: number; orderBy?: 'score' | 'date' | 'relevance'; limit?: number; offset?: number; awardee?: string;
}
export interface DevRow {
  id: number; headline: string; event_type: string; summary: string | null; implications: string | null; market_category: string | null; categories: string[]; editorial_classes: string[];
  agency_text: string | null; agency_keys: string[]; awardee_text: string | null; headline_value: string | null; headline_value_text: string | null; identifiers: string[]; stage: string | null;
  protest_status: string | null; verification: string; license_class: string; score: string | null; score_breakdown: any; occurred_at: string | null; first_seen_at: string; work_type: string | null;
  title_text: string | null; company_fit: any; sources: { source_id: string; url: string | null; headline: string; section: string | null }[]; rank?: number; nsources: number;
}

export async function searchDevelopments(f: DevFilter): Promise<{ rows: DevRow[]; total: number }> {
  const where: string[] = [`d.status='active'`]; const params: unknown[] = [];
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  let rank = '0';
  if (f.text) {
    const tsq = p(f.text);
    where.push(`(d.fts @@ websearch_to_tsquery('english', ${tsq}) or d.headline ilike '%' || ${tsq} || '%')`);
    rank = `ts_rank(d.fts, websearch_to_tsquery('english', ${tsq}))`;
  }
  if (f.agencyKeys?.length) where.push(`d.agency_keys && ${p(f.agencyKeys)}::text[]`);
  if (f.types?.length) where.push(`d.event_type = any(${p(f.types)})`);
  if (f.categories?.length) where.push(`d.categories && ${p(f.categories)}::text[]`);
  if (f.market) where.push(`d.market_category = ${p(f.market)}`);
  if (f.editorial) where.push(`${p(f.editorial)} = any(d.editorial_classes)`);
  if (f.source) where.push(`exists (select 1 from development_source s where s.development_id=d.id and s.source_id=${p(f.source)})`);
  if (f.since) where.push(`coalesce(d.occurred_at, d.first_seen_at::date) >= ${p(f.since)}::date`);
  if (f.until) where.push(`coalesce(d.occurred_at, d.first_seen_at::date) <= ${p(f.until)}::date`);
  if (f.minScore != null) where.push(`d.score >= ${p(f.minScore)}`);
  if (f.minValue != null) where.push(`d.headline_value >= ${p(f.minValue)}`);
  if (f.awardee) where.push(`d.awardee_text ilike '%' || ${p(f.awardee)} || '%'`);
  const order = f.orderBy === 'date' ? 'd.occurred_at desc nulls last, d.score desc' : f.orderBy === 'relevance' ? `${rank} desc, d.score desc` : 'd.score desc nulls last, d.occurred_at desc nulls last';
  const w = where.join(' and ');
  const total = Number((await q(`select count(*) n from development d where ${w}`, params)).rows[0].n);
  const lim = p(f.limit ?? 25), off = p(f.offset ?? 0);
  const r = await q(
    `select d.id, d.headline, d.event_type, d.summary, d.implications, d.market_category, d.categories, d.editorial_classes, d.agency_text, d.agency_keys, d.awardee_text,
            d.headline_value, d.headline_value_text, d.identifiers, d.stage, d.protest_status, d.verification, d.license_class, d.score, d.score_breakdown, d.occurred_at, d.first_seen_at,
            d.work_type, d.title_text, d.company_fit, ${rank} as rank,
            (select count(distinct source_id) from development_source s where s.development_id=d.id)::int as nsources,
            coalesce((select json_agg(json_build_object('source_id', s.source_id, 'url', s.url, 'headline', s.headline_as_published, 'section', s.section) order by s.id) from development_source s where s.development_id=d.id), '[]') as sources
       from development d where ${w} order by ${order} limit ${lim} offset ${off}`, params);
  return { rows: r.rows as DevRow[], total };
}

export async function getDevelopment(id: number): Promise<DevRow | null> {
  const r = await q(
    `select d.*, (select count(distinct source_id) from development_source s where s.development_id=d.id)::int as nsources,
            coalesce((select json_agg(json_build_object('source_id', s.source_id, 'url', s.url, 'headline', s.headline_as_published, 'section', s.section, 'seen_at', s.seen_at) order by s.id) from development_source s where s.development_id=d.id), '[]') as sources
       from development d where d.id=$1`, [id]);
  return (r.rows[0] as DevRow) ?? null;
}
