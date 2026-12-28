// Agency dictionary: canonical names, aliases, parent department, market category and editorial class.
export type Market = 'National Security' | 'Federal Health' | 'Federal Civilian';
export interface AgencyDef { key: string; name: string; aliases: string[]; parent?: string; market: Market }

const H: Market = 'Federal Health', D: Market = 'National Security', C: Market = 'Federal Civilian';
export const AGENCIES: AgencyDef[] = [
  // Health
  { key: 'HHS', name: 'Department of Health and Human Services', aliases: ['HHS', 'Health and Human Services'], market: H },
  { key: 'CMS', name: 'Centers for Medicare & Medicaid Services', aliases: ['CMS'], parent: 'HHS', market: H },
  { key: 'NIH', name: 'National Institutes of Health', aliases: ['NIH'], parent: 'HHS', market: H },
  { key: 'CDC', name: 'Centers for Disease Control and Prevention', aliases: ['CDC'], parent: 'HHS', market: H },
  { key: 'FDA', name: 'Food and Drug Administration', aliases: ['FDA'], parent: 'HHS', market: H },
  { key: 'SAMHSA', name: 'Substance Abuse and Mental Health Services Administration', aliases: ['SAMHSA'], parent: 'HHS', market: H },
  { key: 'HRSA', name: 'Health Resources and Services Administration', aliases: ['HRSA'], parent: 'HHS', market: H },
  { key: 'IHS', name: 'Indian Health Service', aliases: ['IHS'], parent: 'HHS', market: H },
  { key: 'ARPA-H', name: 'Advanced Research Projects Agency for Health', aliases: ['ARPA-H', 'ARPA‑H'], parent: 'HHS', market: H },
  { key: 'ASPR', name: 'Administration for Strategic Preparedness and Response', aliases: ['ASPR'], parent: 'HHS', market: H },
  { key: 'ACF', name: 'Administration for Children and Families', aliases: ['ACF'], parent: 'HHS', market: H },
  { key: 'VA', name: 'Department of Veterans Affairs', aliases: ['VA', 'Veterans Affairs', 'VHA', 'VBA'], market: H },
  { key: 'DHA', name: 'Defense Health Agency', aliases: ['DHA', 'Defense Health Agency'], parent: 'DOD', market: H },
  // Defense / national security
  { key: 'DOD', name: 'Department of Defense / War', aliases: ['DoD', 'DOD', 'DoW', 'DOW', 'Department of War', 'Department of Defense', 'Pentagon'], market: D },
  { key: 'ARMY', name: 'U.S. Army', aliases: ['US Army', 'U.S. Army', 'Army', 'USAISEC', 'INSCOM', 'T2COM', 'US Army Geospatial Center'], parent: 'DOD', market: D },
  { key: 'USACE', name: 'U.S. Army Corps of Engineers', aliases: ['USACE', 'Army Corps of Engineers'], parent: 'ARMY', market: D },
  { key: 'NAVY', name: 'U.S. Navy', aliases: ['US Navy', 'U.S. Navy', 'Navy', 'NIWC', 'NIWC Atlantic', 'NAVWAR', 'NAVSEA', 'NAVAIR', 'NSWC'], parent: 'DOD', market: D },
  { key: 'USMC', name: 'U.S. Marine Corps', aliases: ['USMC', 'Marine Corps', 'US Marine Corps', 'MCAX'], parent: 'DOD', market: D },
  { key: 'USAF', name: 'U.S. Air Force', aliases: ['US Air Force', 'U.S. Air Force', 'Air Force', 'USAF', 'AFRL', 'AFMSA', 'NASIC'], parent: 'DOD', market: D },
  { key: 'USSF', name: 'U.S. Space Force', aliases: ['US Space Force', 'Space Force', 'USSF'], parent: 'DOD', market: D },
  { key: 'DISA', name: 'Defense Information Systems Agency', aliases: ['DISA'], parent: 'DOD', market: D },
  { key: 'MDA', name: 'Missile Defense Agency', aliases: ['MDA', 'Missile Defense Agency'], parent: 'DOD', market: D },
  { key: 'DLA', name: 'Defense Logistics Agency', aliases: ['DLA'], parent: 'DOD', market: D },
  { key: 'NGA', name: 'National Geospatial-Intelligence Agency', aliases: ['NGA'], parent: 'DOD', market: D },
  { key: 'WHS', name: 'Washington Headquarters Services', aliases: ['WHS', 'Washington Headquarters Services'], parent: 'DOD', market: D },
  { key: 'NSA', name: 'National Security Agency', aliases: ['NSA'], parent: 'DOD', market: D },
  { key: 'DIA', name: 'Defense Intelligence Agency', aliases: ['DIA'], parent: 'DOD', market: D },
  { key: 'SOCOM', name: 'U.S. Special Operations Command', aliases: ['SOCOM', 'USSOCOM'], parent: 'DOD', market: D },
  { key: 'USCYBERCOM', name: 'U.S. Cyber Command', aliases: ['USCYBERCOM', 'CYBERCOM', 'Cyber Command'], parent: 'DOD', market: D },
  { key: 'DTIC', name: 'Defense Technical Information Center', aliases: ['DTIC'], parent: 'DOD', market: D },
  // Civilian
  { key: 'DHS', name: 'Department of Homeland Security', aliases: ['DHS', 'Homeland Security', 'Homeland Sec'], market: C },
  { key: 'CBP', name: 'U.S. Customs and Border Protection', aliases: ['CBP'], parent: 'DHS', market: C },
  { key: 'USCIS', name: 'U.S. Citizenship and Immigration Services', aliases: ['USCIS'], parent: 'DHS', market: C },
  { key: 'ICE', name: 'U.S. Immigration and Customs Enforcement', aliases: ['ICE'], parent: 'DHS', market: C },
  { key: 'TSA', name: 'Transportation Security Administration', aliases: ['TSA'], parent: 'DHS', market: C },
  { key: 'USCG', name: 'U.S. Coast Guard', aliases: ['USCG', 'Coast Guard', 'US Coast Guard'], parent: 'DHS', market: C },
  { key: 'FEMA', name: 'Federal Emergency Management Agency', aliases: ['FEMA'], parent: 'DHS', market: C },
  { key: 'USSS', name: 'U.S. Secret Service', aliases: ['USSS', 'Secret Service'], parent: 'DHS', market: C },
  { key: 'CISA', name: 'Cybersecurity and Infrastructure Security Agency', aliases: ['CISA'], parent: 'DHS', market: C },
  { key: 'DHS S&T', name: 'DHS Science and Technology Directorate', aliases: ['DHS S&T', 'S&T'], parent: 'DHS', market: C },
  { key: 'TREASURY', name: 'Department of the Treasury', aliases: ['Treasury', 'Department of the Treasury'], market: C },
  { key: 'IRS', name: 'Internal Revenue Service', aliases: ['IRS'], parent: 'TREASURY', market: C },
  { key: 'DOJ', name: 'Department of Justice', aliases: ['DOJ', 'Department of Justice'], market: C },
  { key: 'FBI', name: 'Federal Bureau of Investigation', aliases: ['FBI'], parent: 'DOJ', market: C },
  { key: 'USMS', name: 'U.S. Marshals Service', aliases: ['USMS'], parent: 'DOJ', market: C },
  { key: 'DEA', name: 'Drug Enforcement Administration', aliases: ['DEA'], parent: 'DOJ', market: C },
  { key: 'ATF', name: 'Bureau of Alcohol, Tobacco, Firearms and Explosives', aliases: ['ATF'], parent: 'DOJ', market: C },
  { key: 'NIJ', name: 'National Institute of Justice', aliases: ['NIJ'], parent: 'DOJ', market: C },
  { key: 'STATE', name: 'Department of State', aliases: ['DOS', 'State Department', 'Department of State'], market: C },
  { key: 'DOC', name: 'Department of Commerce', aliases: ['DOC', 'Department of Commerce'], market: C },
  { key: 'NOAA', name: 'National Oceanic and Atmospheric Administration', aliases: ['NOAA', 'NOAA NMFS', 'NMFS'], parent: 'DOC', market: C },
  { key: 'NIST', name: 'National Institute of Standards and Technology', aliases: ['NIST'], parent: 'DOC', market: C },
  { key: 'CENSUS', name: 'U.S. Census Bureau', aliases: ['Census'], parent: 'DOC', market: C },
  { key: 'GSA', name: 'General Services Administration', aliases: ['GSA', 'GSA FAS'], market: C },
  { key: 'USDA', name: 'Department of Agriculture', aliases: ['USDA', 'USDA Rural Development'], market: C },
  { key: 'DOT', name: 'Department of Transportation', aliases: ['DOT'], market: C },
  { key: 'FAA', name: 'Federal Aviation Administration', aliases: ['FAA'], parent: 'DOT', market: C },
  { key: 'EPA', name: 'Environmental Protection Agency', aliases: ['EPA'], market: C },
  { key: 'DOE', name: 'Department of Energy', aliases: ['DOE'], market: C },
  { key: 'DOL', name: 'Department of Labor', aliases: ['DOL'], market: C },
  { key: 'ED', name: 'Department of Education', aliases: ['ED'], market: C },
  { key: 'SSA', name: 'Social Security Administration', aliases: ['SSA'], market: C },
  { key: 'HUD', name: 'Department of Housing and Urban Development', aliases: ['HUD'], market: C },
  { key: 'DOI', name: 'Department of the Interior', aliases: ['DOI', 'Department of the Interior'], market: C },
  { key: 'NASA', name: 'National Aeronautics and Space Administration', aliases: ['NASA'], market: C },
  { key: 'FCC', name: 'Federal Communications Commission', aliases: ['FCC'], market: C },
  { key: 'NRC', name: 'Nuclear Regulatory Commission', aliases: ['NRC'], market: C },
  { key: 'OPM', name: 'Office of Personnel Management', aliases: ['OPM'], market: C },
  { key: 'SBA', name: 'Small Business Administration', aliases: ['SBA'], market: C },
  { key: 'FLRA', name: 'Federal Labor Relations Authority', aliases: ['FLRA'], market: C },
  { key: 'MCC', name: 'Millennium Challenge Corporation', aliases: ['MCC', 'Millennium Challenge Corp', 'Millennium Challenge Corporation'], market: C },
  { key: 'SELECTIVE SERVICE', name: 'Selective Service System', aliases: ['Selective Service'], market: C },
  { key: 'USAC', name: 'Universal Service Administrative Company', aliases: ['USAC'], parent: 'FCC', market: C },
  { key: 'OMB', name: 'Office of Management and Budget', aliases: ['OMB'], market: C },
  { key: 'GAO', name: 'Government Accountability Office', aliases: ['GAO'], market: C },
];

const byKey = new Map(AGENCIES.map((a) => [a.key, a]));
export const getAgency = (key: string) => byKey.get(key);

// alias → def; longest alias first so "US Air Force" wins over "Air Force" and "DHS S&T" over "DHS".
const aliasIndex = AGENCIES.flatMap((a) => [a.key, ...a.aliases].map((al) => ({ al, a })))
  .sort((x, y) => y.al.length - x.al.length);

function esc(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
const aliasRegexes = aliasIndex.map(({ al, a }) => ({ a, al, re: new RegExp(`(^|[^A-Za-z0-9])${esc(al)}(?![A-Za-z0-9])`, al === al.toUpperCase() && al.length <= 5 ? '' : 'i') }));

/** Find agencies mentioned in text; returns defs in order of appearance (leftmost first, no overlaps). */
export function findAgencies(text: string): AgencyDef[] {
  const hits: { idx: number; len: number; a: AgencyDef }[] = [];
  for (const { a, al, re } of aliasRegexes) {
    const m = re.exec(text);
    if (!m) continue;
    const idx = m.index + m[1].length;
    if (hits.some((h) => idx < h.idx + h.len && idx + al.length > h.idx)) continue;
    hits.push({ idx, len: al.length, a });
  }
  const seen = new Set<string>();
  return hits.sort((x, y) => x.idx - y.idx).map((h) => h.a).filter((a) => !seen.has(a.key) && !!seen.add(a.key));
}

export function topLevel(a: AgencyDef): AgencyDef {
  let cur = a;
  while (cur.parent && byKey.get(cur.parent)) cur = byKey.get(cur.parent)!;
  return cur;
}

export function agencyFamily(a: AgencyDef | undefined): string[] {
  const out: string[] = [];
  let cur = a;
  while (cur) { out.push(cur.key); cur = cur.parent ? byKey.get(cur.parent) : undefined; }
  return out;
}
