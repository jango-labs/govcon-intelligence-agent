// Forecast vs Reality: compares the FIRST dated forecast snapshot of each opportunity with later government-confirmed facts.
// Reports sample size and spread, never a precise-looking figure from a handful of cases, and never treats unawarded
// opportunities as having final outcomes. Ceiling/forecast value is not compared with obligated dollars.
import { q } from '../db/pool.ts';

const median = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const days = (a: string, b: string) => Math.round((new Date(b).getTime() - new Date(a).getTime()) / 864e5);
export interface Bucket { key: string; n: number; slipped: number; medianSlipDays: number | null; meanSlipDays: number | null; minSlip: number | null; maxSlip: number | null }
export interface Accuracy {
  asOf: string; opportunitiesWithHistory: number; snapshotsTotal: number;
  solicitation: { sample: number; buckets: Bucket[]; overall: Bucket | null };
  award: { sample: number; overall: Bucket | null };
  churn: { opportunitiesWithDateChanges: number; totalDateChanges: number; valueChanges: number; setAsideChanges: number; vehicleChanges: number };
  note: string;
}

export async function forecastAccuracy(): Promise<Accuracy> {
  const rows = (await q(`select o.id, o.department, o.agency, o.instrument, o.sol_date, o.sol_date_basis, o.award_date, o.award_date_basis, o.status, o.lifecycle,
      (select jsonb_agg(s.fields order by s.taken_at) from pipeline_snapshot s where s.opp_id=o.id) snaps from pipeline_opp o where exists (select 1 from pipeline_snapshot s where s.opp_id=o.id)`)).rows;
  const solSlips: { key: string; d: number }[] = []; const awSlips: number[] = [];
  let withChanges = 0, totalChanges = 0, valueCh = 0, saCh = 0, vehCh = 0, snapsTotal = 0;
  for (const r of rows) {
    const snaps: any[] = r.snaps ?? []; snapsTotal += snaps.length;
    const first = snaps.find((s) => s.sol_date && s.sol_basis !== 'government');                                   // first ESTIMATED release date
    const firstAw = snaps.find((s) => s.award_date && s.award_basis !== 'government');
    let ch = 0; for (let i = 1; i < snaps.length; i++) { if (snaps[i].sol_date !== snaps[i - 1].sol_date || snaps[i].award_date !== snaps[i - 1].award_date) ch++; if (snaps[i].value_usd !== snaps[i - 1].value_usd) valueCh++; if (snaps[i].set_aside !== snaps[i - 1].set_aside) saCh++; if (snaps[i].vehicle !== snaps[i - 1].vehicle) vehCh++; }
    if (ch) { withChanges++; totalChanges += ch; }
    // reality = a government-confirmed date (basis "government"), i.e. the solicitation actually released / the award actually made
    if (first && r.sol_date && r.sol_date_basis === 'government') solSlips.push({ key: `${r.department} — ${r.agency}`, d: days(first.sol_date, new Date(r.sol_date).toISOString().slice(0, 10)) });
    if (firstAw && r.award_date && r.award_date_basis === 'government' && /award/i.test(r.status ?? '')) awSlips.push(days(firstAw.award_date, new Date(r.award_date).toISOString().slice(0, 10)));
  }
  const bucket = (key: string, ds: number[]): Bucket => ({ key, n: ds.length, slipped: ds.filter((d) => d > 0).length, medianSlipDays: median(ds), meanSlipDays: ds.length ? Math.round(ds.reduce((a, b) => a + b, 0) / ds.length) : null, minSlip: ds.length ? Math.min(...ds) : null, maxSlip: ds.length ? Math.max(...ds) : null });
  const by = new Map<string, number[]>(); for (const s of solSlips) { if (!by.has(s.key)) by.set(s.key, []); by.get(s.key)!.push(s.d); }
  const note = solSlips.length < 10
    ? `Only ${solSlips.length} forecast(s) have so far been matched to a government-confirmed release date, so no accuracy conclusion is drawn. Snapshots accumulate daily; sample size and spread are shown with every figure.`
    : 'Slip = actual government-confirmed date minus the first estimated date we recorded (positive = later than forecast). Small buckets (n<5) are indicative only. Accuracy informs confidence; it never removes an opportunity.';
  return { asOf: new Date().toISOString(), opportunitiesWithHistory: rows.length, snapshotsTotal: snapsTotal,
    solicitation: { sample: solSlips.length, buckets: [...by.entries()].map(([k, v]) => bucket(k, v)).sort((a, b) => b.n - a.n), overall: solSlips.length ? bucket('All', solSlips.map((s) => s.d)) : null },
    award: { sample: awSlips.length, overall: awSlips.length ? bucket('All', awSlips) : null },
    churn: { opportunitiesWithDateChanges: withChanges, totalDateChanges: totalChanges, valueChanges: valueCh, setAsideChanges: saCh, vehicleChanges: vehCh }, note };
}
