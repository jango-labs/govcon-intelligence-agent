// Deterministic recompete evidence: a notice/forecast/GovWin text that cites a contract number (PIID) in the context of an incumbent,
// current, existing or predecessor contract. The cited PIID is looked up in FPDS (via G2X) so the incumbent fields are official.
import { g2xSearchRecords } from '../connectors/g2x.ts';
import { toHolding } from '../research/holders.ts';
import type { Db } from './store.ts';

const TOKEN = /\b(?=[0-9A-Z-]{12,24}\b)(?=[0-9A-Z-]*\d)(?=[0-9A-Z-]*[A-Z])[0-9A-Z]{4,6}\d{2}[A-Z]\d{4,5}[0-9A-Z-]{0,6}\b/g;
const CONTEXT = /\b(incumbent|current(?:ly)?|existing|predecessor|follow[- ]?on|re-?compete|bridge|extension|supports?|replaces?|successor)\b/i;

export function citedPiids(text: string): { piid: string; context: boolean }[] {
  const out = new Map<string, boolean>(); let m: RegExpExecArray | null; TOKEN.lastIndex = 0;
  while ((m = TOKEN.exec(text))) { const near = text.slice(Math.max(0, m.index - 90), m.index + m[0].length + 90); out.set(m[0].replace(/-/g, ''), (out.get(m[0].replace(/-/g, '')) ?? false) || CONTEXT.test(near)); }
  return [...out.entries()].map(([piid, context]) => ({ piid, context }));
}

export async function linkPredecessors(db: Db, cap = 40): Promise<{ checked: number; linked: number; confirmed: number }> {
  const rows = (await db.query(`select id, title, description, fields, incumbent, classification from pipeline_opp where lifecycle='active' and not (sources <@ array['g2x_expiring']::text[]) order by first_discovered desc limit 3000`)).rows;
  let checked = 0, linked = 0, confirmed = 0;
  for (const o of rows) {
    const text = `${o.title} ${o.description ?? ''} ${o.fields?.other ?? ''}`; const seen: string[] = o.fields?.checked_piids ?? [];
    for (const { piid, context } of citedPiids(text)) {
      if (seen.includes(piid) || o.incumbent?.piid === piid) continue;
      if (checked >= cap) return { checked, linked, confirmed };
      checked++; seen.push(piid);
      let h = null as ReturnType<typeof toHolding>;
      const local = (await db.query(`select incumbent, id from pipeline_opp where piid=$1 limit 1`, [piid])).rows[0];
      if (local) h = { piid, holder: local.incumbent.name, uei: local.incumbent.uei, agency: '', obligated: local.incumbent.obligations ?? null, totalValue: local.incumbent.value ?? null, end: local.incumbent.endDate, awardDate: local.incumbent.awardDate, description: '', source: 'G2X', officeMatch: false, parentPiid: local.incumbent.parentVehicle, genId: local.incumbent.genId };
      else { try { const r = await g2xSearchRecords('contracts', piid, { limit: 5 }); h = r.rows.map((x) => toHolding(x, [])).find((x) => x && x.piid === piid) ?? null; } catch { h = null; } }
      await db.query(`update pipeline_opp set fields = jsonb_set(fields, '{checked_piids}', $2::jsonb) where id=$1`, [o.id, JSON.stringify(seen)]);
      if (!h) continue;
      linked++;
      const inc = { name: h.holder, uei: h.uei, piid: h.piid, parentVehicle: h.parentPiid, value: h.totalValue, valueType: 'total potential value (FPDS; ceiling, not obligations)', awardDate: h.awardDate, endDate: h.end, obligations: h.obligated, obligationsAsOf: new Date().toISOString().slice(0, 10), obligationsSource: 'G2X (FPDS)', source: 'FPDS via G2X — contract cited in the notice' };
      const cls = context ? 'confirmed_recompete' : 'likely_recompete'; const order = ['unknown', 'new_requirement', 'expiring_no_followon', 'possible_followon', 'likely_recompete', 'confirmed_recompete'];
      if (order.indexOf(cls) > order.indexOf(o.classification) || !o.incumbent?.name) {
        await db.query(`update pipeline_opp set incumbent = incumbent || $2::jsonb, classification = case when $3 then $4 else classification end, fields = jsonb_set(fields, '{classEvidence}', to_jsonb($5::text)) where id=$1`, [o.id, JSON.stringify(inc), order.indexOf(cls) > order.indexOf(o.classification), cls, `text cites contract ${piid}${context ? ' as the incumbent/current/predecessor contract' : ' (context unclear)'}; incumbent details are from FPDS`]);
        if (context) confirmed++;
      }
      if (local) await db.query(`update pipeline_opp set classification = case when classification='expiring_no_followon' then $2 else classification end, fields = jsonb_set(fields, '{classEvidence}', to_jsonb($3::text)) where id=$1`, [local.id, context ? 'likely_recompete' : 'possible_followon', `opportunity #${o.id} (“${String(o.title).slice(0, 70)}”) cites this contract${context ? ' as incumbent/current/predecessor' : ''}`]);
    }
  }
  return { checked, linked, confirmed };
}
