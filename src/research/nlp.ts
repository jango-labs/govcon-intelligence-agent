// Deterministic question understanding for Ask Intelligence. No model required; an LLM can refine the plan later.
import { findAgencies, type AgencyDef } from '../intel/agencies.ts';
import type { Focus, StoredQuery } from './types.ts';
import { getAgency } from '../intel/agencies.ts';
import { PIPELINE_RE } from './pipeline-answers.ts';
import { SPEND_RE, PIID_RE, naicsOf } from './market.ts';

export type Intent =
  | 'award_lookup' | 'awards_list' | 'expiring' | 'recompetes' | 'opportunities' | 'protests' | 'changes' | 'developments'
  | 'company_wins' | 'company_awards' | 'holders' | 'fit' | 'follow_up' | 'open_ref' | 'pipeline' | 'search' | 'market' | 'vehicle_orders';
export type Facet = 'obligation' | 'ceiling' | 'incumbent' | 'competed' | 'vehicle' | 'expiry' | 'mods' | 'similar' | 'awardee' | 'value_difference';

export interface Parsed {
  raw: string; intent: Intent; facet?: Facet; agencies: AgencyDef[]; topic?: string; keywords: string[];
  company?: string; theme?: 'it' | 'cyber' | 'ai' | 'cloud' | 'data'; officeTerms: string[]; activeOnly?: boolean; inherited: string[]; refIndex?: number | 'largest'; includeEnded?: boolean; since?: string; until?: string; windowLabel?: string; minValue?: number; followUp: boolean; limit: number;
}

const SYN: Record<string, string[]> = {
  ai: ['artificial intelligence', 'machine learning'], 'ai-related': ['artificial intelligence', 'machine learning'], cyber: ['cybersecurity', 'cyber'], cybersecurity: ['cybersecurity', 'cyber security'],
  cloud: ['cloud'], modernization: ['modernization'], 'cloud modernization': ['cloud', 'modernization'],
};
const STOP = new Set('who what which when where how much many was were is are the a an of for in on at by to from with that this these those and or any all me show find list tell about their its has have had been did does do made make last next year years month months week weeks recent recently current currently contract contracts award awards awarded winning won win companies company contractors contractor firms firm work upcoming over under above below within than more less'.split(' '));

const todayIso = () => new Date().toISOString().slice(0, 10);
function addMonths(d: Date, m: number) { const x = new Date(d); x.setMonth(x.getMonth() + m); return x; }
const iso = (d: Date) => d.toISOString().slice(0, 10);

export function parseQuestion(raw: string, focus?: Focus | null, now = new Date(), prev?: StoredQuery | null, hasRefs = false): Parsed {
  const text = raw.trim().replace(/(?<=\s)pr(?=\s)/g, 'or').replace(/(?<=\s)adn(?=\s)/g, 'and').replace(/(?<=\s)teh(?=\s)/g, 'the');
  const lower = text.toLowerCase();
  const agencies = findAgencies(text);
  const p: Parsed = { raw: text, intent: 'search', agencies, keywords: [], officeTerms: [], inherited: [], followUp: false, limit: 10 };
  // office/program acronyms that are not in the agency dictionary (e.g. DHS/CBP/TASPD): kept as search terms, never dropped
  const known = new Set(agencies.flatMap((a) => [a.key, ...a.aliases]).map((x) => x.toUpperCase()));
  for (const m of text.matchAll(/\b[A-Z]{4,8}\b/g)) if (!known.has(m[0]) && !/^(WHAT|WHO|WHICH|WHERE|WHEN|HOW|SHOW|FIND|LIST|THIS|THAT|WITH|FROM|OVER|LAST|NEXT)$/.test(m[0])) p.officeTerms.push(m[0]);
  if (/\bIT\b|information technology|\bIT services\b/.test(text)) p.theme = 'it';
  else if (/cyber/i.test(text)) p.theme = 'cyber'; else if (/\bAI\b|artificial intelligence|machine learning/.test(text)) p.theme = 'ai'; else if (/\bcloud\b/i.test(text)) p.theme = 'cloud'; else if (/\bdata (platform|analytics|science)\b/i.test(text)) p.theme = 'data';

  // money threshold
  const mv = /(?:over|above|more than|greater than|at least|exceeding|>)\s*\$?\s*([\d.,]+)\s*(million|billion|thousand|m|b|k)?\b/i.exec(text);
  if (mv) { const n = Number(mv[1].replace(/,/g, '')); const u = (mv[2] ?? '').toLowerCase(); p.minValue = n * (u.startsWith('b') ? 1e9 : u.startsWith('m') ? 1e6 : u.startsWith('t') || u === 'k' ? 1e3 : 1); }

  // time windows
  let m: RegExpExecArray | null;
  if ((m = /(?:last|past|previous)\s+(\d+)\s+(day|week|month|year)s?/i.exec(lower))) { const n = +m[1]; const u = m[2]; p.until = todayIso(); const d = new Date(now); if (u === 'day') d.setDate(d.getDate() - n); else if (u === 'week') d.setDate(d.getDate() - 7 * n); else if (u === 'month') d.setMonth(d.getMonth() - n); else d.setFullYear(d.getFullYear() - n); p.since = iso(d); p.windowLabel = `last ${n} ${u}${n > 1 ? 's' : ''}`; }
  else if ((m = /(?:next|within(?: the next)?|in the next)\s+(\d+)\s+(month|year)s?/i.exec(lower))) { const n = +m[1] * (m[2] === 'year' ? 12 : 1); p.since = todayIso(); p.until = iso(addMonths(now, n)); p.windowLabel = `next ${n} months`; }
  else if (/this week/.test(lower)) { const d = new Date(now); d.setDate(d.getDate() - 7); p.since = iso(d); p.until = todayIso(); p.windowLabel = 'past 7 days'; }
  else if (/this year|so far this year|this fiscal year/.test(lower)) { p.since = `${now.getUTCFullYear()}-01-01`; p.until = todayIso(); p.windowLabel = `${now.getUTCFullYear()} year to date`; }
  else if (/last year/.test(lower)) { const y = now.getUTCFullYear() - 1; p.since = `${y}-01-01`; p.until = `${y}-12-31`; p.windowLabel = String(y); }
  else if ((m = /\b(?:fy|fiscal year)\s?'?(\d{2,4})\b/i.exec(lower))) { const y = +m[1] < 100 ? 2000 + +m[1] : +m[1]; p.since = `${y - 1}-10-01`; p.until = `${y}-09-30`; p.windowLabel = `FY${y}`; }
  else if (/upcoming|expire|expiring|recompete/.test(lower)) { p.since = todayIso(); p.until = iso(addMonths(now, 18)); p.windowLabel = 'next 18 months (default)'; }

  // company: "where Peraton is the incumbent", "Peraton's contracts", "which firms ... " (no company)
  const comp = /(?:where|which contracts does|contracts (?:held|won) by|incumbent(?:s)?(?: is| are)?|awarded to|won by|is winning|has won)\s+([A-Z][A-Za-z0-9&.\-]+(?:\s+[A-Z][A-Za-z0-9&.\-]+){0,3})/.exec(text) ?? /\b(Peraton|Leidos|Accenture|Booz Allen|SAIC|GDIT|CACI|ManTech|Deloitte|Palantir|Maximus|Carahsoft|Chenega|Example Co|Northrop Grumman|Raytheon|Lockheed Martin|IBM|Oracle|Microsoft)\b/.exec(text);
  if (comp) p.company = comp[1].replace(/\s+(is|are|as|has|have|the)$/i, '').trim();
  // "awards by Buchanan and Edwards in DHS": a capitalized name after by/held by/for/of that is not an agency
  if (!p.company) {
    const nm = /\b(?:held by|awarded to|won by|by|for|of)\s+((?:[A-Z][\w&.'-]*)(?:\s+(?:and|&|of)\s+[A-Z][\w&.'-]*|\s+[A-Z][\w&.'-]*){0,4})(?=\s+(?:in|at|with|across|within|for|from)\b|[?.,]|$)/.exec(text);
    if (nm) { const cand = nm[1].replace(/\s+(Inc|LLC|Corp|Corporation|Co)\.?$/i, '').trim(); if (cand.length > 2 && !findAgencies(cand).length && !/^(DHS|DoD|VA|The|All|Which|What)$/i.test(cand)) p.company = cand; }
  }
  p.activeOnly = /\b(active|current(ly)?|ongoing|in (their )?period of performance)\b/i.test(text);

  // intent
  const FACETS: [RegExp, Facet][] = [
    [/\b(difference|differ|versus|vs\.?)\b.*\b(award|obligat|ceiling|value)/i, 'value_difference'],
    [/\bincumbent|predecessor|previous(ly)? (held|awarded)|prior (contract|award)|before this\b/i, 'incumbent'],
    [/\b(was it|were they|is it) (competed|sole[- ]source)|\bcompeted\b|\bcompetition\b|\bset[- ]aside|\bsole source/i, 'competed'],
    [/\b(vehicle|idv|gwac|schedule|bpa)\b/i, 'vehicle'],
    [/\b(expire|expiration|end date|period of performance|ends?|when does)\b/i, 'expiry'],
    [/\b(modification|modifications|amendment|mods?)\b/i, 'mods'],
    [/\b(total potential|potential value|ceiling|total (contract )?value|max(imum)? value|not[- ]to[- ]exceed)\b/i, 'ceiling'],
    [/\b(obligat|spent|funded|funding to date|paid)\b/i, 'obligation'],
    [/\b(similar|comparable|like this|other awards)\b/i, 'similar'],
    [/\b(who won|who was awarded|awardee|winner|who got|who has)\b/i, 'awardee'],
  ];
  for (const [re, f] of FACETS) if (re.test(text)) { p.facet = f; break; }

  const hasNewSubject = agencies.length > 0 || /["“”]/.test(text);
  const pronounish = /\b(it|this|that|the contract|this contract|that award|they|them)\b/i.test(text) || text.split(/\s+/).length <= 8;
  if (focus && p.facet && !hasNewSubject && pronounish) { p.followUp = true; p.intent = 'follow_up'; }

  if (!p.followUp) {
    if (/\btask orders?\b|\borders? (?:under|on)\b/i.test(text) && PIID_RE.test(text.toUpperCase())) p.intent = 'vehicle_orders';
    else if (SPEND_RE.test(text) && (naicsOf(text) || /\bfiscal year\b|\bfy\s?'?\d{2,4}\b/i.test(text)) && /\b(agenc\w*|departments?|offices?|who|which)\b/i.test(text) && !p.company) p.intent = 'market';
    else if (PIPELINE_RE.test(text) && !/\b(award_lookup)\b/.test(text)) p.intent = 'pipeline';
    else if (p.company && !/\b(incumbent|expire|expiring|recompete|protest|opportunit|solicitation|rfp|rfi|forecast|teaming)\w*\b/i.test(text) && !p.topic) p.intent = 'company_awards';   // a named company + anything about its work/awards/contracts/presence
    else if (/\balign|fit|match|capabilit/i.test(text) && /our|my company|capabilit/i.test(text)) p.intent = 'fit';
    else if (/\bwhat changed|changes? (in|to)|amendment|differences? between/i.test(text)) p.intent = 'changes';
    else if (/\bprotest/i.test(text)) p.intent = 'protests';
    else if (/\brecompete/i.test(text)) p.intent = 'recompetes';
    else if (/\b(expire|expiring|expiration|period of performance)\b/i.test(text) || (/\bincumbent\b/i.test(text) && p.company)) p.intent = 'expiring';
    else if (/\b(opportunit\w*|solicitations?|rfps?|rfqs?|rfis?|sources sought|forecast\w*|upcoming)\b/i.test(text)) p.intent = 'opportunities';
    else if (/\bwho (won|was awarded|got|received|is awarded)\b|\bawardee\b|\bwinner of\b/i.test(text) && !/\bcompanies|contractors|firms\b/i.test(text)) p.intent = 'award_lookup';
    else if (/\bwho (?:(?:currently|now|presently|today|still)\s+)?(has|have|holds?|hold|is holding|are holding|owns?|performs?|supports?|is on|are on)\b|\b(which|what)\b.*\b(companies|contractors|firms|vendors)\b.*\b(hold|have|has|support|perform|on contract|incumbents?)\b|\bincumbents? (at|for|on)\b/i.test(text) && /\b(contracts?|awards?|work|incumbents?|vehicles?|task orders?)\b/i.test(text)) p.intent = 'holders';
    else if (/\b(which|what)\b.*\b(companies|contractors|firms|vendors)\b.*\b(win|won|winning|award)/i.test(text) || /\bwho is winning\b/i.test(text)) p.intent = 'company_wins';
    else if (/\b(awards?|contracts?)\b.*\b(made|awarded|given)\b|\bwhat\b.*\bawards\b/i.test(text)) p.intent = 'awards_list';
    else if (/\b(developments?|news|happening|significant|summary|summari[sz]e|this week|briefing)\b/i.test(text)) p.intent = 'developments';
    else if (/\b(awards?|contracts?)\b/i.test(text)) p.intent = 'awards_list';
  }

  // topic: quoted phrase wins; else after "for/in/on/with/involving"; else residual noun phrase
  const quoted = /["“]([^"”]+)["”]/.exec(text);
  let topic = quoted?.[1];
  if (!topic && p.intent === 'award_lookup') {
    const t = /(?:who (?:won|was awarded|got|received|is awarded))\s+(?:the\s+)?(.+?)(?:\s+(?:contract|award|task order|bpa|idiq|solicitation)\b|[,?]|\s+and\s+how|$)/i.exec(text);
    if (t) topic = t[1];
  }
  if (!topic && p.intent === 'holders') {
    const t = /(?:who (?:(?:currently|now|presently|today|still)\s+)?(?:holds?|has|have|owns?|performs?|supports?|is on)|incumbents? (?:on|for|of|at))\s+(?:the\s+)?(.+?)(?:\s+(?:contract|award|task order|bpa|idiq|vehicle|program|work)\b|[?.]|$)/i.exec(text);
    if (t) {
      let cand = t[1].replace(/\(([A-Za-z0-9&-]{2,8})\)/g, (_m, a) => { p.officeTerms.push(a.toUpperCase()); return ''; }).replace(/\b[A-Za-z]{2,6}(?:\/[A-Za-z]{2,6})+\b/g, '').replace(/\s+/g, ' ').trim();
      for (const a of agencies) cand = cand.replace(new RegExp(`\\b${a.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g'), '').trim();
      cand = cand.replace(/^(at|in|for|on|of|the)\s+/i, '').replace(/\s+/g, ' ').trim();
      if (cand.split(/\s+/).length >= 2 && !/^(it|information technology|cyber\w*|cloud|ai)\b/i.test(cand)) topic = cand;
    }
  }
  if (!topic) {
    const t = /\b(?:related to|regarding|involving|for|in|on|with)\s+((?:AI|cyber|cloud|data|health|software|[A-Za-z\-]+)(?:[ -][A-Za-z\-]+){0,4}?)(?:\s+(?:work|contracts?|awards?|services?|at|by|from|in|over|this|last|next)\b|[?.,]|$)/i.exec(text);
    if (t && !findAgencies(t[1]).length) topic = t[1];
  }
  if (topic) {
    // strip possessive agency prefix: "CDC's Emergency Mass Notification System" → "Emergency Mass Notification System"
    topic = topic.replace(/^(?:[A-Za-z&.\-]+'s\s+)/, '').replace(/\b(contract|award)s?$/i, '').trim();
    for (const a of agencies) topic = topic.replace(new RegExp(`\\b${a.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'ig'), '').trim();
    p.topic = topic.replace(/\s+/g, ' ').replace(/^[,\s]+|[,\s]+$/g, '');
  }
  const kwSrc = (p.topic ?? text).toLowerCase().replace(/[^a-z0-9\- ]/g, ' ');
  const words = kwSrc.split(/\s+/).filter((w) => w && !STOP.has(w) && !(p.theme === 'it' && w === 'it') && !p.officeTerms.some((o) => o.toLowerCase() === w) && !agencies.some((a) => a.key.toLowerCase() === w) && w !== p.company?.toLowerCase());
  const phrase = p.topic ?? words.join(' ');
  const syn = SYN[phrase.toLowerCase()];
  p.keywords = syn ? syn : phrase ? [phrase] : [];
  if (/(top|first)\s+(\d+)/i.test(text)) p.limit = Number(/(top|first)\s+(\d+)/i.exec(text)![2]);
  p.includeEnded = /\b(include|including|with|and|also)\b[^.?]*\b(ended|expired|past|former|historical|all)\b|\ball (their )?(awards|contracts)\b|\bended awards\b/i.test(text);
  return inherit(p, prev ?? null, hasRefs);
}

const ORD: Record<string, number> = { first: 0, '1st': 0, second: 1, '2nd': 1, third: 2, '3rd': 2, fourth: 3, '4th': 3, fifth: 4, '5th': 4, sixth: 5, '6th': 5, seventh: 6, '7th': 6, eighth: 7, '8th': 7 };

/** Follow-up resolution: a question that leaves out who/where/what inherits it from the previous question; naming something new overrides it. */
function inherit(p: Parsed, prev: StoredQuery | null, hasRefs: boolean): Parsed {
  const text = p.raw; const lower = text.toLowerCase();
  // "tell me more about the second one" / "the largest" → open that row of the last table
  const om = /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|1st|2nd|3rd|4th|5th|6th|7th|8th|largest|biggest|top|#\s?\d+|number \d+)\b[^.?]*\b(one|award|contract|row|result|item)\b|\b(one|award|contract|row)\s+(#|number\s*)(\d+)\b/i.exec(text);
  if (hasRefs && om && !p.company && !p.agencies.length) {
    const w = (om[1] ?? '').toLowerCase(); const num = /(?:#\s?|number\s*)(\d+)/i.exec(text)?.[1];
    p.intent = 'open_ref'; p.refIndex = num ? Number(num) - 1 : w === 'largest' || w === 'biggest' ? 'largest' : ORD[w] ?? 0; p.followUp = true; return p;
  }
  if (!prev) return p;
  const pronoun = /\b(they|them|their|theirs|that company|the company|this company|those|these|that agency|the agency|there|same)\b/i.test(text);
  const fragment = text.split(/\s+/).length <= 10;
  const namesSomething = !!p.company || !!p.topic || p.officeTerms.length > 0 || !!p.theme;
  const wantsRelated = pronoun || (fragment && !namesSomething) || /^(what about|how about|and |also |same for|now |instead|do they|does it|did they)/i.test(text.trim());
  if (!wantsRelated || p.intent === 'follow_up' || p.intent === 'open_ref') return p;
  // inherit missing parts
  if (!p.company && prev.company) { p.company = prev.company; p.inherited.push(`company ${prev.company}`); }
  if (!p.agencies.length && prev.agencyKeys.length) { p.agencies = prev.agencyKeys.map((k) => getAgency(k)!).filter(Boolean); p.inherited.push(`agency ${prev.agencyKeys.join('/')}`); }
  if (!p.topic && !p.company && prev.topic) { p.topic = prev.topic; p.inherited.push(`program ${prev.topic}`); }
  if (!p.theme && prev.theme) { p.theme = prev.theme as Parsed['theme']; p.inherited.push(`theme ${prev.theme}`); }
  if (!p.officeTerms.length && prev.officeTerms.length) p.officeTerms = prev.officeTerms;
  if (!p.keywords.length && prev.keywords.length) p.keywords = prev.keywords;
  if (!p.since && prev.since) { p.since = prev.since; p.until = prev.until; p.windowLabel = prev.windowLabel; }
  if (p.minValue === undefined && prev.minValue) p.minValue = prev.minValue;
  if (/\b(active|current(ly)?|ongoing)\b/i.test(text)) p.activeOnly = true; else if (p.includeEnded) p.activeOnly = false; else if (prev.activeOnly !== undefined) p.activeOnly = prev.activeOnly;
  // choose the intent: keep the previous kind of question unless this one clearly asks for something else
  if (p.intent === 'search' || p.intent === 'awards_list' || p.intent === 'company_wins') {
    if (/\b(expire|expiring|end(s|ing)?|recompete)\b/i.test(lower)) p.intent = 'expiring';
    else if (p.company) p.intent = 'company_awards';
    else if (prev.intent === 'holders' || prev.topic || prev.officeTerms.length) p.intent = 'holders';
    else if (['company_awards', 'awards_list', 'company_wins', 'holders', 'expiring'].includes(prev.intent)) p.intent = prev.intent as Parsed['intent'];
  } else if (p.intent === 'expiring' && !p.since) { p.since = new Date().toISOString().slice(0, 10); p.until = new Date(Date.now() + 548 * 864e5).toISOString().slice(0, 10); p.windowLabel = 'next 18 months (default)'; }
  p.followUp = true;
  return p;
}

export function snapshot(p: Parsed): StoredQuery {
  return { intent: p.intent, company: p.company, agencyKeys: p.agencies.map((a) => a.key), theme: p.theme, topic: p.topic, officeTerms: p.officeTerms, keywords: p.keywords, activeOnly: p.activeOnly, since: p.since, until: p.until, windowLabel: p.windowLabel, minValue: p.minValue, raw: p.raw };
}
