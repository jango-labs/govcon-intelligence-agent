import { describe, it, expect, vi, afterEach } from 'vitest';
import { VEHICLE_RE, findVehicleHolders } from '../../src/research/holders.ts';
import { getAgency } from '../../src/intel/agencies.ts';

describe('contract-vehicle holder questions', () => {
  it('recognises vehicle / task-order wording', () => {
    expect(VEHICLE_RE.test('who are the CBP ESB vehicle contractors and how many task orders have they won')).toBe(true);
    expect(VEHICLE_RE.test('who holds the TASPD contract')).toBe(false);
  });
  afterEach(() => vi.restoreAllMocks());
  it('expands ESB to its award-description wording and counts orders under each BPA', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
      const body = init?.body ? JSON.parse(init.body) : {}; calls.push(String(url) + ' ' + JSON.stringify(body.filters?.keywords ?? body.type ?? ''));
      if (String(url).includes('spending_by_award')) return new Response(JSON.stringify({ results: body.filters.keywords[0] === 'enterprise small business' ? [{ internal_id: 1, generated_internal_id: 'CONT_IDV_X1_7014', 'Award ID': 'X1', 'Recipient Name': 'ACME LLC', 'Awarding Agency': 'DHS', 'Awarding Sub Agency': 'CBP', 'Award Amount': 0, Description: 'ENTERPRISE SMALL BUSINESS - EMERGING TECHNOLOGY', 'Start Date': '2023-08-31', 'End Date': null, 'Contract Award Type': 'BPA' }] : [], page_metadata: { hasNext: false } }), { status: 200 });
      return new Response(JSON.stringify({ results: [{ obligated_amount: 1000 }, { obligated_amount: 500 }], page_metadata: { hasNext: false } }), { status: 200 });
    }));
    const r = await findVehicleHolders({ topic: 'ESB vehicle', agency: getAgency('CBP')! });
    vi.unstubAllGlobals();
    expect(r.holders).toHaveLength(1);
    expect(r.holders[0]).toMatchObject({ piid: 'X1', holder: 'ACME LLC', orders: 2, obligated: 1500 });
  });
});

import { parseQuestion } from '../../src/research/nlp.ts';
import { naicsOf, PIID_RE } from '../../src/research/market.ts';
describe('market and vehicle-order routing', () => {
  const intent = (q: string) => parseQuestion(q, null, new Date('2026-10-30T12:00:00Z'), null, false).intent;
  it('routes spend-by-agency, orders-under-IDV and award-by-number questions', () => {
    expect(intent('Which five agencies obligated the most money on NAICS 541512 in fiscal year 2025?')).toBe('market');
    expect(intent('Show me the task orders under IDV 70B04C23A00000052.')).toBe('vehicle_orders');
    expect(naicsOf('under NAICS 541512 in FY2025')).toBe('541512');
    expect(PIID_RE.exec('CONTRACT 70B04C25F00001148 AND')?.[0]).toBe('70B04C25F00001148');
  });
  it('reads "fiscal year 2025" as FY2025', () => {
    const p = parseQuestion('agencies that obligated the most under NAICS 541512 in fiscal year 2025', null, new Date('2026-10-30T12:00:00Z'), null, false);
    expect([p.since, p.until]).toEqual(['2024-10-01', '2025-09-30']);
  });
});
