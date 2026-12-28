// Capture qualification: explainable, configurable weights; never overrides hard eligibility; unknowns are labelled, not guessed.
import { companyFit } from '../intel/profile.ts';

export type Eligibility = 'prime eligible' | 'subcontract/teaming candidate' | 'ineligible' | 'unknown';
export interface Component { key: string; label: string; weight: number; score: number; verified: boolean; note: string }
export interface Capture { total: number; priority: string; eligibility: Eligibility; mode: string; components: Component[]; missing: string[]; confidence: 'high' | 'medium' | 'low' }
export interface CaptureInput {
  title: string; text: string; relevance: number; agencyKeys: string[]; solDate?: string | null; awardDate?: string | null; fiscalYear?: number; valueUsd?: number | null;
  setAside?: string | null; instrument?: string | null; vehicle?: string | null; classification: string; incumbentName?: string | null; today: string; basisIsEstimate?: boolean;
}
export interface CaptureConfig { weights: Record<string, number>; certifications: string[]; vehicles: string[]; pastPerformance: { title: string; agency?: string; keywords?: string[] }[]; companyName?: string }
const RESTRICTED: [RegExp, string][] = [[/8\(a\)|8a\b/i, '8(a)'], [/sdvosb|service[- ]disabled/i, 'SDVOSB'], [/hubzone/i, 'HUBZone'], [/wosb|wom[ae]n[- ]owned/i, 'WOSB'], [/veteran/i, 'VOSB'], [/total small business|small bus(iness)?\.? set[- ]aside|set[- ]aside.*small/i, 'Small Business']];

const monthsBetween = (a: string, b: string) => (new Date(b).getTime() - new Date(a).getTime()) / (30.44 * 864e5);
export function valueScore(v?: number | null): number { if (!v || v <= 0) return 40; const m = v / 1e6; return Math.round(Math.min(90, 25 + 18 * Math.log10(Math.max(m, 0.1) + 1) * 2)); }
export function timingScore(i: { solDate?: string | null; awardDate?: string | null; fiscalYear?: number; today: string }): { s: number; note: string } {
  const d = i.solDate ?? i.awardDate ?? (i.fiscalYear ? `${i.fiscalYear - 1}-10-01` : null);
  if (!d) return { s: 35, note: 'no release/award date known' };
  const m = monthsBetween(i.today, d);
  if (m < 0) return { s: 50, note: `date ${d} already passed (slipped or released)` };
  return { s: m <= 6 ? 90 : m <= 12 ? 80 : m <= 18 ? 60 : 45, note: `${m.toFixed(0)} months out` };
}

export function assess(i: CaptureInput, cfg: CaptureConfig): Capture {
  const missing: string[] = []; const comps: Component[] = [];
  const add = (key: string, label: string, score: number, verified: boolean, note: string) => { comps.push({ key, label, weight: cfg.weights[key] ?? 0, score: Math.round(score), verified, note }); if (!verified) missing.push(`${label}: ${note}`); };
  // eligibility (hard gates first)
  let elig: Eligibility = 'unknown'; let eligNotes: string[] = [];
  const restr = RESTRICTED.find(([re]) => re.test(i.setAside ?? ''))?.[1];
  let setAsideScore = 50, setAsideVerified = false, setAsideNote = 'set-aside not stated or company certifications not configured';
  if (!i.setAside) { setAsideNote = 'competition type unknown'; }
  else if (!restr) { setAsideScore = 85; setAsideVerified = true; setAsideNote = `unrestricted (${i.setAside})`; }
  else if (!cfg.certifications.length) { setAsideNote = `restricted (${restr}) and company certifications are not configured`; }
  else if (cfg.certifications.some((c) => c.toLowerCase().includes(restr.toLowerCase()) || restr.toLowerCase().includes(c.toLowerCase()))) { setAsideScore = 100; setAsideVerified = true; setAsideNote = `restricted (${restr}); company holds ${restr}`; elig = 'prime eligible'; }
  else { setAsideScore = 0; setAsideVerified = true; setAsideNote = `restricted (${restr}); company does not hold it`; elig = 'ineligible'; eligNotes.push(setAsideNote); }
  // vehicle
  const ti = /task|order|bpa|gwac|idiq|multiple/i.test(`${i.instrument ?? ''} ${i.vehicle ?? ''}`) && !!i.vehicle;
  let vehScore = 55, vehVerified = false, vehNote = 'vehicle not stated';
  if (i.vehicle) {
    if (!cfg.vehicles.length) { vehNote = `vehicle "${i.vehicle}" — company vehicles not configured (no verified vehicle repository)`; }
    else if (cfg.vehicles.some((v) => i.vehicle!.toLowerCase().includes(v.toLowerCase()))) { vehScore = 100; vehVerified = true; vehNote = `on verified vehicle (${i.vehicle})`; if (elig !== 'ineligible') elig = 'prime eligible'; }
    else if (ti) { vehScore = 15; vehVerified = true; vehNote = `competed on "${i.vehicle}", not among verified company vehicles`; if (elig !== 'ineligible') elig = 'subcontract/teaming candidate'; }
  } else if (/standalone|definitive/i.test(i.instrument ?? '')) { vehScore = 80; vehVerified = true; vehNote = 'standalone/open competition'; }
  // past performance (approved repository only)
  const pp = cfg.pastPerformance.filter((p) => (p.keywords ?? [p.title]).some((k) => new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(i.text)) || (p.agency && i.agencyKeys.includes(p.agency)));
  const ppScore = cfg.pastPerformance.length ? Math.min(100, 30 + pp.length * 35) : 50;
  // mission fit: keyword relevance + capability profile
  const fit = companyFit(i.text, i.agencyKeys);
  const mission = 0.65 * i.relevance + 0.35 * fit.fit * 100;
  // competitive
  const cls = i.classification;
  const isUs = !!i.incumbentName && cfg.companyName && i.incumbentName.toLowerCase().includes(cfg.companyName.toLowerCase());
  const comp = isUs ? { s: 95, n: 'company is the incumbent' } : cls === 'confirmed_recompete' ? { s: 40, n: `incumbent ${i.incumbentName ?? 'identified'} has position` } : cls === 'new_requirement' ? { s: 75, n: 'new requirement (no incumbent advantage)' } : cls === 'likely_recompete' || cls === 'possible_followon' ? { s: 50, n: 'possible incumbent advantage; unconfirmed' } : { s: 55, n: 'competitive position unknown' };
  const t = timingScore(i);
  add('pastPerformance', 'Past performance alignment', ppScore, cfg.pastPerformance.length > 0, cfg.pastPerformance.length ? (pp.length ? `${pp.length} verified past performance(s) align` : 'no verified past performance aligns') : 'no approved past-performance repository connected');
  add('missionFit', 'Mission/technical fit', mission, true, `keyword relevance ${i.relevance}; profile capabilities: ${fit.matched.join(', ') || 'none matched'}`);
  add('vehicle', 'Contract vehicle eligibility', vehScore, vehVerified, vehNote);
  add('competitive', 'Incumbent/competitive position', comp.s, cls !== 'unknown', comp.n);
  add('value', 'Estimated value', valueScore(i.valueUsd), !!i.valueUsd, i.valueUsd ? 'estimate (not obligation); low weight by design' : 'value unknown');
  add('timing', 'Procurement timing', t.s, !!(i.solDate || i.awardDate), t.note);
  add('setAside', 'Set-aside/eligibility', setAsideScore, setAsideVerified, setAsideNote);
  const wsum = comps.reduce((a, c) => a + c.weight, 0) || 1;
  const total = Math.round(comps.reduce((a, c) => a + c.score * c.weight, 0) / wsum);
  const verifiedShare = comps.filter((c) => c.verified).reduce((a, c) => a + c.weight, 0) / wsum;
  const confidence: Capture['confidence'] = verifiedShare >= 0.7 ? 'high' : verifiedShare >= 0.45 ? 'medium' : 'low';
  const base = total >= 70 ? 'High' : total >= 55 ? 'Medium' : total >= 40 ? 'Low' : 'Watch';
  const priority = elig === 'ineligible' ? 'Not pursuable (ineligible)' : confidence === 'low' && base === 'High' ? 'High (unverified inputs)' : base;
  const mode = elig === 'prime eligible' ? 'Prime' : elig === 'subcontract/teaming candidate' ? 'Subcontract / teaming' : elig === 'ineligible' ? 'None (ineligible)' : 'Undetermined — verify eligibility';
  return { total, priority, eligibility: elig, mode, components: comps, missing, confidence };
}
