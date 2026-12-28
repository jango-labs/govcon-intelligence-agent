// Briefing generation (spec §16–17). Selects, ranks and synthesizes developments into daily snapshots and weekly reports.
// The builder is deterministic and traceable: every item carries its development id, sources and verification state.
import { q } from '../db/pool.ts';
import { searchDevelopments, type DevRow } from '../intel/query.ts';
import { companyFit, COMPANY } from '../intel/profile.ts';
import { fmtUsdShort } from '../research/types.ts';
import { getAgency } from '../intel/agencies.ts';
import type { BItem, BSection, BriefingContent } from './types.ts';
import { polish } from '../llm/provider.ts';
import { whatHappened, whyItMatters, watchNext, agencyLabel, valueLabel, parseEventDate } from './prose.ts';

const SOURCE_NAMES: Record<string, string> = { g2x_health: 'G2X Health Daily Take', g2x_fedciv: 'G2X FedCiv Daily Take', g2x_defense: 'G2X Defense Daily Take', orange_slices: 'Orange Slices Fresh Squeezed Daily', usaspending: 'USAspending.gov', sam_gov: 'SAM.gov', g2x_cli: 'G2X GovCon research', gao_protests: 'GAO' };
const OPP_TYPES = ['opportunity', 'forecast', 'market_research', 'recompete'];
const NOISE_TYPES = ['job', 'promo'];

export interface BuildOpts { profile?: 'neutral' | 'company'; maxTop?: number; now?: Date }

function toItem(d: DevRow, priority: number, prof: 'neutral' | 'company'): BItem {
  const links = d.sources.filter((s) => s.url).slice(0, 3).map((s) => ({ label: SOURCE_NAMES[s.source_id] ?? s.source_id, url: s.url! }));
  const item: BItem = {
    devId: d.id, headline: d.headline, what: whatHappened(d), why: whyItMatters(d), next: watchNext(d), agency: agencyLabel(d) || undefined, market: d.market_category ?? undefined,
    value: valueLabel(d), links, priority, verification: d.verification, license: d.license_class, sourceIds: [...new Set(d.sources.map((s) => s.source_id))], kind: d.event_type,
  };
  if (prof === 'company') {
    const fit = companyFit(`${d.headline} ${d.title_text ?? ''}`, d.agency_keys ?? []);
    if (fit.matched.length) item.why += ` Capability overlap: ${fit.matched.slice(0, 3).join(', ')}${fit.targetAgency ? '; target agency' : ''}.`;
  }
  return item;
}

async function previousBriefedIds(kind: string, before: string): Promise<Set<number>> {
  const r = await q(`select content from briefing where kind=$1 and period_end < $2::date and status <> 'rejected' order by period_end desc limit 3`, [kind, before]);
  const ids = new Set<number>();
  for (const row of r.rows) for (const s of row.content.sections ?? []) { for (const it of s.items ?? []) if (it.devId) ids.add(it.devId); for (const id of s.table?.devIds ?? []) if (id) ids.add(id); }
  return ids;
}

function money(n: number) { return fmtUsdShort(n); }

function takeaways(rows: DevRow[], opps: DevRow[], protests: DevRow[], prof: 'neutral' | 'company', multi: number): { text: string; devIds: number[] }[] {
  const out: { text: string; devIds: number[] }[] = [];
  const awards = rows.filter((d) => d.event_type === 'award' && d.headline_value && d.awardee_text).sort((a, b) => Number(b.headline_value) - Number(a.headline_value));
  if (awards[0]) {
    const top = awards.slice(0, 3);
    out.push({ text: `Largest reported awards: ${top.map((d) => `${d.awardee_text ?? 'awardee n/a'} — ${money(Number(d.headline_value))} ${agencyLabel(d)}`).join('; ')}. Headline values are publisher-reported and do not state whether they are ceilings or obligations.`, devIds: top.map((d) => d.id) });
  }
  if (opps.length) {
    const byAg = new Map<string, number>(); for (const d of opps) byAg.set(agencyLabel(d) || 'unspecified', (byAg.get(agencyLabel(d) || 'unspecified') ?? 0) + 1);
    const lead = [...byAg.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([a, n]) => `${a} (${n})`).join(', ');
    const early = opps.filter((d) => ['forecast', 'market_research'].includes(d.event_type)).length;
    out.push({ text: `${opps.length} opportunity-stage items surfaced (${early} early-stage forecasts or market research); most active buyers: ${lead}.`, devIds: opps.slice(0, 5).map((d) => d.id) });
  }
  if (protests.length) {
    const big = protests.filter((d) => d.headline_value).sort((a, b) => Number(b.headline_value) - Number(a.headline_value))[0];
    out.push({ text: `${protests.length} protest event(s) reported${big ? `, led by a ${money(Number(big.headline_value))} ${agencyLabel(big)} procurement (${big.protest_status ?? 'status unstated'})` : ''}; protested awards can be stayed, delaying transition and reopening teaming positions.`, devIds: protests.slice(0, 4).map((d) => d.id) });
  }
  const pol = rows.filter((d) => d.event_type === 'policy');
  if (pol[0]) out.push({ text: `Acquisition-policy signal: “${pol[0].headline.slice(0, 110)}”${pol.length > 1 ? ` and ${pol.length - 1} related item(s)` : ''}.`, devIds: pol.slice(0, 3).map((d) => d.id) });
  if (multi) out.push({ text: `${multi} development(s) were corroborated by more than one source, which raises confidence in the facts but not in the analysis.`, devIds: [] });
  return out.slice(0, 5);
}

function dateRows(devs: DevRow[], ref: Date): { date: string; row: string[]; id: number }[] {
  const out: { date: string; row: string[]; id: number }[] = [];
  const seenIds = new Set<number>();
  for (const d of devs) {
    if (seenIds.has(d.id)) continue; seenIds.add(d.id);
    if (d.event_type !== 'event') continue;
    const iso = parseEventDate(d.headline, ref);
    if (iso) out.push({ date: iso, id: d.id, row: [iso, d.headline.replace(/\s+[–-]\s+[A-Z][a-z]{2}\.?\s+\d.*$/, ''), d.agency_text ?? '', 'Event'] });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

async function upcomingContractDates(ref: Date, withinDays: number): Promise<string[][]> {
  const r = await q(`select piid, awardee, agency, sub_agency, end_date, cumulative_obligation from contract_record where end_date between $1::date and ($1::date + $2::int) order by end_date limit 12`, [ref.toISOString().slice(0, 10), withinDays]);
  return r.rows.map((x) => [String(x.end_date).slice(0, 10), `Period of performance ends: ${x.piid} (${x.awardee})`, x.sub_agency ?? x.agency ?? '', 'Contract end']);
}

export async function buildDaily(date: string, o: BuildOpts = {}): Promise<BriefingContent> {
  const prof = o.profile ?? 'neutral';
  const ref = new Date(date + 'T12:00:00Z');
  const { rows } = await searchDevelopments({ since: date, until: date, limit: 400, orderBy: 'score' });
  const seen = await previousBriefedIds('daily', date);
  const pool = rows.filter((d) => !NOISE_TYPES.includes(d.event_type));
  const fresh = pool.filter((d) => !seen.has(d.id));
  const sel = (fresh.length >= 4 ? fresh : pool);
  const top = sel.filter((d) => !OPP_TYPES.includes(d.event_type) && d.event_type !== 'event' && Number(d.score) >= 25).slice(0, o.maxTop ?? 5);
  const opps = sel.filter((d) => OPP_TYPES.includes(d.event_type)).slice(0, 5);
  const protests = sel.filter((d) => d.event_type === 'protest');
  const competitive = sel.filter((d) => ['leadership_contractor', 'industry'].includes(d.event_type) || (d.event_type === 'award' && !top.includes(d))).filter((d) => Number(d.score) >= 20).slice(0, 3);
  const multi = pool.filter((d) => d.nsources > 1).length;
  const sections: BSection[] = [];
  const tk = takeaways(pool, opps, protests, prof, multi);
  for (const t of tk) t.text = (await polish(t.text, 'daily.takeaway')).text;   // optional, guarded; deterministic text when no model is configured
  sections.push({ id: 'takeaways', title: 'Executive Takeaways', bullets: tk });
  sections.push({ id: 'top', title: 'Top Developments', items: top.map((d, i) => toItem(d, 100 - i, prof)) });
  sections.push({
    id: 'opps', title: 'Opportunities and Vehicles to Watch',
    table: { headers: ['Opportunity', 'Agency', 'Stage', 'Identifier'], rows: opps.map((d) => [d.headline, agencyLabel(d), (d.stage ?? d.event_type).replace('_', ' '), d.identifiers[0] ?? '—']), devIds: opps.map((d) => d.id) },
  });
  sections.push({ id: 'competitive', title: 'Competitive and Industry Signals', bullets: competitive.map((d) => ({ text: `${whatHappened(d)} ${whyItMatters(d).split('. ')[0]}.`, devIds: [d.id] })) });
  const acts = top.slice(0, 4).map((d) => ({ text: `${d.headline.slice(0, 90)} — ${watchNext(d)}`, devIds: [d.id] }));
  for (const d of opps.filter((x) => ['market_research', 'forecast'].includes(x.event_type)).slice(0, 2)) acts.push({ text: `${agencyLabel(d)}: ${watchNext(d)} (“${d.headline.slice(0, 70)}”)`, devIds: [d.id] });
  sections.push({ id: 'actions', title: 'Recommended Actions', bullets: acts.slice(0, 5) });
  const dates = dateRows(pool.concat(rows.filter((r) => r.event_type === 'event')), ref);
  const cdates = await upcomingContractDates(ref, 120);
  const dateTable = [...dates.map((x) => x.row), ...cdates].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, 6);
  sections.push({ id: 'dates', title: 'Upcoming Dates and Deadlines', table: { headers: ['Date', 'Item', 'Agency', 'Type'], rows: dateTable, devIds: dateTable.map(() => null) } });
  const src = await q(`select distinct source_id from development_source ds join development d on d.id=ds.development_id where coalesce(d.occurred_at, d.first_seen_at::date)=$1::date`, [date]);
  return {
    meta: { kind: 'daily', title: `Daily Federal Intelligence Snapshot — ${date}`, periodStart: date, periodEnd: date, generatedAt: new Date().toISOString(), profile: prof, company: prof === 'company' ? COMPANY.name : undefined },
    sections,
    caveats: [
      'Awards, values and dates marked “as published” come from licensed newsletters and have not been verified against government records unless stated.',
      'Why-it-matters and watch-next statements are analytical interpretations, not reported facts.',
      'Re-check opportunity status and dates in SAM.gov before acting.',
    ],
    sourcesNote: `Sources this period: ${src.rows.map((r) => SOURCE_NAMES[r.source_id] ?? r.source_id).join('; ') || 'none ingested'}.`,
    stats: { developments: pool.length, shown: top.length + opps.length + competitive.length, corroborated: multi, protests: protests.length },
  };
}

export async function buildWeekly(endDate: string, o: BuildOpts = {}): Promise<BriefingContent> {
  const prof = o.profile ?? 'neutral';
  const end = new Date(endDate + 'T12:00:00Z');
  const start = new Date(end); start.setUTCDate(start.getUTCDate() - 6);
  const startIso = start.toISOString().slice(0, 10);
  const { rows } = await searchDevelopments({ since: startIso, until: endDate, limit: 1500, orderBy: 'score' });
  const pool = rows.filter((d) => !NOISE_TYPES.includes(d.event_type));
  const prior = await previousBriefedIds('weekly', endDate);
  const awards = pool.filter((d) => d.event_type === 'award' || d.event_type === 'modification');
  const protests = pool.filter((d) => d.event_type === 'protest');
  const policy = pool.filter((d) => d.event_type === 'policy');
  const opps = pool.filter((d) => OPP_TYPES.includes(d.event_type));
  const leadership = pool.filter((d) => d.event_type.startsWith('leadership'));
  const multi = pool.filter((d) => d.nsources > 1);
  const sections: BSection[] = [];

  // patterns: awardee concentration and agency activity
  const byAwardee = new Map<string, { n: number; sum: number }>();
  for (const d of awards) if (d.awardee_text) { const k = d.awardee_text; const e = byAwardee.get(k) ?? { n: 0, sum: 0 }; e.n++; e.sum += Number(d.headline_value ?? 0); byAwardee.set(k, e); }
  const topAwardees = [...byAwardee.entries()].sort((a, b) => b[1].sum - a[1].sum || b[1].n - a[1].n).slice(0, 5);
  const byAgency = new Map<string, number>(); for (const d of pool) for (const k of d.agency_keys.slice(0, 1)) byAgency.set(k, (byAgency.get(k) ?? 0) + 1);
  const busiest = [...byAgency.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
  const catCount = new Map<string, number>(); for (const d of pool) for (const c of d.categories) catCount.set(c, (catCount.get(c) ?? 0) + 1);
  const hotCats = [...catCount.entries()].filter(([c]) => !['Contract Award', 'New Opportunity'].includes(c)).sort((a, b) => b[1] - a[1]).slice(0, 4);

  const tk = takeaways(pool, opps, protests, prof, multi.length);
  if (topAwardees.length) tk.push({ text: `Award concentration: ${topAwardees.slice(0, 3).map(([n, v]) => `${n} (${v.n} award${v.n > 1 ? 's' : ''}${v.sum ? ', ' + money(v.sum) + ' headline' : ''})`).join('; ')}.`, devIds: [] });
  if (hotCats.length) tk.push({ text: `Topical momentum this week: ${hotCats.map(([c, n]) => `${c} (${n})`).join(', ')}; most active agencies: ${busiest.map(([a, n]) => `${a} (${n})`).join(', ')}.`, devIds: [] });
  sections.push({ id: 'takeaways', title: 'Executive Takeaways', bullets: tk.slice(0, 6) });

  const top = pool.filter((d) => Number(d.score) >= 30 && !OPP_TYPES.includes(d.event_type) && d.event_type !== 'event').slice(0, 7);
  const changed = top.map((d, i) => { const it = toItem(d, 100 - i, prof); if (prior.has(d.id)) it.commentary = 'Previously reported; included because it has new corroboration or changed status.'; return it; });
  sections.push({ id: 'changed', title: 'What Changed and Why It Matters', intro: 'Facts are labelled as published by the source unless confirmed against government records; implications are analytical.', items: changed });

  const acts: { text: string; devIds?: number[] }[] = [];
  for (const d of protests.slice(0, 2)) acts.push({ text: `Assess teaming and vehicle implications of the ${agencyLabel(d)} protest (“${d.headline.slice(0, 70)}”); ${watchNext(d)}`, devIds: [d.id] });
  for (const d of policy.slice(0, 2)) acts.push({ text: `Policy review: ${d.headline.slice(0, 90)} — ${watchNext(d)}`, devIds: [d.id] });
  for (const d of opps.filter((x) => ['market_research', 'forecast'].includes(x.event_type)).slice(0, 3)) acts.push({ text: `${agencyLabel(d)}: ${d.headline.slice(0, 80)} — ${watchNext(d)}`, devIds: [d.id] });
  if (topAwardees[0]) acts.push({ text: `Competitive scan: review ${topAwardees[0][0]}'s recent win(s) for teaming, subcontracting and recompete exposure.`, devIds: [] });
  sections.push({ id: 'actions', title: 'Recommended Actions', bullets: acts.slice(0, 7) });

  sections.push({ id: 'opps', title: 'Opportunities and Vehicles to Watch', table: { headers: ['Opportunity', 'Agency', 'Stage', 'Identifier', 'Advisory signal'], rows: opps.slice(0, 9).map((d) => [d.headline, agencyLabel(d), (d.stage ?? d.event_type).replace('_', ' '), d.identifiers[0] ?? '—', watchNext(d)]), devIds: opps.slice(0, 9).map((d) => d.id) } });

  const bigAwards = awards.filter((d) => Number(d.headline_value) >= 5e7 || (d.awardee_text && /Peraton|Leidos|Accenture|Booz|SAIC|GDIT|CACI|ManTech|Deloitte|Palantir|Maximus|ICF|Carahsoft/i.test(d.awardee_text))).slice(0, 9);
  sections.push({ id: 'awards', title: 'Major Awards and Competitive Developments', table: { headers: ['Awardee', 'Agency', 'Award', 'Headline value', 'Verification'], rows: bigAwards.map((d) => [d.awardee_text ?? '—', agencyLabel(d), d.title_text ?? d.headline, d.headline_value ? money(Number(d.headline_value)) : '—', d.verification.replace('_', ' ')]), devIds: bigAwards.map((d) => d.id) }, bullets: leadership.filter((d) => d.event_type === 'leadership_contractor').slice(0, 4).map((d) => ({ text: `Leadership move: ${d.headline}`, devIds: [d.id] })) });

  sections.push({ id: 'protests', title: 'Protests and Acquisition Changes', bullets: [...protests.slice(0, 8).map((d) => ({ text: `${agencyLabel(d)} — ${d.headline.replace(/^.*Protest\s+/i, 'Protest ')} (${d.protest_status ?? 'status n/a'}).`, devIds: [d.id] })), ...policy.slice(0, 5).map((d) => ({ text: `Policy: ${d.headline}`, devIds: [d.id] }))] });

  const cdates = await upcomingContractDates(end, 90);
  const edates = dateRows(pool.concat((await searchDevelopments({ types: ['event'], since: endDate, limit: 100 })).rows), end);
  const watch = [...edates.map((x) => x.row), ...cdates].sort((a, b) => (a[0] < b[0] ? -1 : 1)).slice(0, 14);
  const fcast = opps.filter((d) => d.event_type === 'forecast').slice(0, 4).map((d) => [String(d.occurred_at ?? '').slice(0, 10), d.headline, agencyLabel(d), 'Forecast']);
  sections.push({ id: 'watch', title: '30–90 Day Watchlist', table: { headers: ['Date', 'Item', 'Agency', 'Type'], rows: [...watch, ...fcast].slice(0, 16), devIds: [] } });

  const src = await q(`select distinct ds.source_id from development_source ds join development d on d.id=ds.development_id where coalesce(d.occurred_at, d.first_seen_at::date) between $1::date and $2::date`, [startIso, endDate]);
  sections.push({ id: 'sources', title: 'Sources and Analytical Caveats', bullets: [
    { text: `Sources: ${src.rows.map((r) => SOURCE_NAMES[r.source_id] ?? r.source_id).join('; ') || 'none'}.` },
    { text: `${pool.length} developments reviewed; ${multi.length} corroborated by multiple sources; ${pool.filter((d) => d.verification === 'government_confirmed').length} confirmed against government records.` },
    { text: 'Statements labelled implications or advisory signals are analytical interpretations derived from the cited facts. Opportunity dates and acquisition status should be rechecked in SAM.gov before action.' },
  ] });
  return {
    meta: { kind: 'weekly', title: `Weekly Federal Intelligence Report — week ending ${endDate}`, periodStart: startIso, periodEnd: endDate, generatedAt: new Date().toISOString(), profile: prof, company: prof === 'company' ? COMPANY.name : undefined },
    sections, caveats: ['Headline values from newsletters are publisher-reported; ceilings and obligations are not distinguished unless verified.'], sourcesNote: '',
    stats: { developments: pool.length, awards: awards.length, protests: protests.length, opportunities: opps.length, corroborated: multi.length },
  };
}

void getAgency;
