// Source → Candidate normalisation. GovWin money fields are in THOUSANDS of dollars (oppValue, estimatedValue); dates are kept as given (ET).
import type { Candidate, Incumbent } from './types.ts';
import { normalizeOrg } from './scope.ts';

export const stripHtml = (s: unknown) => String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
export const toDate = (v: unknown): string | null => { const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(v ?? '')); return m ? m[1] : null; };
const bool = (v: unknown) => String(v).toLowerCase() === 'true';
/** GovWin money is in thousands of dollars; "0" means "not estimated", not zero dollars. */
const k = (v: unknown) => { const n = Number(String(v ?? '').replace(/[$,]/g, '')); return Number.isFinite(n) && String(v ?? '').trim() !== '' && n > 0 ? n * 1000 : null; };
const UNKNOWN = /^(undetermined|tbd|to be determined|unknown|n\/a|none|)$/i;
const known = (v: unknown): string | undefined => { const t = String(v ?? '').trim(); return t && !UNKNOWN.test(t) ? t : undefined; };

export function dateBasis(d: any): { date: string | null; basis: string } {
  if (!d) return { date: null, basis: 'unknown' };
  const date = toDate(typeof d === 'object' ? d.value : d);
  if (!date) return { date: null, basis: 'unknown' };
  if (typeof d === 'object') return { date, basis: bool(d.govtEstimate) ? 'government_estimate' : bool(d.deltekEstimate) ? 'deltek_estimate' : 'government' };
  return { date, basis: 'unknown' };
}
export function normSol(s?: string | null): string | null {
  const x = String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return x.length >= 6 && !/^(TBD|NONE|NA|N\/A|UNKNOWN|0+)$/.test(x) ? x : null;
}
const INSTR: [RegExp, string][] = [[/task|delivery order|\bTO\b|\bDO\b/i, 'Task Order'], [/gwac/i, 'GWAC'], [/\bidiq\b|indefinite/i, 'IDIQ'], [/\bbpa\b|blanket purchase/i, 'BPA'], [/\bmac\b|multiple award/i, 'Multiple-Award Contract'], [/\bota\b|other transaction/i, 'OTA'], [/definitive|standalone|stand-alone/i, 'Standalone contract']];
export const instrumentOf = (s?: string | null) => { const t = String(s ?? ''); return t ? INSTR.find(([re]) => re.test(t))?.[1] ?? t : undefined; };

const RECOMPETE_RE = /\b(re-?compete|recompetition|follow[- ]?on|successor to|incumbent|current contract (expires|ends)|replaces? (the )?(existing|current)|bridge (contract|extension))\b/i;
const NEW_RE = /\bnew (requirement|start|program|effort|capability)\b|\bno incumbent\b/i;
export function classHint(text: string): Pick<Candidate, 'classHint' | 'classEvidence'> {
  const m = RECOMPETE_RE.exec(text); if (m) return { classHint: 'likely_recompete', classEvidence: `source text mentions "${m[0]}"` };
  const n = NEW_RE.exec(text); if (n) return { classHint: 'new_requirement', classEvidence: `source text says "${n[0]}"` };
  return { classHint: 'unknown' };
}

/** GovWin opportunity object (list or detail response) → Candidate. `orgPath` = hierarchy titles of the entity the search was scoped to. */
const titleCase = (t: string) => t.toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\b(Of|And|The|For|In)\b/g, (m) => m.toLowerCase());
export function fromGovWin(o: any, orgPath: string[] = []): Candidate {
  const sol = dateBasis(o.solicitationDate), aw = dateBasis(o.awardDate ?? o.pAwardDate);
  const org = normalizeOrg(...orgPath, o.govEntity?.title);
  const analyst = stripHtml(o.procurement);
  const desc = stripHtml(o.description);
  const comp = Array.isArray(o.competitionTypes) ? o.competitionTypes.map((c: any) => known(c.title)).filter(Boolean).join('; ') || undefined : undefined;
  const id = String(o.id);
  return {
    source: 'govwin', sourceId: id, govwinId: id, updated: o.updateDate ?? null,
    url: o.links?.webHref?.href ?? (o.iqOppId ? `https://iq.govwin.com/neo/opportunity/view/${o.iqOppId}` : undefined),
    solicitationNumber: o.solicitationNumber ? String(o.solicitationNumber) : undefined,
    title: String(o.title ?? id), description: desc,
    department: org.department, agency: /unspecified/i.test(org.agency) && orgPath[1] ? titleCase(orgPath[1]) : org.agency || String(o.govEntity?.title ?? ''), subagency: org.subagency || (known(o.govEntity?.title) && !/unspecified/i.test(org.agency) ? titleCase(String(o.govEntity.title)) : ''),
    solDate: sol.date, solBasis: sol.basis, awardDate: aw.date, awardBasis: aw.basis,
    valueUsd: k(o.oppValue), valueType: k(o.oppValue) != null ? 'forecast (GovWin est., total incl. options)' : undefined, valueNote: k(o.oppValue) != null ? 'GovWin oppValue (thousands of USD); an estimate, not an obligation' : undefined,
    setAside: comp, instrument: instrumentOf(known(o.typeOfAward)), duration: known(o.duration) && !/^award\b/i.test(String(o.duration)) ? String(o.duration).trim() : undefined,
    naics: o.primaryNAICS?.id ? String(o.primaryNAICS.id) : undefined, psc: o.classificationCodeDesc ? String(o.classificationCodeDesc) : undefined, status: o.status ? String(o.status) : undefined, stage: String(o.type ?? ''),
    other: [analyst, o.primaryRequirement, o.programActivity, o.smartTag].filter(Boolean).join(' • '),
    ...classHint(`${analyst} ${desc}`), raw: o,
  };
}

/** GovWin /contracts entries are the contract(s) GovWin links to the opportunity (the current/predecessor contract). The live API carries no `incumbent` flag,
 *  so these are evidence of a recompete, not proof: classification is decided by the caller (likely vs confirmed). `company` is an ARRAY of {id,name}. */
export function incumbentFromContracts(contracts: any[]): { incumbent?: Incumbent; related: number } {
  const c = [...contracts].sort((a, b) => String(b.expirationDate ?? '').localeCompare(String(a.expirationDate ?? '')))[0];
  if (!c) return { related: 0 };
  const cos = (Array.isArray(c.company) ? c.company : c.company ? [c.company] : []).filter((x: any) => x?.name);
  const to = c.taskOrderNumber ? String(c.taskOrderNumber).trim() : '', cn = c.contractNumber != null ? String(c.contractNumber).trim() : '';
  return { related: contracts.length, incumbent: {
    name: cos.map((x: any) => x.name).join('; ') || undefined, piid: to || cn || undefined, parentVehicle: to && cn ? cn : undefined,
    value: k(c.estimatedValue), valueType: 'GovWin estimated value, base + options (not obligations)',
    awardDate: toDate(c.awardDate) ?? undefined, endDate: toDate(c.expirationDate) ?? undefined, source: 'GovWin contracts (linked to the opportunity)',
  } };
}
/** Milestones → dates and a source-stated cancellation. Real labels seen: "Solicitation Release", "Award Date", "Presolicitation", "Draft", "Responses",
 *  "Sources Sought / RFI / Market Research", "Justification and Approval", "Deleted / Canceled", "Contracts Start Date". */
export function datesFromMilestones(ms: any[]): { sol?: ReturnType<typeof dateBasis>; award?: ReturnType<typeof dateBasis>; canceled?: string } {
  const pick = (re: RegExp) => { const m = ms.filter((x) => re.test(String(x.labelName ?? '').trim())).sort((a, b) => String(a.mileStoneDate).localeCompare(String(b.mileStoneDate)))[0]; return m ? dateBasis({ value: m.mileStoneDate, deltekEstimate: m.deltekEstimate, govtEstimate: m.govtEstimate }) : undefined; };
  const c = ms.find((x) => /deleted|cancel/i.test(String(x.labelName ?? '')));
  return { sol: pick(/^solicitation release/i), award: pick(/^award date/i), canceled: c ? `${String(c.labelName).trim()} ${toDate(c.mileStoneDate) ?? ''}`.trim() : undefined };
}
