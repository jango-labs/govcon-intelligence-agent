import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resetDb, closePool } from '../helpers.ts';
import { q } from '../../src/db/pool.ts';
import { ask } from '../../src/research/engine.ts';
import { parseQuestion } from '../../src/research/nlp.ts';

const fx = (n: string) => JSON.parse(readFileSync(`tests/fixtures/usaspending/${n}.json`, 'utf8'));
const calls: string[] = [];
function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url); calls.push(u);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.includes('/search/spending_by_award/')) {
      const kw = JSON.stringify(body.filters?.keywords ?? '').toLowerCase();
      const all = fx('search');
      if (kw.includes('alert platform')) return json(body.sort === 'End Date' ? { ...all, results: [all.results[1]] } : all);   // predecessor search returns older award
      return json({ page_metadata: { hasNext: false }, results: [] });
    }
    if (u.includes('/transactions/')) return json(fx('txns'));
    if (u.includes('/awards/CONT_AWD_75X00026C0001')) return json(fx('award'));
    return new Response('{}', { status: 404 });
  }));
}
beforeAll(async () => { await resetDb(); });
beforeEach(async () => { calls.length = 0; process.env.FAKE_G2X = 'ok'; delete process.env.FAKE_NO_PRIOR; await q('delete from api_cache'); stubFetch(); });
afterAll(async () => { vi.unstubAllGlobals(); process.env.FAKE_G2X = 'unauth'; await closePool(); });

describe('question understanding', () => {
  it('extracts agency, topic and intent from the acceptance question', () => {
    const p = parseQuestion("Who won CDC's Emergency Mass Notification System contract, and how much was obligated?");
    expect(p.intent).toBe('award_lookup'); expect(p.agencies[0].key).toBe('CDC'); expect(p.topic).toBe('Emergency Mass Notification System');
  });
  it('parses windows, thresholds and companies', () => {
    const p = parseQuestion('Show me upcoming DHS recompetes over $25 million.');
    expect(p.intent).toBe('recompetes'); expect(p.minValue).toBe(25e6); expect(p.agencies[0].key).toBe('DHS');
    expect(parseQuestion('What cybersecurity awards has CBP made in the last 12 months?').windowLabel).toBe('last 12 months');
    expect(parseQuestion('Find contracts where Peraton is the incumbent and the period of performance expires within 18 months.').company).toBe('Peraton');
  });
  it('treats short pronoun questions as follow-ups only when a focus exists', () => {
    const focus = { type: 'contract' as const, label: 'x', piid: 'P', genId: 'G' };
    expect(parseQuestion('Who was the incumbent?', focus).intent).toBe('follow_up');
    expect(parseQuestion('Who was the incumbent?', null).intent).not.toBe('follow_up');
    expect(parseQuestion('Who won VA AI contracts?', focus).intent).not.toBe('follow_up');
  });
});

describe('contract award lookup (synthetic USAspending data)', () => {
  it('names awardee and number, keeps obligation separate from ceiling, dates and cites', async () => {
    const r = await ask('Who won the CDC Synthetic Emergency Alert Platform contract, and how much was obligated?');
    const a = r.answer;
    expect(a.intent).toBe('award_lookup'); expect(a.verification).toBe('government_confirmed');
    const get = (l: RegExp) => a.facts.find((f) => l.test(f.label))!;
    expect(get(/Awardee/).value).toContain('Northwind Alerts'); expect(get(/number/).value).toBe('75X00026C0001');
    expect(get(/Cumulative obligation/)).toMatchObject({ value: '$4,200,000.50', money: 'obligation' });
    expect(get(/Cumulative obligation/).asOf).toContain('2026-09-30');
    expect(get(/potential/)).toMatchObject({ value: '$12,000,000.00', money: 'total_potential' });
    expect(a.direct).toMatch(/cumulative obligation \$4,200,000\.50/);
    expect(a.direct).toMatch(/total potential value \$12,000,000\.00/);   // the ceiling appears only labelled as potential value, never as the obligation
    expect(a.caveats.join(' ')).toMatch(/35\.0%/);
    expect(a.citations[0].url).toContain('usaspending.gov/award/CONT_AWD_75X00026C0001');
    expect(r.markdown).toMatch(/\[1\]/);
  });
  it('keeps context across follow-ups and answers each from the record', async () => {
    const first = await ask('Who won the CDC Synthetic Emergency Alert Platform contract?');
    const sid = first.sessionId;
    const ceiling = await ask('What was the total potential value?', sid); expect(ceiling.answer.intent).toBe('follow_up'); expect(ceiling.answer.direct).toContain('$12,000,000.00');
    const comp = await ask('Was it competed?', sid); expect(comp.answer.direct).toMatch(/FULL AND OPEN/i); expect(comp.answer.details?.join(' ')).toContain('Offers received: 5');
    const exp = await ask('When does the contract expire?', sid); expect(exp.answer.direct).toContain('2027-03-01'); expect(exp.answer.direct).toContain('2031-03-01');
    const mods = await ask('Have there been subsequent modifications?', sid); expect(mods.answer.table!.rows.length).toBe(3); expect(mods.answer.direct).toMatch(/2 modification/);
    const inc = await ask('Who was the incumbent?', sid); expect(inc.answer.direct).toContain('Contoso Alerts'); expect(inc.answer.confidence).not.toBe('high');
  });
  it('says so when the source does not provide the fact', async () => {
    process.env.FAKE_NO_PRIOR = '1';
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url); const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });
      if (u.includes('/search/')) { const b = init?.body ? JSON.parse(String(init.body)) : {}; return json(b.sort === 'End Date' ? { page_metadata: {}, results: [] } : fx('search')); }
      if (u.includes('/transactions/')) return json({ results: [] });
      return json(fx('award'));
    }));
    const s = (await ask('Who won the CDC Synthetic Emergency Alert Platform contract?')).sessionId;
    const inc = await ask('Who was the incumbent?', s);
    expect(inc.answer.direct).toMatch(/not established|did not find/i); expect(inc.answer.verification).toBe('unverified');
  });
  it('reports when no award matches rather than inventing one', async () => {
    const r = await ask('Who won the VA Imaginary Quantum Toaster contract?');
    expect(r.answer.direct).toMatch(/no award whose description matches/i); expect(r.answer.facts).toHaveLength(0); expect(r.answer.confidence).toBe('low');
  });
  it('degrades gracefully and discloses when a source fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":"down"}', { status: 400 })));
    const r = await ask('Who won the CDC Synthetic Emergency Alert Platform contract?');
    expect(r.answer.trace.some((t) => !t.ok)).toBe(true); expect(r.answer.confidence).not.toBe('high'); expect(r.answer.facts.find((f) => /Validation/.test(f.label))?.value ?? 'Not yet').toMatch(/Not yet/); expect(r.answer.caveats.join(' ')).toMatch(/not independently confirmed/);
  });
});

describe('holder questions (G2X-backed)', () => {
  it('parses "who has IT contracts at DHS/CBP/TASPD" as a holders question with an IT theme and an office term', () => {
    const p = parseQuestion('who has IT contracts at DHS/CBP/TASPD?');
    expect(p.intent).toBe('holders'); expect(p.theme).toBe('it'); expect(p.officeTerms).toEqual(['TASPD']); expect(p.agencies.map((a) => a.key)).toEqual(expect.arrayContaining(['DHS', 'CBP']));
    expect(p.keywords).not.toContain('it');
    expect(parseQuestion('Which companies hold cybersecurity work at ICE?').intent).toBe('holders');
    expect(parseQuestion('What cybersecurity awards has CBP made this year?').intent).not.toBe('holders');
  });
  it('maps a G2X award row into a holding and flags office mentions', async () => {
    const { toHolding, officeNeedles } = await import('../../src/research/holders.ts');
    const row = { id: 'x', title: 't', summary: 'TASPD SOFTWARE MAINTENANCE', record_url: 'https://g2x.com/app/awards/x', facts: { piid: '70B04C21F1', recipient_name: 'ACME LLC', agency_name: 'U.S. Customs and Border Protection', obligated: 100, total_value: 120, pop_end_date: '2030-01-01', naics: '541512' } };
    expect(toHolding(row as any, officeNeedles(['TASPD']))).toMatchObject({ piid: '70B04C21F1', holder: 'ACME LLC', obligated: 100, officeMatch: true, source: 'G2X' });
    expect(toHolding({ ...row, summary: 'OTHER' } as any, officeNeedles(['TASPD']))!.officeMatch).toBe(false);
    expect(toHolding({ facts: {} } as any, [])).toBeNull();
  });
});

describe('named-contract holder questions', () => {
  it('extracts the program name, acronym and agencies from "who currently holds …"', () => {
    const p = parseQuestion('who currently holds the HHS/CMS Enterprise Portal Services (EPS) contract');
    expect(p.intent).toBe('holders'); expect(p.topic).toBe('Enterprise Portal Services'); expect(p.officeTerms).toEqual(['EPS']); expect(p.agencies.map((a) => a.key)).toEqual(['HHS', 'CMS']); expect(p.theme).toBeUndefined();
    expect(parseQuestion('Who is the incumbent on the VA Electronic Health Record contract?').topic).toBe('Electronic Health Record');
    expect(parseQuestion('who has IT contracts at DHS/CBP/TASPD?').topic).toBeUndefined();
  });
});

describe('G2X discovers, USAspending validates', () => {
  const useG2x = (obligated?: string) => { process.env.FAKE_G2X = 'ok'; if (obligated) process.env.FAKE_OBLIGATED = obligated; else delete process.env.FAKE_OBLIGATED; };
  afterAll(() => { process.env.FAKE_G2X = 'unauth'; delete process.env.FAKE_OBLIGATED; });
  it('finds the award in G2X, then confirms contract number, awardee and obligation against the official record', async () => {
    useG2x();
    const r = await ask('Who won the CDC Synthetic Emergency Alert Platform contract?');
    expect(r.answer.trace.some((t) => t.tool.startsWith('g2x_search_records contracts'))).toBe(true); expect(r.answer.trace.some((t) => /^usaspending\.search/.test(t.tool))).toBe(false);   // USAspending is never used for discovery expect(r.answer.trace.some((t) => t.tool === 'usaspending.validate_award' && t.ok)).toBe(true);
    expect(r.answer.facts.find((f) => /Validation/.test(f.label))!.value).toBe('Matches the official record'); expect(r.answer.caveats.join(' ')).toMatch(/Validated: the G2X record matches USAspending/);
    expect(r.answer.direct).toContain('Northwind Alerts'); expect(r.answer.sources.some((s) => /G2X/.test(s.name) && s.status === 'used')).toBe(true);
  });
  it('reports a discrepancy instead of trusting G2X when the official obligation differs', async () => {
    useG2x('9999999');
    const r = await ask('Who won the CDC Synthetic Emergency Alert Platform contract?');
    expect(r.answer.facts.find((f) => /Validation/.test(f.label))!.value).toMatch(/Differences found/); expect(r.answer.caveats.join(' ')).toMatch(/obligation differs/);
    expect(r.answer.facts.find((f) => /Cumulative obligation/.test(f.label))!.value).toBe('$4,200,000.50');             // official figure is the one shown
  });
});

describe('company award listings', () => {
  it('recognises "all active awards by <company> in <agencies>" and extracts company, agencies and the active filter', () => {
    const p = parseQuestion('Give me a listing of all active awards by Buchanan and Edwards in DHS and DoD');
    expect(p.intent).toBe('company_awards'); expect(p.company).toBe('Buchanan and Edwards'); expect(p.activeOnly).toBe(true); expect(p.agencies.map((a) => a.key)).toEqual(['DHS', 'DOD']);
    expect(parseQuestion('What cybersecurity awards has CBP made this year?').intent).not.toBe('company_awards');
    expect(parseQuestion('Show all contracts held by Leidos at VA').company).toBe('Leidos');
  });
});

describe('follow-up questions keep the thread of the research', () => {
  const prev = { intent: 'company_awards', company: 'Buchanan and Edwards', agencyKeys: ['DHS', 'DOD'], officeTerms: [], keywords: [], activeOnly: true, raw: 'x' };
  it('"do they have active work at the State Department?" inherits the company and swaps the agency', () => {
    const p = parseQuestion('do they have active work at the state department?', null, new Date(), prev);
    expect(p.intent).toBe('company_awards'); expect(p.company).toBe('Buchanan and Edwards'); expect(p.agencies.map((a) => a.key)).toEqual(['STATE']); expect(p.inherited).toEqual(['company Buchanan and Edwards']); expect(p.activeOnly).toBe(true);
  });
  it('inherits agencies when only the company question changes, and "include ended awards too" widens the filter', () => {
    const p = parseQuestion('which of them expire in the next 12 months?', null, new Date(), prev);
    expect(p.intent).toBe('expiring'); expect(p.company).toBe('Buchanan and Edwards'); expect(p.agencies.map((a) => a.key)).toEqual(['DHS', 'DOD']);
    const q2 = parseQuestion('include ended awards too', null, new Date(), prev); expect(q2.activeOnly).toBe(false); expect(q2.intent).toBe('company_awards');
  });
  it('a fully new question does not inherit anything', () => {
    const p = parseQuestion('Who won CDC\'s Emergency Mass Notification System contract?', null, new Date(), prev);
    expect(p.inherited).toEqual([]); expect(p.company).toBeUndefined(); expect(p.agencies.map((a) => a.key)).toEqual(['CDC']);
  });
  it('ordinal references open a row of the previous list; without a list they do not', () => {
    expect(parseQuestion('tell me more about the second one', null, new Date(), prev, true)).toMatchObject({ intent: 'open_ref', refIndex: 1 });
    expect(parseQuestion('show the largest award', null, new Date(), prev, true)).toMatchObject({ intent: 'open_ref', refIndex: 'largest' });
    expect(parseQuestion('tell me more about the second one', null, new Date(), prev, false).intent).not.toBe('open_ref');
  });
});

describe('understanding assist (company verification, typos, unclassified questions)', () => {
  it('handles "Any current work by X at A pr B" (typo, no list verb) as a company award search', () => {
    const p = parseQuestion('Any current work by Buchanan and Edwards at DOD pr State Department');
    expect(p.intent).toBe('company_awards'); expect(p.company).toBe('Buchanan and Edwards'); expect(p.agencies.map((a) => a.key)).toEqual(['DOD', 'STATE']); expect(p.activeOnly).toBe(true);
  });
  it('extracts name candidates without agencies or question words', async () => {
    const { nameCandidates } = await import('../../src/research/planner.ts');
    expect(nameCandidates('Does Steampunk hold anything at DHS?', new Set(['DHS']))).toEqual(['Steampunk']);
    expect(nameCandidates('Buchanan and Edwards DHS contracts', new Set(['DHS']))).toEqual(['Buchanan and Edwards']);
    expect(nameCandidates('what is going on at DHS', new Set(['DHS']))).toEqual([]);
  });
  it('promotes an unclassified question to a company search once the company is found in the G2X directory', async () => {
    const r = await ask('Does Synth hold anything at CDC?');
    expect(r.answer.intent).toBe('company_awards'); expect(r.answer.trace.some((t) => t.tool === 'planner.verify_company' && t.ok)).toBe(true);
    expect(r.answer.details!.join(' ')).toMatch(/How I read your question: company Synth \(matched in the G2X directory\)/);
  });
  it('says what it understood instead of a bare "nothing found" when it cannot pick an action', async () => {
    const r = await ask('tell me about the weather at CDC');
    expect(r.answer.direct).toMatch(/could not tell what to look up/i); expect(r.answer.direct).toMatch(/agencies: CDC/);
  });
  it('reads dollars from the current G2X field names and treats "not available" as unknown', async () => {
    const { toHolding, money } = await import('../../src/research/holders.ts');
    const row = { id: 'x', title: 't', summary: 's', facts: { piid: 'P1', recipient_name: 'ANDURIL INDUSTRIES, INC.', obligations_to_date: 2691600.4, current_contract_value: 2691600.4, total_contract_value: 'not available' } };
    expect(toHolding(row as any, [])).toMatchObject({ obligated: 2691600.4, totalValue: 2691600.4 });
    expect(money('not available')).toBeNull(); expect(money('1,250')).toBe(1250); expect(money(undefined)).toBeNull();
  });
  it('does not mistake a sentence-opening verb for a company, and finds lower-case company names', async () => {
    const { nameCandidates, lowercaseCandidates } = await import('../../src/research/planner.ts');
    expect(nameCandidates('Look across all sources', new Set())).toEqual([]);
    expect(nameCandidates('Anduril does not do laundry services', new Set())).toEqual(['Anduril']);
    expect(lowercaseCandidates('Tell me everything you have about recent anduril awards', new Set())[0]).toBe('anduril');
    expect(lowercaseCandidates('what contracts does anduril have', new Set())[0]).toBe('anduril');
    expect(lowercaseCandidates('Look across all sources', new Set())).toEqual([]);
  });
});
