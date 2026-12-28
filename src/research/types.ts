export type Verification = 'government_confirmed' | 'publisher_reported' | 'analytical' | 'unverified';
export type MoneyKind = 'obligation' | 'ceiling' | 'total_potential' | 'award_value' | 'base_exercised' | 'headline_unspecified';

export interface Citation { n: number; label: string; url?: string; source: string; retrievedAt?: string; kind: 'government' | 'publisher' | 'analysis' }
export interface Fact { label: string; value: string; money?: MoneyKind; asOf?: string; cite: number[]; verification: Verification }
export interface ToolTrace { tool: string; args: unknown; ok: boolean; note?: string; ms: number; count?: number }
export interface Focus { type: 'contract' | 'development' | 'agency' | 'company' | 'topic'; piid?: string; genId?: string; agency?: string; subAgency?: string; topic?: string; keywords?: string[]; company?: string; developmentId?: number; label: string }

export interface Answer {
  direct: string;
  facts: Fact[];
  details?: string[];                       // additional markdown bullet lines
  table?: { headers: string[]; rows: string[][]; refs?: (string | null)[] };       // refs[i]: award id that opens the award detail when row i is clicked
  citations: Citation[];
  caveats: string[];
  confidence: 'high' | 'medium' | 'low';
  verification: Verification;
  trace: ToolTrace[];
  focus?: Focus;
  followUps: string[];
  sources: { name: string; status: 'used' | 'unavailable' | 'empty'; note?: string; refreshedAt?: string }[];
  intent: string;
}

export const fmtUsd = (n: number | null | undefined, dp = 2): string =>
  n == null ? 'not reported' : (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: dp, maximumFractionDigits: dp });
export const fmtUsdShort = (n: number): string => n >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(0)}K` : `$${n.toFixed(0)}`;
export const MONEY_LABEL: Record<MoneyKind, string> = {
  obligation: 'cumulative obligation', ceiling: 'ceiling (all options)', total_potential: 'total potential value', award_value: 'award value',
  base_exercised: 'base + exercised options', headline_unspecified: 'headline value (type not stated by publisher)',
};

/** The structured meaning of the previous question in a session, so a follow-up ("do they have work at State?") can inherit what it leaves out. */
export interface StoredQuery { intent: string; company?: string; agencyKeys: string[]; theme?: string; topic?: string; officeTerms: string[]; keywords: string[]; activeOnly?: boolean; since?: string; until?: string; windowLabel?: string; minValue?: number; raw: string }
export interface StoredRefs { ids: (string | null)[]; labels: string[]; amounts: (number | null)[] }
