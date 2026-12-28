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
import { discoverGsaForecast, candidateFromGsa } from '../../src/pipeline/gsa.ts';
import { runPipeline } from '../../src/pipeline/run.ts';

const naics = (c: string, l: string) => `<div class="taxonomy-term"><h2><a href="/t/1"><div class="field field--name-name field__item">${c}</div></a></h2><div class="field field--name-field-label field__item">${l}</div></div>`;
const time = (d: string) => `<time datetime="${d}T12:00:00Z" class="datetime">x</time>`;
const rec = (nid: string, o: Record<string, unknown>) => ({ nid, render: { nid, title: 'Artificial Intelligence and Cybersecurity Support', body: '<p>Artificial intelligence &amp; cybersecurity engineering.</p>', field_result_id: 'Department of Veterans Affairs', field_funding_organization: 'Office of Information and Technology', field_place_of_performance: '<span>DC</span>', field_source_listing_id: `AG${nid}_1793211783`, field_award_status: 'Acquisition Planning', field_contract_type: 'Firm Fixed Price', field_estimated_award_fy: '2027', field_estimated_contract_v_max: '$5M - $9.9M', field_naics_code: naics('541512', 'Computer Systems Design Services'), field_acquisition_strategy: 'Small Business', field_period_of_performance: `${time('2027-04-01')} - ${time('2028-03-31')}`, created: time('2026-10-01'), changed: time('2026-10-02'), ...o } });
const DATA = [
  rec('1', {}),
  rec('2', { title: 'Cloud Migration Services', body: 'Artificial intelligence and cloud migration.', field_result_id: 'Department of Commerce', field_funding_organization: 'NOAA', field_source_listing_id: 'NOAA_27_09' }),
  rec('3', { title: 'Common Application Services', body: 'Maintain the common application framework.', field_result_id: 'Department of Homeland Security', field_funding_organization: 'CBP' }),
  rec('4', { title: 'Common Application Services', body: 'Maintain the common application framework.', field_result_id: 'Department of the Interior', field_funding_organization: 'Bureau of Reclamation' }),
  rec('5', { title: 'Janitorial Services', body: 'Custodial.', field_naics_code: naics('561720', 'Janitorial Services'), field_result_id: 'General Services Administration', field_funding_organization: 'PBS', field_estimated_contract_v_max: 'Below $150K' }),
];
let server: http.Server; let mode: 'ok' | 'short' | 'html' = 'ok';
beforeAll(async () => {
  await resetDb();
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x'); if (mode === 'html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html/>'); }
    const range = Number(u.searchParams.get('range') ?? 25), page = Number(u.searchParams.get('page') ?? 0); const all = mode === 'short' ? DATA.slice(0, 3) : DATA;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ listing: { total: String(DATA.length), count: range, data: all.slice(page * 2, page * 2 + 2) } }));      // two per page to exercise paging
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); process.env.FIH_GSA_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await setS('pipeline.report_dir', mkdtempSync(join(tmpdir(), 'fih-gsa-')));
});
afterAll(async () => { process.env.FIH_GSA_URL = 'http://127.0.0.1:9'; server.close(); await closePool(); });

describe('GSA Acquisition Gateway forecast connector', () => {
  it('maps agency, NAICS, value range (lower bound; "Below" is unknown), period of performance, FY and set-aside', () => {
    const c = candidateFromGsa(DATA[0])!;
    expect(c).toMatchObject({ source: 'gsa_forecast', sourceId: 'AGF-1', department: 'VA', naics: '541512', valueUsd: 5e6, fiscalYear: 2027, awardDate: '2027-04-01', awardBasis: 'performance_start', duration: '2027-04-01 to 2028-03-31', instrument: 'Firm Fixed Price', setAside: 'Small Business' });
    expect(c.solicitationNumber).toBeUndefined(); expect(c.description).toBe('Artificial intelligence & cybersecurity engineering.');
    expect(candidateFromGsa(DATA[1])).toMatchObject({ department: 'Dept. of Commerce', agency: 'NOAA', solicitationNumber: 'NOAA_27_09' });
    expect(candidateFromGsa(DATA[4])!.valueUsd).toBeNull();
  });
  it('pages the listing, and reports a short or non-JSON feed as partial/failed rather than as no forecasts', async () => {
    const ok = await discoverGsaForecast(); expect(ok.coverage).toMatchObject({ status: 'ok', fetched: 5, expected: 5 }); expect(ok.candidates).toHaveLength(5);
    mode = 'short'; const part = await discoverGsaForecast(); expect(part.coverage.status).toBe('partial'); expect(part.coverage.detail).toMatch(/Incomplete/);
    mode = 'html'; const bad = await discoverGsaForecast(); mode = 'ok'; expect(bad.coverage.status).toBe('failed'); expect(bad.candidates).toHaveLength(0);
  });
  it('flows through a run: keyword matches kept (other agencies labelled by agency), IT-NAICS-only tracked-department items go to review, other agencies without keywords are dropped', async () => {
    const r = await runPipeline({ trigger: 'manual', skipGovWinVerify: true });
    expect(r.coverage.find((c) => c.source === 'GSA Acquisition Gateway forecast')).toMatchObject({ status: 'ok' });
    const by = async (id: string) => (await q(`select o.* from pipeline_opp o join pipeline_source_record s on s.opp_id=o.id where s.source='gsa_forecast' and s.source_id=$1`, [id])).rows[0];
    expect(await by('AGF-1')).toMatchObject({ department: 'VA', review_state: expect.not.stringMatching(/^review$/) });
    expect(await by('AGF-2')).toMatchObject({ department: 'Dept. of Commerce', agency: 'NOAA' });
    expect(await by('AGF-3')).toMatchObject({ department: 'DHS', review_state: 'review' });      // CBP, IT NAICS, no keyword: found, but not in the report body
    expect(await by('AGF-4')).toBeUndefined();                                                  // Interior, no keyword: dropped
    expect(await by('AGF-5')).toBeUndefined();
    await setS('pipeline.scope.other_agency_forecasts', false);
    await runPipeline({ trigger: 'manual', skipGovWinVerify: true }); expect((await by('AGF-2')).lifecycle).not.toBe('active');
    await setS('pipeline.scope.other_agency_forecasts', true);
  });
});
