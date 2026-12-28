import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const pgPw = () => process.env.FIH_PG_PASSWORD || execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'fih.postgres', '-a', 'fih', '-w']).toString().trim();
vi.mock('../../src/secrets/keychain.ts', () => ({ getSecret: async (n: string) => (n === 'postgres' ? pgPw() : null), setSecret: async () => {}, deleteSecret: async () => {}, hasSecret: async () => false }));
import { resetDb, closePool } from '../helpers.ts';
import { q } from '../../src/db/pool.ts';
import { setS } from '../../src/pipeline/settings.ts';
import { discoverAPFS, candidateFromApfs, rangeLowerBound } from '../../src/pipeline/apfs.ts';
import { runPipeline } from '../../src/pipeline/run.ts';

const rec = (o: Record<string, unknown>) => ({ forecastId: 1, apfsNumber: 'F2026070001', component: 'CBP/OIT', title: 'Cloud Migration and DevSecOps Platform', description: 'Provide cloud migration and DevSecOps engineering.\u0002 More text.', naics: '541512 - Computer Systems Design Services', contractStatus: 'New Requirement', contractVehicle: 'IDIQ TO/DO (Non Strategic Sourcing Vehicle Multiple Award Contract)', dollarRange: '$5M - $9.9M', smallBusinessProgram: 'SB', smallBusinessSetAside: 'Full', estimatedSolicitationRelease: '2027-03-15', awardDate: '2027-07-01', fiscalYearEstimatedAward: 2027, forecastPublished: '2026-09-01', awardQuarter: 'Q4 FY 2027', contractor: 'None', contractNumber: null, ...o });
let server: http.Server; let mode: 'ok' | 'html' = 'ok'; let hits = 0;
const DATA = [rec({}), rec({ forecastId: 2, apfsNumber: 'F2026070002', title: 'Enterprise Cybersecurity Operations Follow-on', contractStatus: 'Follow On to Competed Action', contractor: 'INCUMBENT SYSTEMS LLC', contractNumber: 'Current task order 70CMSD22D0000001', dollarRange: '$100M - $249M', contractVehicle: 'Definitive Contract' }), rec({ forecastId: 3, apfsNumber: 'F2026070003', title: 'Cloud Migration Support (cancelled)', contractStatus: 'No Longer Required' }), rec({ forecastId: 4, apfsNumber: 'F2026070004', title: 'Snow plow garage roof repair', description: 'Roof repair.' })];
beforeAll(async () => {
  await resetDb(); server = http.createServer((req, res) => { hits++; if (req.url?.startsWith('/api/apfs-public/forecasts/all')) { if (mode === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>moved to dhs.gov</html>'); } res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify(DATA)); } res.writeHead(404).end(); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); process.env.FIH_APFS_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await setS('pipeline.report_dir', mkdtempSync(join(tmpdir(), 'fih-apfs-')));
});
afterAll(async () => { delete process.env.FIH_APFS_URL; server.close(); await closePool(); });

describe('DHS APFS forecast connector', () => {
  it('maps agency-stated dates, dollar range, vehicle and follow-on/incumbent facts', () => {
    expect(rangeLowerBound('$2M to $5M')).toBe(2e6); expect(rangeLowerBound('Over $100M')).toBe(100e6); expect(rangeLowerBound('$350K to $500K')).toBe(350e3); expect(rangeLowerBound('TBD')).toBeNull();
    const n = candidateFromApfs(DATA[0])!; expect(n).toMatchObject({ source: 'apfs_forecast', sourceId: 'F2026070001', solicitationNumber: 'F2026070001', department: 'DHS', agency: 'CBP', solDate: '2027-03-15', solBasis: 'government_estimate', awardDate: '2027-07-01', valueUsd: 5e6, instrument: 'Task Order', classHint: 'new_requirement', naics: '541512' });
    expect(n.setAside).toBe('SB set-aside'); expect(n.incumbent).toBeUndefined(); expect(candidateFromApfs(rec({ contractStatus: 'Recompete' }))!.classHint).toBe('confirmed_recompete');
    expect(n.description).not.toMatch(/\u0002/); expect(n.valueNote).toMatch(/lower bound/); expect(n.url).toMatch(/\/public-view\/1$/);
    const f = candidateFromApfs(DATA[1])!; expect(f.classHint).toBe('confirmed_recompete'); expect(f.incumbent).toMatchObject({ name: 'INCUMBENT SYSTEMS LLC', piid: '70CMSD22D0000001', source: 'APFS (agency-stated)' }); expect(f.incumbent!.endDate).toBeUndefined();   // no end date is invented
    expect(candidateFromApfs(DATA[2])!.status).toMatch(/^Cancelled/);
  });
  it('reads the feed once and reports a feed that stopped answering as FAILED with the reason, not as zero forecasts', async () => {
    hits = 0; const ok = await discoverAPFS({ from: '2026-10-27', to: '2028-10-27' }); expect(ok.coverage.status).toBe('ok'); expect(ok.candidates).toHaveLength(4); expect(hits).toBe(1);
    mode = 'html'; const bad = await discoverAPFS({ from: '2026-10-27', to: '2028-10-27' }); mode = 'ok'; expect(bad.coverage.status).toBe('failed'); expect(bad.candidates).toHaveLength(0); expect(bad.coverage.detail).toMatch(/apfs-era\.dhs\.gov/);
  });
  it('flows through a run: keyword-filtered, agency-stated recompete confirmed, cancellation recorded, and a dead feed never marks records gone', async () => {
    const r = await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    expect(r.coverage.find((c) => c.source === 'APFS forecast')).toMatchObject({ status: 'ok' });
    const opps = (await q(`select * from pipeline_opp where 'apfs_forecast' = any(sources)`)).rows; const by = (n: string) => opps.find((o) => o.solicitation_number === n);
    expect(by('F2026070001')).toMatchObject({ department: 'DHS', agency: 'CBP', classification: 'new_requirement', sol_date_basis: 'government_estimate' }); expect(new Date(by('F2026070001').sol_date).toISOString().slice(0, 10)).toBe('2027-03-15');
    expect(by('F2026070002')).toMatchObject({ classification: 'confirmed_recompete' }); expect(by('F2026070002').incumbent.name).toBe('INCUMBENT SYSTEMS LLC');
    expect(by('F2026070003').lifecycle).toBe('cancelled'); expect(by('F2026070004')).toMatchObject({ review_state: 'review' });   // IT NAICS but no keyword evidence → review queue only, never the report body
    mode = 'html'; const r2 = await runPipeline({ trigger: 'manual', skipGovWinVerify: true }); mode = 'ok';
    expect(r2.coverage.find((c) => c.source === 'APFS forecast')!.status).toBe('failed'); expect(r2.status).not.toBe('complete');
    expect((await q(`select count(*) n from pipeline_opp where 'apfs_forecast' = any(sources) and lifecycle='no_longer_matched'`)).rows[0].n).toBe(0);
  });
});
