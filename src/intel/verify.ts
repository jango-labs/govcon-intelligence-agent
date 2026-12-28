// Public-source verification: tries to confirm newsletter-reported awards against USAspending records.
// A development is only upgraded to government_confirmed when awardee AND (title overlap OR value) both agree.
import { q } from '../db/pool.ts';
import { searchAwards, getAward, getTransactions, persistAward, usaspendingAgency } from '../connectors/usaspending.ts';
import { getAgency } from './agencies.ts';
import { sameAwardee, sigTokens, jaccard } from './dedupe.ts';
import { logger } from '../util/log.ts';

export interface VerifyOutcome { developmentId: number; status: 'confirmed' | 'not_found' | 'ambiguous' | 'skipped'; piid?: string; detail: string }

export async function verifyAward(devId: number): Promise<VerifyOutcome> {
  const d = (await q('select * from development where id=$1', [devId])).rows[0];
  if (!d || !['award', 'modification'].includes(d.event_type)) return { developmentId: devId, status: 'skipped', detail: 'not an award' };
  if (d.verification === 'government_confirmed') return { developmentId: devId, status: 'skipped', detail: 'already confirmed' };
  if (!d.awardee_text) return { developmentId: devId, status: 'skipped', detail: 'no awardee named' };
  const agencyKey: string | undefined = d.agency_keys?.[0];
  const def = agencyKey ? getAgency(agencyKey) : undefined;
  const start = new Date(new Date(d.occurred_at ?? d.first_seen_at).getTime() - 150 * 864e5).toISOString().slice(0, 10);
  const titleToks = sigTokens(d.title_text ?? d.headline);
  let res;
  try {
    res = await searchAwards({ recipient: d.awardee_text, agency: def ? usaspendingAgency(def) : undefined, start, limit: 50, sort: 'Start Date' as any, order: 'desc' });
  } catch (e) { return { developmentId: devId, status: 'not_found', detail: `lookup failed: ${(e as Error).message}` }; }
  const scored = res.hits.filter((h) => sameAwardee(d.awardee_text, h.recipient) || sigTokens(h.recipient).size && jaccard(sigTokens(d.awardee_text), sigTokens(h.recipient)) >= 0.5).map((h) => {
    const ov = jaccard(titleToks, sigTokens(h.description ?? ''));
    const hv = d.headline_value ? Number(d.headline_value) : 0;
    const valueClose = hv && h.amount ? Math.abs(hv - h.amount) / hv < 0.15 : false;
    return { h, ov, valueClose, s: ov + (valueClose ? 0.5 : 0) };
  }).filter((x) => x.ov >= 0.3 || x.valueClose).sort((a, b) => b.s - a.s);
  if (!scored.length) return { developmentId: devId, status: 'not_found', detail: 'no USAspending record matched awardee + title/value (reporting may lag)' };
  if (scored.length > 1 && scored[0].s - scored[1].s < 0.15) return { developmentId: devId, status: 'ambiguous', detail: `${scored.length} similar candidates; best ${scored[0].h.piid} vs ${scored[1].h.piid}` };
  const best = scored[0].h;
  const a = await getAward(best.generatedId); const tx = await getTransactions(best.generatedId);
  const cid = await persistAward(a, tx.txns);
  void cid;
  await q(`update development set verification='government_confirmed', identifiers = (select array(select distinct unnest(identifiers || array[$2]))), award_amount=$3, cumulative_obligation=$4, value_ceiling=$5, obligation_as_of=$6, award_date=$7, est_expiration=$8,
           field_provenance = field_provenance || jsonb_build_object('award_number', jsonb_build_array('usaspending'), 'cumulative_obligation', jsonb_build_array('usaspending')), last_seen_at=now() where id=$1`,
    [devId, a.piid, a.baseExercised, a.totalObligation, a.baseAndAllOptions, tx.txns[0]?.actionDate ?? a.lastModified, a.dateSigned, a.popEnd]);
  await q(`insert into development_source(development_id, source_id, section, headline_as_published, url, item_hash) values ($1,'usaspending','verification',$2,$3,$4) on conflict do nothing`, [devId, `USAspending ${a.piid}`, a.url, `usaspending:${a.piid}`]);
  logger.info('award verified', { devId, piid: a.piid });
  return { developmentId: devId, status: 'confirmed', piid: a.piid, detail: `matched ${a.piid} (${a.recipient}, obligation ${a.totalObligation})` };
}

export async function verifyRecentAwards(limit = 25): Promise<VerifyOutcome[]> {
  const r = await q(`select id from development where status='active' and event_type in ('award','modification') and verification <> 'government_confirmed' and awardee_text is not null
                      and coalesce(occurred_at, first_seen_at::date) >= current_date - 45 order by score desc nulls last limit $1`, [limit]);
  const out: VerifyOutcome[] = [];
  for (const row of r.rows) out.push(await verifyAward(Number(row.id)));
  return out;
}
