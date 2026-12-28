// Multi-label classification (master prompt §13). Deterministic rules; every label is explainable.
import { getAgency, findAgencies } from './agencies.ts';

export const MARKETS = ['National Security', 'Federal Health', 'Federal Civilian', 'Governmentwide Acquisition', 'Policy and Regulatory', 'Industry and Competitor Intelligence'] as const;
export type MarketCategory = (typeof MARKETS)[number];

export const SECONDARY = ['New Opportunity', 'Recompete', 'Contract Award', 'Contract Modification', 'Protest', 'Procurement Forecast', 'Market Research',
  'Acquisition Policy', 'Agency Leadership', 'Contractor Leadership', 'AI and Emerging Technology', 'Cybersecurity', 'Cloud and Infrastructure',
  'Data and Analytics', 'Digital Modernization', 'Teaming and Partnerships', 'Contract Vehicles'] as const;

const EVENT_TO_SECONDARY: Record<string, string> = {
  award: 'Contract Award', modification: 'Contract Modification', opportunity: 'New Opportunity', recompete: 'Recompete', forecast: 'Procurement Forecast',
  market_research: 'Market Research', protest: 'Protest', policy: 'Acquisition Policy', leadership_agency: 'Agency Leadership',
  leadership_contractor: 'Contractor Leadership', teaming: 'Teaming and Partnerships',
};
const TOPIC_RULES: [RegExp, string][] = [
  [/\b(AI|artificial intelligence|machine learning|generative|LLM|agentic|agents?|computer vision|autonomous|ATR)\b|Super Intelligence/i, 'AI and Emerging Technology'],
  [/\b(cyber|security|zero trust|ISSO|ISSE|SOC\b|vulnerability|COMSEC|information assurance|CMMC|FedRAMP|assessment & authorization|authorization|encryption|post-quantum)\b/i, 'Cybersecurity'],
  [/\b(cloud|infrastructure|hosting|data cent(er|re)|network|telecom|transport|EIS|Azure|AWS|FinOps|DevSecOps platform|virtuali[sz]ation|compute|HPC|high-performance)\b/i, 'Cloud and Infrastructure'],
  [/\b(data|analytics|dashboard|database|business intelligence|BI\b|Power BI|Fabric|surveillance|geospatial|GEOINT|records?)\b/i, 'Data and Analytics'],
  [/\b(moderni[sz]ation|transformation|migration|legacy|replacement|software development|application (support|maintenance|development)|DevSecOps|agile|ServiceNow|ERP|S\/4HANA|EHR|MHS GENESIS|digital)\b/i, 'Digital Modernization'],
  [/\b(IDIQ|BPA|GWAC|MAS\b|schedule|OASIS|Alliant|SEWP|NEXT|vehicle|MAPS|Symphony|BOA|OTA|multiple[- ]award|CIO-SP|STARS)\b/i, 'Contract Vehicles'],
  [/\b(teaming|teaming partners|joint venture|\bJV\b|mentor)\b/i, 'Teaming and Partnerships'],
  [/\b(FAR\b|Federal Acquisition Regulation|NDAA|CAS\b|executive order|acquisition reform|OTAs?\b|rulemaking|OMB memo|GSA OneGov|acquisition leadership)\b/i, 'Acquisition Policy'],
];
const GOVWIDE = /\b(GWAC|MAS\b|Multiple Award Schedule|OASIS|Alliant|SEWP|CIO-SP|STARS III|NEXT BPA|OneGov|FAR overhaul|governmentwide|government-wide|EIS)\b/i;

export interface ClassifyInput { eventType: string; text: string; agencyKeys: string[]; editorialClass?: string }
export function classify(i: ClassifyInput): { market: MarketCategory; categories: string[] } {
  const cats = new Set<string>();
  if (EVENT_TO_SECONDARY[i.eventType]) cats.add(EVENT_TO_SECONDARY[i.eventType]);
  for (const [re, label] of TOPIC_RULES) if (re.test(i.text)) cats.add(label);
  const agencies = i.agencyKeys.map((k) => getAgency(k)).filter(Boolean);
  let market: MarketCategory;
  if (i.eventType === 'policy' || cats.has('Acquisition Policy') && !agencies.length) market = 'Policy and Regulatory';
  else if (GOVWIDE.test(i.text) && (agencies.some((a) => a!.key === 'GSA' || a!.key === 'OMB') || !agencies.length)) market = 'Governmentwide Acquisition';
  else if (i.eventType === 'leadership_contractor' || i.eventType === 'industry' && !agencies.length) market = 'Industry and Competitor Intelligence';
  else if (agencies.length) market = agencies[0]!.market as MarketCategory;
  else if (i.editorialClass === 'Health') market = 'Federal Health';
  else if (i.editorialClass === 'Defense') market = 'National Security';
  else if (i.editorialClass === 'FedCiv') market = 'Federal Civilian';
  else market = 'Industry and Competitor Intelligence';
  return { market, categories: [...cats] };
}
// mention helper used by research
export { findAgencies };
