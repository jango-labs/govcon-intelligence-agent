import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { resolve } from 'node:path';

describe('G2X CLI connector', () => {
  const fake = resolve('tests/fixtures/fake-govcon.mjs');
  const load = async () => { process.env.FIH_GOVCON_BIN = fake; vi.resetModules(); return import('../../src/connectors/g2x.ts'); };
  it('reports signed-in status and searches with cursors and partial flag', async () => {
    process.env.FAKE_G2X = 'ok'; const g = await load();
    expect((await g.g2xStatus()).signedIn).toBe(true);
    const r = await g.g2xSearch('opportunities', 'zero trust', { limit: 5, filters: ['naics=541512'] });
    expect(r.rows).toHaveLength(2); expect(r.nextCursor).toBe('c2'); expect(r.partial).toBe(false);
    process.env.FAKE_G2X = 'partial'; expect((await g.g2xSearch('contracts', 'x')).partial).toBe(true);
  });
  it('surfaces authentication failure with an actionable message, never silently', async () => {
    process.env.FAKE_G2X = 'unauth'; const g = await load();
    const s = await g.g2xStatus(); expect(s.signedIn).toBe(false); expect(s.detail).toMatch(/govcon login/);
    await expect(g.g2xSearch('contracts', 'x')).rejects.toMatchObject({ code: 'unauthenticated', retryable: false, exit: 3 });
  });
  it('maps rate limits as retryable and rejects non-JSON output', async () => {
    process.env.FAKE_G2X = 'rate'; let g = await load();
    await expect(g.g2xSearch('contracts', 'x')).rejects.toMatchObject({ code: 'rate_limited', retryable: true });
    process.env.FAKE_G2X = 'garbage'; g = await load();
    await expect(g.g2xSearch('contracts', 'x')).rejects.toThrow();
  });
  it('maps G2X rows to candidate developments without inventing fields', async () => {
    const { rowToCandidate } = await import('../../src/connectors/g2x-pull.ts');
    const c = rowToCandidate('opportunities', { id: 'a1', title: 'Synthetic Zero Trust Gateway Support', record_url: 'https://g2x.com/app/opp/a1', facts: { agency: 'DHS CBP', solicitation_number: 'SYN-26-0001' } }, '2026-10-15')!;
    expect(c).toMatchObject({ eventType: 'opportunity', agencyKeys: ['CBP', 'DHS'], url: 'https://g2x.com/app/opp/a1' }); expect(c.identifiers).toContain('SYN-26-0001'); expect(c.value).toBeUndefined(); expect(c.awardee).toBeUndefined();
    expect(rowToCandidate('contracts', { facts: {} }, '2026-10-15')).toBeNull();
  });
  afterAll(() => { delete process.env.FIH_GOVCON_BIN; delete process.env.FAKE_G2X; });
});

describe('SAM.gov connector', () => {
  const KEY = 'SAMTESTKEY123456789';
  beforeAll(() => { process.env.FIH_SECRET_SAM_GOV_API_KEY = KEY; });
  afterAll(() => { delete process.env.FIH_SECRET_SAM_GOV_API_KEY; vi.unstubAllGlobals(); });
  it('builds a query with date window and never leaks the key in errors', async () => {
    const { samUrl, searchSam } = await import('../../src/connectors/sam.ts');
    const url = samUrl({ keyword: 'zero trust', ncode: '541512', limit: 5, postedFrom: new Date('2026-09-01'), postedTo: new Date('2026-10-01') }, KEY);
    expect(url).toContain('postedFrom=09%2F01%2F2026'); expect(url).toContain('ncode=541512'); expect(url).toContain('title=zero+trust');
    vi.stubGlobal('fetch', vi.fn(async (u: string) => new Response(`bad request for ${u}`, { status: 400 })));
    await expect(searchSam({ keyword: 'x', limit: 1 })).rejects.toThrow(/^(?!.*SAMTESTKEY).*$/s);
  });
  it('parses notices and the connection test reports a real outcome', async () => {
    const { testSam } = await import('../../src/connectors/sam.ts');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ totalRecords: 42, opportunitiesData: [{ noticeId: 'n1', title: 'Synthetic Notice', solicitationNumber: 'SYN-1', fullParentPathName: 'DEPT OF X.SUB', postedDate: '2026-10-01', type: 'Combined Synopsis/Solicitation', active: 'Yes', responseDeadLine: '2026-11-01T17:00:00-04:00', uiLink: 'https://sam.gov/opp/n1/view' }] }), { status: 200 })));
    const r = await testSam(); expect(r.ok).toBe(true); expect(r.total).toBe(42); expect(r.sample).toBe('Synthetic Notice');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('forbidden', { status: 403 })));
    const bad = await testSam(); expect(bad.ok).toBe(false); expect(bad.detail).toMatch(/rejected the key/);
  });
});

describe('expiring awards (MCP cursor paging)', () => {
  it('pages g2x_expiring_awards by cursor, de-duplicates by contract number and sorts by end date', async () => {
    process.env.FIH_GOVCON_BIN = resolve('tests/fixtures/fake-govcon.mjs'); process.env.FAKE_G2X = 'ok'; vi.resetModules();
    const { findExpiring } = await import('../../src/research/holders.ts');
    const r = await findExpiring({ from: '2026-11-01', to: '2027-02-15', minObligated: 25e6 });
    expect(r.holdings.map((h) => h.piid)).toEqual(['PIID-1', 'PIID-2', 'PIID-3']);
    expect(r.trace.some((t) => t.step.includes('cursor-paged') && t.n === 3)).toBe(true);
    delete process.env.FIH_GOVCON_BIN; delete process.env.FAKE_G2X;
  });
});

describe('G2X recompetes scope', () => {
  it('splits the configured NAICS codes into calls of at most five', async () => {
    const { recompeteScopes } = await import('../../src/connectors/g2x-pull.ts');
    expect(recompeteScopes(['1', '2', '3', '4', '5', '6', '7', '8'])).toEqual(['1,2,3,4,5', '6,7,8']); expect(recompeteScopes([])).toEqual([]);
  });
});
