export type SrcName = 'govwin' | 'sam_notice' | 'g2x_forecast' | 'g2x_expiring' | 'imported_list' | 'apfs_forecast' | 'gsa_forecast';
export interface Incumbent {
  name?: string; uei?: string; piid?: string; parentVehicle?: string;
  value?: number | null; valueType?: string; awardDate?: string; endDate?: string; obligations?: number | null; obligationsAsOf?: string; obligationsSource?: string; spendingToDate?: number | null;
  optionsRemaining?: string; source?: string; genId?: string; url?: string;
}
export interface Candidate {
  source: SrcName; sourceId: string; url?: string; updated?: string | null;
  govwinId?: string; solicitationNumber?: string; piid?: string;
  title: string; description?: string; department: string | null; agency: string; subagency: string;
  solDate?: string | null; solBasis?: string; awardDate?: string | null; awardBasis?: string; fiscalYear?: number;
  valueUsd?: number | null; valueType?: string; valueNote?: string;
  setAside?: string; instrument?: string; vehicle?: string; duration?: string; naics?: string; psc?: string; status?: string; stage?: string;
  incumbent?: Incumbent; classHint?: 'confirmed_recompete' | 'likely_recompete' | 'possible_followon' | 'expiring_no_followon' | 'new_requirement' | 'unknown'; classEvidence?: string;
  userRelevant?: boolean; enriched?: boolean; gwTerms?: string[]; fboNotices?: string[];
  other?: string;                      // extra searchable text (analyst notes, requirement, smart tags)
  raw?: unknown;
}
export interface SourceCoverage { source: string; status: 'ok' | 'partial' | 'failed' | 'skipped'; detail: string; fetched?: number; expected?: number; calls?: number }
export interface DiscoverResult { candidates: Candidate[]; coverage: SourceCoverage[]; log: string[] }
