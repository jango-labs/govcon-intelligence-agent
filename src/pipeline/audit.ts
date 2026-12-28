// Coverage audit: how every discovered record was filtered down to the qualified/review sets, so nothing disappears unexplained.
export interface SrcFunnel { discovered: number; out_of_scope: number; excluded_component: number; duplicate_in_run: number; no_keyword_match: number; below_min_value: number; review_low_score: number; review_weak_evidence: number; review_product_psc: number; qualifying: number; new_opportunities: number; merged_into_existing: number; merged_cross_source: number }
const emptyF = (): SrcFunnel => ({ discovered: 0, out_of_scope: 0, excluded_component: 0, duplicate_in_run: 0, no_keyword_match: 0, below_min_value: 0, review_low_score: 0, review_weak_evidence: 0, review_product_psc: 0, qualifying: 0, new_opportunities: 0, merged_into_existing: 0, merged_cross_source: 0 });
const LOOSE = ['cloud', 'data', 'cyber', 'software', 'analytics', 'automation', 'moderni', 'quantum', 'optimization', 'artificial', 'machine learning', 'digital', 'platform', 'integration', 'devops', 'zero trust', 'identity', 'biometric', 'mission'];

export class Audit {
  bySource: Record<string, SrcFunnel> = {};
  byAgency: Record<string, { discovered: number; qualifying: number; review: number }> = {};
  byBucket: Record<string, number> = {};
  byAwardBucket: Record<string, number> = {};
  byKeyword: Record<string, number> = {};
  histogram: Record<string, { qualifying: number; review: number }> = {};
  nearMiss: { noKeywordByNaics: Record<string, number>; loose: Record<string, number>; samples: { source: string; title: string; term: string }[]; acronymSuppressed: number } = { noKeywordByNaics: {}, loose: {}, samples: [], acronymSuppressed: 0 };
  thresholds: { relevance: number; minValue: number | null; productPscScore: number } = { relevance: 25, minValue: null, productPscScore: 60 };
  completeness: { source: string; units: number; complete: number; failed: number; truncated: number; failedUnits: string[]; truncatedUnits: string[]; flooredUnits?: string[] }[] = [];
  freshness: { source: string; lastRetrieved: string | null; newestSourceUpdate: string | null; records: number }[] = [];
  funnel(src: string) { return (this.bySource[src] ??= emptyF()); }
  agency(c: { department: string | null; agency: string }) { return (this.byAgency[`${c.department ?? 'out of scope'} — ${c.agency || '(unspecified)'}`] ??= { discovered: 0, qualifying: 0, review: 0 }); }
  noteNearMiss(src: string, title: string, text: string, suppressedAcronym: boolean, naics?: string) {
    if (src === 'g2x_expiring' && naics) this.nearMiss.noKeywordByNaics[naics] = (this.nearMiss.noKeywordByNaics[naics] ?? 0) + 1;
    if (suppressedAcronym) this.nearMiss.acronymSuppressed++;
    const t = text.toLowerCase(); const hit = LOOSE.find((w) => t.includes(w)); if (!hit) return;
    this.nearMiss.loose[hit] = (this.nearMiss.loose[hit] ?? 0) + 1;
    if (this.nearMiss.samples.length < 40 && (this.nearMiss.samples.filter((s) => s.term === hit).length < 3)) this.nearMiss.samples.push({ source: src, title: title.slice(0, 120), term: hit });
  }
  bin(score: number, tier: 'qualifying' | 'review') { const k = `${Math.min(9, Math.floor(score / 10)) * 10}-${Math.min(9, Math.floor(score / 10)) * 10 + 9}`; (this.histogram[k] ??= { qualifying: 0, review: 0 })[tier]++; }
  toJSON() { return { bySource: this.bySource, byAgency: this.byAgency, byBucket: this.byBucket, byAwardBucket: this.byAwardBucket, byKeyword: this.byKeyword, histogram: this.histogram, nearMiss: this.nearMiss, thresholds: this.thresholds, completeness: this.completeness, freshness: this.freshness }; }
}
