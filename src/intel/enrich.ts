// Public-source enrichment: ties newsletter items to official records and lifts expiring-contract signals.
import { q } from '../db/pool.ts';
import { verifyRecentAwards } from './verify.ts';

export async function enrichFromPublicSources(): Promise<{ verified: number; checked: number; expiring: number }> {
  const v = await verifyRecentAwards(20);
  const e = await q(`select count(*)::int n from contract_record where end_date between current_date and current_date + 180`);
  return { checked: v.length, verified: v.filter((x) => x.status === 'confirmed').length, expiring: e.rows[0].n };
}
