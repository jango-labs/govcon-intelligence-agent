// Transparent relevance model (master prompt §14). Every component is 0..1; the weighted sum is scaled to 0..100.
// Weights live in the `setting` table (scoring.weights) and are editable in the UI.
import { getAgency } from './agencies.ts';

export const DEFAULT_WEIGHTS = {
  mission_relevance: 18, agency_importance: 12, contract_value: 12, opportunity_timing: 8, strategic_importance: 10,
  acquisition_impact: 8, competitive_significance: 8, novelty: 6, urgency: 6, actionability: 8, evidence_confidence: 4,
} as const;
export type Weights = Record<keyof typeof DEFAULT_WEIGHTS, number>;

const PRIORITY: Record<string, number> = {
  DHS: 1, CBP: 1, USCIS: 1, ICE: 1, TSA: 1, DOD: 0.9, DHA: 1, VA: 1, CMS: 1, NIH: 1, HHS: 1, DOJ: 1, GSA: 1, FBI: 0.9,
  CDC: 0.85, FDA: 0.8, IRS: 0.75, TREASURY: 0.7, FEMA: 0.7, USCG: 0.7, USSS: 0.7, DISA: 0.85, ARMY: 0.7, NAVY: 0.7, USAF: 0.7, USSF: 0.7, USCYBERCOM: 0.8, STATE: 0.6, DOC: 0.5, SSA: 0.6,
};
const FIT_POS = /\b(AI|artificial intelligence|machine learning|data|analytics|cloud|cyber|security|zero trust|moderni[sz]ation|software|application|DevSecOps|agile|digital|platform|ServiceNow|EHR|health IT|IT\b|information technology|systems? integration|enterprise|infrastructure|network|automation|case management|vetting|border|identity|biometric|SOC\b|ISSO|MHS GENESIS|data platform|GEOINT)\b/gi;
const FIT_NEG = /\b(printer|janitorial|catering|furniture|landscap|uniform|logistics meeting|report card|staffing|logistics services|survey|travel)\b/i;
const COMPETITORS = /\b(Peraton|Leidos|Accenture|Booz Allen|BAH|SAIC|GDIT|CACI|ManTech|Deloitte|Palantir|Maximus|ICF|Guidehouse|Carahsoft|Mathematica|Verily|Northrop|Raytheon|Lockheed|IBM|Oracle|Microsoft|Amazon|AWS|Google|OpenAI|Anthropic)\b/i;

export interface ScoreInput {
  eventType: string; text: string; agencyKeys: string[]; value?: number | null; nSources: number; verification: string;
  deadline?: Date | null; now?: Date; isNew?: boolean; categories: string[]; market?: string;
}
export interface ScoreResult { score: number; breakdown: Record<string, { value: number; weight: number; why: string }> }

const clamp = (x: number) => Math.max(0, Math.min(1, x));

export function scoreDevelopment(i: ScoreInput, w: Weights = DEFAULT_WEIGHTS): ScoreResult {
  const now = i.now ?? new Date();
  const b: ScoreResult['breakdown'] = {};
  const add = (k: keyof Weights, value: number, why: string) => { b[k] = { value: clamp(value), weight: w[k], why }; };

  const hits = (i.text.match(FIT_POS) ?? []).length;
  let fit = clamp(hits / 3);
  if (FIT_NEG.test(i.text)) fit *= 0.5;
  if (['leadership_contractor', 'job', 'promo'].includes(i.eventType)) fit = Math.min(fit, 0.4);
  add('mission_relevance', fit, `${hits} IT/data/AI/cyber/modernization terms${FIT_NEG.test(i.text) ? '; low-value service term present' : ''}`);

  const pri = Math.max(0, ...i.agencyKeys.map((k) => PRIORITY[k] ?? 0.4));
  add('agency_importance', i.agencyKeys.length ? pri : 0.3, i.agencyKeys.length ? `priority agency weight ${pri.toFixed(2)} (${i.agencyKeys.join('/')})` : 'no agency identified');

  const v = i.value ?? 0;
  add('contract_value', v > 0 ? clamp(Math.log10(v / 5e6) / 3) : 0, v > 0 ? `headline value $${(v / 1e6).toFixed(0)}M (scaled log, $5M→0, $5B→1)` : 'no value published');

  let timing = 0, urgency = 0, twhy = 'no dated action';
  if (i.deadline) {
    const days = (i.deadline.getTime() - now.getTime()) / 864e5;
    if (days >= 0) { timing = clamp(1 - days / 90); urgency = clamp(1 - days / 14); twhy = `${Math.round(days)} days to deadline`; }
  } else if (['opportunity', 'forecast', 'market_research', 'recompete'].includes(i.eventType)) { timing = 0.5; twhy = 'open/early-stage opportunity, no date published'; }
  add('opportunity_timing', timing, twhy); add('urgency', urgency, twhy);

  const strategic = (['policy', 'protest'].includes(i.eventType) ? 0.7 : 0) + (i.market === 'Governmentwide Acquisition' ? 0.7 : 0) + (i.categories.includes('Contract Vehicles') ? 0.2 : 0) + (i.categories.includes('AI and Emerging Technology') ? 0.2 : 0);
  add('strategic_importance', strategic, `event type ${i.eventType}, market ${i.market ?? 'n/a'}`);

  const impact = (i.eventType === 'protest' ? 0.4 + clamp(v / 5e8) * 0.6 : 0) + (i.eventType === 'policy' ? 0.7 : 0) + (i.eventType === 'modification' ? 0.3 : 0) + (i.eventType === 'award' ? clamp(v / 1e9) * 0.5 : 0);
  add('acquisition_impact', impact, 'protest/policy/large-award effect on pipeline');

  const comp = COMPETITORS.test(i.text) ? 0.7 : 0;
  add('competitive_significance', comp + (i.eventType === 'award' && v > 1e8 ? 0.3 : 0), comp ? 'tracked competitor named' : 'no tracked competitor named');

  add('novelty', i.isNew === false ? 0.2 : 1, i.isNew === false ? 'previously reported' : 'first appearance');
  const act = { opportunity: 1, forecast: 0.9, market_research: 0.9, recompete: 1, teaming: 0.7, protest: 0.6, award: 0.5, modification: 0.4, policy: 0.5 }[i.eventType] ?? 0.1;
  add('actionability', act, `event type ${i.eventType}`);
  const conf = (i.verification === 'government_confirmed' ? 1 : i.verification === 'publisher_reported' ? 0.6 : 0.3) + Math.min(0.4, (i.nSources - 1) * 0.2);
  add('evidence_confidence', conf, `${i.verification}; ${i.nSources} source(s)`);

  const total = Object.values(b).reduce((s, x) => s + x.value * x.weight, 0);
  const wsum = Object.values(b).reduce((s, x) => s + x.weight, 0);
  return { score: Math.round((total / wsum) * 1000) / 10, breakdown: b };
}
