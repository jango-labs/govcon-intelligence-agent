// Entity resolution and deduplication (master prompt §9): decides whether a candidate is an exact
// duplicate/same development (merge), a related development (link), or new.
import { agencyFamily, getAgency } from './agencies.ts';
import { normName } from '../ingest/extract.ts';

export interface Matchable {
  eventType: string; headline: string; titleText?: string | null; awardee?: string | null; value?: number | null;
  agencyKeys: string[]; identifiers: string[]; stage?: string | null; protestStatus?: string | null;
}

const STOP = new Set('the a an of and or for to in on at by with from services service support contract task order program project systems system new us u s'.split(' '));
export function sigTokens(s: string): Set<string> {
  return new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((t) => t.length > 2 && !STOP.has(t)));
}
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0; for (const t of a) if (b.has(t)) inter++;
  return inter / (a.size + b.size - inter);
}
export function agencyOverlap(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  const fa = new Set(a.flatMap((k) => agencyFamily(getAgency(k))));
  return b.some((k) => agencyFamily(getAgency(k)).some((x) => fa.has(x)));
}
const NAME_NOISE = new Set(['group', 'jv', 'llc', 'inc', 'corp', 'federal', 'solutions', 'services', 'technologies', 'systems', 'and']);
function nameTokens(s: string): Set<string> {
  return new Set(normName(s).replace(/(\D)\d+\b/g, '$1').split(/[\s+]+/).filter((t) => t && !NAME_NOISE.has(t)));
}
export function sameAwardee(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  const x = normName(a), y = normName(b);
  if (!x || !y) return false;
  if (x === y || x.startsWith(y + ' ') || y.startsWith(x + ' ')) return true;
  const tx = nameTokens(a), ty = nameTokens(b);
  return tx.size >= 2 && ty.size >= 2 && jaccard(tx, ty) >= 0.6;
}
const GROUPS: Record<string, string> = { award: 'award', modification: 'modification', opportunity: 'opp', forecast: 'opp', market_research: 'opp', recompete: 'opp', protest: 'protest' };
const ID_NOISE = /^(FY\d+|IDIQ|BPA)$/i;

export type MatchKind = 'merge' | 'related' | 'none';
export interface MatchResult { kind: MatchKind; score: number; reason: string }

export function compare(c: Matchable, e: Matchable, ctx: { sameSource?: boolean } = {}): MatchResult {
  const sharedId = c.identifiers.some((id) => !ID_NOISE.test(id) && e.identifiers.includes(id));
  const sameType = c.eventType === e.eventType;
  const gc = GROUPS[c.eventType], ge = GROUPS[e.eventType];
  const ov = agencyOverlap(c.agencyKeys, e.agencyKeys);
  const tc = sigTokens(c.titleText || c.headline), te = sigTokens(e.titleText || e.headline);
  const jac = jaccard(tc, te);

  if (sharedId) {
    if (sameType) return { kind: 'merge', score: 1, reason: 'shared identifier, same event type' };
    return { kind: 'related', score: 0.9, reason: `shared identifier across ${c.eventType}/${e.eventType}` };
  }
  if (ctx.sameSource && !(jac >= 0.9)) return { kind: jac >= 0.45 && ov ? 'related' : 'none', score: jac, reason: 'same source, distinct item' };
  if (!sameType && ['award', 'modification'].includes(c.eventType) && ['award', 'modification'].includes(e.eventType) && sameAwardee(c.awardee, e.awardee) && ov) return { kind: 'related', score: 0.65, reason: 'same awardee and agency: award and modification of the same work' };
  if (!sameType && ['award', 'modification'].includes(c.eventType) && ['award', 'modification'].includes(e.eventType) && ov && jac >= 0.4) return { kind: 'related', score: jac, reason: 'award and modification with overlapping title and agency' };
  if (sameType && c.eventType === 'award') {
    const aw = sameAwardee(c.awardee, e.awardee);
    const valEq = c.value && e.value ? Math.abs(c.value - e.value) / Math.max(c.value, e.value) < 0.01 : null;
    if (aw && valEq === true && ov) return { kind: 'merge', score: 0.97, reason: 'same awardee, same headline value, overlapping agency' };
    if (aw && ov && jac >= 0.4) return { kind: 'merge', score: 0.9, reason: `same awardee and agency family, title overlap ${jac.toFixed(2)}` };
    if (aw && ov && !ctx.sameSource && valEq !== false && jac >= 0.1) return { kind: 'merge', score: 0.8, reason: `same awardee/agency family across sources, title overlap ${jac.toFixed(2)}` };
    if (aw && valEq === false && ov) return { kind: 'related', score: 0.6, reason: 'same awardee/agency but different value' };
    if (!c.awardee && !e.awardee && ov && jac >= 0.6) return { kind: 'merge', score: 0.8, reason: `no awardee stated; agency + title overlap ${jac.toFixed(2)}` };
    return { kind: 'none', score: jac, reason: 'no match' };
  }
  if (sameType && c.eventType === 'protest') {
    if (ov && c.value && e.value && Math.abs(c.value - e.value) / Math.max(c.value, e.value) < 0.01 && jac >= 0.3) return { kind: c.protestStatus === e.protestStatus ? 'merge' : 'related', score: 0.9, reason: 'same agency + value + title' };
  }
  if (gc && ge && gc === ge) {
    if (ov && jac >= 0.6) return { kind: 'merge', score: 0.75 + jac / 4, reason: `agency overlap, title overlap ${jac.toFixed(2)}` };
    if (ov && jac >= 0.35) return { kind: 'related', score: jac, reason: `agency overlap, partial title overlap ${jac.toFixed(2)}` };
  } else if (gc && ge && gc !== ge && ov && jac >= 0.45) {
    // e.g. market research followed by a solicitation, award after a protest — same procurement, different event
    return { kind: 'related', score: jac, reason: `same procurement, ${e.eventType} → ${c.eventType}` };
  }
  if (['industry', 'policy', 'leadership_contractor', 'leadership_agency', 'event', 'teaming'].includes(c.eventType) && sameType) {
    if (jac >= 0.7) return { kind: 'merge', score: jac, reason: `headline overlap ${jac.toFixed(2)}` };
  } else if (!gc && jac >= 0.75 && sameType) return { kind: 'merge', score: jac, reason: `headline overlap ${jac.toFixed(2)}` };
  // news-style items cover the same story under different event types (policy vs industry)
  if (!gc && !ge && jac >= 0.8) return { kind: 'merge', score: jac, reason: `headline overlap ${jac.toFixed(2)}` };
  return { kind: 'none', score: jac, reason: 'no match' };
}
