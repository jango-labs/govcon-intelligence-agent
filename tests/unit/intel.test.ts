import { describe, it, expect } from 'vitest';
import { classify } from '../../src/intel/classify.ts';
import { scoreDevelopment, DEFAULT_WEIGHTS } from '../../src/intel/score.ts';
import { compare, sameAwardee, sigTokens, jaccard } from '../../src/intel/dedupe.ts';
import { findAgencies, getAgency, agencyFamily } from '../../src/intel/agencies.ts';
import { companyFit, COMPANY } from '../../src/intel/profile.ts';
import { redact as redactLog } from '../../src/util/log.ts';
import { parseEventDate } from '../../src/briefing/prose.ts';
import { parseRss } from '../../src/connectors/gao.ts';

describe('agency resolution', () => {
  it('resolves sub-agencies, aliases and families', () => {
    expect(findAgencies('DHS USSS Law Enforcement').map((a) => a.key)).toEqual(['DHS', 'USSS']);
    expect(findAgencies('US Air Force Combat ID').map((a) => a.key)).toEqual(['USAF']);
    expect(agencyFamily(getAgency('FBI'))).toEqual(['FBI', 'DOJ']);
    expect(findAgencies('The state of the market')).toEqual([]);          // common words are not agencies
  });
});
describe('classification', () => {
  it('assigns market and multiple secondary categories', () => {
    const c = classify({ eventType: 'award', text: 'Zero trust cybersecurity cloud migration IDIQ', agencyKeys: ['VA'] });
    expect(c.market).toBe('Federal Health'); expect(c.categories).toEqual(expect.arrayContaining(['Contract Award', 'Cybersecurity', 'Cloud and Infrastructure', 'Digital Modernization', 'Contract Vehicles']));
    expect(classify({ eventType: 'policy', text: 'FAR overhaul', agencyKeys: [] }).market).toBe('Policy and Regulatory');
    expect(classify({ eventType: 'award', text: 'GSA names awardees on NEXT BPA GWAC', agencyKeys: ['GSA'] }).market).toBe('Governmentwide Acquisition');
    expect(classify({ eventType: 'leadership_contractor', text: 'Maximus appoints VP', agencyKeys: [] }).market).toBe('Industry and Competitor Intelligence');
  });
});
describe('scoring', () => {
  const base = { eventType: 'award', text: 'AI cloud modernization platform', agencyKeys: ['VA'], value: 300e6, nSources: 1, verification: 'publisher_reported', categories: [] as string[] };
  it('is explainable and monotone in value, agency priority and corroboration', () => {
    const a = scoreDevelopment(base); expect(Object.keys(a.breakdown).sort()).toEqual(Object.keys(DEFAULT_WEIGHTS).sort());
    expect(scoreDevelopment({ ...base, value: 5e6 }).score).toBeLessThan(a.score);
    expect(scoreDevelopment({ ...base, agencyKeys: ['NASA'] }).score).toBeLessThan(a.score);
    expect(scoreDevelopment({ ...base, nSources: 3 }).score).toBeGreaterThan(a.score);
    expect(scoreDevelopment({ ...base, verification: 'government_confirmed' }).score).toBeGreaterThan(a.score);
  });
  it('honors adjustable weights', () => {
    const hi = scoreDevelopment(base, { ...DEFAULT_WEIGHTS, contract_value: 100 }).score; const lo = scoreDevelopment(base, { ...DEFAULT_WEIGHTS, contract_value: 0 }).score; expect(hi).not.toBe(lo);
  });
  it('deprioritizes jobs and low-value services but not agencies outside the priority list entirely', () => {
    expect(scoreDevelopment({ ...base, eventType: 'job', value: null }).score).toBeLessThan(scoreDevelopment(base).score);
    expect(scoreDevelopment({ ...base, agencyKeys: ['NASA'], value: null }).score).toBeGreaterThan(0);
  });
  it('urgency rises as a deadline nears', () => {
    const now = new Date('2026-10-01'); const near = scoreDevelopment({ ...base, eventType: 'opportunity', deadline: new Date('2026-10-05') , now }); const far = scoreDevelopment({ ...base, eventType: 'opportunity', deadline: new Date('2026-12-30'), now });
    expect(near.breakdown.urgency.value).toBeGreaterThan(far.breakdown.urgency.value);
  });
});
describe('deduplication decisions', () => {
  const m = (o: any) => ({ eventType: 'award', headline: '', agencyKeys: [], identifiers: [], ...o });
  it('merges on shared identifiers and distinguishes exact duplicates from related events', () => {
    expect(compare(m({ identifiers: ['X1'], eventType: 'award' }), m({ identifiers: ['X1'], eventType: 'award' })).kind).toBe('merge');
    expect(compare(m({ identifiers: ['X1'], eventType: 'protest' }), m({ identifiers: ['X1'], eventType: 'award' })).kind).toBe('related');
  });
  it('merges same awardee + value + agency family across sources but not different values', () => {
    const a = m({ awardee: 'Peraton', value: 167e6, agencyKeys: ['DOJ'], headline: 'Peraton grabs DOJ ISSO support' }), b = m({ awardee: 'Peraton Inc.', value: 167e6, agencyKeys: ['FBI'], headline: 'FBI Peraton wins ISSO' });
    expect(compare(a, b).kind).toBe('merge'); expect(compare(a, { ...b, value: 20e6 }).kind).not.toBe('merge');
  });
  it('never merges two distinct items from the same source on a weak match', () => {
    const a = m({ awardee: 'Acme', agencyKeys: ['VA'], headline: 'Acme wins VA WordPress platform hosting', titleText: 'WordPress platform hosting maintenance' }), b = m({ awardee: 'Acme', agencyKeys: ['VA'], headline: 'Acme wins VA WordPress platform', titleText: 'WordPress platform' });
    expect(compare(a, b, { sameSource: true }).kind).not.toBe('merge'); expect(compare(a, b, { sameSource: false }).kind).toBe('merge');
  });
  it('awardee similarity handles joint ventures and suffixes', () => {
    expect(sameAwardee('BLN24 + Fors Marsh JV', 'BLN Fors Marsh')).toBe(true); expect(sameAwardee('Leidos', 'Leidos, Inc.')).toBe(true); expect(sameAwardee('Leidos', 'Peraton')).toBe(false);
    expect(jaccard(sigTokens('A b c'), sigTokens('x y z'))).toBe(0);
  });
});
describe('company profile', () => {
  it('matches capability areas without asserting vehicles or past performance', () => {
    const f = companyFit('CBP border vetting cloud modernization and cybersecurity', ['CBP']); expect(f.matched.length).toBeGreaterThan(2); expect(f.targetAgency).toBe(true);
    expect(COMPANY.verifiedVehicles).toEqual([]); expect(COMPANY.pastPerformance).toEqual([]);
  });
});
describe('logging redaction', () => {
  it('redacts secrets by key name', () => { expect(redactLog({ api_key: 'abc', nested: { Authorization: 'Bearer x', ok: 1 } })).toEqual({ api_key: '[redacted]', nested: { Authorization: '[redacted]', ok: 1 } }); });
});
describe('misc parsers', () => {
  it('parses event dates relative to a reference', () => { expect(parseEventDate('Industry Day – Oct 21', new Date('2026-10-15'))).toBe('2026-10-21'); expect(parseEventDate('Summit – Jan 5', new Date('2026-12-20'))).toBe('2027-01-05'); expect(parseEventDate('nothing', new Date())).toBeNull(); });
  it('parses GAO RSS items', () => { const r = parseRss('<rss><channel><item><title>A &amp; B</title><link>https://www.gao.gov/products/gao-27-1</link><description><![CDATA[Findings <b>x</b>]]></description><pubDate>Mon, 12 Oct 2026 00:00:00 GMT</pubDate></item></channel></rss>'); expect(r[0]).toMatchObject({ title: 'A & B', link: 'https://www.gao.gov/products/gao-27-1' }); expect(r[0].description).toBe('Findings x'); });
});

import { introducesNewFacts, polish } from '../../src/llm/provider.ts';
describe('model guard (no new facts)', () => {
  const src = 'Largest reported award: Leidos $318M DHA. Headline values are publisher-reported.';
  it('rejects outputs that add numbers or names', () => {
    expect(introducesNewFacts(src, 'Leidos won $318M at DHA; values are publisher-reported.')).toBe(false);
    expect(introducesNewFacts(src, 'Leidos won $320M at DHA.')).toBe(true);
    expect(introducesNewFacts(src, 'Leidos beat Peraton at DHA for $318M.')).toBe(true);
  });
  it('falls back to deterministic text when the model misbehaves or is absent', async () => {
    const bad = { name: 'fake', complete: async () => ({ text: 'Leidos won $999M', inputTokens: 1, outputTokens: 1, model: 'm', costUsd: 0 }) };
    expect((await polish(src, 't', bad)).text).toBe(src);
    expect((await polish(src, 't', null)).used).toBe(false);
  });
});
