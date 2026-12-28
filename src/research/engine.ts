// Ask Intelligence research engine: plan → retrieve (official data first) → reconcile → verify → answer with citations.
// Deterministic by default. Government records (USAspending) are the source of truth for awardee, award numbers and
// dollars; newsletters are discovery sources and are labelled publisher-reported.
import { answerPipeline, pipelineHasData } from './pipeline-answers.ts';
import { q } from '../db/pool.ts';
import { logger } from '../util/log.ts';
import { getAward, getTransactions, persistAward, USASPENDING_AWARD_URL, type AwardDetail, type Txn } from '../connectors/usaspending.ts';
import { g2xStatus, g2xSearchRecords } from '../connectors/g2x.ts';
import { searchDevelopments, type DevRow } from '../intel/query.ts';
import { getAgency, AGENCIES } from '../intel/agencies.ts';
import { companyFit } from '../intel/profile.ts';
import { parseQuestion, snapshot, type Parsed } from './nlp.ts';
import { normName } from '../ingest/extract.ts';
import { nameCandidates, lowercaseCandidates, NOISE, verifyCompany, llmPlan, applyPlan } from './planner.ts';
import { spendByAgency, ordersUnderIdv, awardIdByPiid, naicsOf, PIID_RE } from './market.ts';
import { VEHICLE_RE, findVehicleHolders, statusOf, toHolding, findHolders, findExpiring, findNamedAwards, findAwardsG2X, findCompanyAwards, g2xUeis, officeNeedles, TRACKED_DEFAULT, type Holding } from './holders.ts';
import { sameAwardee } from '../intel/dedupe.ts';
import { fmtUsd, fmtUsdShort, MONEY_LABEL, type Answer, type Citation, type Fact, type Focus, type ToolTrace, type StoredQuery, type StoredRefs } from './types.ts';

// ───────── session helpers ─────────
export interface AskResult { sessionId: number; answer: Answer; markdown: string; messageId: number }

class Ctx {
  trace: ToolTrace[] = []; citations: Citation[] = []; caveats: string[] = []; sources: Answer['sources'] = [];
  cite(c: Omit<Citation, 'n'>): number {
    const ex = this.citations.find((x) => x.url && x.url === c.url && x.label === c.label);
    if (ex) return ex.n;
    const n = this.citations.length + 1; this.citations.push({ ...c, n }); return n;
  }
  async tool<T>(tool: string, args: unknown, fn: () => Promise<T>, count?: (r: T) => number): Promise<T | null> {
    const t0 = Date.now();
    const src = tool.startsWith('usaspending') ? 'usaspending' : tool.startsWith('sam') ? 'sam_gov' : null;
    try { const r = await fn(); this.trace.push({ tool, args, ok: true, ms: Date.now() - t0, count: count?.(r) }); if (src) q(`update source set last_attempt_at=now(), last_success_at=now(), last_error=null, consecutive_failures=0 where id=$1`, [src]).catch(() => {}); return r; }
    catch (e) { this.trace.push({ tool, args, ok: false, note: (e as Error).message.slice(0, 200), ms: Date.now() - t0 }); logger.warn('research tool failed', { tool, err: (e as Error).message }); if (src) q(`update source set last_attempt_at=now(), last_error=$2, consecutive_failures=consecutive_failures+1 where id=$1`, [src, (e as Error).message.slice(0, 300)]).catch(() => {}); return null; }
  }
}

const trimTo = (s: string, n = 90) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const ACRONYMS = new Set('LLC INC II III JV IBM GDIT SAIC CACI CDC DHS HHS NIH CMS VA DHA FDA USA US IT AI LP LLP DOD DOJ GSA FBI CBP ICE TSA ISC OIG HQ SBA NASA FAA IRS EPA BPA IDIQ'.split(' '));
const SMALL = new Set(['and', 'of', 'for', 'the', 'in', 'on', 'to', 'a', 'an', 'at', 'by', 'or']);
/** Title-case ALL-CAPS strings from government feeds; leave mixed-case strings untouched. */
const title = (s: string) => /[a-z]/.test(s) ? s : s.toLowerCase().replace(/[a-z0-9&.']+/g, (w, i) => ACRONYMS.has(w.toUpperCase().replace(/[.,]/g, '')) ? w.toUpperCase() : (i > 0 && SMALL.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)));

function awardFacts(c: Ctx, a: AwardDetail, txns: Txn[], fetchedAt: Date): Fact[] {
  const src = c.cite({ label: `USAspending award ${a.piid}`, url: a.url, source: 'USAspending.gov (official federal award data)', retrievedAt: fetchedAt.toISOString(), kind: 'government' });
  const asOf = txns[0]?.actionDate ?? a.lastModified ?? undefined;
  const f = (label: string, value: string, extra: Partial<Fact> = {}): Fact => ({ label, value, cite: [src], verification: 'government_confirmed', ...extra });
  const facts: Fact[] = [
    f('Awardee', `${title(a.recipient)}${a.uei ? ` (UEI ${a.uei})` : ''}`),
    f('Contract / award number', a.piid),
    f('Awarding agency', [a.agency, a.subAgency, a.office].filter(Boolean).map((s) => title(String(s))).join(' › ')),
    f('Cumulative obligation', fmtUsd(a.totalObligation), { money: 'obligation', asOf: asOf ? `latest transaction ${asOf}` : undefined }),
    f('Base + exercised options', fmtUsd(a.baseExercised), { money: 'base_exercised' }),
    f('Total potential value (base + all options)', fmtUsd(a.baseAndAllOptions), { money: 'total_potential' }),
    f('Period of performance', `${a.popStart ?? '?'} to ${a.popEnd ?? '?'}${a.potentialEnd && a.potentialEnd !== a.popEnd ? ` (potential end ${a.potentialEnd})` : ''}`),
  ];
  if (a.dateSigned) facts.push(f('Date signed', a.dateSigned));
  return facts;
}

function moneyCaveats(a: AwardDetail): string[] {
  const out: string[] = [];
  if (a.totalObligation != null && a.baseAndAllOptions != null) {
    if (Math.abs(a.totalObligation - a.baseAndAllOptions) < 1) out.push(`Obligation and total potential value are currently identical (${fmtUsd(a.totalObligation)}) because the record shows a single fully-funded action; they are different measures and will diverge if options are added or funding changes.`);
    else if (a.totalObligation < a.baseAndAllOptions) out.push(`Obligated funding (${fmtUsd(a.totalObligation)}) is ${((a.totalObligation / a.baseAndAllOptions) * 100).toFixed(1)}% of the total potential value (${fmtUsd(a.baseAndAllOptions)}); the remainder is ceiling that has not been obligated.`);
  }
  if (a.psc && a.pscDesc && a.psc.startsWith('Y') && /mass notification|software|system|IT\b/i.test(a.description)) out.push(`Product/service code ${a.psc} (${title(a.pscDesc)}) and NAICS ${a.naics} (${title(a.naicsDesc ?? '')}) classify this award as construction/building equipment, which does not obviously match its title; treat classification codes with caution.`);
  return out;
}

// ───────── tools ─────────
async function newsMentions(c: Ctx, text: string, agencyKeys: string[] = []): Promise<DevRow[]> {
  const r = await c.tool('hub.search_developments', { text }, () => searchDevelopments({ text, agencyKeys: agencyKeys.length ? agencyKeys : undefined, limit: 5, orderBy: 'relevance' }), (x) => x.rows.length);
  return r?.rows ?? [];
}

function mentionsBlock(c: Ctx, rows: DevRow[]): string[] {
  const out: string[] = [];
  for (const r of rows.slice(0, 3)) {
    const src = r.sources[0];
    const n = c.cite({ label: `${src?.source_id ?? 'newsletter'}: “${trimTo(r.headline, 80)}”`, url: src?.url ?? undefined, source: 'Newsletter (publisher-reported, private licensed)', kind: 'publisher' });
    out.push(`Publisher-reported: “${trimTo(r.headline, 110)}” (${r.sources.map((s) => s.source_id).join(', ')}, ${r.occurred_at?.toString().slice(0, 10) ?? 'undated'}) [${n}]`);
  }
  return out;
}

async function g2xNote(c: Ctx): Promise<{ signedIn: boolean }> {
  const st = await c.tool('g2x.status', {}, () => g2xStatus());
  const signedIn = !!st?.signedIn;
  c.sources.push({ name: 'G2X (CLI/MCP)', status: signedIn ? 'used' : 'unavailable', note: signedIn ? 'signed in' : st?.detail ?? 'unavailable', refreshedAt: st?.checkedAt });
  if (!signedIn) c.caveats.push('G2X live research was not available (not signed in), so G2X-only intelligence such as forecasts, vehicle usage and recompete analytics is not reflected.');
  return { signedIn };
}

// ───────── intent handlers ─────────
const G2X_DOWN = 'G2X is not signed in or not reachable, and Ask discovers contracts only through G2X (USAspending is used solely to validate the awards G2X finds). Sign in with `npx govcon login`, then ask again.';

async function handleAwardLookup(c: Ctx, p: Parsed): Promise<Answer> {
  const topic = p.topic ?? p.keywords.join(' ');
  if (!topic) return emptyAnswer(c, p, 'I could not identify which procurement you mean. Name the program or give a contract number.');
  const piid = PIID_RE.exec(p.raw.toUpperCase())?.[0];     // a contract number is answered straight from USAspending, with no G2X discovery step
  if (piid) {
    const gid = await c.tool('usaspending.award_by_piid', { piid }, () => awardIdByPiid(piid), (r) => (r ? 1 : 0));
    if (gid) {
      const a = await c.tool('usaspending.award', { gid }, () => getAward(gid)); const tx = a ? await c.tool('usaspending.transactions', { gid }, () => getTransactions(gid)) : null;
      if (a) {
        c.sources.push({ name: 'USAspending.gov', status: 'used' });
        const facts = awardFacts(c, a, tx?.txns ?? [], tx?.fetchedAt ?? a.fetchedAt); c.caveats.push(...moneyCaveats(a));
        return { ...baseAnswer(c, p), direct: `${title(a.recipient)} holds ${a.piid} (${title(a.agency)}${a.subAgency ? ' / ' + title(a.subAgency) : ''}) with cumulative obligation of ${fmtUsd(a.totalObligation, 0)}${a.popEnd ? `; period of performance ends ${a.popEnd}` : ''}.`, facts, confidence: 'high', verification: 'government_confirmed',
          focus: { type: 'contract', piid: a.piid, genId: a.generatedId, agency: a.agency, subAgency: a.subAgency, topic: a.description, keywords: [a.piid], label: `${a.piid} — ${trimTo(a.description, 70)}` }, followUps: ['Who was the incumbent before?', 'Was it competed?', 'When does the contract expire?'] };
      }
    }
  }
  const g2x = await g2xNote(c);
  if (!g2x.signedIn) return { ...baseAnswer(c, p), direct: G2X_DOWN, facts: [], confidence: 'low', verification: 'unverified' };
  // G2X discovers the award; USAspending validates the contract number, awardee and obligation
  const a = await handleNamedHolder(c, { ...p, topic }, 'won', true); if (a) return a;
  const mentions = await newsMentions(c, topic, p.agencies.map((x) => x.key));
  return { ...baseAnswer(c, p), direct: `G2X has no award whose description matches “${topic}”${p.agencies[0] ? ` at ${p.agencies[0].key}` : ''}. It may be unawarded, titled differently, or placed as an order under a generic description.`, facts: [], confidence: 'low', verification: 'unverified', details: mentionsBlock(c, mentions), followUps: ['Search with different keywords', 'Show upcoming opportunities'] };
}
function detectConflicts(a: AwardDetail, mentions: DevRow[]): string[] {
  const out: string[] = [];
  for (const m of mentions) {
    if (m.event_type !== 'award' || !m.headline_value) continue;
    const v = Number(m.headline_value);
    if (a.totalObligation && Math.abs(v - a.totalObligation) / v > 0.02 && Math.abs(v - (a.baseAndAllOptions ?? 0)) / v > 0.02) out.push(`A newsletter headline reports ${fmtUsdShort(v)} for a related item, which does not match the USAspending obligation (${fmtUsdShort(a.totalObligation)}) or potential value; headline figures do not state their type and were not used.`);
  }
  return out;
}

async function loadFocusAward(c: Ctx, f: Focus): Promise<{ a: AwardDetail; txns: Txn[]; fetchedAt: Date } | null> {
  if (!f.genId) return null;
  const a = await c.tool('usaspending.get_award', { id: f.genId }, () => getAward(f.genId!));
  if (!a) return null;
  const tx = await c.tool('usaspending.get_transactions', { id: f.genId }, () => getTransactions(f.genId!), (r) => r.txns.length);
  return { a, txns: tx?.txns ?? [], fetchedAt: tx?.fetchedAt ?? a.fetchedAt };
}

async function handleFollowUp(c: Ctx, p: Parsed, focus: Focus): Promise<Answer> {
  const loaded = await loadFocusAward(c, focus);
  c.sources.push({ name: 'USAspending.gov', status: loaded ? 'used' : 'unavailable', refreshedAt: loaded?.fetchedAt.toISOString() });
  if (!loaded) return emptyAnswer(c, p, `I could not re-open ${focus.label} in USAspending just now (${c.trace.at(-1)?.note ?? 'lookup failed'}).`);
  const { a, txns, fetchedAt } = loaded;
  const facts = awardFacts(c, a, txns, fetchedAt);
  const cite = facts[0].cite;
  const pick = (labels: RegExp) => facts.filter((f) => labels.test(f.label));
  const base: Answer = { ...baseAnswer(c, p), focus, confidence: 'high', verification: 'government_confirmed', followUps: ['Have there been subsequent modifications?', 'Show similar awards', 'Who was the incumbent?'], facts: [], direct: '' };
  const asOf = txns[0]?.actionDate ?? a.lastModified ?? 'date not reported';
  switch (p.facet) {
    case 'ceiling':
      c.caveats.push(...moneyCaveats(a));
      return { ...base, direct: `Total potential value (base plus all options) is ${fmtUsd(a.baseAndAllOptions)}. Base plus exercised options is ${fmtUsd(a.baseExercised)} and cumulative obligation is ${fmtUsd(a.totalObligation)} as of ${asOf}.`, facts: pick(/potential|exercised|Cumulative/) };
    case 'obligation':
    case 'value_difference':
      c.caveats.push(...moneyCaveats(a));
      return { ...base, direct: `Cumulative obligation is ${fmtUsd(a.totalObligation)} as of ${asOf}; total potential value is ${fmtUsd(a.baseAndAllOptions)}. Obligation is money actually committed; potential value is the maximum if all options are exercised.`, facts: pick(/Cumulative|potential|exercised/) };
    case 'awardee':
      return { ...base, direct: `${title(a.recipient)} (${a.piid}).`, facts: pick(/Awardee|number|agency/) };
    case 'expiry':
      return { ...base, direct: `The current period of performance ends ${a.popEnd ?? 'on a date not reported'}${a.potentialEnd && a.potentialEnd !== a.popEnd ? `; the potential end date including all options is ${a.potentialEnd}` : ''}.`, facts: pick(/Period|signed/), caveats: c.caveats };
    case 'competed': {
      const det: string[] = [];
      const cmp = [`Extent competed: ${a.extentCompeted ?? 'not reported'}`, `Set-aside: ${a.setAside ?? 'not reported'}`, `Offers received: ${a.offers ?? 'not reported'}`, `Solicitation procedures: ${a.procedures ?? 'not reported'}`, a.otherThanFullOpen ? `Exception cited: ${a.otherThanFullOpen}` : '', `Solicitation: ${a.solicitation ?? 'not reported'}`].filter(Boolean);
      det.push(...cmp);
      const notComp = /not (available|competed)|sole|only one/i.test(`${a.extentCompeted} ${a.procedures}`);
      return { ...base, direct: notComp ? `No — USAspending shows it was not competed: ${a.extentCompeted}${a.setAside ? `, ${a.setAside}` : ''}, with ${a.offers ?? 'an unreported number of'} offer(s).` : `Per USAspending the extent competed is “${a.extentCompeted ?? 'not reported'}” (offers: ${a.offers ?? 'not reported'}).`, facts: [], details: det };
    }
    case 'vehicle': {
      const veh = a.parentAward?.piid ? `Orders under IDV ${a.parentAward.piid}` : `${title(a.typeDescription)} — not issued under a parent IDV per USAspending`;
      return { ...base, direct: `${veh}.`, facts: [], details: [`Award type: ${title(a.typeDescription)}`, a.parentAward?.piid ? `Parent IDV: ${a.parentAward.piid}` : 'No parent award is recorded in USAspending.'], };
    }
    case 'mods': {
      const rows = txns.map((t) => [t.actionDate ?? '', t.modNumber ?? '', t.actionType ?? 'Initial award', fmtUsd(t.obligation)]);
      const nonInitial = txns.filter((t) => t.modNumber && t.modNumber !== '0');
      return { ...base, direct: nonInitial.length ? `${nonInitial.length} modification(s) recorded after the initial award; latest ${nonInitial[0].actionDate} (${nonInitial[0].modNumber}, ${fmtUsd(nonInitial[0].obligation)}).` : 'No modifications are recorded in USAspending beyond the initial award.', facts: [], table: { headers: ['Action date', 'Mod', 'Type', 'Obligation change'], rows }, caveats: c.caveats };
    }
    case 'incumbent':
      return handleIncumbent(c, p, base, a);
    case 'similar':
      return handleSimilar(c, p, base, a);
    default:
      return { ...base, direct: `${title(a.recipient)} holds ${a.piid} with cumulative obligation of ${fmtUsd(a.totalObligation)} as of ${asOf}.`, facts: facts };
  }
  void cite;
}

async function handleIncumbent(c: Ctx, p: Parsed, base: Answer, a: AwardDetail): Promise<Answer> {
  // Predecessors come from G2X (earlier awards naming the same program); the top candidate is then validated against USAspending.
  const topic = (base.focus?.topic ?? a.description).replace(/^EO \d+\s*-\s*/i, '');
  const variants = [...new Set([topic, topic.replace(/system/i, '').trim()])].filter((v) => v.length > 5);
  const g2x = await g2xNote(c);
  const def = AGENCIES.find((x) => a.subAgency && x.name.toLowerCase() === String(a.subAgency).toLowerCase().replace(/ and /g, ' & ').replace(/ & /g, ' & ')) ?? AGENCIES.find((x) => a.subAgency && String(a.subAgency).toLowerCase().includes(x.name.toLowerCase().replace(/^u\.s\. /, '')));
  if (!g2x.signedIn) return { ...base, confidence: 'low', verification: 'unverified', direct: G2X_DOWN, facts: [] };
  const found = new Map<string, Holding & { active?: boolean }>();
  for (const v of variants) { const r = await c.tool('research.find_named_awards(predecessor)', { topic: v, agency: def?.key }, () => findNamedAwards({ topic: v, acronyms: [], agency: def }), (x) => x.matches.length); for (const m of r?.matches ?? []) if (m.piid !== a.piid) found.set(m.piid, m); }
  const prior = [...found.values()].filter((h) => !h.start || !a.popStart || h.start < a.popStart).sort((x, y) => (y.end ?? '').localeCompare(x.end ?? ''));
  const ref = c.cite({ label: `G2X predecessor search (${a.subAgency ?? a.agency})`, source: 'G2X (private licensed; award facts are public FPDS data)', kind: 'publisher', url: 'https://g2x.com/' });
  if (!prior.length) {
    c.caveats.push('G2X matches award descriptions, so a predecessor titled differently or awarded under another office would not appear. The solicitation or an RFI/sources-sought notice normally names the incumbent.');
    return { ...base, confidence: 'low', verification: 'unverified', direct: `G2X shows no earlier ${a.subAgency ?? a.agency} award with a matching title (searched: ${variants.map((v) => `“${v}”`).join(', ')}), so the incumbent is not established by the available records.`, facts: [{ label: 'Predecessor awards found', value: 'none', cite: [ref], verification: 'unverified' }], details: [`This award's solicitation identifier is ${a.solicitation ?? 'not reported'}${a.procedures ? `; procedures: ${a.procedures}` : ''}.`] };
  }
  const val = await validateWithUsa(c, prior[0]); c.caveats.push(val.note);
  const rows = prior.slice(0, 8);
  return { ...base, confidence: val.status === 'validated' ? 'medium' : 'low', verification: val.status === 'validated' ? 'government_confirmed' : 'publisher_reported', direct: `Likely predecessor: ${title(prior[0].holder)} (${prior[0].piid}, ${prior[0].start ?? '?'}–${prior[0].end ?? '?'}). Matching is by program title and agency, so confirm before relying on it.`, facts: [],
    table: { headers: ['Award', 'Recipient', 'Start', 'End', 'Obligation', 'Description'], refs: rows.map((h) => h.genId ?? null), rows: rows.map((h) => [h.piid, title(h.holder), h.start ?? '', h.end ?? '', fmtUsd(h.obligated, 0), trimTo(h.description, 60)]) } };
}

async function handleSimilar(c: Ctx, p: Parsed, base: Answer, a: AwardDetail): Promise<Answer> {
  const kw = (base.focus?.topic ?? a.description).replace(/^EO \d+\s*-\s*/i, '');
  const g2x = await g2xNote(c); if (!g2x.signedIn) return { ...base, confidence: 'low', verification: 'unverified', direct: G2X_DOWN, facts: [] };
  const r = await c.tool('g2x_search_records contracts', { keywords: kw }, () => g2xSearchRecords('contracts', kw, { limit: 25 }), (x) => x.rows.length);
  const hits = (r?.rows ?? []).map((row) => toHolding(row, [])).filter((h): h is Holding => !!h && h.piid !== a.piid).slice(0, 8);
  c.cite({ label: 'G2X contract-award search', source: 'G2X (private licensed; award facts are public FPDS data)', kind: 'publisher', url: 'https://g2x.com/' });
  return { ...base, confidence: hits.length ? 'medium' : 'low', verification: 'publisher_reported', direct: hits.length ? `Found ${hits.length} comparable awards by keyword “${trimTo(kw, 50)}”, led by ${title(hits[0].holder)} (${hits[0].piid}).` : 'No comparable awards found by keyword.', facts: [],
    table: { headers: ['Award', 'Recipient', 'Agency', 'Obligation', 'Start'], refs: hits.map((h) => h.genId ?? null), rows: hits.map((h) => [h.piid, title(h.holder), h.agency, fmtUsd(h.obligated, 0), h.start ?? '']) } };
}

export interface Validation { status: 'validated' | 'differs' | 'not_found'; note: string; detail?: AwardDetail; txns?: Txn[]; fetchedAt?: Date }
async function validateWithUsa(c: Ctx, h: Pick<Holding, 'genId' | 'piid' | 'holder' | 'obligated'>): Promise<Validation> {
  if (!h.genId) return { status: 'not_found', note: 'No award id to validate against USAspending.' };
  const detail = await c.tool('usaspending.validate_award', { id: h.genId }, () => getAward(h.genId!));
  if (!detail) return { status: 'not_found', note: `USAspending has no record for ${h.piid} yet (FPDS reporting can lag), so the figures below are G2X's, not independently confirmed.` };
  const tx = await c.tool('usaspending.get_transactions', { id: h.genId }, () => getTransactions(h.genId!), (r) => r.txns.length);
  const problems: string[] = [];
  if (detail.piid !== h.piid) problems.push(`contract number differs (${h.piid} vs ${detail.piid})`);
  if (!sameAwardee(h.holder, detail.recipient)) problems.push(`awardee differs (${title(h.holder)} vs ${title(detail.recipient)})`);
  if (h.obligated != null && detail.totalObligation != null && Math.abs(h.obligated - detail.totalObligation) / Math.max(1, detail.totalObligation) > 0.01) problems.push(`obligation differs (G2X ${fmtUsd(h.obligated)} vs USAspending ${fmtUsd(detail.totalObligation)})`);
  return problems.length ? { status: 'differs', note: `Validation against USAspending found differences: ${problems.join('; ')}. USAspending figures are shown as the official record.`, detail, txns: tx?.txns ?? [], fetchedAt: tx?.fetchedAt ?? detail.fetchedAt }
    : { status: 'validated', note: `Validated: the G2X record matches USAspending on contract number, awardee and cumulative obligation (${fmtUsd(detail.totalObligation)}).`, detail, txns: tx?.txns ?? [], fetchedAt: tx?.fetchedAt ?? detail.fetchedAt };
}

/** "Who holds the <named> contract?" — find the awards whose description names the program, show who holds each, and open the current one in full. */
async function handleNamedHolder(c: Ctx, p: Parsed, mode: 'holds' | 'won' = 'holds', fallbackOnEmpty = false): Promise<Answer | null> {
  const agency = [...p.agencies].sort((a, b) => (b.parent ? 1 : 0) - (a.parent ? 1 : 0))[0];
  const g2x = await g2xNote(c);
  const topic = p.topic!;
  const res = await c.tool('research.find_named_awards', { topic, agency: agency?.key, acronyms: p.officeTerms }, () => findNamedAwards({ topic, acronyms: p.officeTerms, agency }), (r) => r.matches.length);
  for (const t of res?.trace ?? []) c.trace.push({ tool: t.step, args: {}, ok: t.ok, ms: 0, count: t.n, note: t.note });
  c.sources.push({ name: 'G2X contract awards', status: g2x.signedIn && res?.matches.some((m) => m.source === 'G2X') ? 'used' : g2x.signedIn ? 'empty' : 'unavailable' });
  c.sources.push({ name: 'USAspending.gov', status: res?.matches.length ? 'used' : 'empty' });
  const matches = res?.matches ?? [];
  const mentions = await newsMentions(c, topic, agency ? [agency.key] : []);
  if (!matches.length && fallbackOnEmpty) return null;
  if (!matches.length) return { ...baseAnswer(c, p), direct: `I could not find an award whose description names “${topic}”${agency ? ` at ${agency.key}` : ''} in G2X or USAspending. The program may be awarded under a different title, or under an IDV order whose description is generic.`, facts: [], confidence: 'low', verification: 'unverified', details: mentionsBlock(c, mentions) };
  const cur = matches.find((m) => m.active) ?? matches[0];
  const val = await validateWithUsa(c, cur);
  const detail = val.detail ?? null; const tx = val.detail ? { txns: val.txns ?? [], fetchedAt: val.fetchedAt ?? val.detail.fetchedAt } : null;
  const facts = detail ? awardFacts(c, detail, tx?.txns ?? [], tx?.fetchedAt ?? detail.fetchedAt) : [];
  facts.push({ label: 'Validation (G2X → USAspending)', value: val.status === 'validated' ? 'Matches the official record' : val.status === 'differs' ? 'Differences found (see caveats)' : 'Not yet in USAspending', cite: facts[0]?.cite ?? [], verification: val.status === 'validated' ? 'government_confirmed' : 'publisher_reported' });
  c.caveats.push(val.note);
  if (detail) c.caveats.push(...moneyCaveats(detail));
  c.cite({ label: 'G2X contract-award search', source: 'G2X (private licensed; award facts are public FPDS data)', kind: 'publisher', url: 'https://g2x.com/' });
  const endsIn = cur.end ? Math.round((new Date(cur.end).getTime() - Date.now()) / 864e5) : null;
  if (cur.active && endsIn !== null && endsIn < 270) c.caveats.push(`The current period of performance ends in about ${endsIn} days (${cur.end}); a follow-on, extension or recompete is likely to be in process, but the award data cannot say which. Check SAM.gov for a successor solicitation.`);
  if (!cur.active) c.caveats.push('No matching award is still in its period of performance; the most recent one is shown. A successor may be awarded under a different title.');
  if (matches.filter((m) => m.exact).length > 1) c.caveats.push('More than one award names this program (see the table); the current/most recent one is treated as the holder.');
  const holder = detail?.recipient ?? cur.holder; const piid = detail?.piid ?? cur.piid;
  const focus: Focus | undefined = detail ? { type: 'contract', piid: detail.piid, genId: detail.generatedId, agency: detail.agency, subAgency: detail.subAgency, topic, keywords: [topic], label: `${detail.piid} — ${trimTo(detail.description, 70)}` } : undefined;
  return { ...baseAnswer(c, p), focus, direct: `${title(holder)} ${mode === 'won' ? (cur.active ? 'won it and still holds' : 'won it') : cur.active ? 'currently holds' : 'most recently held'} ${piid} — ${trimTo(cur.description, 80)} (${title(cur.agency)})${cur.end ? `; period of performance ${cur.active ? 'ends' : 'ended'} ${cur.end}` : ''}${(detail?.totalObligation ?? cur.obligated) != null ? `; cumulative obligation ${fmtUsd(detail?.totalObligation ?? cur.obligated)}${detail?.baseAndAllOptions != null && Math.abs((detail.totalObligation ?? 0) - detail.baseAndAllOptions) >= 1 ? `, total potential value ${fmtUsd(detail.baseAndAllOptions)}` : ''}` : ''}.`,
    facts, confidence: detail ? 'high' : 'medium', verification: detail ? 'government_confirmed' : 'publisher_reported',
    table: matches.length > 1 || !detail ? { headers: ['Holder', 'Award', 'Status', 'Ends', 'Cumulative obligation'], refs: matches.slice(0, 12).map((m) => m.genId ?? null), rows: matches.slice(0, 12).map((m) => [title(m.holder), `${m.piid} — ${trimTo(m.description, 50)}`, m.active ? 'active' : 'ended', m.end ?? '–', fmtUsd(m.obligated, 0)]) } : undefined,
    details: mentionsBlock(c, mentions), followUps: ['Who was the incumbent before?', 'Was it competed?', 'Have there been subsequent modifications?', 'When does the contract expire?'] };
}

/** "Who are the <agency> <program> vehicle contractors and how many task orders have they won?" — BPA/IDIQ holders with order counts from USAspending. */
async function handleVehicleHolders(c: Ctx, p: Parsed): Promise<Answer | null> {
  const agency = [...p.agencies].sort((a, b) => (b.parent ? 1 : 0) - (a.parent ? 1 : 0))[0];
  if (!agency || !p.topic) return null;
  const res = await c.tool('research.find_vehicle_holders', { topic: p.topic, agency: agency.key }, () => findVehicleHolders({ topic: p.topic!, agency }), (r) => r.holders.length);
  for (const t of res?.trace ?? []) c.trace.push({ tool: t.step, args: {}, ok: t.ok, ms: 0, count: t.n, note: t.note });
  const hs = res?.holders ?? [];
  c.sources.push({ name: 'USAspending.gov', status: hs.length ? 'used' : 'empty' });
  if (!hs.length) return null;
  const src = c.cite({ label: 'USAspending IDV and order records', source: 'USAspending.gov', kind: 'government', url: 'https://www.usaspending.gov/' });
  const orders = hs.reduce((a, h) => a + h.orders, 0); const obl = hs.reduce((a, h) => a + h.obligated, 0); const withOrders = hs.filter((h) => h.orders > 0).length;
  c.caveats.push(`Holders are the IDV/BPA awards at ${agency.key} whose description names the program; order counts are the orders USAspending links to each parent award [${src}]. A holder missing from award descriptions, or orders not yet reported, will not appear — treat counts as a floor.`);
  c.caveats.push('Order dollars are cumulative obligations on those orders, not the vehicle ceiling.');
  return { ...baseAnswer(c, p), direct: `${hs.length} companies hold ${agency.key} ${p.topic.replace(/\s*vehicles?$/i, '')} BPAs. Together they have ${orders} task order${orders === 1 ? '' : 's'} (${fmtUsd(obl, 0)} obligated); ${withOrders} of ${hs.length} have won at least one.`, facts: [],
    table: { headers: ['Holder', 'BPA', 'Scope', 'Awarded', 'Task orders', 'Obligated'], refs: hs.map((h) => h.genId), rows: hs.map((h) => [title(h.holder), h.piid, title(h.scope), h.awarded ?? '–', String(h.orders), fmtUsd(h.obligated, 0)]) },
    confidence: 'medium', verification: 'government_confirmed', followUps: ['Which holder has the most obligated?', 'Which task orders were awarded?', 'When does the vehicle expire?'] };
}


/** "Which agencies obligated the most under NAICS X in FY2025?" — USAspending obligations by awarding agency, or by sub-agency inside a named department. */
async function handleMarket(c: Ctx, p: Parsed): Promise<Answer> {
  const naics = naicsOf(p.raw); const today = new Date(); const curFy = today.getUTCMonth() >= 9 ? today.getUTCFullYear() + 1 : today.getUTCFullYear();
  const start = p.since ?? `${curFy - 2}-10-01`; const end = p.until ?? `${curFy - 1}-09-30`; const label = p.windowLabel ?? `FY${curFy - 1}`;
  const within = p.agencies[0];
  const res = await c.tool('usaspending.spend_by_category', { naics, start, end, within: within?.key }, () => spendByAgency({ naics, start, end, within, limit: 10 }), (r) => r.rows.length);
  c.sources.push({ name: 'USAspending.gov', status: res?.rows.length ? 'used' : 'empty' });
  if (!res?.rows.length) return emptyAnswer(c, p, `USAspending returned no obligations for ${naics ? 'NAICS ' + naics : 'that filter'} in ${label}. Loosen one filter at a time.`);
  const src = c.cite({ label: 'USAspending spending by awarding agency', source: 'USAspending.gov', kind: 'government', url: 'https://www.usaspending.gov/' });
  c.caveats.push(`Each row is ${res.level === 'agency' ? 'one awarding agency' : 'one awarding sub-agency of ' + within!.key}. Dollars are money obligated on contracts and orders in ${label}, not the value of those contracts [${src}].`);
  c.caveats.push('A NAICS code matches the code recorded on the award; work you would call the same service can sit under other codes, so repeat the question for each code you serve. Use this to size a market and choose where to research next, not as a figure to quote.');
  if (/\boffices?\b/i.test(p.raw)) c.caveats.push('USAspending ranks by agency and sub-agency only; contracting-office rankings need G2X (ask an agent connected to the G2X GovCon MCP for office codes).');
  const total = res.rows.reduce((a, r) => a + r.amount, 0);
  return { ...baseAnswer(c, p), direct: `${res.rows[0].name} obligated the most under ${naics ? 'NAICS ' + naics : 'that filter'} in ${label}: ${fmtUsd(res.rows[0].amount, 0)}. The top ${res.rows.length} ${res.level === 'agency' ? 'agencies' : 'sub-agencies'} account for ${fmtUsd(total, 0)}${res.hasMore ? ' (more rows exist beyond the top ' + res.rows.length + ')' : ''}.`, facts: [],
    table: { headers: ['#', res.level === 'agency' ? 'Awarding agency' : 'Awarding sub-agency', 'Obligated'], rows: res.rows.map((r, i) => [String(i + 1), r.name + (r.parent && res.level === 'subagency' ? ` (${r.parent})` : ''), fmtUsd(r.amount, 0)]) },
    confidence: 'medium', verification: 'government_confirmed', followUps: res.level === 'agency' ? [`Which DHS sub-agencies obligated the most under NAICS ${naics ?? '541512'}?`] : [] };
}

/** "Show the task orders under IDV <PIID>" — orders USAspending links to the vehicle, with dollars. */
async function handleVehicleOrders(c: Ctx, p: Parsed): Promise<Answer> {
  const piid = PIID_RE.exec(p.raw.toUpperCase())?.[0]; if (!piid) return emptyAnswer(c, p, 'Give the IDV contract number (for example 70B04C23A00000052).');
  const res = await c.tool('usaspending.idv_orders', { piid }, () => ordersUnderIdv(piid), (r) => r.orders.length);
  c.sources.push({ name: 'USAspending.gov', status: res?.idv ? 'used' : 'empty' });
  if (!res?.idv) return emptyAnswer(c, p, `USAspending has no IDV with contract number ${piid}. Check the number, or the award may be a definitive contract rather than a vehicle.`);
  const src = c.cite({ label: 'USAspending IDV and order records', source: 'USAspending.gov', kind: 'government', url: 'https://www.usaspending.gov/award/' + encodeURIComponent(res.idv.genId) });
  const obl = res.orders.reduce((a, o) => a + o.obligated, 0);
  c.caveats.push(`The counts are what USAspending links to this IDV [${src}]; other holders on the vehicle, and orders not yet reported, will not appear. Dollars are obligations on the orders, not the vehicle ceiling.`);
  c.caveats.push('Order end dates are the current end of each order; open the record and look for a later modification or option before treating an order as ended.');
  return { ...baseAnswer(c, p), direct: `${res.idv.piid} (${title(res.idv.holder)}, ${title(res.idv.agency)}) has ${res.orders.length} task order${res.orders.length === 1 ? '' : 's'} on record, ${fmtUsd(obl, 0)} obligated.`, facts: [],
    table: res.orders.length ? { headers: ['Order', 'Description', 'Starts', 'Ends', 'Obligated'], refs: res.orders.map((o) => o.genId ?? null), rows: res.orders.map((o) => [o.piid, trimTo(o.description ?? '', 70), o.awarded ?? '–', o.end ?? '–', fmtUsd(o.obligated, 0)]) } : undefined,
    confidence: 'medium', verification: 'government_confirmed', followUps: ['Which order is the largest?', 'When does the vehicle expire?'] };
}

async function handleHolders(c: Ctx, p: Parsed): Promise<Answer> {
  if (p.topic && VEHICLE_RE.test(p.raw)) { const v = await handleVehicleHolders(c, p); if (v) return v; }
  if (p.topic && !p.theme) return (await handleNamedHolder(c, p))!;
  const agency = [...p.agencies].sort((a, b) => (b.parent ? 1 : 0) - (a.parent ? 1 : 0))[0];       // most specific agency named (CBP over DHS)
  if (!agency) return emptyAnswer(c, p, 'Name an agency (for example CBP or DHS) so I know where to look.');
  const g2x = await g2xNote(c);
  const res = await c.tool('research.find_holders', { agency: agency.key, theme: p.theme, office: p.officeTerms }, () => findHolders({ agency, theme: p.theme, officeTerms: p.officeTerms, keywords: p.keywords.filter((k) => !/^(it|contracts?)$/i.test(k)), minObligated: p.minValue }), (r) => r.holdings.length);
  const needles = officeNeedles(p.officeTerms);
  c.sources.push({ name: 'G2X contract awards', status: g2x.signedIn && res?.holdings.some((h) => h.source === 'G2X') ? 'used' : g2x.signedIn ? 'empty' : 'unavailable' });
  for (const t of res?.trace ?? []) c.trace.push({ tool: t.step, args: {}, ok: t.ok, ms: 0, count: t.n, note: t.note });
  const all = res?.holdings ?? [];
  if (!all.length) return { ...baseAnswer(c, p), direct: `I could not retrieve active contract awards for ${agency.key}${p.officeTerms.length ? ' / ' + p.officeTerms.join(', ') : ''} from G2X or USAspending just now${g2x.signedIn ? '' : ' (G2X is not signed in)'}. This is a retrieval gap, not proof that there are none.`, facts: [], confidence: 'low', verification: 'unverified' };
  const tagged = needles.length ? all.filter((h) => h.officeMatch) : [];
  const pickRows = all;                                   // the agency-wide list; office-tagged awards are called out separately
  const by = new Map<string, { n: number; sum: number; end: string; top: (typeof all)[number]; tag: number; label: string }>();
  for (const h of pickRows) { const k = normName(h.holder); const e = by.get(k) ?? { n: 0, sum: 0, end: '', top: h, tag: 0, label: title(h.holder) }; e.n++; if (h.officeMatch) e.tag++; e.sum += h.obligated ?? 0; if ((h.end ?? '') > e.end) e.end = h.end ?? ''; if ((h.obligated ?? 0) > (e.top.obligated ?? 0)) e.top = h; by.set(k, e); }
  const ranked = [...by.values()].sort((a, b) => b.sum - a.sum).map((v) => [v.label, v] as const);
  const src = c.cite({ label: 'G2X contract-award records (FPDS-derived)', source: 'G2X (private licensed; award facts are public FPDS data)', kind: 'publisher', url: 'https://g2x.com/' });
  c.cite({ label: 'USAspending award search', source: 'USAspending.gov', kind: 'government' });
  const trackedNames = TRACKED_DEFAULT.map((t) => ({ label: t, key: t.split(' ')[0].toUpperCase() }));
  const trackedRows = trackedNames.map((t) => { const hits = all.filter((h) => h.holder.toUpperCase().includes(t.key)); return [t.label, String(hits.length), hits.length ? fmtUsd(hits.reduce((s, h) => s + (h.obligated ?? 0), 0), 0) : '–', hits.length ? hits.map((h) => h.end ?? '').sort().pop()! : '–']; });
  c.caveats.push(`"Active" means the period of performance has not ended as of today. Dollar figures are each award's cumulative obligation as reported in the award record [${src}], summed per company; they are not annual spend and not ceilings.`);
  if (needles.length) c.caveats.push(`The award records have no office field, so ${p.officeTerms.join('/')} is matched only where an award's description names it (${tagged.length} active award(s) do; shown in the last column). All other ${agency.key} awards may or may not belong to that office.`);
  c.caveats.push('Coverage: IT-coded (NAICS 541511/12/13/19, 518210) awards of at least $500K ending in the future, text matches for the named terms, and the tracked competitors; smaller or non-IT-coded task orders may be missing. Contract-vehicle holders may also appear only through task orders.');
  const top = ranked[0];
  return { ...baseAnswer(c, p), direct: `${ranked.length} companies hold ${pickRows.length} active ${p.theme === 'it' ? 'IT ' : ''}award(s) at ${agency.key}${needles.length ? ` (${tagged.length} name ${p.officeTerms.join('/')}${tagged.length ? ': ' + [...new Set(tagged.map((h) => title(h.holder)))].slice(0, 4).join(', ') : ''})` : ''}; largest by obligation: ${top[0]} (${fmtUsd(top[1].sum, 0)} across ${top[1].n}), then ${ranked.slice(1, 4).map(([n, v]) => `${n} (${fmtUsdShort(v.sum)})`).join(', ') || 'none'}.`, facts: [], confidence: 'medium', verification: 'government_confirmed',
    table: { headers: ['Company', 'Active awards', 'Cumulative obligation', 'Latest end', 'Largest award', ...(needles.length ? [`Names ${p.officeTerms.join('/')}`] : [])], refs: ranked.slice(0, 25).map(([, v]) => v.top.genId ?? null), rows: ranked.slice(0, 25).map(([n, v]) => [n, String(v.n), fmtUsd(v.sum, 0), v.end || '–', `${v.top.piid}${v.top.description ? ` — ${trimTo(v.top.description, 55)}` : v.top.naics ? ` (NAICS ${v.top.naics})` : ''}`, ...(needles.length ? [String(v.tag)] : [])]) },
    details: [`Tracked competitors at ${agency.key} (active awards found): ${trackedRows.map((r) => `${r[0]} ${r[1]}${r[1] !== '0' ? ` (${r[2]}, to ${r[3]})` : ''}`).join('; ')}.`], followUps: [`Which ${agency.key} IT contracts expire in the next 18 months?`, 'Show the individual awards', `Who is the incumbent on the largest ${agency.key} award?`] };
}

/** Awards for an agency/topic/period: G2X finds them, USAspending validates the largest ones. Returns null when G2X has nothing (caller falls back). */
async function awardsFromG2X(c: Ctx, p: Parsed, wantRecipients: boolean): Promise<Answer | null> {
  const g2x = await g2xNote(c); if (!g2x.signedIn) return null;
  const agency = [...p.agencies].sort((a, b) => (b.parent ? 1 : 0) - (a.parent ? 1 : 0))[0];
  const res = await c.tool('research.find_awards_g2x', { agency: agency?.key, theme: p.theme, keywords: p.keywords, since: p.since, until: p.until }, () => findAwardsG2X({ agency, theme: p.theme, keywords: p.keywords.filter((k) => !/^(it|contracts?)$/i.test(k)), company: p.company, since: p.since, until: p.until, minValue: p.minValue }), (r) => r.holdings.length);
  for (const t of res?.trace ?? []) c.trace.push({ tool: t.step, args: {}, ok: t.ok, ms: 0, count: t.n, note: t.note });
  const rows = res?.holdings ?? []; if (!rows.length) return null;
  c.sources.push({ name: 'G2X contract awards', status: 'used' });
  // validate the five largest against USAspending (official record), in parallel
  const top = rows.slice(0, 5); const vals = await Promise.all(top.map((h) => validateWithUsa(c, h)));
  const ok = vals.filter((v) => v.status === 'validated').length, diff = vals.filter((v) => v.status === 'differs').length;
  c.cite({ label: 'G2X contract-award search (FPDS-derived)', source: 'G2X (private licensed; award facts are public FPDS data)', kind: 'publisher', url: 'https://g2x.com/' });
  c.cite({ label: 'USAspending award records (validation)', source: 'USAspending.gov', kind: 'government' });
  c.caveats.push(`Validation: the ${top.length} largest awards were checked against USAspending — ${ok} match on contract number, awardee and obligation${diff ? `, ${diff} differ (official figures shown in each award's detail)` : ''}${top.length - ok - diff ? `, ${top.length - ok - diff} not yet posted there` : ''}. The rest are G2X figures.`);
  c.caveats.push('Amounts are each award\'s cumulative obligation as reported (not ceilings). The search is text-based over award descriptions, so awards that do not use these words can be missing.');
  const win = p.windowLabel ? ` (${p.windowLabel})` : '';
  if (wantRecipients) {
    const by = new Map<string, { n: number; sum: number; top: Holding; label: string }>();
    for (const h of rows) { const k = normName(h.holder); const e = by.get(k) ?? { n: 0, sum: 0, top: h, label: title(h.holder) }; e.n++; e.sum += h.obligated ?? 0; if ((h.obligated ?? 0) > (e.top.obligated ?? 0)) e.top = h; by.set(k, e); }
    const ranked = [...by.values()].sort((a, b) => b.sum - a.sum).slice(0, 15);
    return { ...baseAnswer(c, p), direct: `${ranked[0].label} leads ${agency ? agency.key + ' ' : ''}${p.theme ? p.theme.toUpperCase() + ' ' : ''}awards${win} with ${fmtUsd(ranked[0].sum, 0)} across ${ranked[0].n}${ranked[1] ? `, followed by ${ranked.slice(1, 3).map((r) => `${r.label} (${fmtUsdShort(r.sum)})`).join(' and ')}` : ''}.`, facts: [], confidence: 'medium', verification: ok ? 'government_confirmed' : 'publisher_reported',
      table: { headers: ['Recipient', 'Awards', 'Cumulative obligation', 'Largest award'], refs: ranked.map((r) => r.top.genId ?? null), rows: ranked.map((r) => [r.label, String(r.n), fmtUsd(r.sum, 0), `${r.top.piid}${r.top.description ? ' — ' + trimTo(r.top.description, 55) : ''}`]) }, followUps: ['Show the individual awards', 'Which of these expire in the next 18 months?'] };
  }
  return { ...baseAnswer(c, p), direct: `${rows.length} matching awards${win}; the largest is ${rows[0].piid} to ${title(rows[0].holder)} at ${fmtUsd(rows[0].obligated, 0)}.`, facts: [], confidence: 'medium', verification: ok ? 'government_confirmed' : 'publisher_reported',
    table: { headers: ['Award', 'Recipient', 'Agency', 'Cumulative obligation', 'Awarded', 'Ends'], refs: rows.slice(0, 25).map((h) => h.genId ?? null), rows: rows.slice(0, 25).map((h) => [`${h.piid}${h.description ? ' — ' + trimTo(h.description, 45) : ''}`, title(h.holder), h.agency, fmtUsd(h.obligated, 0), h.awardDate ?? '', h.end ?? '']) } };
}

/** "Tell me more about the second one": open that row of the previous table as the focus contract, so every contract follow-up works from there. */
async function handleOpenRef(c: Ctx, p: Parsed, refs: StoredRefs | undefined): Promise<Answer> {
  if (!refs?.ids.length) return emptyAnswer(c, p, 'There is no list on screen to pick from. Ask a question that returns a list first.');
  let idx: number = typeof p.refIndex === 'number' ? p.refIndex : refs.amounts.reduce<number>((best, a, i) => ((a ?? -1) > (refs.amounts[best] ?? -1) ? i : best), 0);
  if (idx < 0 || idx >= refs.ids.length) return emptyAnswer(c, p, `The list has ${refs.ids.length} rows; there is no row ${idx + 1}.`);
  const id = refs.ids[idx]; if (!id) return emptyAnswer(c, p, `Row ${idx + 1} (${refs.labels[idx]}) is a summary row without a single award behind it. Pick an award row.`);
  const a = await c.tool('usaspending.get_award', { id }, () => getAward(id)); if (!a) return emptyAnswer(c, p, `I could not open ${refs.labels[idx]} in USAspending just now.`);
  const tx = await c.tool('usaspending.get_transactions', { id }, () => getTransactions(id), (r) => r.txns.length);
  c.sources.push({ name: 'USAspending.gov', status: 'used', refreshedAt: a.fetchedAt.toISOString() });
  const facts = awardFacts(c, a, tx?.txns ?? [], tx?.fetchedAt ?? a.fetchedAt); c.caveats.push(...moneyCaveats(a));
  const focus: Focus = { type: 'contract', piid: a.piid, genId: a.generatedId, agency: a.agency, subAgency: a.subAgency, topic: a.description, keywords: [a.description], label: `${a.piid} — ${trimTo(a.description, 70)}` };
  return { ...baseAnswer(c, p), focus, direct: `Row ${idx + 1}: ${title(a.recipient)} holds ${a.piid} — ${trimTo(a.description, 80)} (${title(a.subAgency ?? a.agency)}); period of performance ${a.popStart ?? '?'} to ${a.popEnd ?? '?'}; cumulative obligation ${fmtUsd(a.totalObligation)}.`, facts, confidence: 'high', verification: 'government_confirmed',
    followUps: ['Was it competed?', 'Who was the incumbent?', 'Have there been subsequent modifications?', 'Show similar awards'] };
}

async function handleCompanyAwards(c: Ctx, p: Parsed): Promise<Answer> {
  const g2x = await g2xNote(c);
  const company = p.company!; const agencies = p.agencies.filter((a) => !p.agencies.some((o) => o !== a && o.parent === a.key) || true);
  if (!g2x.signedIn) return { ...baseAnswer(c, p), direct: G2X_DOWN, facts: [], confidence: 'low', verification: 'unverified' };
  const res = await c.tool('research.find_company_awards', { company, agencies: agencies.map((a) => a.key) }, () => findCompanyAwards({ company, agencies }), (r) => r.byAgency.reduce((n, x) => n + x.total, 0));
  for (const t of res?.trace ?? []) c.trace.push({ tool: t.step, args: {}, ok: t.ok, ms: 0, count: t.n, note: t.note });
  c.sources.push({ name: 'G2X contract awards', status: res?.ueis.length ? 'used' : 'empty' });
  if (!res?.ueis.length) return { ...baseAnswer(c, p), direct: `G2X has no company record matching “${company}”, so I could not list its awards. Check the spelling or give a UEI.`, facts: [], confidence: 'low', verification: 'unverified' };
  const today = new Date().toISOString().slice(0, 10); const activeOnly = p.includeEnded ? false : p.activeOnly !== false;
  const sections: string[] = []; const rows: string[][] = []; const refs: (string | null)[] = []; const flat: Holding[] = [];
  for (const g of res.byAgency) {
    const label = g.agency?.key ?? 'all agencies'; const st = (h: Holding) => statusOf(h, today);
    const act = g.holdings.filter((h) => st(h) === 'active'); const maybe = g.holdings.filter((h) => st(h) === 'unknown'); const ended = g.holdings.length - act.length - maybe.length;
    const shown = (activeOnly ? [...act, ...maybe] : [...act, ...maybe, ...g.holdings.filter((h) => st(h) === 'ended').sort((a, b) => (b.end ?? '').localeCompare(a.end ?? ''))]);
    sections.push(`${label}: ${act.length} active${maybe.length ? `, ${maybe.length} with no end date reported (recent, status unconfirmed)` : ''}, ${ended} ended, ${fmtUsdShort(act.reduce((s2, h) => s2 + (h.obligated ?? 0), 0))} cumulative obligation on active awards`);
    for (const h of shown.slice(0, 40)) { rows.push([label, `${h.piid}${h.description ? ' — ' + trimTo(h.description, 50) : ''}`, title(h.agency), fmtUsd(h.obligated, 0), h.end ?? 'not reported', st(h) === 'active' ? 'active' : st(h) === 'unknown' ? 'status unconfirmed' : 'ended']); refs.push(h.genId ?? null); flat.push(h); }
  }
  const val = await Promise.all(flat.filter((h) => h.genId).sort((a, b) => (b.obligated ?? 0) - (a.obligated ?? 0)).slice(0, 5).map((h) => validateWithUsa(c, h)));
  const ok = val.filter((v) => v.status === 'validated').length, diff = val.filter((v) => v.status === 'differs').length;
  c.cite({ label: 'G2X contract-award records (FPDS-derived), by company UEI', source: 'G2X (private licensed; award facts are public FPDS data)', kind: 'publisher', url: 'https://g2x.com/' });
  c.cite({ label: 'USAspending award records (validation)', source: 'USAspending.gov', kind: 'government' });
  if (val.length) c.caveats.push(`Validation: the ${val.length} largest listed awards were checked against USAspending — ${ok} match${diff ? `, ${diff} differ` : ''}${val.length - ok - diff ? `, ${val.length - ok - diff} not yet posted there` : ''}.`);
  c.caveats.push(`Matched by company UEI${res.ueis.length > 1 ? 's' : ''} (${res.ueis.map((u) => `${u.name} ${u.uei}`).join('; ')}). “Active” = period of performance not yet ended; an award with no end date reported is “status unconfirmed” if signed in the last 3 years and treated as ended if older. Dollar figures are each award's cumulative obligation, not ceilings. Subcontracts and awards held under a different legal entity or UEI are not included.`);
  if (res.incomplete) c.caveats.push('INCOMPLETE: G2X did not answer every request (or the result exceeded the page limit), so this list may be missing awards and the totals are understated. Ask again in a minute for the full list.');
  if (flat.length && flat.every((h) => h.obligated == null)) c.caveats.push('G2X did not report dollar amounts for these awards.');
  const zero = res.byAgency.filter((g) => !g.holdings.some((h) => statusOf(h, today) === 'active'));
  return { ...baseAnswer(c, p), direct: sections.join('. ') + '.', facts: [], confidence: 'medium', verification: ok ? 'government_confirmed' : 'publisher_reported',
    table: rows.length ? { headers: ['Agency', 'Award', 'Awarding component', 'Cumulative obligation', 'Ends', 'Status'], rows, refs } : undefined,
    details: zero.length ? [`No active awards found for ${title(company)} in ${zero.map((g) => g.agency?.key ?? 'any agency').join(', ')}${res.byAgency.some((g) => g.holdings.length) ? ' (ended awards exist; ask to include them)' : ''}.`] : [], followUps: ['Tell me more about the first one', 'Include ended awards too', `Which of ${title(company)}'s awards expire in the next 18 months?`, `Do they have active work at the State Department?`, 'Show all agencies for this company'] };
}


async function handleAwardsList(c: Ctx, p: Parsed, wantRecipients: boolean): Promise<Answer> {
  const g2x = await g2xNote(c);
  if (!g2x.signedIn) return { ...baseAnswer(c, p), direct: G2X_DOWN, facts: [], confidence: 'low', verification: 'unverified' };
  const fromG2x = await awardsFromG2X(c, p, wantRecipients); if (fromG2x) return fromG2x;
  const news = await newsMentions(c, p.keywords.join(' ') || p.raw, p.agencies.map((a) => a.key));
  return { ...baseAnswer(c, p), direct: `G2X returned no matching awards${p.windowLabel ? ` for the ${p.windowLabel}` : ''}. G2X search matches words in award descriptions, so try different wording.`, facts: [], confidence: 'low', verification: 'unverified', details: mentionsBlock(c, news) };
}
async function handleExpiring(c: Ctx, p: Parsed): Promise<Answer> {
  const since = p.since ?? new Date().toISOString().slice(0, 10);
  const until = p.until ?? new Date(Date.now() + 548 * 864e5).toISOString().slice(0, 10);
  const g2x = await g2xNote(c);
  const agency = [...p.agencies].sort((a, b) => (b.parent ? 1 : 0) - (a.parent ? 1 : 0))[0];
  if (g2x.signedIn && (agency || p.company)) {
    let ueis: string[] | undefined;
    if (p.company) { const u = await c.tool('g2x.company_ueis', { company: p.company }, () => g2xUeis(p.company!), (r) => r.length); ueis = u?.map((x) => x.uei); if (!ueis?.length) c.caveats.push(`G2X has no company record matching “${p.company}”, so the search was not limited to that company.`); }
    const res = await c.tool('g2x.expiring_awards', { agency: agency?.key, company: p.company, since, until, min: p.minValue }, () => findExpiring({ agency, ueis: ueis?.length ? ueis : undefined, from: since, to: until, minObligated: p.minValue }), (r) => r.holdings.length);
    for (const t of res?.trace ?? []) c.trace.push({ tool: t.step, args: {}, ok: t.ok, ms: 0, count: t.n, note: t.note });
    if (res?.holdings.length) {
      const rows = res.holdings; c.sources.push({ name: 'G2X contract awards', status: 'used' });
      c.cite({ label: 'G2X expiring-awards search (FPDS-derived award records)', source: 'G2X (private licensed; award facts are public FPDS data)', kind: 'publisher', url: 'https://g2x.com/' });
      const arch = await c.tool('hub.search_developments', { types: ['recompete', 'forecast'] }, () => searchDevelopments({ types: ['recompete', 'forecast', 'market_research'], agencyKeys: agency ? [agency.key] : undefined, limit: 6, orderBy: 'score' }), (x) => x.rows.length);
      c.caveats.push('These are awards whose current period of performance ends in the window; whether the agency will recompete, extend or exercise options is not in the award data. Dollar figures are each award\'s cumulative obligation (not ceiling).');
      if (p.minValue) c.caveats.push(`The ${fmtUsdShort(p.minValue)} threshold is applied to cumulative obligation as reported by G2X; an award with a larger ceiling but less obligation would be excluded.`);
      if (rows.length > 60) c.caveats.push(`Showing the first 60 of ${rows.length} by end date; ask again with a component (for example CBP), a company, or “IT” to narrow the list.`);
      if (res.truncated) c.caveats.push('At least one date slice hit the 25-row cap even at one-day resolution, so a few awards may be missing.');
      const total = rows.reduce((s, h) => s + (h.obligated ?? 0), 0);
      return { ...baseAnswer(c, p), direct: `${rows.length} ${agency ? agency.key + ' ' : ''}award(s)${p.minValue ? ' over ' + fmtUsdShort(p.minValue) : ''} end between ${since} and ${until} (${fmtUsdShort(total)} cumulative obligation); the soonest is ${rows[0].piid} (${title(rows[0].holder)}) on ${rows[0].end}.`, facts: [], confidence: 'medium', verification: 'publisher_reported',
        table: { headers: ['Ends', 'Incumbent', 'Award', 'Agency', 'Cumulative obligation', 'Total value', 'Vehicle'], refs: rows.slice(0, 60).map((h) => h.genId ?? null), rows: rows.slice(0, 60).map((h) => [h.end ?? '', title(h.holder), `${h.piid}${h.description ? ' — ' + trimTo(h.description, 50) : h.naics ? ` (NAICS ${h.naics})` : ''}`, h.agency, fmtUsd(h.obligated, 0), h.totalValue ? fmtUsd(h.totalValue, 0) : '–', h.parentPiid ?? '–']) },
        details: (arch?.rows ?? []).slice(0, 4).map((d) => { const s = d.sources[0]; const n = c.cite({ label: `${s?.source_id}: ${trimTo(d.headline, 60)}`, url: s?.url ?? undefined, source: 'Newsletter (publisher-reported)', kind: 'publisher' }); return `Related signal in the archive: ${trimTo(d.headline, 90)} [${n}]`; }),
        followUps: ['Who is the incumbent on the largest of these?', `Which of these are IT contracts?`, 'Add this agency to a watchlist'] };
    }
  }
  return { ...baseAnswer(c, p), direct: g2x.signedIn ? `G2X returned no awards ending between ${since} and ${until}${agency ? ' at ' + agency.key : ''}${p.company ? ' for ' + p.company : ''}.${agency || p.company ? ' Try a longer window or another agency.' : ' Name an agency or company so the search can be scoped.'}` : G2X_DOWN, facts: [], confidence: 'low', verification: 'unverified' };
}

async function handleOpportunities(c: Ctx, p: Parsed): Promise<Answer> {
  const types = /forecast/i.test(p.raw) ? ['forecast'] : /recompete/i.test(p.raw) ? ['recompete', 'forecast', 'opportunity'] : ['opportunity', 'forecast', 'market_research', 'recompete'];
  const r = await c.tool('hub.search_developments', { types, agencies: p.agencies.map((a) => a.key), text: p.keywords.join(' ') }, () => searchDevelopments({ text: p.keywords.join(' ') || undefined, agencyKeys: p.agencies.length ? p.agencies.flatMap((a) => [a.key]) : undefined, types, minValue: p.minValue, since: p.since && p.windowLabel?.startsWith('last') ? p.since : undefined, limit: 20, orderBy: 'score' }), (x) => x.rows.length);
  const g2x = await g2xNote(c);
  c.sources.push({ name: 'Hub newsletter archive', status: r?.rows.length ? 'used' : 'empty' });
  const rows = r?.rows ?? [];
  c.caveats.push('Opportunity status and dates come from newsletters and must be rechecked in SAM.gov before acting.');
  if (!(await sam(c))) c.caveats.push('SAM.gov is not configured (no API key stored), so official notice data is not included. Add the key in Settings → Data Sources → SAM.gov.');
  void g2x;
  if (!rows.length) return { ...baseAnswer(c, p), direct: 'No matching opportunities or forecasts in the archive yet.', facts: [], confidence: 'low', verification: 'unverified' };
  return { ...baseAnswer(c, p), direct: `${r!.total} matching items in the archive; top: “${trimTo(rows[0].headline, 100)}”.`, facts: [], confidence: 'medium', verification: 'publisher_reported',
    table: { headers: ['Item', 'Agency', 'Type/stage', 'Identifier', 'Score', 'Seen'], rows: rows.map((d) => [trimTo(d.headline, 80), d.agency_text ?? '', `${d.event_type}${d.stage ? ' / ' + d.stage : ''}`, d.identifiers[0] ?? '', d.score ?? '', String(d.occurred_at ?? '').slice(0, 10)]) },
    details: rows.slice(0, 5).map((d) => { const s = d.sources[0]; const n = c.cite({ label: `${s?.source_id}: ${trimTo(d.headline, 60)}`, url: s?.url ?? undefined, source: 'Newsletter (publisher-reported)', kind: 'publisher' }); return `${trimTo(d.headline, 90)} [${n}]`; }) };
}

async function sam(_c: Ctx): Promise<boolean> {
  const { getSecret } = await import('../secrets/keychain.ts');
  return !!(await getSecret('sam_gov_api_key'));
}

async function handleProtests(c: Ctx, p: Parsed): Promise<Answer> {
  const r = await c.tool('hub.search_developments', { types: ['protest'] }, () => searchDevelopments({ types: ['protest'], agencyKeys: p.agencies.length ? p.agencies.map((a) => a.key) : undefined, text: p.keywords.join(' ') || undefined, limit: 25, orderBy: 'date' }), (x) => x.rows.length);
  const pr = await c.tool('hub.protest_table', {}, () => q(`select docket, protester, agency, solicitation, status, outcome, filed_at, decided_at, url from protest ${p.agencies[0] ? `where agency ilike '%' || $1 || '%'` : ''} order by coalesce(decided_at, filed_at) desc nulls last limit 20`, p.agencies[0] ? [p.agencies[0].key] : []));
  const g2x = await g2xNote(c);
  c.sources.push({ name: 'GAO protest docket', status: pr?.rowCount ? 'used' : 'empty' });
  c.sources.push({ name: 'Hub newsletter archive', status: r?.rows.length ? 'used' : 'empty' });
  void g2x;
  const rows = r?.rows ?? [];
  c.caveats.push('Protest status in newsletters is publisher-reported; confirm docket status at GAO (gao.gov) or the Court of Federal Claims.');
  if (!rows.length && !pr?.rowCount) return { ...baseAnswer(c, p), direct: `No protests ${p.agencies[0] ? 'involving ' + p.agencies[0].key + ' ' : ''}found in the archive or the GAO docket table.`, facts: [], confidence: 'low', verification: 'unverified' };
  return { ...baseAnswer(c, p), direct: `${rows.length + (pr?.rowCount ?? 0)} protest record(s)${p.agencies[0] ? ' involving ' + p.agencies[0].key : ''}; most recent: “${trimTo(rows[0]?.headline ?? pr?.rows[0]?.docket ?? '', 100)}”.`, facts: [], confidence: 'medium', verification: rows.length ? 'publisher_reported' : 'government_confirmed',
    table: { headers: ['Protest', 'Agency', 'Status', 'Value/ID', 'Date'], rows: rows.map((d) => [trimTo(d.headline, 80), d.agency_text ?? '', d.protest_status ?? '', d.headline_value_text ?? d.identifiers[0] ?? '', String(d.occurred_at ?? '').slice(0, 10)]) },
    details: (pr?.rows ?? []).map((x: any) => `GAO ${x.docket}: ${x.protester ?? ''} v. ${x.agency ?? ''} — ${x.status ?? ''} ${x.outcome ?? ''}`) };
}

async function handleDevelopments(c: Ctx, p: Parsed): Promise<Answer> {
  const health = /health/i.test(p.raw);
  const r = await c.tool('hub.search_developments', { since: p.since }, () => searchDevelopments({ since: p.since ?? new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10), market: health ? 'Federal Health' : undefined, agencyKeys: p.agencies.length ? p.agencies.map((a) => a.key) : undefined, text: undefined, minScore: 30, limit: 12, orderBy: 'score' }), (x) => x.rows.length);
  c.sources.push({ name: 'Hub newsletter archive', status: r?.rows.length ? 'used' : 'empty' });
  const rows = r?.rows ?? [];
  if (!rows.length) return { ...baseAnswer(c, p), direct: 'No scored developments in that window yet.', facts: [], confidence: 'low', verification: 'unverified' };
  c.caveats.push('Developments are ranked by the hub relevance model (see score breakdown in the Intelligence Feed); items are publisher-reported unless verified.');
  return { ...baseAnswer(c, p), direct: `Top development (${p.windowLabel ?? 'recent'}): “${trimTo(rows[0].headline, 110)}”. ${rows.length} items scored above threshold.`, facts: [], confidence: 'medium', verification: 'publisher_reported',
    table: { headers: ['Development', 'Type', 'Agency', 'Score', 'Sources'], rows: rows.map((d) => [trimTo(d.headline, 90), d.event_type, d.agency_text ?? '', d.score ?? '', String(d.nsources)]) },
    details: rows.slice(0, 5).map((d) => { const s = d.sources[0]; const n = c.cite({ label: `${s?.source_id}: ${trimTo(d.headline, 60)}`, url: s?.url ?? undefined, source: 'Newsletter (publisher-reported)', kind: 'publisher' }); return `${trimTo(d.headline, 100)} [${n}]`; }) };
}

async function handleFit(c: Ctx, p: Parsed): Promise<Answer> {
  const r = await c.tool('hub.search_developments', {}, () => searchDevelopments({ types: ['opportunity', 'forecast', 'market_research', 'recompete'], limit: 80, orderBy: 'score' }), (x) => x.rows.length);
  const ranked = (r?.rows ?? []).map((d) => ({ d, fit: companyFit(`${d.headline} ${d.title_text ?? ''}`, d.agency_keys) })).filter((x) => x.fit.fit > 0.3).sort((a, b) => b.fit.fit - a.fit.fit).slice(0, 12);
  c.sources.push({ name: 'Hub newsletter archive', status: ranked.length ? 'used' : 'empty' });
  c.caveats.push('Fit is a keyword match against your company profile’s capability areas. It does not assert contract-vehicle eligibility, set-aside status or past-performance relevance; import verified company documents to improve this.');
  if (!ranked.length) return { ...baseAnswer(c, p), direct: 'No opportunities in the archive match your company capability profile yet.', facts: [], confidence: 'low', verification: 'unverified' };
  return { ...baseAnswer(c, p), direct: `${ranked.length} opportunities align with your company capability profile; best match: “${trimTo(ranked[0].d.headline, 100)}” (${ranked[0].fit.matched.join(', ')}).`, facts: [], confidence: 'medium', verification: 'analytical',
    table: { headers: ['Opportunity', 'Agency', 'Capabilities matched', 'Fit', 'Target agency'], rows: ranked.map(({ d, fit }) => [trimTo(d.headline, 80), d.agency_text ?? '', fit.matched.slice(0, 3).join(', '), fit.fit.toFixed(2), fit.targetAgency ? 'yes' : 'no']) } };
}

async function handleChanges(c: Ctx, p: Parsed): Promise<Answer> {
  const text = p.topic ?? p.keywords.join(' ') ?? p.raw;
  const r = await c.tool('hub.search_developments', { text }, () => searchDevelopments({ text: text || p.raw, limit: 8, orderBy: 'relevance' }), (x) => x.rows.length);
  const hasSam = await sam(c);
  c.sources.push({ name: 'SAM.gov notices', status: hasSam ? 'used' : 'unavailable', note: hasSam ? undefined : 'no API key stored' });
  c.sources.push({ name: 'Hub newsletter archive', status: r?.rows.length ? 'used' : 'empty' });
  const rows = r?.rows ?? [];
  c.caveats.push('Requirement-level change detection needs the amendment text from SAM.gov (or G2X document search). The archive only holds what newsletters reported.');
  if (!hasSam) c.caveats.push('SAM.gov API key is not configured, so amendment documents could not be compared.');
  if (!rows.length) return { ...baseAnswer(c, p), direct: 'I have no archived reporting on that item, and amendment text is unavailable without SAM.gov access.', facts: [], confidence: 'low', verification: 'unverified' };
  return { ...baseAnswer(c, p), direct: `The archive has ${rows.length} related item(s), but no side-by-side amendment comparison is available. Latest: “${trimTo(rows[0].headline, 110)}”.`, facts: [], confidence: 'low', verification: 'publisher_reported',
    details: rows.slice(0, 5).map((d) => { const s = d.sources[0]; const n = c.cite({ label: `${s?.source_id}: ${trimTo(d.headline, 60)}`, url: s?.url ?? undefined, source: 'Newsletter (publisher-reported)', kind: 'publisher' }); return `${String(d.occurred_at ?? '').slice(0, 10)} — ${trimTo(d.headline, 100)} [${n}]`; }) };
}

function understoodLine(p: Parsed): string { const bits = [p.company && `company: ${p.company}`, p.agencies.length && `agencies: ${p.agencies.map((a) => a.key).join('/')}`, p.topic && `program: ${p.topic}`, p.theme && `theme: ${p.theme}`].filter(Boolean); return bits.length ? `I picked up ${bits.join('; ')}, but not what you want to know about them. ` : ''; }

async function handleSearch(c: Ctx, p: Parsed): Promise<Answer> {
  const r = await c.tool('hub.search_developments', { text: p.raw }, () => searchDevelopments({ text: p.keywords.join(' ') || p.raw, agencyKeys: p.agencies.length ? p.agencies.map((a) => a.key) : undefined, limit: 10, orderBy: 'relevance' }), (x) => x.rows.length);
  c.sources.push({ name: 'Hub newsletter archive', status: r?.rows.length ? 'used' : 'empty' });
  const rows = r?.rows ?? [];
  if (!rows.length) return { ...baseAnswer(c, p), direct: `I could not tell what to look up. ${understoodLine(p)}Try phrasing it as: “What does <company> hold at <agency>?”, “Who holds the <program> contract?”, or “Upcoming <agency> recompetes over $25M”.`, facts: [], confidence: 'low', verification: 'unverified' };
  return { ...baseAnswer(c, p), direct: `${r!.total} archive match(es); top: “${trimTo(rows[0].headline, 110)}”.`, facts: [], confidence: 'medium', verification: 'publisher_reported',
    table: { headers: ['Development', 'Type', 'Agency', 'Score'], rows: rows.map((d) => [trimTo(d.headline, 90), d.event_type, d.agency_text ?? '', d.score ?? '']) } };
}

function baseAnswer(c: Ctx, p: Parsed): Answer {
  return { direct: '', facts: [], citations: c.citations, caveats: c.caveats, confidence: 'medium', verification: 'unverified', trace: c.trace, followUps: [], sources: c.sources, intent: p.intent };
}
function emptyAnswer(c: Ctx, p: Parsed, msg: string): Answer { return { ...baseAnswer(c, p), direct: msg, confidence: 'low' }; }

// ───────── rendering ─────────
export function renderAnswer(a: Answer): string {
  const L: string[] = [];
  L.push(`**${a.direct}**`, '');
  if (a.facts.length) {
    L.push('| Fact | Value | Basis |', '|---|---|---|');
    for (const f of a.facts) L.push(`| ${f.label} | ${f.value}${f.asOf ? ` *(as of ${f.asOf})*` : ''} | ${f.money ? MONEY_LABEL[f.money] + ' · ' : ''}${f.verification.replace('_', ' ')} ${f.cite.map((n) => `[${n}]`).join('')} |`);
    L.push('');
  }
  if (a.table) { L.push(`| ${a.table.headers.join(' | ')} |`, `|${a.table.headers.map(() => '---').join('|')}|`); for (const r of a.table.rows) L.push(`| ${r.map((x) => String(x).replace(/\|/g, '/')).join(' | ')} |`); L.push(''); }
  for (const d of a.details ?? []) L.push(`- ${d}`);
  if (a.details?.length) L.push('');
  if (a.caveats.length) { L.push('**Caveats**'); for (const cv of [...new Set(a.caveats)]) L.push(`- ${cv}`); L.push(''); }
  if (a.citations.length) { L.push('**Sources**'); for (const ci of a.citations) L.push(`${ci.n}. ${ci.label}${ci.url ? ` — ${ci.url}` : ''} (${ci.source}${ci.retrievedAt ? `, retrieved ${ci.retrievedAt.slice(0, 16).replace('T', ' ')}Z` : ''})`); L.push(''); }
  L.push(`*Confidence: ${a.confidence} · Verification: ${a.verification.replace('_', ' ')}*`);
  return L.join('\n');
}

/** When the rules left the question unclassified or missed a company, verify names against G2X and (optionally) ask a local model. */
async function refineUnderstanding(c: Ctx, p: Parsed, prev: StoredQuery | null): Promise<void> {
  if (['follow_up', 'open_ref'].includes(p.intent)) return;
  const inheritedCo = p.inherited.some((x) => x.startsWith('company '));   // a company carried over from the previous question must not hide a new one named now
  const unsure = p.intent === 'search' || (!p.company && ['awards_list', 'company_wins', 'search'].includes(p.intent)) || inheritedCo;
  if (!unsure) return;
  if (!p.company || inheritedCo) {
    const aliases = new Set(p.agencies.flatMap((a) => [a.key, ...a.aliases]).map((x) => x.toUpperCase()));
    let cand = await c.tool('planner.verify_company', {}, () => verifyCompany(nameCandidates(p.raw, aliases)));
    if (!cand) { const lc = lowercaseCandidates(p.raw, aliases); if (lc.length) cand = await c.tool('planner.verify_company_lowercase', {}, () => verifyCompany(lc, true)); }
    if (cand && !(inheritedCo && cand.toLowerCase() === p.company?.toLowerCase())) {
      p.company = cand; p.inherited = p.inherited.filter((x) => !x.startsWith('company ')); p.inherited.push(`company ${cand} (matched in the G2X directory)`);
      p.keywords = p.keywords.filter((k) => !k.toLowerCase().split(/\s+/).every((w) => cand!.toLowerCase().includes(w) || NOISE.has(w)));
      if (!/\b(incumbent|expire|expiring|recompete|protest|opportunit)\w*\b/i.test(p.raw) && (!p.topic || inheritedCo)) p.intent = 'company_awards';
    }
  }
  if (p.intent === 'search') {
    const plan = await c.tool('planner.llm', { model: 'local' }, () => llmPlan(p.raw, prev ? `${prev.intent} ${prev.company ?? ''} ${prev.agencyKeys.join('/')} ${prev.topic ?? ''}` : null));
    if (plan) { applyPlan(p, plan); p.inherited.push('interpretation by the local planner'); }
  }
}

// ───────── public entry ─────────
export async function ask(question: string, sessionId?: number): Promise<AskResult> {
  let sid = sessionId;
  let context: { focus?: Focus; query?: StoredQuery; refs?: StoredRefs } = {};
  if (sid) context = (await q('select context from research_session where id=$1', [sid])).rows[0]?.context ?? {};
  else sid = Number((await q(`insert into research_session(title) values ($1) returning id`, [question.slice(0, 80)])).rows[0].id);
  const p = parseQuestion(question, context.focus ?? null, new Date(), context.query ?? null, !!context.refs?.ids.length);
  const c = new Ctx();
  await refineUnderstanding(c, p, context.query ?? null);
  let answer: Answer;
  try {
    switch (p.intent) {
      case 'pipeline': answer = { ...(await answerPipeline(c, p.raw, p.agencies.map((a) => a.key), p.minValue)), intent: 'pipeline' }; break;
      case 'follow_up': answer = await handleFollowUp(c, p, context.focus!); break;
      case 'open_ref': answer = await handleOpenRef(c, p, context.refs); break;
      case 'award_lookup': answer = await handleAwardLookup(c, p); break;
      case 'awards_list': answer = await handleAwardsList(c, p, false); break;
      case 'company_wins': answer = await handleAwardsList(c, p, true); break;
      case 'holders': answer = await handleHolders(c, p); break;
      case 'market': answer = await handleMarket(c, p); break;
      case 'vehicle_orders': answer = await handleVehicleOrders(c, p); break;
      case 'company_awards': answer = await handleCompanyAwards(c, p); break;
      case 'expiring': case 'recompetes': answer = /\b(piid|incumbents?|completion)\b/i.test(p.raw) && p.intent === 'recompetes' && (await pipelineHasData()) ? { ...(await answerPipeline(c, p.raw + ' recompetes', p.agencies.map((a) => a.key), p.minValue)), intent: 'recompetes' } : await handleExpiring(c, p); break;
      case 'opportunities': answer = (await pipelineHasData()) && /\b(keywords?|match|involve|involving|next \d+ months|dod|dow|dhs)\b/i.test(p.raw) ? { ...(await answerPipeline(c, p.raw, p.agencies.map((a) => a.key), p.minValue)), intent: 'pipeline' } : await handleOpportunities(c, p); break;
      case 'protests': answer = await handleProtests(c, p); break;
      case 'developments': answer = await handleDevelopments(c, p); break;
      case 'fit': answer = await handleFit(c, p); break;
      case 'changes': answer = await handleChanges(c, p); break;
      default: answer = await handleSearch(c, p);
    }
  } catch (e) {
    logger.error('research failed', { err: (e as Error).message });
    answer = emptyAnswer(c, p, `The research run failed: ${(e as Error).message}`);
  }
  const failedG2x = c.trace.filter((t) => !t.ok && /^(g2x|research\.find|g2x_)/.test(t.tool) && !/agency_code/.test(t.tool)).length;
  if (failedG2x) c.caveats.push(`${failedG2x} G2X lookup(s) were temporarily unavailable after retries, so this result may be incomplete — ask again to fill the gaps.`);
  answer.citations = c.citations; answer.trace = c.trace; answer.sources = c.sources; answer.caveats = [...new Set(c.caveats.concat(answer.caveats))];
  if (p.inherited.length) answer.details = [p.followUp ? `Following up on your earlier question — carried over ${p.inherited.join(', ')}.` : `How I read your question: ${p.inherited.join('; ')}.`, ...(answer.details ?? [])];
  const markdown = renderAnswer(answer);
  await q(`insert into research_message(session_id, role, content) values ($1,'user',$2)`, [sid, question]);
  const m = await q(`insert into research_message(session_id, role, content, answer) values ($1,'assistant',$2,$3) returning id`, [sid, markdown, JSON.stringify(answer)]);
  const newFocus = answer.focus ?? context.focus;
  let refs = context.refs;
  if (answer.table?.refs?.some(Boolean)) {
    const oc = answer.table.headers.findIndex((h) => /obligation/i.test(h));
    refs = { ids: answer.table.refs, labels: answer.table.rows.map((r) => `${r[1] ?? r[0]}`.slice(0, 90)), amounts: answer.table.rows.map((r) => { const m = oc >= 0 ? /\$([\d,]+(?:\.\d+)?)/.exec(String(r[oc])) : null; return m ? Number(m[1].replace(/,/g, '')) : null; }) };
  }
  const query = ['follow_up', 'open_ref'].includes(p.intent) ? context.query : snapshot(p);
  await q(`update research_session set context=$2, updated_at=now() where id=$1`, [sid, JSON.stringify({ focus: newFocus, query, refs })]);
  return { sessionId: sid!, answer, markdown, messageId: Number(m.rows[0].id) };
}

void getAgency; void USASPENDING_AWARD_URL;
