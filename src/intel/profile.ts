import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// Company capability profile (optional, separate from the core engine). The profile is read from a config file; it never asserts contract vehicles or past performance.
// Verified statements/vehicles/target agencies can be imported later from approved company documents.
export interface CapabilityArea { id: string; label: string; patterns: RegExp[] }
export interface CompanyProfile { name: string; capabilities: CapabilityArea[]; targetAgencies: string[]; verifiedVehicles: string[]; pastPerformance: string[] }

/** Your company profile: config/company.json (copy config/company.example.json), or FIH_COMPANY_FILE. Without one, a neutral IT-services example is used. */
function loadProfile(): CompanyProfile {
  const file = process.env.FIH_COMPANY_FILE ?? join(import.meta.dirname, '../../config/company.json');
  const path = existsSync(file) ? file : join(import.meta.dirname, '../../config/company.example.json');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  return { ...raw, capabilities: raw.capabilities.map((c: { id: string; label: string; pattern: string }) => ({ id: c.id, label: c.label, patterns: [new RegExp(`\\b(${c.pattern})\\b`, 'i')] })) };
}
export const COMPANY: CompanyProfile = loadProfile();

export interface FitResult { fit: number; matched: string[]; targetAgency: boolean; note: string }
export function companyFit(text: string, agencyKeys: string[], profile: CompanyProfile = COMPANY): FitResult {
  const matched = profile.capabilities.filter((c) => c.patterns.some((p) => p.test(text))).map((c) => c.label);
  const target = agencyKeys.some((k) => profile.targetAgencies.includes(k));
  const fit = Math.min(1, matched.length / 3) * 0.7 + (target ? 0.3 : 0);
  return { fit: Math.round(fit * 100) / 100, matched, targetAgency: target, note: 'Capability match is keyword-based and indicative only; vehicle eligibility and past-performance fit require verified company data.' };
}
