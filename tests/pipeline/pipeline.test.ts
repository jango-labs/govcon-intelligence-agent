import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const store = new Map<string, string>();
const pgPw = () => process.env.FIH_PG_PASSWORD || execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'fih.postgres', '-a', 'fih', '-w']).toString().trim();
vi.mock('../../src/secrets/keychain.ts', () => ({
  getSecret: async (n: string) => (n === 'postgres' ? pgPw() : store.get(n) ?? null), setSecret: async (n: string, v: string) => { store.set(n, v); }, deleteSecret: async (n: string) => { store.delete(n); }, hasSecret: async (n: string) => store.has(n),
}));
import ExcelJS from 'exceljs';
import { resetDb, closePool } from '../helpers.ts';
import { q } from '../../src/db/pool.ts';
import { startFakeGovWin, type FakeGw } from '../fixtures/fake-govwin.ts';
import * as gw from '../../src/pipeline/govwin.ts';
import { compile, matchKeywords, defaultSynonyms, defaultCategory, importKeywordDoc, loadKeywords, type Keyword } from '../../src/pipeline/keywords.ts';
import { normalizeOrg } from '../../src/pipeline/scope.ts';
import { assess } from '../../src/pipeline/capture.ts';
import { scoreOpportunity, DEFAULT_PRIORITY_WEIGHTS, DEFAULT_THRESHOLDS, valueScore, type AgencyStat, type PriorityInput } from '../../src/pipeline/priority.ts';
import { valueConcentration } from '../../src/pipeline/concentration.ts';
import { runPipeline, KEYWORD_DOC_DEFAULT } from '../../src/pipeline/run.ts';
import { MASTER_COLUMNS, SHEETS, validateWorkbook } from '../../src/pipeline/report.ts';
import { setS } from '../../src/pipeline/settings.ts';
import { vulnerabilityIndicators } from '../../src/pipeline/indicators.ts';

let fake: FakeGw;
const kw = (term: string, o: Partial<Keyword> = {}): Keyword => ({ term, category: defaultCategory(term), synonyms: defaultSynonyms(term), exclusions: [], weight: 1, enabled: true, ...o });
const TERMS = ['Cloud Migration', 'Devsecops', 'Artificial Intelligence', 'Ai/Ml', 'Aws', 'Data Fusion', 'Ai Agents', 'Mission Analytics', 'Quantum Optimization', 'Case Management', 'Supply-Chain Optimization'];

beforeAll(async () => {
  await resetDb(); fake = await startFakeGovWin(130);
  process.env.FIH_GOVWIN_BASE = fake.url; process.env.FIH_GOVWIN_MIN_MS = '0'; process.env.FIH_GOVWIN_BACKOFF_MS = '2'; process.env.FIH_STATE_DIR = mkdtempSync(join(tmpdir(), 'fih-pipe-'));
  await setS('pipeline.report_dir', mkdtempSync(join(tmpdir(), 'fih-rep-')));
  await setS('pipeline.export_rights', 'confirmed_internal'); await setS('pipeline.govwin.tested_ok_at', new Date().toISOString());
});
afterAll(async () => { await fake.close(); await closePool(); });
const setCreds = (pw = 'pw') => { store.set('govwin_client_id', 'cid'); store.set('govwin_client_secret', 'csec'); store.set('govwin_username', 'u@example.com'); store.set('govwin_password', pw); store.delete('govwin_token'); };

describe('keyword engine', () => {
  const C = compile(TERMS.map((t) => kw(t)));
  const m = (title: string, description = '') => matchKeywords({ title, description }, C);
  it('matches exact phrases case-insensitively with hyphen/space/slash tolerance', () => {
    expect(m('Enterprise cloud migration services').matched).toContain('Cloud Migration');
    expect(m('Supply chain optimization toolkit').matched).toContain('Supply-Chain Optimization');
    expect(m('DevSecOps pipeline engineering').matched).toContain('Devsecops');
    expect(m('AI-ML enabled triage').matched).toContain('Ai/Ml');
  });
  it('is acronym-aware: AI/AWS do not match inside unrelated words', () => {
    expect(m('He said the laws were maintained', 'Chair paid taxes, said Hawaii').matched).toEqual([]);
    expect(m('Mail room services', 'airline staff and maintenance').matched).toEqual([]);
    expect(m('AI for border screening').matched).toContain('Artificial Intelligence');
    expect(m('Hosting on AWS GovCloud').matched).toContain('Aws');
    expect(m('Amazon Web Services migration').matched).toContain('Aws');
  });
  it('weights title over description, explains hits with evidence, and tiers by threshold', () => {
    const t = m('Data fusion for agentic ai agents', ''); const d = m('Support services', 'includes data fusion');
    expect(t.score).toBeGreaterThan(d.score); expect(t.hits[0].evidence.length).toBeGreaterThan(5); expect(t.rationale).toMatch(/title/);
    expect(d.hits[0].where).toBe('description'); expect(m('Landscaping').tier).toBe('none');
    expect(matchKeywords({ title: 'x', description: 'one passing mention of case management' }, C, 90).tier).toBe('review');
  });
  it('honours exclusion phrases and disabled-by-omission', () => {
    const C2 = compile([kw('Case Management', { exclusions: ['nurse case management'] })]);
    expect(matchKeywords({ title: 'Nurse case management staffing' }, C2).matched).toEqual([]);
    expect(matchKeywords({ title: 'Legal case management system' }, C2).matched).toEqual(['Case Management']);
  });
  const DOCX = KEYWORD_DOC_DEFAULT;
  it.skipIf(!existsSync(DOCX))('imports every term of the real Keywords for Pipeline.docx once, preserving spelling', async () => {
    const r = await importKeywordDoc(DOCX); expect(r.read).toBe(48); expect(r.added).toBe(48);
    const again = await importKeywordDoc(DOCX); expect(again.added).toBe(0);
    const all = await loadKeywords(false); expect(all.map((k) => k.term)).toContain('Ai/Ml'); expect(all.map((k) => k.term)).toContain('Supply-Chain Optimization');
  });
});

describe('keyword dictionary vs the source DOCX (false-negative guard)', () => {
  it.skipIf(!existsSync(KEYWORD_DOC_DEFAULT))('every one of the 48 DOCX terms matches its own spelling variants and no term is lost on import', async () => {
    const { readDocxParagraphs } = await import('../../src/pipeline/keywords.ts');
    const doc = [...new Set(await readDocxParagraphs(KEYWORD_DOC_DEFAULT))]; expect(doc).toHaveLength(48);
    const db = (await loadKeywords(false)).map((k) => k.term); expect(db.sort()).toEqual([...doc].sort());          // exact spelling preserved, nothing missing or extra
    const C = compile(await loadKeywords(true)); const misses: string[] = [];
    for (const term of doc) {
      const lower = term.toLowerCase(), spaced = lower.replace(/[-/]/g, ' '), hyph = lower.replace(/ /g, '-');
      const variants = [term, lower, term.toUpperCase(), spaced, hyph, `${term}s`, `the ${lower} effort`, `Support for ${term.toUpperCase()} services`];
      for (const v of variants) { const m = matchKeywords({ title: v }, C, 0); if (!m.matched.includes(term)) misses.push(`${term} ⇢ "${v}"`); }
    }
    expect(misses).toEqual([]);
  });
  it('handles US/UK spelling and plurals, still avoids unrelated words', () => {
    const C = compile([kw('Application Modernization'), kw('Resource Optimization'), kw('Ai Agents')]);
    for (const t of ['Application Modernisation Services', 'resource optimizations', 'AI agent platform']) expect(matchKeywords({ title: t }, C, 0).matched.length, t).toBe(1);
    expect(matchKeywords({ title: 'Mail agents said so' }, C, 0).matched).toEqual([]);
  });
});

describe('timing windows use contract expiration when there is no release date', () => {
  it('buckets, scores and explains an expiring task order without an RFP date (instead of "Date unknown")', async () => {
    const { bucket } = await import('../../src/pipeline/report.ts'); const { timelineScore } = await import('../../src/pipeline/priority.ts');
    const t = '2026-10-22';
    expect(bucket({ sol_date: null, award_date: null, fields: {}, incumbent: { endDate: '2027-03-31' } }, t)).toBe('Contract expires 0–6 months (no release date)');
    expect(bucket({ sol_date: null, award_date: null, fields: {}, incumbent: { endDate: '2028-04-01' } }, t)).toBe('Contract expires 12–18 months (no release date)');
    expect(bucket({ sol_date: null, award_date: null, fields: {}, incumbent: { endDate: '2026-01-01' } }, t)).toBe('Contract expiry passed (no release date)');
    expect(bucket({ sol_date: null, award_date: null, fields: {}, incumbent: {} }, t)).toBe('Date unknown');
    expect(bucket({ sol_date: null, award_date: null, fields: { fiscalYear: 2027 }, incumbent: {} }, t)).toBe('FY-only (month not published)');
    expect(bucket({ sol_date: '2027-01-15', award_date: null, fields: {}, incumbent: { endDate: '2028-04-01' } }, t)).toBe('0–6 months');   // a real release date always wins
    const a = timelineScore({ today: t, incumbentEnd: '2027-03-31' }); expect(a.known).toBe(true); expect(a.note).toMatch(/incumbent contract expires/); expect(timelineScore({ today: t }).known).toBe(false);
    expect(timelineScore({ today: t, solDate: '2027-02-01' }).s).toBeGreaterThan(a.s);                           // a release date is stronger evidence than an expiry-based inference
  });
});

describe('derived release dates and vehicle ceilings', () => {
  it('derives an RFP release (expiration − 6 months) only without a source date and only for 2027+ expirations; vehicles are recognised', async () => {
    const { deriveRelease, isVehicleCeiling } = await import('../../src/pipeline/derive.ts');
    expect(deriveRelease({ incumbent: { endDate: '2027-05-14' } }, 6, '2027-01-01')).toBe('2026-11-14');
    expect(deriveRelease({ incumbent: { endDate: '2026-12-01' } }, 6, '2027-01-01')).toBeNull();                       // expires before 2027: not derived
    expect(deriveRelease({ sol_date: '2027-01-01', incumbent: { endDate: '2027-05-14' } }, 6, '2027-01-01')).toBeNull();   // a real release date always wins
    expect(deriveRelease({ award_date: '2027-06-01', incumbent: { endDate: '2027-05-14' } }, 6, '2027-01-01')).toBeNull();
    expect(deriveRelease({ incumbent: { endDate: '2027-05-14' } }, 0, '2027-01-01')).toBeNull();                        // lead 0 = off
    expect(deriveRelease({ incumbent: {} }, 6, '2027-01-01')).toBeNull();
    for (const t of ['IDIQ - Agency Specific', 'GWAC', 'Multiple-Award Contract', 'BPA']) expect(isVehicleCeiling({ instrument: t })).toBe(true);
    expect(isVehicleCeiling({ title: 'NEXT GEN IAC MULTIPLE AWARD CONTRACT (MAC)' })).toBe(true); expect(isVehicleCeiling({ title: 'JWCC UNIFIED CLOUD MARKETPLACE CORE' })).toBe(true);
    expect(isVehicleCeiling({ instrument: 'Task / Delivery Order', title: 'Cyber support task order' })).toBe(false); expect(isVehicleCeiling({ instrument: 'Definitive Contract' })).toBe(false);
  });
});

describe('keyword evidence strength', () => {
  const C = compile(TERMS.map((t) => kw(t)));
  it('title hit, two distinct keywords or a high score is strong; one description-only mention is weak', async () => {
    const { isStrong } = await import('../../src/pipeline/keywords.ts'); const m = (title: string, description = '') => matchKeywords({ title, description }, C, 25);
    expect(isStrong(m('Cloud migration support'))).toBe(true);
    expect(isStrong(m('Support services', 'includes cloud migration and data fusion'))).toBe(true);
    const weak = m('Support services', 'a long summary that mentions cloud migration once'); expect(weak.tier).toBe('qualifying'); expect(isStrong(weak)).toBe(false);
  });
});

describe('scope normalisation', () => {
  it('collapses DoD/DoW aliases and finds DHS components', () => {
    expect(normalizeOrg('DEPT OF DEFENSE', 'ARMY')).toMatchObject({ department: 'DoD/DoW', agency: 'Army' });
    expect(normalizeOrg('Department of War', 'Department of the Navy', 'NAVWAR')).toMatchObject({ department: 'DoD/DoW', agency: 'Navy', subagency: 'NAVWAR' });
    expect(normalizeOrg('HOMELAND SECURITY, DEPARTMENT OF', 'U.S. Customs and Border Protection')).toMatchObject({ department: 'DHS', agency: 'CBP' });
    expect(normalizeOrg('Veterans Affairs, Department of').department).toBe('VA');                // federal health: VA is its own department
    expect(normalizeOrg('Department of Transportation', 'FAA').department).toBeNull();
  });
});

describe('scope: DOJ alongside DoD/DoW and DHS', () => {
  it('recognises DOJ and its components without confusing look-alikes', () => {
    expect(normalizeOrg('JUSTICE', 'FEDERAL BUREAU OF INVESTIGATION')).toMatchObject({ department: 'DOJ', agency: 'FBI' });
    expect(normalizeOrg('JUSTICE, DEPARTMENT OF', 'Drug Enforcement Administration')).toMatchObject({ department: 'DOJ', agency: 'DEA' });
    expect(normalizeOrg('Department of Justice', 'Bureau of Prisons')).toMatchObject({ department: 'DOJ', agency: 'BOP' });
    expect(normalizeOrg('STATE JUSTICE INSTITUTE').department).toBeNull();
    expect(normalizeOrg('HOMELAND SECURITY', 'IMMIGRATION AND CUSTOMS ENFORCEMENT')).toMatchObject({ department: 'DHS', agency: 'ICE' });
    expect(normalizeOrg('DEFENSE', 'DEFENSE ADVANCED RESEARCH PROJECTS AGENCY')).toMatchObject({ department: 'DoD/DoW' });    // anchored root matched on each part
    expect(normalizeOrg('HEALTH AND HUMAN SERVICES', 'NATIONAL INSTITUTES OF HEALTH')).toMatchObject({ department: 'HHS', agency: 'NIH' });
    expect(normalizeOrg('HEALTH AND HUMAN SERVICES, DEPARTMENT OF', 'Centers for Medicare & Medicaid Services')).toMatchObject({ department: 'HHS', agency: 'CMS' });
    expect(normalizeOrg('HHS', 'Centers for Disease Control and Prevention')).toMatchObject({ department: 'HHS', agency: 'CDC' });
    expect(normalizeOrg('VETERANS AFFAIRS', 'OFFICE OF INFORMATION AND TECHNOLOGY')).toMatchObject({ department: 'VA', agency: 'OIT' });
    expect(normalizeOrg('VA')).toMatchObject({ department: 'VA' });                                                              // the short department label G2X forecasts use
    expect(normalizeOrg('DEFENSE', 'DEFENSE HEALTH AGENCY')).toMatchObject({ department: 'DoD/DoW', agency: 'DHA' });            // DoD health stays with DoD
    expect(normalizeOrg('FEDERAL MINE SAFETY AND HEALTH REVIEW COMMISSION').department).toBeNull();
    expect(normalizeOrg('DEFENSE', 'JOINT CHIEFS OF STAFF')).toMatchObject({ department: 'DoD/DoW', agency: 'OSD/Joint Staff' });
  });
});

describe('GovWin client', () => {
  beforeEach(() => { fake.mode.value = 'ok'; fake.mode.badPassword = false; });
  it('authenticates with the password grant, reuses the token, and pages through every result', async () => {
    setCreds(); const t0 = fake.stats.passwordGrants;
    const r = await gw.searchOpportunities({ govEntityId: 11 });
    expect(r.totalCount).toBe(33); expect(r.items.length).toBe(33); expect(r.complete).toBe(true);
    const big = await gw.searchOpportunities({ market: 'Federal' });
    expect(big.items.length).toBe(130); expect(big.pages).toBe(2); expect(fake.stats.maxPageSize).toBe(100);
    expect(fake.stats.passwordGrants - t0).toBe(1);
    expect(JSON.parse(store.get('govwin_token')!).access).toMatch(/^access-/);
  });
  it('refreshes on 401 and re-authenticates only when needed', async () => {
    setCreds(); await gw.ensureToken(true); const before = fake.stats.refreshGrants;
    fake.mode.value = 'expire'; await gw.ensureToken(true).catch(() => {}); fake.mode.value = 'ok';
    const tok = JSON.parse(store.get('govwin_token') ?? '{}'); tok.accessExp = Date.now() - 1000; store.set('govwin_token', JSON.stringify(tok));
    await gw.gwGet('/govEntities', { max: 1 }); expect(fake.stats.refreshGrants).toBeGreaterThan(before);
  });
  it('stops after two failed password grants to avoid the documented 30-minute lock', async () => {
    setCreds('wrong'); await q(`delete from setting where key='pipeline.govwin.auth_lock'`); const before = fake.stats.passwordGrants;
    await expect(gw.ensureToken()).rejects.toThrow(/token request failed/); await expect(gw.ensureToken()).rejects.toThrow(/token request failed/);
    await expect(gw.ensureToken()).rejects.toThrow(/failed twice/); expect(fake.stats.passwordGrants - before).toBe(2);
    setCreds('pw'); expect(await gw.ensureToken()).toMatch(/^access-/);     // new credentials clear the guard
  });
  it('enforces the local call budget and treats 403 "too many requests" as a rate limit', async () => {
    setCreds(); await setS('pipeline.govwin.budget_per_hour', 1); await q(`delete from govwin_call`);
    await gw.gwGet('/govEntities', { max: 1 }); await expect(gw.gwGet('/govEntities', { max: 1 })).rejects.toThrow(/budget/i);
    await setS('pipeline.govwin.budget_per_hour', 2500); await q(`delete from govwin_call`);
    fake.mode.value = 'ratelimit'; await expect(gw.gwGet('/govEntities', { max: 1 })).rejects.toBeInstanceOf(gw.RateLimited);
    await expect(gw.gwGet('/govEntities', { max: 1 })).rejects.toThrow(/backing off/); gw.__resetRateLimit();
  });
  it('never leaks secrets into error messages', async () => {
    setCreds('S3cretPw'); fake.mode.badPassword = true; await q(`delete from setting where key='pipeline.govwin.auth_lock'`);
    const e = (await gw.ensureToken(true).catch((x) => x as Error)) as Error; expect(String(e.message)).not.toContain('S3cretPw'); expect(String(e.message)).not.toContain('csec');
  });
});

describe('capture qualification', () => {
  const cfg = { weights: { pastPerformance: 25, missionFit: 20, vehicle: 15, competitive: 15, value: 10, timing: 10, setAside: 5 }, certifications: [] as string[], vehicles: [] as string[], pastPerformance: [], companyName: 'Example Co' };
  const base = { title: 't', text: 'cloud migration', relevance: 70, agencyKeys: ['DHS'], solDate: '2027-02-01', valueUsd: 50e6, classification: 'new_requirement', today: '2026-10-21' };
  it('marks unverified inputs, never invents eligibility, and caps priority when evidence is thin', () => {
    const r = assess({ ...base }, cfg); expect(r.eligibility).toBe('unknown'); expect(r.missing.join(' ')).toMatch(/past-performance repository/); expect(r.components).toHaveLength(7);
    expect(r.components.reduce((a, c) => a + c.weight, 0)).toBe(100);
  });
  it('a hard set-aside gate overrides a high score', () => {
    const r = assess({ ...base, relevance: 100, setAside: 'Service-Disabled Veteran-Owned Small Business Set-Aside' }, { ...cfg, certifications: ['8(a)'] });
    expect(r.eligibility).toBe('ineligible'); expect(r.priority).toMatch(/Not pursuable/);
  });
  it('flags teaming when the task order sits on a vehicle the company does not hold', () => {
    const r = assess({ ...base, instrument: 'Task Order', vehicle: 'OASIS+' }, { ...cfg, vehicles: ['CIO-SP4'] }); expect(r.eligibility).toBe('subcontract/teaming candidate');
    expect(assess({ ...base, instrument: 'Task Order', vehicle: 'OASIS+' }, { ...cfg, vehicles: ['OASIS+'] }).eligibility).toBe('prime eligible');
  });
  it('high dollar value alone does not make a poor fit high priority', () => {
    const r = assess({ ...base, relevance: 5, text: 'grounds', valueUsd: 900e6, classification: 'confirmed_recompete', incumbentName: 'X' }, cfg); expect(r.priority).not.toMatch(/^High/);
  });
});

describe('Opportunity Intelligence Priority (company-agnostic)', () => {
  const ag = new Map<string, AgencyStat>([['DHS|CBP', { n: 40, valueUsd: 4e9 }], ['DHS|TSA', { n: 3, valueUsd: 2e7 }], ['DoD/DoW|Army', { n: 12, valueUsd: 1e9 }]]);
  const base: PriorityInput = { relevance: 70, categories: 2, naics: '541512', text: 'cloud migration', valueUsd: 50e6, solDate: '2027-02-01', solBasis: 'deltek_estimate', today: '2026-10-22', classification: 'unknown', status: 'Pre-RFP', confidence: 'Medium', agencyKey: 'DHS|CBP' };
  const sc = (o: Partial<PriorityInput> = {}) => scoreOpportunity({ ...base, ...o }, DEFAULT_PRIORITY_WEIGHTS, DEFAULT_THRESHOLDS, ag);
  it('uses exactly the six specified components and weights, summing to 100%', () => {
    const r = sc(); expect(r.components.map((c) => [c.key, c.weight])).toEqual([['relevance', 30], ['value', 20], ['timeline', 15], ['recompete', 15], ['maturity', 10], ['agency', 10]]);
    expect(r.components.reduce((a, c) => a + c.weight, 0)).toBe(100); expect(r.total).toBeGreaterThan(0); expect(r.total).toBeLessThanOrEqual(100);
  });
  it('contains no company qualification: set-aside, vehicle, NAICS-as-eligibility and instrument never change the score', () => {
    const a = sc(), b = sc({ naics: '541512' }); const withInfo = scoreOpportunity({ ...base, setAside: '8(a) Set-Aside', vehicle: 'OASIS PLUS', instrument: 'Task Order' } as any, DEFAULT_PRIORITY_WEIGHTS, DEFAULT_THRESHOLDS, ag);
    expect(withInfo.total).toBe(a.total); expect(b.total).toBe(a.total); expect(JSON.stringify(a)).not.toMatch(/eligib|prime|subcontract|past performance|certification/i);
    expect(Object.keys(a)).not.toContain('eligibility');
  });
  it('responds to each factor in the right direction', () => {
    expect(sc({ relevance: 95 }).total).toBeGreaterThan(sc({ relevance: 10 }).total);
    expect(sc({ valueUsd: 400e6 }).total).toBeGreaterThan(sc({ valueUsd: 1e6 }).total);
    expect(sc({ solDate: '2027-01-15' }).total).toBeGreaterThan(sc({ solDate: '2028-08-01' }).total);
    expect(sc({ classification: 'confirmed_recompete', incumbent: { name: 'X', endDate: '2027-06-01' } }).total).toBeGreaterThan(sc({ classification: 'unknown' }).total);
    expect(sc({ status: 'Solicitation – responses due 2026-12-01', confidence: 'High' }).total).toBeGreaterThan(sc({ status: 'Sources Sought', confidence: 'Low' }).total);
    expect(sc({ agencyKey: 'DHS|CBP' }).total).toBeGreaterThan(sc({ agencyKey: 'DHS|TSA' }).total);
  });
  it('missing data is neutral (lowers confidence, never the corporate-qualification kind of downgrade) and a log value scale is used', () => {
    const r = sc({ valueUsd: null, solDate: null, fiscalYear: null }); expect(r.unknowns.join(' ')).toMatch(/value not estimated/); expect(r.confidence).not.toBe('high');
    expect(r.components.find((c) => c.key === 'value')!.score).toBe(50); expect(valueScore(1e5)).toBe(0); expect(valueScore(5e8)).toBe(100); expect(valueScore(2e7)).toBeGreaterThan(valueScore(2e6));
  });
  it('weights are configurable and normalised', () => {
    const only = scoreOpportunity(base, { relevance: 100, value: 0, timeline: 0, recompete: 0, maturity: 0, agency: 0 }, DEFAULT_THRESHOLDS, ag); expect(only.total).toBe(only.components[0].score);
  });
});

describe('incumbent vulnerability indicators', () => {
  it('labels evidence honestly and does not infer from absence', () => {
    expect(vulnerabilityIndicators({ title: 'x', description: 'a bridge contract is planned', sources: ['sam_notice'], incumbent: {} }, '2026-10-21')[0]).toMatchObject({ label: 'verified fact' });
    const none = vulnerabilityIndicators({ title: 'x', description: 'y', sources: ['govwin'], incumbent: { name: 'Acme', endDate: '2028-01-01' } }, '2026-10-21'); expect(none).toHaveLength(1); expect(none[0].label).toBe('insufficient evidence');
    const exp = vulnerabilityIndicators({ title: 'x', description: 'y', sources: ['g2x_expiring'], incumbent: { name: 'Acme', endDate: '2026-12-01' } }, '2026-10-21'); expect(exp[0].label).toBe('hypothesis');
    expect(vulnerabilityIndicators({ title: 'x', sources: [], incumbent: { name: 'A', value: 100, obligations: 95, endDate: '2030-01-01' } }, '2026-10-21').some((i) => i.label === 'verified fact' && /95%/.test(i.text))).toBe(true);
  });
});

describe('daily pipeline run (GovWin fake, G2X signed out)', () => {
  beforeAll(async () => { setCreds(); fake.mode.value = 'ok'; fake.mode.badPassword = false; gw.__resetRateLimit(); await q(`delete from setting where key like 'pipeline.govwin.%'`); await setS('pipeline.govwin.budget_per_hour', 2500); await q(`delete from govwin_call`); await q(`delete from pipeline_keyword`); });
  it('GovWin discovery stays OFF (no calls) until a connection test has succeeded', async () => {
    await setS('pipeline.govwin.tested_ok_at', null); const c0 = fake.stats.calls;
    const r = await runPipeline({ dryRun: true, skipGovWinVerify: true });
    expect(r.coverage.find((c) => c.source === 'GovWin IQ')).toMatchObject({ status: 'skipped' }); expect(r.coverage[0].detail).toMatch(/Test connection/); expect(fake.stats.calls).toBe(c0);
    await setS('pipeline.govwin.tested_ok_at', new Date().toISOString());
  });
  it('dry run touches nothing, but builds and validates a seven-sheet workbook', async () => {
    const before = Number((await q(`select count(*) n from pipeline_opp`)).rows[0].n);
    const r = await runPipeline({ dryRun: true, trigger: 'manual', skipGovWinVerify: true });
    expect(Number((await q(`select count(*) n from pipeline_opp`)).rows[0].n)).toBe(before); expect(Number((await q(`select count(*) n from pipeline_run`)).rows[0].n)).toBe(0);
    expect(r.file).toMatch(/dryrun[\\/]GovCon_Pipeline_\d{4}-\d{2}-\d{2}\.xlsx$/); expect(r.validation).toMatchObject({ ok: true });
  });
  it('real run: dedupes, filters irrelevant records, classifies recompetes, and flags the run PARTIAL because G2X was unavailable', async () => {
    const r = await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    expect(r.status).toBe('partial');
    expect(r.coverage.find((c) => c.source === 'GovWin IQ')).toMatchObject({ status: 'ok' });
    expect(r.coverage.filter((c) => c.source.startsWith('G2X') || c.source.startsWith('SAM')).every((c) => c.status === 'skipped')).toBe(true);
    const opps = (await q(`select * from pipeline_opp`)).rows;
    expect(opps.length).toBeGreaterThan(10); expect(opps.length).toBeLessThan(130);                   // landscaping filtered out
    expect(new Set(opps.map((o) => o.govwin_id)).size).toBe(opps.length);                              // no duplicates
    const rec = opps.filter((o) => o.classification === 'likely_recompete'); expect(rec.length).toBeGreaterThan(0);           // GovWin-linked contract, not yet FPDS-verified → likely, not confirmed
    expect(opps.filter((o) => o.classification === 'confirmed_recompete')).toHaveLength(0);
    expect(rec[0].incumbent).toMatchObject({ name: 'INCUMBENT SYSTEMS LLC', value: 12_000_000, parentVehicle: '47QTCA21D0001' });      // thousands → dollars; task order number is the PIID
    expect(rec[0].incumbent.piid).toMatch(/^TO\d+$/);
    expect(opps.some((o) => o.value_usd == null && /^OPP1000(00|11)$/.test(o.govwin_id))).toBe(true);                           // oppValue "0" = not estimated, never $0
    expect(opps.every((o) => !/undetermined|tbd/i.test(`${o.set_aside ?? ''}${o.duration ?? ''}${o.instrument ?? ''}`))).toBe(true);
    expect(opps.some((o) => o.vehicle === 'OASIS PLUS MULTI AGENCY CONTRACT SMALL BUSINESS')).toBe(true);
    expect(opps.some((o) => o.agency === 'CBP')).toBe(true);
    expect(opps.some((o) => o.department === 'DOJ' && o.agency === 'FBI')).toBe(true);                                       // DOJ is a third department; STATE JUSTICE INSTITUTE is not DOJ
    expect(opps.every((o) => ['DoD/DoW', 'DHS', 'DOJ', 'HHS'].includes(o.department))).toBe(true); expect(opps.some((o) => o.department === 'HHS' && o.agency === 'NIH')).toBe(true);
    expect(Number(opps.find((o) => o.govwin_id === 'OPP100005').value_usd)).toBe(5_500_000);
    expect(opps.find((o) => o.govwin_id === 'OPP100000').sol_date_basis).toBe('deltek_estimate');
    expect((await q(`select o.id, o.govwin_id, o.sources, o.first_discovered, o.last_seen_run from pipeline_opp o where not exists (select 1 from pipeline_change c where c.opp_id=o.id and c.kind='new')`)).rows).toEqual([]);
    expect((await q(`select count(*) n from pipeline_change where kind='new'`)).rows[0].n).toBe(opps.length);
    expect(fake.stats.maxPageSize).toBeLessThanOrEqual(100);
  });
  it('stored priority is company-agnostic, value concentration reconciles with the store, and company fit stays disabled', async () => {
    const opp = (await q(`select priority, priority_detail from pipeline_opp where lifecycle='active' and review_state<>'review' limit 1`)).rows[0];
    expect(opp.priority_detail.components).toHaveLength(6); expect(opp.priority_detail.companyFit).toBeUndefined(); expect(['High', 'Medium', 'Low', 'Watch']).toContain(opp.priority);
    const v = await valueConcentration({ query: (t, p) => q(t, p) as any }); const direct = (await q(`select count(counted_value_usd) n, coalesce(sum(counted_value_usd),0) t from pipeline_opp where lifecycle='active' and review_state not in ('review','dismissed')`)).rows[0];
    expect(v.population.withValue).toBe(Number(direct.n)); expect(v.population.totalUsd).toBe(Number(direct.t)); expect(v.byDepartment.reduce((a, g) => a + g.valueUsd, 0)).toBe(v.population.totalUsd);
    expect(v.top[0].valueUsd).toBeGreaterThanOrEqual(v.top[1].valueUsd); expect(v.topShares[0].sharePct).toBeLessThanOrEqual(v.topShares[1].sharePct); expect(v.bySize.reduce((a, b) => a + b.n, 0)).toBe(v.population.withValue);
    expect(v.hhi.agency).toBeGreaterThan(0); expect(v.caveats.join(' ')).toMatch(/not obligations/);
  });
  it('GWAC/IDIQ/multiple-award vehicle ceilings are shown but never counted; priority value is neutral for them', async () => {
    const veh = (await q(`select value_usd, counted_value_usd, value_kind, priority_detail from pipeline_opp where lifecycle='active' and review_state<>'review' and value_kind='vehicle_ceiling' and value_usd is not null limit 5`)).rows;
    expect(veh.length).toBeGreaterThan(0); for (const v of veh) { expect(v.counted_value_usd).toBeNull(); expect(v.priority_detail.components.find((c: any) => c.key === 'value').score).toBe(50); }
    const real = (await q(`select counted_value_usd, value_usd from pipeline_opp where lifecycle='active' and value_kind='procurement' and value_usd is not null limit 3`)).rows; for (const r of real) expect(Number(r.counted_value_usd)).toBe(Number(r.value_usd));
    const v = await valueConcentration({ query: (t, p) => q(t, p) as any }); expect(v.vehicleCeilings.count).toBeGreaterThan(0); expect(v.caveats.join(' ')).toMatch(/NOT counted/);
    const sum = Number((await q(`select coalesce(sum(counted_value_usd),0) t from pipeline_opp where lifecycle='active' and review_state not in ('review','dismissed')`)).rows[0].t); expect(v.population.totalUsd).toBe(sum);
  });
  it('enrichment backlog: records deferred by the per-run call cap are enriched on later runs, not forgotten', async () => {
    await q(`update pipeline_opp set fields = fields - 'enriched_at'`); await setS('pipeline.govwin.enrich_per_run', 4);
    const before = Number((await q(`select count(*) n from pipeline_opp where fields ? 'enriched_at'`)).rows[0].n);
    await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    const after = Number((await q(`select count(*) n from pipeline_opp where fields ? 'enriched_at'`)).rows[0].n);
    expect(after - before).toBeGreaterThan(0); expect(after - before).toBeLessThanOrEqual(4 + 1);
    await setS('pipeline.govwin.enrich_per_run', 150); await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    expect(Number((await q(`select count(*) n from pipeline_opp where lifecycle='active' and (fields->>'enriched_at') is null`)).rows[0].n)).toBe(0);
  });
  it('the workbook has the seven sheets, 42 required columns in order, typed dates, links, and honest partial labelling', async () => {
    const run = (await q(`select report_file, status from pipeline_run where dry_run=false order by id desc limit 1`)).rows[0];
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(run.report_file);
    expect(wb.worksheets.map((w) => w.name)).toEqual(SHEETS);
    const m = wb.getWorksheet(SHEETS[1])!; const head = (m.getRow(5).values as any[]).slice(1, 43); expect(head).toEqual([...MASTER_COLUMNS]);
    const row = m.getRow(6); expect(row.getCell(6).value).toBeInstanceOf(Date); const nums = []; for (let i = 6; i < 40; i++) { const v = m.getRow(i).getCell(8).value; if (v != null) nums.push(v); } expect(nums.length).toBeGreaterThan(0); expect(nums.every((v) => typeof v === 'number')).toBe(true);
    expect((row.getCell(37).value as any).hyperlink).toMatch(/^https:\/\/iq\.govwin\.com/);
    const hdr = (m.getRow(5).values as any[]).slice(1); const iAll = hdr.indexOf('All Source IDs'); expect(iAll).toBeGreaterThan(41); expect(hdr).toEqual(expect.arrayContaining(['SAM.gov Notice ID', 'Agency Forecast ID (G2X)', 'Contract / Task Order No. (FPDS or imported list)']));
    const ids: string[] = []; for (let i = 6; i < 60; i++) { const v = m.getRow(i).getCell(iAll + 1).value; if (v) ids.push(String(v)); } expect(ids.length).toBeGreaterThan(0); expect(ids.some((x) => /GovWin OPP\d+/.test(x))).toBe(true); expect(ids.every((x) => /(GovWin|SAM\.gov|Agency forecast|Contract\/TO|Solicitation) /.test(x))).toBe(true);
    for (const name of [SHEETS[3], SHEETS[4], SHEETS[5]]) { const h2 = (wb.getWorksheet(name)!.getRow(5).values as any[]).slice(1); expect(h2[h2.length - 1]).toBe('Source IDs'); }
    const exec = wb.getWorksheet(SHEETS[0])!; const text = JSON.stringify(exec.getSheetValues()); expect(text).toMatch(/PARTIAL REPORT/);
    expect((await validateWorkbook(run.report_file, { masterRows: 0, runId: 1, withLinks: 0 })).ok).toBe(true);
  });
  it('second run detects a moved date as a material change and is idempotent for unchanged records', async () => {
    const before = Number((await q(`select count(*) n from pipeline_opp`)).rows[0].n);
    fake.data.opps[0].solicitationDate = { value: '2029-01-01T00:00:00', deltekEstimate: 'true', govtEstimate: 'false' }; fake.data.opps[0].awardDate = { value: '2029-06-01T00:00:00', deltekEstimate: 'true', govtEstimate: 'false' };
    fake.data.opps[0].updateDate = new Date().toISOString().slice(0, 19);
    const r = await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    expect(Number((await q(`select count(*) n from pipeline_opp`)).rows[0].n)).toBe(before);
    const ch = (await q(`select * from pipeline_change where run_id=$1 and kind='changed' and field='sol_date'`, [r.runId])).rows;
    expect(ch).toHaveLength(1); expect(ch[0].material).toBe(true); expect(ch[0].new_value).toBe('2029-01-01');
    const lc = (await q(`select lifecycle from pipeline_opp where govwin_id='OPP100000'`)).rows[0].lifecycle; expect(lc).toBe('out_of_window');   // pushed beyond 24 months — not "cancelled"
    expect((await q(`select count(*) n from pipeline_snapshot where opp_id=(select id from pipeline_opp where govwin_id='OPP100000')`)).rows[0].n).toBeGreaterThanOrEqual(2);
  });
  it('a GovWin outage yields a labelled partial run and never marks records as disappeared', async () => {
    const before = (await q(`select count(*) n from pipeline_opp where lifecycle='active'`)).rows[0].n;
    fake.mode.value = 'down';
    const r = await runPipeline({ trigger: 'manual' });
    fake.mode.value = 'ok';
    expect(r.status).not.toBe('complete'); expect(r.coverage.find((c) => c.source === 'GovWin IQ')!.status).not.toBe('ok');
    expect((await q(`select count(*) n from pipeline_opp where lifecycle='active'`)).rows[0].n).toBe(before);
    expect((await q(`select count(*) n from pipeline_change where run_id=$1 and kind in ('cancelled','no_longer_matched','source_removed')`, [r.runId])).rows[0].n).toBe(0);
  });
  it('refuses to run twice concurrently', async () => {
    const a = runPipeline({ dryRun: true, skipGovWinVerify: true }); await new Promise((r) => setTimeout(r, 50));
    await expect(runPipeline({ dryRun: true })).rejects.toThrow(/already in progress/); await a;
  });
  it('licensed GovWin rows are WITHHELD from the downloadable workbook until the licence is confirmed (they stay visible in the app); regeneration needs no API calls', async () => {
    await setS('pipeline.export_rights', 'unconfirmed'); await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    const stored = Number((await q(`select count(*) n from pipeline_opp where 'govwin' = any(sources)`)).rows[0].n); expect(stored).toBeGreaterThan(5);
    const run = (await q(`select report_file from pipeline_run where dry_run=false order by id desc limit 1`)).rows[0];
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(run.report_file); expect(String(wb.getWorksheet(SHEETS[1])!.getRow(6).getCell(1).value)).toMatch(/^No qualifying/);
    expect(JSON.stringify(wb.getWorksheet(SHEETS[0])!.getSheetValues())).toMatch(/WITHHELD/);
    await setS('pipeline.export_rights', 'confirmed_internal'); const calls = fake.stats.calls;
    const { regenerateReport } = await import('../../src/pipeline/run.ts'); const g = await regenerateReport();
    expect(fake.stats.calls).toBe(calls); expect(g.validation).toMatchObject({ ok: true });
    const wb2 = new ExcelJS.Workbook(); await wb2.xlsx.readFile(g.file!); expect(String(wb2.getWorksheet(SHEETS[1])!.getRow(6).getCell(1).value)).not.toMatch(/^No qualifying/);
    expect(JSON.stringify(wb2.getWorksheet(SHEETS[0])!.getSheetValues())).not.toMatch(/WITHHELD/);
  });
  it('a single description-only keyword mention is kept for review, not qualified (and the rule can be relaxed)', async () => {
    gw.__resetRateLimit(); fake.mode.value = 'ok'; await q(`delete from govwin_call`);
    const strong = (await q(`select review_state, relevance_detail->>'rationale' r from pipeline_opp where govwin_id='OPP100007'`)).rows[0];
    expect(strong.review_state).toBe('review'); expect(strong.r).toMatch(/single description-only mention/);
    expect(Number((await q(`select count(*) n from pipeline_opp where lifecycle='active' and review_state='none' and 'govwin'=any(sources) and not exists (select 1 from jsonb_array_elements(relevance_detail->'hits') h where h->>'where'='title') and jsonb_array_length(relevance_detail->'hits') < 2 and not coalesce((fields->>'user_relevant')::boolean,false)`)).rows[0].n)).toBe(0);   // nothing weak is in the main list
    await setS('pipeline.relevance.evidence', 'any'); await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    expect((await q(`select review_state from pipeline_opp where govwin_id='OPP100007'`)).rows[0].review_state).toBe('none');
    await setS('pipeline.relevance.evidence', 'strong'); await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    expect((await q(`select review_state from pipeline_opp where govwin_id='OPP100007'`)).rows[0].review_state).toBe('review');
  });
  it('a department seen for the first time is back-filled from 1900; departments already back-filled stay incremental', async () => {
    gw.__resetRateLimit(); fake.mode.value = 'ok'; await q(`delete from govwin_call`); await setS('pipeline.govwin.backfilled_depts', ['DoD/DoW', 'DHS']); await setS('pipeline.govwin.kw_sweep_depts', ['DoD/DoW', 'DHS']); fake.stats.paths.length = 0;
    await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    const oppCalls = fake.stats.paths.filter((p) => p.startsWith('/opportunities?') && !p.includes('q='));
    const fromOf = (id: number) => oppCalls.filter((p) => p.includes(`govEntityId=${id}&`) || p.includes(`govEntityId=${id}`)).map((p) => new URL('http://x' + p).searchParams.get('oppSelectionDateFrom'));
    expect(fromOf(41).length).toBeGreaterThan(0); expect(fromOf(41).every((f) => f === '01/01/1900')).toBe(true);        // DOJ (41): full history
    expect(fromOf(11).length).toBeGreaterThan(0); expect(fromOf(11).every((f) => f !== '01/01/1900')).toBe(true);        // Army (11): incremental
    expect((await q(`select value from setting where key='pipeline.govwin.backfilled_depts'`)).rows[0].value).toContain('DOJ');
    expect(fake.stats.paths.some((p) => p.includes('q=') && p.includes('govEntityId=4'))).toBe(true);                    // and DOJ got its keyword-index sweep
  });
  it('imported lists are replayed into every pull: mapped, flagged relevant, deduplicated by task-order number, persistent, and switchable', async () => {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Tab 2 Not in Tab 3'); const H = ['Keyword Mentioned', 'Contract Status', 'Task Order Status', 'NAICS', 'Buying Org: Level 1', 'Buying Org: Level 2', 'Task Order Name', 'Description', 'Contractors', 'Set-Aside Type', 'Task Order / BPA Number', 'Contract Vehicle / Program', 'Task Order Spending to Date ($K)', 'Task Order Ceiling Value ($K)', 'Task Order Start Date', 'Task Order Last Date to Order', 'Task Order Ultimate Expiration Date', 'Source Tab 2 Row', 'Comparison Result', 'Review Notes'];
    ws.addRow(H); const row = (o: Record<string, unknown>) => ws.addRow(H.map((h) => o[h] ?? null));
    row({ 'Keyword Mentioned': 'Y', 'Contract Status': 'Active', 'Task Order Status': 'Active', NAICS: '541512 - Computer Systems Design Services', 'Buying Org: Level 1': 'HOMELAND SECURITY', 'Buying Org: Level 2': 'CUSTOMS AND BORDER PROTECTION', 'Task Order Name': 'Landscape Mowing Support', Description: 'Mowing', Contractors: 'ACME LLC', 'Set-Aside Type': 'No set aside used.', 'Task Order / BPA Number': 'IMP-TO-0001', 'Contract Vehicle / Program': 'GSA MAS', 'Task Order Spending to Date ($K)': 2000, 'Task Order Ceiling Value ($K)': 2500, 'Task Order Start Date': '"2025-05-15T00:00:00.000Z"', 'Task Order Ultimate Expiration Date': '"2027-05-14T00:00:00.000Z"', 'Comparison Result': 'No match identified' });
    row({ 'Keyword Mentioned': 'Y', 'Contract Status': 'Expired', 'Task Order Status': 'Active', NAICS: '541519 - Other', 'Buying Org: Level 1': 'DEFENSE', 'Buying Org: Level 2': 'JOINT CHIEFS OF STAFF', 'Task Order Name': 'Staff IT Services', Contractors: 'BETA INC', 'Task Order / BPA Number': 'IMP-TO-0002', 'Task Order Ceiling Value ($K)': 900, 'Task Order Ultimate Expiration Date': new Date('2027-02-12T00:00:00Z'), 'Comparison Result': 'Potential program overlap - review', 'Review Notes': 'Related to ODOS IV; review before adding.' });
    row({ 'Keyword Mentioned': 'Y', 'Buying Org: Level 1': 'JUSTICE', 'Buying Org: Level 2': 'FEDERAL BUREAU OF INVESTIGATION', 'Task Order Name': 'Case Systems Support', Contractors: 'GAMMA CORP', 'Task Order / BPA Number': 'IMP-TO-0003', 'Task Order Ultimate Expiration Date': '2027-08-01' });
    const gwTo = (await q(`select incumbent->>'piid' piid, id from pipeline_opp where incumbent->>'piid' like 'TO%' and 'govwin'=any(sources) limit 1`)).rows[0];
    row({ 'Keyword Mentioned': 'Y', 'Buying Org: Level 1': 'DEFENSE', 'Buying Org: Level 2': 'ARMY', 'Task Order Name': 'Already known as a GovWin incumbent', Contractors: 'INCUMBENT SYSTEMS LLC', 'Task Order / BPA Number': gwTo.piid, 'Task Order Ultimate Expiration Date': '2027-03-31' });
    const file = join(mkdtempSync(join(tmpdir(), 'fih-imp-')), 'list.xlsx'); await wb.xlsx.writeFile(file);
    const { importWorkbook } = await import('../../src/pipeline/imports.ts'); const a = await importWorkbook(file, 'Test list'); expect(a).toMatchObject({ rows: 4, created: true }); expect((await importWorkbook(file, 'Test list')).created).toBe(false);   // same file → no duplicate import
    const before = Number((await q(`select count(*) n from pipeline_opp`)).rows[0].n);
    const r = await runPipeline({ trigger: 'manual', skipGovWinVerify: true }); expect(r.coverage.find((c) => c.source === 'Imported lists')).toMatchObject({ status: 'ok' });
    const imp = (await q(`select * from pipeline_opp where 'imported_list' = any(sources)`)).rows; expect(imp).toHaveLength(4);
    const one = imp.find((o) => o.piid === 'IMP-TO-0001'); expect(one).toMatchObject({ department: 'DHS', agency: 'CBP', classification: 'expiring_no_followon', naics: '541512', review_state: 'none' }); expect(one.fields.user_relevant).toBe(true);
    expect(one.incumbent).toMatchObject({ name: 'ACME LLC', piid: 'IMP-TO-0001', value: 2_500_000, spendingToDate: 2_000_000, endDate: '2027-05-14', source: 'GovWin export (imported list)' }); expect(one.incumbent.obligations ?? null).toBeNull();   // the list's spending is not an official obligation
    expect(one.fields.derived_release).toBe('2026-11-14'); expect(imp.find((o) => o.piid === 'IMP-TO-0003').fields.derived_release).toBe('2027-02-01');          // expiration − 6 months, labelled derived
    expect(one.sol_date).toBeNull(); expect(one.gaps.join(' ')).toMatch(/DERIVED/);
    expect(one.set_aside).toBe('No set aside used'); expect(one.relevance_detail.rationale).toMatch(/Keyword Mentioned = Y/);
    expect(imp.find((o) => o.piid === 'IMP-TO-0002')).toMatchObject({ department: 'DoD/DoW', agency: 'OSD/Joint Staff' }); expect(imp.find((o) => o.piid === 'IMP-TO-0002').fields.other).toMatch(/possible program overlap/);
    expect(imp.find((o) => o.piid === 'IMP-TO-0003')).toMatchObject({ department: 'DOJ', agency: 'FBI' });
    expect(imp.find((o) => o.id === gwTo.id)).toBeTruthy();                                              // merged into the GovWin opportunity through the incumbent PIID, not duplicated
    expect(Number((await q(`select count(*) n from pipeline_opp`)).rows[0].n)).toBe(before + 3);
    await runPipeline({ trigger: 'manual', skipGovWinVerify: true }); expect(Number((await q(`select count(*) n from pipeline_opp`)).rows[0].n)).toBe(before + 3);          // next day's pull: still there, still no duplicates
    await q(`update pipeline_import set enabled=false`); await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    expect((await q(`select lifecycle from pipeline_opp where piid='IMP-TO-0001'`)).rows[0].lifecycle).toBe('no_longer_matched');      // switched off: kept, marked, not deleted
    await q(`update pipeline_import set enabled=true`);
  });
  it('zero-row workbook explains whether zero is real or due to incomplete coverage', async () => {
    await q(`update pipeline_opp set lifecycle='unavailable'`); fake.data.opps = fake.data.opps.map((o) => ({ ...o, title: 'Grounds', description: 'Mowing' }));
    const r = await runPipeline({ dryRun: true, skipGovWinVerify: true });
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(r.file!); const t = JSON.stringify(wb.getWorksheet(SHEETS[0])!.getSheetValues());
    expect(t).toMatch(/INCOMPLETE|does not mean there are none/); expect(r.validation).toMatchObject({ ok: true });
  });
});
