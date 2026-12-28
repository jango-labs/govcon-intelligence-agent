// Understanding assist for questions the rules could not classify. Two safeguards keep it honest:
//  1) company names are verified against the G2X company directory before they are used;
//  2) an optional LOCAL model (Ollama, free, nothing leaves this Mac) may only choose among the known intents and agency keys.
// Its output is validated against whitelists; it never supplies facts, only the interpretation of the question.
import { AGENCIES } from '../intel/agencies.ts';
import { g2xSearchCompanies, companyName } from '../connectors/g2x.ts';
import { q } from '../db/pool.ts';
import { logger } from '../util/log.ts';
import type { Parsed } from './nlp.ts';
import { getAgency } from '../intel/agencies.ts';

const NOT_NAMES = /^(Any|Does|Do|Is|Are|Who|What|Which|Where|When|How|Show|Find|List|Give|Tell|Can|Could|Please|Their|Current|Active|And|Or|The|All|DHS|DoD|DOD|VA|IT|AI|HHS|CMS|State|Department|Contracts?|Awards?|Work|Look|Looks|Looking|Search|Check|Also|Now|Pull|Get|Run|Compare|Explain|Try|Why|Did|Has|Have|Anything|Everything|Across|Yes|No|Ok|Okay|But|So|If|You|We|It|This|That|Those|These|There|Here|Another|More|Same|Instead|Then|Thanks|Hey|Hi|Hello|Recent|Latest|New|Old|Top|Largest)$/;

/** Words that can never be the name of the company being asked about. */
export const NOISE = new Set('everything anything something you your yours look looking across sources source tell show find list give pull search check have has had does doesn did about recent recently latest current currently contract contracts award awards awarded work works doing done what which whose when where how many much with from into over under that this these those them they their there here also just please could would should and the for are was were been being any all not none other another more most some can will its only own same than then very want need like know get got make made'.split(' '));

/** Lower-case words that might be a company typed without capitals ("recent anduril awards"): words next to award wording first, never common words. */
export function lowercaseCandidates(text: string, agencyAliases: Set<string>): string[] {
  const toks = text.replace(/[^A-Za-z0-9&' -]/g, ' ').split(/\s+/).filter(Boolean);
  const ok = (t: string) => /^[a-z][a-z0-9&'-]{3,}$/.test(t) && !NOISE.has(t) && !agencyAliases.has(t.toUpperCase());
  const near: string[] = [], rest: string[] = [];
  toks.forEach((t, i) => { if (!ok(t)) return; const nxt = (toks[i + 1] ?? '').toLowerCase(), prv = (toks[i - 1] ?? '').toLowerCase(); (/^(awards?|contracts?|work|wins?|contractor|vehicles?)$/.test(nxt) || /^(about|by|for|does|did|has|have|from|to)$/.test(prv) ? near : rest).push(t); });
  return [...new Set([...near, ...rest])].slice(0, 3);
}

/** Capitalised word runs ("Buchanan and Edwards", "Steampunk") that are not agencies, acronyms or question words. */
export function nameCandidates(text: string, agencyAliases: Set<string>): string[] {
  const out: string[] = [];
  const re = /\b([A-Z][\w&.'-]*(?:\s+(?:and|&|of)\s+[A-Z][\w&.'-]*|\s+[A-Z][\w&.'-]*){0,4})/g;
  for (const m of text.matchAll(re)) {
    const words = m[1].split(/\s+/).filter((w) => !NOT_NAMES.test(w) && !agencyAliases.has(w.toUpperCase()) && !/^[A-Z]{2,5}$/.test(w));
    const cand = words.join(' ').replace(/\s+(and|&|of)$/i, '').trim();
    if (cand.length > 2) out.push(cand);
  }
  return [...new Set(out)].slice(0, 3);
}

/** strict: the candidate (typed without capitals) must be the FIRST word of a directory name, not just appear inside one. */
export async function verifyCompany(cands: string[], strict = false): Promise<string | null> {
  for (const cand of cands) {
    const toks = cand.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((t) => t && !['and', 'inc', 'llc', 'corp', 'the'].includes(t));
    if (!toks.length) continue;
    try {
      const r = await g2xSearchCompanies(toks.join(' '));
      if (strict ? r.rows.some((x) => (companyName(x) as string).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim().split(/\s+/)[0] === toks[0]) : r.rows.some((x) => toks.every((t) => (companyName(x) + ' ' + String((x as any).dba_name ?? '')).toLowerCase().includes(t)))) return cand;
    } catch { /* directory unavailable: skip */ }
  }
  return null;
}

const INTENTS = ['company_awards', 'holders', 'awards_list', 'company_wins', 'expiring', 'opportunities', 'protests', 'award_lookup', 'developments'] as const;
export interface Plan { intent: (typeof INTENTS)[number]; company?: string; agencyKeys?: string[]; topic?: string; theme?: string; activeOnly?: boolean }

export async function llmPlan(question: string, prevSummary: string | null): Promise<Plan | null> {
  const setting = process.env.FIH_LLM_PLANNER ?? (await q(`select value from setting where key='llm.planner'`)).rows[0]?.value ?? 'ollama';
  if (setting === 'off') return null;
  try { const ping = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1500) }); if (!ping.ok) return null; } catch { return null; }
  const model = (await q(`select value from setting where key='llm.model'`)).rows[0]?.value || 'qwen3.5:9b';
  const system = `You convert a federal-contracting research question into JSON. Output ONLY JSON: {"intent":one of ${JSON.stringify(INTENTS)},"company":string|null,"agencyKeys":array of agency keys,"topic":string|null,"theme":"it"|"cyber"|"ai"|"cloud"|"data"|null,"activeOnly":boolean}.
Agency keys allowed: ${AGENCIES.map((a) => a.key).join(', ')}. Use company only for a contractor named in the question. "who holds/has X contract" -> holders (topic = program name). "any work/awards by <company> at <agency>" -> company_awards. "expiring/recompete" -> expiring. Previous question for context: ${prevSummary ?? 'none'}.`;
  try {
    const r = await fetch('http://127.0.0.1:11434/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(25000),
      body: JSON.stringify({ model, stream: false, think: false, format: 'json', options: { temperature: 0, num_predict: 200 }, messages: [{ role: 'system', content: system }, { role: 'user', content: question }] }) });
    if (!r.ok) return null;
    const j: any = JSON.parse(String(((await r.json()) as any).message?.content ?? '{}'));
    if (!INTENTS.includes(j.intent)) return null;
    const keys = (Array.isArray(j.agencyKeys) ? j.agencyKeys : []).map((k: unknown) => String(k).toUpperCase()).filter((k: string) => getAgency(k));
    return { intent: j.intent, company: typeof j.company === 'string' && j.company.length > 2 ? j.company : undefined, agencyKeys: keys, topic: typeof j.topic === 'string' ? j.topic : undefined, theme: ['it', 'cyber', 'ai', 'cloud', 'data'].includes(j.theme) ? j.theme : undefined, activeOnly: typeof j.activeOnly === 'boolean' ? j.activeOnly : undefined };
  } catch (e) { logger.warn('llm planner failed', { err: (e as Error).message }); return null; }
}

export function applyPlan(p: Parsed, plan: Plan): void {
  p.intent = plan.intent as Parsed['intent'];
  if (plan.company && !p.company) p.company = plan.company;
  if (plan.agencyKeys?.length && !p.agencies.length) p.agencies = plan.agencyKeys.map((k) => getAgency(k)!).filter(Boolean);
  if (plan.topic && !p.topic) p.topic = plan.topic;
  if (plan.theme && !p.theme) p.theme = plan.theme as Parsed['theme'];
  if (plan.activeOnly !== undefined && p.activeOnly === undefined) p.activeOnly = plan.activeOnly;
}
