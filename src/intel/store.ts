// Persistence of parsed newsletters into consolidated developments with provenance.
import { createHash } from 'node:crypto';
import type pg from 'pg';
import { q, tx } from '../db/pool.ts';
import type { Candidate } from '../ingest/extract.ts';
import { normName, marketOf } from '../ingest/extract.ts';
import type { NewsletterParse } from '../ingest/newsletter.ts';
import { getAgency, topLevel } from './agencies.ts';
import { classify } from './classify.ts';
import { compare, type Matchable } from './dedupe.ts';
import { scoreDevelopment, DEFAULT_WEIGHTS, type Weights } from './score.ts';
import { companyFit } from './profile.ts';

export interface IngestStats { items: number; created: number; merged: number; related: number; skippedExisting: number; crossSourceMerges: number }

interface ExistingRow extends Matchable { id: number; sources: Set<string>; value: number | null }

export function contentHash(s: string) { return createHash('sha256').update(s).digest('hex'); }

export async function upsertEntity(c: pg.PoolClient, kind: string, name: string, extra: { parent?: number | null; identifiers?: object } = {}): Promise<number> {
  const key = kind === 'agency' ? name.toUpperCase() : normName(name);
  const r = await c.query(
    `insert into entity(kind, name, canonical_key, parent_id, identifiers) values ($1,$2,$3,$4,$5)
     on conflict (kind, canonical_key) do update set aliases = (select array(select distinct unnest(entity.aliases || case when entity.name <> excluded.name then array[excluded.name] else '{}'::text[] end)))
     returning id`, [kind, name, key, extra.parent ?? null, JSON.stringify(extra.identifiers ?? {})]);
  return r.rows[0].id;
}

async function agencyEntityId(c: pg.PoolClient, key: string): Promise<number | null> {
  const def = getAgency(key);
  if (!def) return null;
  let parent: number | null = null;
  if (def.parent) parent = await agencyEntityId(c, def.parent);
  return upsertEntity(c, 'agency', def.key, { parent });
}

export async function loadWeights(): Promise<Weights> {
  const r = await q(`select value from setting where key='scoring.weights'`);
  return { ...DEFAULT_WEIGHTS, ...(r.rows[0]?.value ?? {}) } as Weights;
}

export async function registerSourceDocument(parse: NewsletterParse, opts: { externalId?: string; title?: string; url?: string; storagePath?: string; raw?: string; license?: string }): Promise<number> {
  const external = opts.externalId ?? `${parse.sourceId}:${parse.editionDate ?? 'unknown'}`;
  const hash = contentHash(JSON.stringify(parse.items.map((i) => [i.section, i.title, i.url])));
  const parsed = { editionDate: parse.editionDate, sentAt: parse.sentAt, sender: parse.sender, outlook: parse.outlook, itemCount: parse.items.length, warnings: parse.warnings };
  const r = await q(
    `insert into source_document(source_id, external_id, content_hash, title, url, published_at, license_class, storage_path, parsed)
     values ($1,$2,$3,$4,$5,$6,coalesce($7,(select license_class from source where id=$1)),$8,$9)
     on conflict (source_id, external_id) do update set content_hash=excluded.content_hash, parsed=excluded.parsed, retrieved_at=now(), storage_path=coalesce(excluded.storage_path, source_document.storage_path)
     returning id`, [parse.sourceId, external, hash, opts.title ?? null, opts.url ?? null, parse.sentAt ?? parse.editionDate ?? null, opts.license ?? null, opts.storagePath ?? null, parsed]);
  return r.rows[0].id;
}

function toMatchable(c: Candidate): Matchable {
  return { eventType: c.eventType, headline: c.headline, titleText: c.titleText, awardee: c.awardee, value: c.value ?? null, agencyKeys: c.agencyKeys, identifiers: c.identifiers, stage: c.stage, protestStatus: c.protestStatus };
}

export async function ingestCandidates(cands: Candidate[], docId: number, opts: { now?: Date } = {}): Promise<IngestStats> {
  const stats: IngestStats = { items: cands.length, created: 0, merged: 0, related: 0, skippedExisting: 0, crossSourceMerges: 0 };
  if (!cands.length) return stats;
  const weights = await loadWeights();
  const dates = cands.map((c) => c.publishedAt).filter(Boolean).sort() as string[];
  const lo = dates[0] ?? new Date().toISOString().slice(0, 10);
  const existing = await q(
    `select d.id, d.event_type, d.headline, d.title_text, d.awardee_text, d.headline_value, d.agency_keys, d.identifiers, d.stage, d.protest_status,
            coalesce((select array_agg(distinct source_id) from development_source s where s.development_id=d.id),'{}') as srcs
       from development d where status='active' and occurred_at >= ($1::date - 45)`, [lo]);
  const pool: ExistingRow[] = existing.rows.map((r) => ({
    id: Number(r.id), eventType: r.event_type, headline: r.headline, titleText: r.title_text, awardee: r.awardee_text, value: r.headline_value ? Number(r.headline_value) : null,
    agencyKeys: r.agency_keys, identifiers: r.identifiers, stage: r.stage, protestStatus: r.protest_status, sources: new Set<string>(r.srcs),
  }));

  for (const c of cands) {
    if (['job', 'promo'].includes(c.eventType) && !c.agencyKeys.length) { /* still stored, low score; kept for completeness */ }
    await tx(async (cl) => {
      const dupe = await cl.query('select 1 from development_source where source_id=$1 and item_hash=$2', [c.sourceId, c.itemHash]);
      if (dupe.rowCount) { stats.skippedExisting++; return; }
      const m = toMatchable(c);
      let best: { row: ExistingRow; res: ReturnType<typeof compare> } | null = null;
      for (const e of pool) {
        const res = compare(m, e, { sameSource: e.sources.has(c.sourceId) });
        if (res.kind !== 'none' && (!best || res.score > best.res.score)) best = { row: e, res };
      }
      if (best && best.res.kind === 'merge') {
        if (!best.row.sources.has(c.sourceId)) { stats.crossSourceMerges++; }
        await mergeInto(cl, best.row.id, c, docId, weights);
        best.row.sources.add(c.sourceId);
        if (c.identifiers.length) best.row.identifiers = [...new Set([...best.row.identifiers, ...c.identifiers])];
        if (!best.row.awardee && c.awardee) best.row.awardee = c.awardee;
        if (!best.row.value && c.value) best.row.value = c.value;
        stats.merged++;
        return;
      }
      const id = await createDevelopment(cl, c, docId, weights);
      pool.push({ ...m, id, sources: new Set([c.sourceId]), value: c.value ?? null });
      stats.created++;
      if (best && best.res.kind === 'related') {
        await cl.query(`insert into development_link(from_id, to_id, relation, basis) values ($1,$2,'related',$3) on conflict do nothing`, [id, best.row.id, best.res.reason]);
        stats.related++;
      }
    });
  }
  return stats;
}

async function createDevelopment(cl: pg.PoolClient, c: Candidate, docId: number, weights: Weights): Promise<number> {
  const text = `${c.headline} ${c.titleText ?? ''}`;
  const cls = classify({ eventType: c.eventType, text, agencyKeys: c.agencyKeys, editorialClass: c.editorialClass });
  const primary = c.agencyKeys[0];
  const agencyId = primary ? await agencyEntityId(cl, primary) : null;
  const awardeeId = c.awardee ? await upsertEntity(cl, 'contractor', c.awardee) : null;
  const sc = scoreDevelopment({ eventType: c.eventType, text, agencyKeys: c.agencyKeys, value: c.value, nSources: 1, verification: 'publisher_reported', categories: cls.categories, market: cls.market, now: undefined, isNew: true }, weights);
  const fit = companyFit(text, c.agencyKeys);
  const department = primary ? topLevel(getAgency(primary)!).name : null;
  const prov = { headline: [c.sourceId], ...(c.awardee ? { awardee: [c.sourceId] } : {}), ...(c.value ? { headline_value: [c.sourceId] } : {}), ...(c.identifiers.length ? { identifiers: [c.sourceId] } : {}) };
  const lic = (await cl.query('select license_class from source where id=$1', [c.sourceId])).rows[0]?.license_class ?? 'private_licensed';
  const r = await cl.query(
    `insert into development(headline, event_type, title_text, market_category, categories, editorial_classes, agency_id, agency_text, agency_keys, department, sub_agency,
        identifiers, awardee_id, awardee_text, headline_value, headline_value_text, work_type, stage, protest_status, verification, license_class,
        score, score_breakdown, occurred_at, field_provenance, company_fit, dedupe_key)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,'publisher_reported',$20,$21,$22,$23,$24,$25,$26) returning id`,
    [c.headline, c.eventType, c.titleText ?? null, cls.market, cls.categories, c.editorialClass ? [c.editorialClass] : [], agencyId, c.agencyText ?? null, c.agencyKeys,
     department, primary && getAgency(primary)?.parent ? getAgency(primary)!.name : null, c.identifiers, awardeeId, c.awardee ?? null, c.value ?? null, c.valueText ?? null,
     c.workType ?? null, c.stage ?? null, c.protestStatus ?? null, lic, sc.score, JSON.stringify(sc.breakdown), c.publishedAt ?? null, JSON.stringify(prov), JSON.stringify(fit),
     c.identifiers[0] ?? null]);
  const id = Number(r.rows[0].id);
  await cl.query(`insert into development_version(development_id, version, changed_by, reason, snapshot) values ($1,1,'ingest','created',$2)`, [id, JSON.stringify({ headline: c.headline, eventType: c.eventType })]);
  await addSource(cl, id, c, docId);
  return id;
}

async function addSource(cl: pg.PoolClient, devId: number, c: Candidate, docId: number) {
  await cl.query(
    `insert into development_source(development_id, source_document_id, source_id, section, headline_as_published, url, item_hash) values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing`,
    [devId, docId, c.sourceId, c.section, c.headline, c.url ?? null, c.itemHash]);
}

async function mergeInto(cl: pg.PoolClient, id: number, c: Candidate, docId: number, weights: Weights) {
  await addSource(cl, id, c, docId);
  const cur = (await cl.query('select * from development where id=$1 for update', [id])).rows[0];
  const prov = cur.field_provenance ?? {};
  const upd: Record<string, unknown> = {};
  const note = (k: string) => { prov[k] = [...new Set([...(prov[k] ?? []), c.sourceId])]; };
  if (!cur.awardee_text && c.awardee) { upd.awardee_text = c.awardee; upd.awardee_id = await upsertEntity(cl, 'contractor', c.awardee); note('awardee'); }
  if (!cur.headline_value && c.value) { upd.headline_value = c.value; upd.headline_value_text = c.valueText; note('headline_value'); }
  else if (cur.headline_value && c.value) note('headline_value');
  if (c.identifiers.length) { upd.identifiers = [...new Set([...cur.identifiers, ...c.identifiers])]; note('identifiers'); }
  if (c.editorialClass && !cur.editorial_classes.includes(c.editorialClass)) upd.editorial_classes = [...cur.editorial_classes, c.editorialClass];
  // a more specific agency (e.g. FBI under DOJ) refines the record
  if (c.agencyKeys.length) {
    const merged = [...new Set([...cur.agency_keys, ...c.agencyKeys])];
    if (merged.length !== cur.agency_keys.length) upd.agency_keys = merged;
  }
  note('headline');
  const nSrc = Number((await cl.query('select count(distinct source_id) n from development_source where development_id=$1', [id])).rows[0].n);
  const text = `${cur.headline} ${cur.title_text ?? ''}`;
  const sc = scoreDevelopment({ eventType: cur.event_type, text, agencyKeys: (upd.agency_keys as string[]) ?? cur.agency_keys, value: Number(upd.headline_value ?? cur.headline_value) || null, nSources: nSrc, verification: cur.verification, categories: cur.categories, market: cur.market_category, isNew: true }, weights);
  upd.score = sc.score; upd.score_breakdown = JSON.stringify(sc.breakdown); upd.field_provenance = JSON.stringify(prov); upd.last_seen_at = new Date();
  const cols = Object.keys(upd);
  await cl.query(`update development set ${cols.map((k, i) => `${k}=$${i + 2}`).join(', ')} where id=$1`, [id, ...cols.map((k) => upd[k])]);
  const ver = Number((await cl.query('select coalesce(max(version),0)+1 v from development_version where development_id=$1', [id])).rows[0].v);
  await cl.query(`insert into development_version(development_id, version, changed_by, reason, snapshot) values ($1,$2,'ingest',$3,$4)`, [id, ver, `merged ${c.sourceId}`, JSON.stringify(upd)]);
}
void marketOf;
