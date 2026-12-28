// Additional enrichment: SAM notices GovWin links to an opportunity (procurement maturity), and explainable "possible predecessor" suggestions for
// opportunities with no identified incumbent. Suggestions are hypotheses (never merged, never filling incumbent fields) and are queued for review.
import * as gw from './govwin.ts';
import { g2xSearchRecords } from '../connectors/g2x.ts';
import { toHolding } from '../research/holders.ts';
import { G2X_DEPT_CODE } from './scope.ts';
import type { Db } from './store.ts';

export async function enrichFboNotices(db: Db, cap: number): Promise<{ checked: number; withNotices: number; stopped?: string }> {
  const rows = (await db.query(`select id, govwin_id from pipeline_opp where lifecycle='active' and govwin_id is not null and coalesce(fields->>'fbo_checked','')='' order by first_discovered desc limit $1`, [cap])).rows;
  let withN = 0, checked = 0;
  for (const r of rows) {
    try {
      const x = await gw.oppExtended(r.govwin_id, 'fboNotices');
      const titles = x.items.map((n: any) => `${String(n.title ?? '').slice(0, 120)}${n.publicationDate ? ' (' + String(n.publicationDate).slice(0, 10) + ')' : ''}`).slice(0, 8);
      await db.query(`update pipeline_opp set fields = fields || $2::jsonb where id=$1`, [r.id, JSON.stringify({ fbo_checked: new Date().toISOString(), fbo_notices: titles })]); checked++; if (titles.length) withN++;
    } catch (e) { if (e instanceof gw.BudgetExceeded || e instanceof gw.RateLimited) return { checked, withNotices: withN, stopped: (e as Error).message }; }
  }
  return { checked, withNotices: withN };
}

const STOP = new Set(['services', 'service', 'support', 'system', 'systems', 'contract', 'program', 'solution', 'solutions', 'enterprise', 'technology', 'information', 'department', 'federal', 'management', 'requirement', 'provide', 'agency', 'national', 'operations', 'office', 'with', 'from', 'this', 'that', 'under', 'and', 'for', 'the']);
const toks = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((t) => t.length > 3 && !STOP.has(t)));

export async function suggestPredecessors(db: Db, cap: number): Promise<{ checked: number; suggested: number }> {
  const rows = (await db.query(`select id, title, naics, department, sol_date, award_date, fields from pipeline_opp where lifecycle='active' and classification='unknown' and 'govwin' = any(sources) and review_state not in ('review','dismissed')
      and (coalesce(fields->>'pred_checked_at','') = '' or (fields->>'pred_checked_at')::timestamptz < now() - interval '30 days') order by first_discovered desc limit $1`, [cap])).rows;
  let suggested = 0, checked = 0;
  for (const o of rows) {
    checked++; const tt = toks(o.title); if (tt.size < 2) { await db.query(`update pipeline_opp set fields = jsonb_set(fields,'{pred_checked_at}', to_jsonb($2::text)) where id=$1`, [o.id, new Date().toISOString()]); continue; }
    let best: { piid: string; holder: string; end?: string; score: number; shared: string[]; url?: string; naics?: string } | null = null;
    try {
      const res = await g2xSearchRecords('contracts', [...tt].slice(0, 8).join(' '), { filters: { agency_code: G2X_DEPT_CODE[o.department as 'DHS' | 'DoD/DoW'] }, limit: 15 });
      const due = new Date(o.award_date ?? o.sol_date ?? Date.now()).getTime();
      for (const r of res.rows) {
        const h = toHolding(r, []); if (!h) continue;
        const ht = toks(h.description); const shared = [...tt].filter((t) => ht.has(t)); const score = shared.length / Math.max(1, new Set([...tt, ...ht]).size);
        const endOk = h.end ? new Date(h.end).getTime() > Date.now() - 180 * 864e5 && new Date(h.end).getTime() < due + 400 * 864e5 : false;
        const naicsOk = !o.naics || !h.naics || String(h.naics) === String(o.naics);
        if (shared.length >= 2 && score >= 0.3 && endOk && naicsOk && (!best || score > best.score)) best = { piid: h.piid, holder: h.holder, end: h.end, score, shared, url: h.url, naics: h.naics };
      }
    } catch { continue; }
    const stamp = { pred_checked_at: new Date().toISOString() };
    if (!best) { await db.query(`update pipeline_opp set fields = fields || $2::jsonb where id=$1`, [o.id, JSON.stringify(stamp)]); continue; }
    suggested++;
    const ev = `possible predecessor (unconfirmed): contract ${best.piid} (${best.holder}, ends ${best.end ?? 'unknown'}) — shares ${best.shared.slice(0, 5).join(', ')} with the title, same agency${o.naics && best.naics ? ' and NAICS' : ''}, and its end date falls near the anticipated award`;
    await db.query(`update pipeline_opp set classification='possible_followon', fields = fields || $2::jsonb where id=$1`, [o.id, JSON.stringify({ ...stamp, possible_predecessors: [{ piid: best.piid, holder: best.holder, end: best.end, score: Math.round(best.score * 100) / 100, url: best.url }], classEvidence: ev })]);
    if (!(await db.query(`select 1 from pipeline_link_review where opp_id=$1 and candidate=$2`, [o.id, best.piid])).rowCount) await db.query(`insert into pipeline_link_review(opp_id, candidate, candidate_url, reason, score) values ($1,$2,$3,$4,$5)`, [o.id, best.piid, best.url ?? null, ev + '. Not merged: confirm with an identifier (PIID or solicitation number).', best.score]);
  }
  return { checked, suggested };
}
