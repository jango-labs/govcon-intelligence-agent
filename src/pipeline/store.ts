// Canonical store: deterministic identity resolution, field-level merge with provenance and conflicts, snapshots and change events.
import type { Candidate } from './types.ts';
import { normSol } from './normalize.ts';

export interface Db { query: (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }
const RANK: Record<string, number> = { govwin: 1, sam_notice: 2, g2x_forecast: 3, g2x_expiring: 4, imported_list: 5, apfs_forecast: 3, gsa_forecast: 4 };
/** GovWin holds several record kinds for one procurement (same solicitation number): the analyst-curated tracked opportunity (OPP) is preferred for descriptive fields over
 *  the agency-forecast copy (OPN), task-order (TNS) and SAM-notice (FBO) copies. Dates are resolved separately by their basis (government beats estimate). */
export const rankOf = (c: { source: string; sourceId: string }): number => c.source !== 'govwin' ? RANK[c.source] : 1 + (({ OPP: 0, TNS: 0.1, OPN: 0.2, FBO: 0.3, TOP: 0.4, BID: 0.5 } as Record<string, number>)[c.sourceId.slice(0, 3)] ?? 0.9);
const BASIS_RANK: Record<string, number> = { government: 1, government_estimate: 2, deltek_estimate: 3, unknown: 9 };

export async function resolve(db: Db, c: Candidate): Promise<{ id: number; via: string } | null> {
  let r = await db.query(`select opp_id from pipeline_source_record where source=$1 and source_id=$2`, [c.source, c.sourceId]);
  if (r.rowCount) return { id: r.rows[0].opp_id, via: 'source id' };
  if (c.source === 'sam_notice' && /^[0-9a-f]{32}$/i.test(c.sourceId)) { r = await db.query(`select id from pipeline_opp where primary_url like $1 order by id limit 1`, [`%/opp/${c.sourceId}/%`]); if (r.rowCount) return { id: r.rows[0].id, via: 'SAM notice ID' }; }
  if (c.govwinId) { r = await db.query(`select id from pipeline_opp where govwin_id=$1`, [c.govwinId]); if (r.rowCount) return { id: r.rows[0].id, via: 'GovWin ID' }; }
  const s = normSol(c.solicitationNumber);
  if (s) { r = await db.query(`select id from pipeline_opp where regexp_replace(upper(coalesce(solicitation_number,'')),'[^A-Z0-9]','','g')=$1 order by id limit 1`, [s]); if (r.rowCount) return { id: r.rows[0].id, via: 'solicitation number' }; }
  if (c.piid) { r = await db.query(`select id from pipeline_opp where piid=$1 order by id limit 1`, [c.piid]); if (r.rowCount) return { id: r.rows[0].id, via: 'PIID' };
    if (c.source === 'imported_list') { r = await db.query(`select id from pipeline_opp where incumbent->>'piid' = $1 order by id limit 1`, [c.piid]); if (r.rowCount) return { id: r.rows[0].id, via: 'incumbent PIID' }; } }
  return null;
}
const canonKey = (c: Candidate) => c.govwinId ? `gw:${c.govwinId}` : normSol(c.solicitationNumber) ? `sol:${normSol(c.solicitationNumber)}` : c.piid ? `piid:${c.piid}` : `${c.source}:${c.sourceId}`;

export const TRACKED = ['title', 'department', 'agency', 'subagency', 'sol_date', 'award_date', 'value_usd', 'set_aside', 'instrument', 'vehicle', 'duration', 'naics', 'status', 'classification'] as const;
export interface Change { field: string; old: string | null; new: string | null }

export async function upsert(db: Db, c: Candidate, runId: number, thresholds: { dateDays: number; valuePct: number }): Promise<{ id: number; created: boolean; via: string; changes: (Change & { material: boolean })[] }> {
  const hit = await resolve(db, c);
  const now = new Date().toISOString();
  if (!hit) {
    const r = await db.query(`insert into pipeline_opp(canon_key, govwin_id, solicitation_number, piid, title, department, agency, subagency, description, sol_date, sol_date_basis, award_date, award_date_basis, value_usd, value_type, value_note, set_aside, instrument, vehicle, duration, naics, psc, status, classification, incumbent, sources, primary_url, source_updated, last_seen_run, last_seen_at, fields)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,now(),$30) on conflict (canon_key) do update set last_seen_run=excluded.last_seen_run returning id`,
      [canonKey(c), c.govwinId ?? null, c.solicitationNumber ?? null, c.piid ?? null, c.title, c.department, c.agency, c.subagency, c.description ?? null, c.solDate ?? null, c.solBasis ?? 'unknown', c.awardDate ?? null, c.awardBasis ?? 'unknown', c.valueUsd ?? null, c.valueType ?? null, c.valueNote ?? null,
        c.setAside ?? null, c.instrument ?? null, c.vehicle ?? null, c.duration ?? null, c.naics ?? null, c.psc ?? null, c.status ?? null, c.classHint ?? 'unknown', JSON.stringify(c.incumbent ?? {}), [c.source], c.url ?? null, c.updated ?? null, runId,
        JSON.stringify({ fiscalYear: c.fiscalYear ?? null, stage: c.stage ?? null, classEvidence: c.classEvidence ?? null, other: c.other ?? null, prov: { primary: c.source, rank: rankOf(c) }, conflicts: [], ...(c.userRelevant ? { user_relevant: true } : {}), ...(c.enriched ? { enriched_at: now } : {}), ...(c.gwTerms?.length ? { gw_terms: c.gwTerms } : {}) })]);
    const id = r.rows[0].id;
    await recordSource(db, id, c);
    return { id, created: true, via: 'new', changes: [{ field: 'record', old: null, new: 'new opportunity', material: true }] };
  }
  const cur = (await db.query(`select * from pipeline_opp where id=$1`, [hit.id])).rows[0];
  const f = cur.fields ?? {}; const conflicts: any[] = f.conflicts ?? []; const rank = rankOf(c);
  const curRank = f.prov?.rank ?? RANK[f.prov?.primary ?? 'g2x_expiring'] ?? 9;
  const sets: Record<string, unknown> = {};
  const pick = (col: string, val: unknown, cmpRank = rank <= curRank) => { if (val == null || val === '') return; if (cur[col] == null || cur[col] === '' || cmpRank) { if (cur[col] != null && String(cur[col]) !== String(val) && !(col === 'sol_date' || col === 'award_date')) { conflicts.push({ field: col, a: { source: f.prov?.primary, value: String(cur[col]) }, b: { source: c.source, value: String(val) } }); } if (String(cur[col] ?? '') !== String(val)) sets[col] = val; } else if (String(cur[col]) !== String(val) && col !== 'description') conflicts.push({ field: col, a: { source: f.prov?.primary, value: String(cur[col]) }, b: { source: c.source, value: String(val) } }); };
  // dates: better basis wins; same basis → higher-ranked/newer source wins; differing values are kept as conflicts
  const dateField = (col: 'sol_date' | 'award_date', val?: string | null, basis?: string) => {
    if (!val) return; const bcol = col + '_basis'; const cb = BASIS_RANK[cur[bcol] ?? 'unknown'], nb = BASIS_RANK[basis ?? 'unknown'];
    const curStr = cur[col] ? new Date(cur[col]).toISOString().slice(0, 10) : null;
    if (!curStr || nb < cb || (nb === cb && rank <= curRank)) { if (curStr && curStr !== val) conflicts.push({ field: col, a: { source: f.prov?.primary, value: curStr, basis: cur[bcol] }, b: { source: c.source, value: val, basis } }); if (curStr !== val) { sets[col] = val; } sets[bcol] = basis ?? 'unknown'; }
    else if (curStr !== val) conflicts.push({ field: col, a: { source: f.prov?.primary, value: curStr, basis: cur[bcol] }, b: { source: c.source, value: val, basis } });
  };
  dateField('sol_date', c.solDate, c.solBasis); dateField('award_date', c.awardDate, c.awardBasis);
  pick('title', c.title); pick('department', c.department); pick('agency', c.agency); pick('subagency', c.subagency); pick('description', c.description && c.description.length > (cur.description?.length ?? 0) ? c.description : null);
  pick('set_aside', c.setAside); pick('instrument', c.instrument); pick('vehicle', c.vehicle); pick('duration', c.duration); pick('naics', c.naics); pick('psc', c.psc); pick('status', c.status);
  if (c.valueUsd != null) { if (cur.value_usd == null || rank <= curRank) { if (cur.value_usd != null && Number(cur.value_usd) !== c.valueUsd) conflicts.push({ field: 'value_usd', a: { source: f.prov?.primary, value: String(cur.value_usd) }, b: { source: c.source, value: String(c.valueUsd) } }); sets.value_usd = c.valueUsd; sets.value_type = c.valueType ?? cur.value_type; sets.value_note = c.valueNote ?? cur.value_note; } }
  if (c.govwinId && !cur.govwin_id) sets.govwin_id = c.govwinId;
  if (c.solicitationNumber && !cur.solicitation_number) sets.solicitation_number = c.solicitationNumber;
  if (c.piid && !cur.piid) sets.piid = c.piid;
  if (c.url && (!cur.primary_url || rank <= curRank)) sets.primary_url = c.url;
  if (c.updated && (!cur.source_updated || new Date(c.updated) > new Date(cur.source_updated))) sets.source_updated = c.updated;
  if (c.incumbent?.name) {
    const ci = cur.incumbent ?? {};
    if (!ci.name || rank <= curRank) { if (ci.piid && c.incumbent.piid && ci.piid !== c.incumbent.piid) conflicts.push({ field: 'incumbent', a: { source: f.prov?.primary, value: `${ci.name} ${ci.piid}` }, b: { source: c.source, value: `${c.incumbent.name} ${c.incumbent.piid}` } }); sets.incumbent = JSON.stringify({ ...ci, ...c.incumbent }); }
    else sets.incumbent = JSON.stringify({ ...c.incumbent, ...ci });
  }
  const order = ['unknown', 'new_requirement', 'expiring_no_followon', 'possible_followon', 'likely_recompete', 'confirmed_recompete'];
  if (c.classHint && order.indexOf(c.classHint) > order.indexOf(cur.classification)) { sets.classification = c.classHint; f.classEvidence = c.classEvidence ?? f.classEvidence; }
  if (c.fiscalYear) f.fiscalYear = c.fiscalYear;
  if (c.userRelevant) f.user_relevant = true;
  if (c.enriched) f.enriched_at = new Date().toISOString();
  if (c.gwTerms?.length) f.gw_terms = [...new Set([...(f.gw_terms ?? []), ...c.gwTerms])];
  if (c.fboNotices?.length) f.fbo_notices = c.fboNotices;
  if (c.stage) f[`stage_${c.source}`] = c.stage;
  if (c.other && !f.other) f.other = c.other;
  f.conflicts = dedupeConflicts(conflicts); if (rank < curRank || f.prov?.rank == null) { f.prov = { ...(f.prov ?? {}), primary: rank < curRank ? c.source : (f.prov?.primary ?? c.source), rank: Math.min(rank, curRank) }; }
  const sources = [...new Set([...(cur.sources ?? []), c.source])];
  // change detection on tracked columns
  const changes: (Change & { material: boolean })[] = [];
  for (const col of TRACKED) {
    if (!(col in sets)) continue;
    const o = cur[col] == null ? null : col.endsWith('_date') ? new Date(cur[col]).toISOString().slice(0, 10) : String(cur[col]); const n = sets[col] == null ? null : String(sets[col]);
    if (o === n || (o == null && n == null)) continue;
    if (o == null) { continue; }                 // first fill-in of a previously empty field is enrichment, not a change
    let material = true;
    if (col.endsWith('_date') && o && n) material = Math.abs(new Date(n).getTime() - new Date(o).getTime()) / 864e5 >= thresholds.dateDays;
    if (col === 'value_usd' && o && n) { const a = Number(o), b = Number(n); material = a > 0 ? Math.abs(b - a) / a * 100 >= thresholds.valuePct : true; }
    if (col === 'duration') material = false;
    changes.push({ field: col, old: o, new: n, material });
  }
  sets.sources = sources; sets.fields = JSON.stringify(f); sets.last_seen_run = runId; sets.updated_at = now;
  const cols = Object.keys(sets); const vals = cols.map((k) => sets[k]);
  await db.query(`update pipeline_opp set ${cols.map((k, i) => `${k}=$${i + 2}`).join(', ')}, last_seen_at=now() where id=$1`, [hit.id, ...vals]);
  await recordSource(db, hit.id, c);
  return { id: hit.id, created: false, via: hit.via, changes };
}
function dedupeConflicts(cs: any[]) { const seen = new Set<string>(); return cs.filter((c) => { const k = JSON.stringify([c.field, c.a, c.b]); if (seen.has(k)) return false; seen.add(k); return true; }).slice(-20); }
async function recordSource(db: Db, oppId: number, c: Candidate) {
  await db.query(`insert into pipeline_source_record(opp_id, source, source_id, url, update_date, payload) values ($1,$2,$3,$4,$5,$6)
    on conflict (source, source_id) do update set opp_id=excluded.opp_id, url=excluded.url, update_date=excluded.update_date, payload=excluded.payload, fetched_at=now()`,
    [oppId, c.source, c.sourceId, c.url ?? null, c.updated ?? null, JSON.stringify(c.raw ?? {}).slice(0, 200_000)]);
}

/** True when GovWin says this record has not changed since we stored it (skip enrichment and quota spend). */
export async function unchangedInGovWin(db: Db, c: Candidate): Promise<boolean> {
  if (c.source !== 'govwin' || !c.updated) return false;
  const r = await db.query(`select update_date, (select count(*) from pipeline_opp o where o.id=s.opp_id and (o.fields->>'enriched_at') is not null) inc from pipeline_source_record s where source='govwin' and source_id=$1`, [c.sourceId]);
  return !!r.rowCount && !!r.rows[0].update_date && new Date(r.rows[0].update_date).getTime() === new Date(c.updated).getTime() && Number(r.rows[0].inc) > 0;
}
