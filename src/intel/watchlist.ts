// Watchlists and change alerts (spec §18). Sweep matches new/updated developments against watchlist items.
import { q } from '../db/pool.ts';
import { getAgency } from './agencies.ts';

export async function watchlistSweep(): Promise<{ checked: number; alerts: number }> {
  const items = (await q(`select i.id, i.kind, i.value from watchlist_item i`)).rows;
  let alerts = 0;
  for (const it of items) {
    const cond = it.kind === 'agency' ? `d.agency_keys && array[$2]::text[]`
      : it.kind === 'contractor' ? `d.awardee_text ilike '%' || $2 || '%'`
      : it.kind === 'contract' || it.kind === 'opportunity' ? `$2 = any(d.identifiers)`
      : it.kind === 'program' || it.kind === 'keyword' ? `(d.fts @@ websearch_to_tsquery('english', $2))`
      : 'false';
    const val = it.kind === 'agency' ? (getAgency(String(it.value).toUpperCase())?.key ?? String(it.value).toUpperCase()) : it.value;
    const r = await q(`insert into alert(development_id, watchlist_item_id, reason)
        select d.id, $1, $3 from development d where d.status='active' and ${cond} and d.last_seen_at > now() - interval '3 days'
          and not exists (select 1 from alert a where a.development_id=d.id and a.watchlist_item_id=$1) returning id`, [it.id, val, `${it.kind} watch: ${it.value}`]);
    alerts += r.rowCount ?? 0;
  }
  return { checked: items.length, alerts };
}
