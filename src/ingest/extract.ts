// Deterministic extraction: turns parsed newsletter items into structured candidate developments.
// Nothing is invented — fields that the text does not support stay null ("unknown").
import { createHash } from 'node:crypto';
import { findAgencies, topLevel, getAgency, type AgencyDef } from '../intel/agencies.ts';
import type { NewsletterParse, NItem, SectionId } from './newsletter.ts';
import { stripEmoji } from './newsletter.ts';

export type EventType =
  | 'award' | 'modification' | 'opportunity' | 'recompete' | 'forecast' | 'market_research' | 'protest' | 'policy'
  | 'leadership_agency' | 'leadership_contractor' | 'industry' | 'event' | 'teaming' | 'job' | 'promo' | 'other';

export interface Candidate {
  sourceId: string;
  editorialClass?: string;
  section: SectionId;
  headline: string;
  rawText: string;
  url?: string;
  publishedAt?: string;
  eventType: EventType;
  agencyKeys: string[];                // most specific first
  agencyText?: string;
  awardee?: string;
  protester?: string;
  value?: number;                      // USD, publisher-reported headline value
  valueText?: string;
  valueKind: 'none' | 'headline_unspecified';
  identifiers: string[];
  workType?: string;                   // contract | task | IDIQ | BPA | modification ...
  titleText?: string;                  // procurement/program title with agency & awardee stripped
  stage?: string;
  protestStatus?: string;
  personName?: string;
  itemHash: string;
}

// ───────── money / ids ─────────
const MONEY = /\$\s?([\d,]+(?:\.\d+)?)\s?([KMBT])\b(\+)?/i;
const MULT: Record<string, number> = { K: 1e3, M: 1e6, B: 1e9, T: 1e12 };
export function parseMoney(text: string): { value: number; text: string } | null {
  const m = MONEY.exec(text);
  if (!m) return null;
  return { value: Number(m[1].replace(/,/g, '')) * MULT[m[2].toUpperCase()], text: m[0] };
}
/** "318M" / "8B" (no dollar sign, as used in newsletter Outlook lines). */
export function parseBareMoney(token: string): number | null {
  const m = /^\$?([\d.,]+)([KMBT])$/i.exec(token.trim());
  return m ? Number(m[1].replace(/,/g, '')) * MULT[m[2].toUpperCase()] : null;
}

const ID_PATTERNS: RegExp[] = [
  /\b(?:36C|75N|70[A-Z]|W[0-9A-Z]{5}|FA\d{4}|HM\d{4}|M\d{5}|N\d{5}|F20\d{8,}|832\d{6}|9533\d{4}|68[A-Z]{3,5}\d{2}|80[A-Z]{3,5}\d{2})[A-Z0-9-]{4,}\b/g,
  /\b[A-Z0-9]{4,8}\d{2}[A-Z]{1,2}\d{3,}\b/g,                // federal PIID/solicitation shape: agency+office, FY, type letter, serial (HSHQDC26R00099)
  /\b[A-Z]{2,}[A-Z0-9]*-\d{2}-\d{2,}\b/g,                   // IT-26-148
  /\b(?:RFQ|RFP|RFI|REQ|IFB)[A-Z0-9-]{5,}\b/g,
  /\bB-\d{6}(?:\.\d+)?\b/g,                                 // GAO docket
];
export function findIds(text: string): string[] {
  const out = new Set<string>();
  for (const re of ID_PATTERNS) for (const m of text.matchAll(re)) out.add(m[0].replace(/[-.]+$/, ''));
  return [...out].filter((x) => !/^FY\d+/.test(x));
}

export const hashItem = (sourceId: string, edition: string | undefined, it: NItem) =>
  createHash('sha256').update([sourceId, edition ?? '', it.section, it.title.toLowerCase().replace(/\s+/g, ' ')].join('|')).digest('hex').slice(0, 32);

// ───────── contractor name normalization ─────────
const SUFFIX = /\b(incorporated|inc|llc|l\.l\.c|corp|corporation|company|co|ltd|lp|llp|plc|jv|joint venture|the)\b\.?/gi;
export function normName(s: string): string {
  return s.toLowerCase().replace(/&/g, ' and ').replace(SUFFIX, ' ').replace(/[^a-z0-9 +]/g, ' ').replace(/\s+/g, ' ').trim();
}

// ───────── award headlines ─────────
const VERBS = ['snaps up', 'scoops up', 'picks up', 'nabs', 'grabs', 'wins', 'earns', 'lands', 'secures', 'obtains', 'attains', 'scores', 'awarded', 'gets', 'receives', 'captures', 'bags', 'takes home'];
const VERB_RE = new RegExp(`^(.+?)\\s+(${VERBS.join('|')})\\s+(.+)$`, 'i');
const WORKTYPE = /\b(contract modification|contract|task order|task|IDIQ|BPA|BOA|GWAC|OTA|blanket purchase agreements?)s?\b[;\s]*(?:First task)?\s*$/i;

export function pickAgencies(text: string): AgencyDef[] {
  // Agencies found at the very start of `text` (within the first ~40 chars): "DHS USSS ...", "Treasury IRS ...", "VA PACT Act ..."
  const hits = findAgencies(text.slice(0, 60));
  if (!hits.length) return [];
  const first = hits[0];
  const second = hits[1];
  if (second && second.parent && (second.parent === first.key || getAgency(second.parent)?.parent === first.key)) return [second, first];
  if (second && first.parent === second.key) return [first, second];
  return [first];
}

function splitAward(text: string): { awardee?: string; rest: string } {
  const m = VERB_RE.exec(text);
  if (!m) return { rest: text };
  return { awardee: m[1].trim(), rest: m[3].trim() };
}

function titleFrom(rest: string, agencyAliases: string[]): string {
  let t = rest.replace(MONEY, '').replace(/^\s+/, '');
  for (const al of agencyAliases) t = t.replace(new RegExp(`^${al.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+`, 'i'), '');
  return t.replace(WORKTYPE, '').replace(/;\s*$/, '').replace(/\s+/g, ' ').trim();
}

function fromAward(it: NItem, base: Candidate): Candidate {
  const text = it.text;
  const { awardee, rest } = splitAward(text);
  const money = parseMoney(rest);
  const agencies = pickAgencies(rest.replace(MONEY, '').trim());
  const wt = WORKTYPE.exec(rest);
  const modification = /modification/i.test(text);
  return {
    ...base,
    eventType: modification ? 'modification' : 'award',
    awardee: awardee && !/^(\d+|several|seven|six|five|four|three|two) vendors?$/i.test(awardee) ? awardee : undefined,
    agencyKeys: agencies.map((a) => a.key),
    agencyText: agencies.map((a) => a.key).join(' '),
    value: money?.value, valueText: money?.text, valueKind: money ? 'headline_unspecified' : 'none',
    workType: wt ? wt[1].toLowerCase().replace(/s$/, '') : undefined,
    titleText: titleFrom(rest, agencies.flatMap((a) => [a.key])),
    identifiers: findIds(text),
  };
}

// ───────── opportunities ─────────
function fromOpp(it: NItem, base: Candidate): Candidate {
  const text = it.text;
  const m = /^(.*?)\s+-\s+(\S+)$/.exec(text);
  const body = m ? m[1] : text;
  const sol = m ? m[2] : undefined;
  const agencies = pickAgencies(body);
  const aliasLen = agencies.length ? (body.match(/^(US |U\.S\. )?[A-Za-z&/-]+(\s[A-Z][A-Za-z&-]*){0,2}/)?.[0] ?? '') : '';
  void aliasLen;
  const stage = /industry day/i.test(text) ? 'industry_day' : /forecast/i.test(text) ? 'forecast' : /sources sought|rfi\b|market research/i.test(text) ? 'market_research' : /presolicitation|pre-solicitation/i.test(text) ? 'presolicitation' : /\brfp\b|rfq/i.test(text) ? 'solicitation' : 'open';
  const ids = new Set<string>(findIds(text));
  if (sol && /[A-Za-z]/.test(sol) && /[0-9]/.test(sol)) ids.add(sol);
  else if (sol && /^[A-Z0-9-]{6,}$/.test(sol)) ids.add(sol);
  return { ...base, eventType: stage === 'market_research' ? 'market_research' : stage === 'forecast' ? 'forecast' : 'opportunity', stage,
    agencyKeys: agencies.map((a) => a.key), agencyText: agencies.map((a) => a.key).join(' '), identifiers: [...ids], valueKind: 'none',
    titleText: body.replace(/^((US|U\.S\.) )?(Army|Air Force|Navy|Space Force|Marine Corps)\s+/i, '').trim() };
}

// ───────── protests (Orange Slices "GAO and the Courts") ─────────
function fromProtest(it: NItem, base: Candidate): Candidate {
  const text = stripEmoji(it.text);
  const m = /^(.+?)\s+Protest\s+(Filed|Dismissed|Sustained|Denied|Withdrawn|Corrective Action)\b:?\s*(.*)$/i.exec(text);
  if (!m) return { ...base, eventType: 'other', valueKind: 'none', identifiers: findIds(text) };
  const agencies = findAgencies(m[1]);
  const body = m[3];
  const money = parseMoney(body);
  const [first, second] = body.split(/\s\|\s/);
  const ids = findIds(body);
  const idLike = !money && /^[A-Z0-9-]{5,}$/.test((first ?? '').trim());
  if (idLike) ids.push(first.trim());
  return { ...base, eventType: 'protest', protestStatus: m[2].toLowerCase(),
    agencyKeys: agencies.map((a) => a.key), agencyText: m[1].trim(),
    value: money?.value, valueText: money?.text, valueKind: money ? 'headline_unspecified' : 'none',
    protester: second?.trim(), identifiers: [...new Set(ids)],
    titleText: money ? body.replace(MONEY, '').trim() : (second ? undefined : body) };
}

// ───────── OS key awards ("FBI: Peraton wins $167M ...") ─────────
const OS_AWARD_VERB = /\b(beats out [\w ]+? to win|beats \d+ (?:to win|for)|wins|awarded|secures|leverages [\w\- ]+? to secure|added as prime awardee|adds|names|awards|to award)\b/i;
function fromOsAward(it: NItem, base: Candidate): Candidate {
  const text = it.text;
  const colon = /^([^:]{2,40}):\s+(.+)$/.exec(text);
  const agencyPart = colon ? colon[1] : text;
  const rest = colon ? colon[2] : text;
  const agencies = findAgencies(agencyPart.slice(0, 60));
  const m = OS_AWARD_VERB.exec(rest);
  let awardee: string | undefined;
  if (m && /^(awarded|wins|secures|beats|leverages|added|adds)/i.test(m[1])) awardee = rest.slice(0, m.index).trim();
  else if (/^(\w+ )?(awards|names)/i.test(m?.[1] ?? '') && m) { const after = rest.slice(m.index + m[0].length).trim(); void after; }
  if (!colon) { // "DHA awards X contract to GDIT" / "GSA names ... awardees" / "Navy awards ... task to Innovatus"
    const toM = /\bto\s+([A-Z][\w&.\- ]+)$/.exec(rest); if (toM && /award/i.test(rest)) awardee = toM[1];
  }
  const money = parseMoney(text);
  const modification = /modification|option|extension/i.test(text);
  return { ...base, eventType: modification ? 'modification' : 'award', agencyKeys: agencies.map((a) => a.key), agencyText: colon ? colon[1] : agencies[0]?.key,
    awardee, value: money?.value, valueText: money?.text, valueKind: money ? 'headline_unspecified' : 'none',
    workType: (/(contract|task|IDIQ|BPA|BOA)\b/i.exec(text)?.[1] ?? undefined)?.toLowerCase(),
    identifiers: findIds(text), titleText: (m ? rest.slice(m.index + m[0].length) : rest).replace(MONEY, '').replace(WORKTYPE, '').replace(/\s+/g, ' ').trim() || rest };
}

// ───────── OS solicitations ─────────
function fromOsSolicitation(it: NItem, base: Candidate): Candidate {
  const text = stripEmoji(it.text);
  const m = /^(.+?)\s+(Forecast Update|Pre-Solicitation|RFP|Sources Sought|RFI|RFQ|Opens Market Research|Opens .+? Industry Day|Industry Day)\b:?\s*(.*)$/i.exec(text);
  const agencies = findAgencies(m ? m[1] : text.slice(0, 40));
  const kind = m?.[2].toLowerCase() ?? '';
  const stage = /forecast/.test(kind) ? 'forecast' : /pre-sol/.test(kind) ? 'presolicitation' : /sources sought|rfi|market research/.test(kind + text.toLowerCase().slice(0, 80)) ? 'market_research' : /rfp|rfq/.test(kind) ? 'solicitation' : /industry day/i.test(text) ? 'industry_day' : 'open';
  const idm = /\s-\s*([A-Z0-9][A-Z0-9-]{4,})$/.exec(text);
  const ids = new Set(findIds(text)); if (idm && /\d/.test(idm[1])) ids.add(idm[1]);
  const money = parseMoney(text);
  return { ...base, eventType: stage === 'forecast' ? 'forecast' : stage === 'market_research' ? 'market_research' : 'opportunity', stage,
    agencyKeys: agencies.map((a) => a.key), agencyText: agencies.map((a) => a.key).join(' '), identifiers: [...ids],
    value: money?.value, valueText: money?.text, valueKind: money ? 'headline_unspecified' : 'none', titleText: m ? m[3] : text };
}

// ───────── people / org moves ─────────
function fromMove(it: NItem, base: Candidate): Candidate {
  const text = stripEmoji(it.text);
  const agencies = findAgencies(text.slice(0, 40));
  const agencyFirst = agencies.length && text.toLowerCase().indexOf(agencies[0].key.toLowerCase()) < 6;
  const isAgency = !!agencyFirst && !/\b(recruits|welcomes|joins|appoints|names)\b.*\b(VP|Vice President|Director|Account|Sales|Engineer)\b/i.test(text) || /^(DoW|DoD|Pentagon|Army|Navy|Air Force)\b/i.test(text) && /Officer|Retires|Director|Chief|Commander/i.test(text);
  return { ...base, eventType: isAgency ? 'leadership_agency' : 'leadership_contractor', agencyKeys: isAgency ? agencies.map((a) => a.key) : [], agencyText: isAgency ? agencies.map((a) => a.key).join(' ') : undefined, valueKind: 'none', identifiers: [], titleText: text };
}

// ───────── generic editorial classifier for topics / buzz / hot takes ─────────
function classifyEditorial(it: NItem, base: Candidate): Candidate {
  const text = stripEmoji(it.text);
  const head = stripEmoji(it.title);
  const agencies = findAgencies(head.slice(0, 120));
  const money = parseMoney(head);
  let eventType: EventType = 'industry';
  let stage: string | undefined;
  if (/protest/i.test(head)) eventType = 'protest';
  else if (/\b(Democrats?|Republicans?|Senators?|lawmakers|Congress(ional)?|House (committee|panel)|oversight|demand(s)? answers|inspector general|\bOIG\b|GAO (report|finds|found))\b/i.test(head)) eventType = 'policy';
  else if (/\b(FAR|Federal Acquisition Regulation|acquisition reform|OTAs?|CAS\b|GSA OneGov|executive order|EO\b|NDAA|acquisition leadership|acquisition (policy|structure)|FedRAMP|CMMC)\b/i.test(head)) eventType = 'policy';
  else if (/\b(industry day|summit|webinar|luncheon|dinner|conference|expo|workshop|training course|briefing)\b/i.test(head)) eventType = 'event';
  else if (/market research|sources sought|\bRFI\b/i.test(head)) { eventType = 'market_research'; stage = 'market_research'; }
  else if (/\b(forecast)\b/i.test(head)) { eventType = 'forecast'; stage = 'forecast'; }
  else if (/\b(wins?|awards?|awarded|lands|secures|nabs)\b.*\$\d/i.test(head)) eventType = 'award';
  else if (/\b(appoints?|names|welcomes|joins|taps|retires|selected)\b/i.test(head)) eventType = /Chief|Officer|Director|Executive/i.test(head) ? 'leadership_agency' : 'leadership_contractor';
  else if (/acquire|acquisition of|to acquire|merger|launches|investment|partner(s|ship)?\b/i.test(head)) eventType = 'industry';
  else if (/Teaming Partners/i.test(head)) eventType = 'teaming';
  if (it.section === 'teaming') eventType = 'teaming';
  if (/luncheon|dinner meeting|go to market with g2x|women's luncheon/i.test(head)) eventType = 'promo';
  return { ...base, eventType, stage, agencyKeys: agencies.map((a) => a.key), agencyText: agencies.map((a) => a.key).join(' '),
    value: money?.value, valueText: money?.text, valueKind: money ? 'headline_unspecified' : 'none', identifiers: findIds(text), titleText: head };
}

// ───────── dispatcher ─────────
export function extractCandidates(parse: NewsletterParse): Candidate[] {
  const out: Candidate[] = [];
  for (const it of parse.items) {
    const base: Candidate = {
      sourceId: parse.sourceId, editorialClass: parse.editorialClass, section: it.section,
      headline: stripEmoji(it.title).replace(/^OS Insider:\s*/i, '').trim(), rawText: it.text, url: it.url, publishedAt: parse.editionDate,
      eventType: 'other', agencyKeys: [], valueKind: 'none', identifiers: [], itemHash: hashItem(parse.sourceId, parse.editionDate, it),
    };
    let c: Candidate;
    switch (it.section) {
      case 'awards': c = fromAward(it, base); break;
      case 'opps': c = fromOpp(it, base); break;
      case 'key_awards': c = fromOsAward(it, base); break;
      case 'gao': c = fromProtest(it, base); break;
      case 'solicitations': c = fromOsSolicitation(it, base); break;
      case 'moves': case 'juice': c = fromMove(it, base); break;
      case 'jobs': c = { ...base, eventType: 'job', valueKind: 'none', identifiers: [] }; break;
      case 'events': case 'event_news': c = { ...base, eventType: 'event', valueKind: 'none', identifiers: [], agencyKeys: findAgencies(it.title).map((a) => a.key) }; break;
      case 'presses': c = classifyEditorial(it, base); if (/\b(adds|awarded|wins)\b.*\b(award|contract)\b/i.test(it.text)) { c.eventType = 'award'; const am = /^(.+?)\s+(adds|awarded|wins)\b/i.exec(it.text); if (am) c.awardee = am[1]; } break;
      default: c = classifyEditorial(it, base);
    }
    if (it.section === 'other' && /summit|forum|webinar|conference/i.test(it.text)) c.eventType = 'event';
    // make the headline cleaner for protests/OS awards: keep as published
    out.push(c);
  }
  return out;
}

export function marketOf(agencyKeys: string[]): string | undefined {
  const a = agencyKeys.map((k) => getAgency(k)).find(Boolean);
  return a?.market;
}
export { topLevel };
