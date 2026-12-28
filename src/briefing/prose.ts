// Template-driven analytical prose. Every sentence is grounded in structured fields of the development;
// nothing is claimed beyond what the record supports. Analytical statements are labelled by section, not by tone.
import type { DevRow } from '../intel/query.ts';
import { fmtUsdShort } from '../research/types.ts';
import { getAgency } from '../intel/agencies.ts';

const COMPETITORS = /\b(Peraton|Leidos|Accenture|Booz Allen|SAIC|GDIT|CACI|ManTech|Deloitte|Palantir|Maximus|ICF|Guidehouse|Carahsoft|Northrop|Raytheon|Lockheed|IBM|Oracle)\b/i;

export const agencyLabel = (d: DevRow) => d.agency_keys?.length ? d.agency_keys.map((k) => getAgency(k)?.key ?? k).slice(0, 2).join(' / ') : (d.agency_text ?? '');
export const valueLabel = (d: DevRow) => d.headline_value ? `${fmtUsdShort(Number(d.headline_value))} (as published; ceiling vs. obligation not stated)` : undefined;

export function whatHappened(d: DevRow): string {
  const ag = agencyLabel(d);
  const val = d.headline_value ? ` — ${fmtUsdShort(Number(d.headline_value))} headline value` : '';
  const title = d.title_text ? d.title_text.replace(/\s+/g, ' ') : d.headline;
  switch (d.event_type) {
    case 'award': return d.awardee_text ? `${d.awardee_text} was reported as winning ${ag ? ag + ' ' : ''}“${title}”${val}.` : `Reported award${ag ? ' at ' + ag : ''}: ${d.headline}${d.headline_value ? '' : ''} (awardee(s) not itemized in the headline).`;
    case 'modification': return `${d.awardee_text ?? 'The incumbent'} received a modification on ${ag ? ag + ' ' : ''}“${title}”${val}.`;
    case 'opportunity': return `${ag} posted “${title}”${d.identifiers[0] ? ` (${d.identifiers[0]})` : ''}${d.stage && d.stage !== 'open' ? ` at the ${d.stage.replace('_', ' ')} stage` : ''}.`;
    case 'forecast': return `${ag} updated its procurement forecast for “${title}”${val}.`;
    case 'market_research': return `${ag} opened market research on “${title}”.`;
    case 'recompete': return `${ag} signalled a recompete for “${title}”.`;
    case 'protest': return `A protest was ${d.protest_status ?? 'reported'} against ${ag || 'an agency'} procurement “${title}”${val}.`;
    case 'policy': return d.headline.replace(/\s+/g, ' ');
    case 'leadership_agency': return `${d.headline}`;
    case 'leadership_contractor': return `${d.headline}`;
    default: return d.headline;
  }
}

export function whyItMatters(d: DevRow): string {
  const v = d.headline_value ? Number(d.headline_value) : 0;
  const cats = d.categories ?? [];
  const bits: string[] = [];
  switch (d.event_type) {
    case 'award':
    case 'modification': {
      if (d.awardee_text && COMPETITORS.test(d.awardee_text)) bits.push(`${d.awardee_text} is a tracked competitor, so this extends its position at ${agencyLabel(d) || 'the agency'}.`);
      else if (d.awardee_text) bits.push(`Identifies ${d.awardee_text} as a current performer at ${agencyLabel(d) || 'the agency'} for this requirement.`);
      if (v >= 1e8) bits.push('Large award: expect subcontracting and teaming demand, and a possible protest within the GAO filing window.');
      else if (d.event_type === 'award') bits.push('Awards reset the incumbent for the requirement and start the clock toward option exercises and eventual recompete.');
      if (cats.includes('Contract Vehicles')) bits.push('Placement on or through a contract vehicle shows which channels the agency is using.');
      break;
    }
    case 'opportunity': bits.push('Open or imminent work in a target market; vehicle eligibility, set-aside status and incumbent position determine bid/no-bid.'); break;
    case 'market_research': bits.push('Early-stage input shapes requirements, contract type and set-aside decisions; responding is the lowest-cost way to influence the eventual solicitation.'); break;
    case 'forecast': bits.push('Forecast items give the longest lead time to build capture plans before a solicitation is released.'); break;
    case 'recompete': bits.push('A recompete opens incumbent-displacement or defence positioning, depending on whether you hold the work.'); break;
    case 'protest': bits.push('A protest can stay award or performance, delaying transition and opening or closing teaming windows; outcomes also signal evaluation expectations.'); break;
    case 'policy': bits.push('Acquisition-policy changes alter compliance, pricing and vehicle strategy across pursuits, not just one program.'); break;
    case 'leadership_agency': bits.push('New decision makers reset relationships and can shift priorities; refresh stakeholder maps.'); break;
    case 'leadership_contractor': bits.push('Competitor and partner leadership moves indicate where rivals are investing capture and growth effort.'); break;
    case 'event': bits.push('A dated forum for agency engagement or market intelligence.'); break;
    default: bits.push('Contextual industry signal.');
  }
  if (cats.includes('AI and Emerging Technology')) bits.push('AI-related demand is a stated growth priority.');
  else if (cats.includes('Cybersecurity')) bits.push('Cybersecurity demand remains durable across civilian and defence buyers.');
  return bits.join(' ');
}

export function watchNext(d: DevRow): string {
  switch (d.event_type) {
    case 'award': return d.verification === 'government_confirmed' ? 'Track option exercises, modifications and the period-of-performance end date.' : 'Confirm the award number and obligated amount in USAspending/FPDS once posted; watch for a protest.';
    case 'modification': return 'Compare cumulative obligation to ceiling; watch for follow-on or recompete signals.';
    case 'opportunity': return `Verify dates and amendments in SAM.gov${d.identifiers[0] ? ` (${d.identifiers[0]})` : ''}; decide bid/no-bid and teaming.`;
    case 'market_research': return 'Check the response deadline and consider submitting a capability statement.';
    case 'forecast': return 'Watch for the sources-sought or pre-solicitation notice and incumbent identification.';
    case 'protest': return 'Track the GAO docket; decisions are due within 100 days of filing.';
    case 'policy': return 'Assess impact on active pursuits; watch for agency implementation guidance.';
    case 'leadership_agency': return 'Watch for early statements of priorities and organizational changes.';
    case 'event': return 'Register and plan attendance if the agency or topic is in your target set.';
    default: return 'Monitor for follow-on reporting.';
  }
}

export const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/** Extract a calendar date from event-style text such as "… – Oct 21", "Nov 18-19", "Dec. 8-9" relative to a reference date. */
export function parseEventDate(text: string, ref: Date): string | null {
  const m = /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:\s?-\s?(\d{1,2}))?(?:,\s*(\d{4}))?/i.exec(text);
  if (!m) return null;
  const mo = MONTHS.indexOf(m[1].toLowerCase().slice(0, 3));
  let y = m[4] ? +m[4] : ref.getUTCFullYear();
  const d = new Date(Date.UTC(y, mo, +m[2]));
  if (!m[4] && d.getTime() < ref.getTime() - 30 * 864e5) y++;
  return new Date(Date.UTC(y, mo, +m[2])).toISOString().slice(0, 10);
}
