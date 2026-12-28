import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
const pgPw = () => process.env.FIH_PG_PASSWORD || execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'fih.postgres', '-a', 'fih', '-w']).toString().trim();
vi.mock('../../src/secrets/keychain.ts', () => ({ getSecret: async (n: string) => (n === 'postgres' ? pgPw() : null), setSecret: async () => {}, deleteSecret: async () => {}, hasSecret: async () => false }));
import { resetDb, closePool } from '../helpers.ts';
import { setS } from '../../src/pipeline/settings.ts';
import { discoverG2XExpiring, discoverG2XForecasts } from '../../src/pipeline/sources.ts';
import { Audit } from '../../src/pipeline/audit.ts';

beforeAll(async () => { await resetDb(); process.env.FAKE_G2X = 'ok'; process.env.FIH_G2X_RETRY_MS = '1'; process.env.FIH_G2X_PASS_MS = '1'; await setS('pipeline.g2x.naics', ['541512']); await setS('pipeline.g2x.max_pages', 2); await setS('pipeline.g2x.hard_page_cap', 3); });
afterAll(async () => { process.env.FAKE_G2X = 'unauth'; await closePool(); });

describe('G2X expiring-award slice completeness', () => {
  it('a single day above the page ceiling is retrieved completely above a value floor and reported as value-floored (never silently truncated)', async () => {
    const audit = new Audit(); const r = await discoverG2XExpiring({ from: '2030-01-01', to: '2030-01-02' }, audit);
    expect(r.candidates.length).toBeGreaterThanOrEqual(2); expect(r.coverage.status).toBe('ok');
    const c = audit.completeness[0]; expect(c.truncated).toBe(0); expect(c.flooredUnits?.length).toBe(5);                    // one per department in scope
    expect(r.coverage.detail).toMatch(/complete only for awards ≥ \$25,000/); expect(c.flooredUnits![0]).toMatch(/obligated ≥ \$25,000/);
  });
  it('a slice that keeps failing is retried, then named as FAILED and the source is marked partial', async () => {
    const audit = new Audit(); const r = await discoverG2XExpiring({ from: '2030-01-03', to: '2030-01-04' }, audit);
    expect(r.coverage.status).toBe('failed'); expect(audit.completeness[0].failed).toBeGreaterThan(0); expect(audit.completeness[0].failedUnits[0]).toMatch(/2030-01-03/); expect(r.coverage.detail).toMatch(/failed after retries/);
  });
  it('the floor is configurable and 0 disables it (then the oversized day is reported TRUNCATED)', async () => {
    await setS('pipeline.g2x.overflow_min_obligated', 0); const audit = new Audit(); const r = await discoverG2XExpiring({ from: '2030-01-01', to: '2030-01-02' }, audit);
    expect(audit.completeness[0].truncated).toBeGreaterThan(0); expect(r.coverage.status).toBe('partial'); await setS('pipeline.g2x.overflow_min_obligated', 25000);
  });
});

describe('G2X agency forecasts (per fiscal year, exhaustive)', () => {
  it('reads every page for each enabled department and fiscal year, reports exact totals, and names a failed unit', async () => {
    await setS('pipeline.scope.departments', ['HHS', 'DHS', 'VA']);
    const audit = new Audit(); const r = await discoverG2XForecasts({ from: '2026-10-22', to: '2027-03-01' }, audit);
    const hhs = r.candidates.filter((c) => c.department === 'HHS'); expect(hhs).toHaveLength(60); expect(hhs[0].agency).toBe('NIH'); expect(hhs[0].fiscalYear).toBe(2027); expect(new Set(hhs.map((c) => c.sourceId)).size).toBe(60);
    const c = audit.completeness[0]; expect(c.units).toBe(3); expect(c.complete).toBe(2); expect(c.failed).toBe(1); expect(c.failedUnits[0]).toMatch(/VA FY2027/);
    expect(r.coverage.status).toBe('partial'); expect(r.coverage.detail).toMatch(/60 reported/);
    await setS('pipeline.scope.departments', ['DoD/DoW', 'DHS', 'DOJ', 'HHS', 'VA']);
  });
});
