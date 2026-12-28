// Pipeline value concentration: how much of the estimated pipeline value sits in a few opportunities, agencies or time windows.
// Values are forecast/ceiling estimates (including option years) and are neither additive with awards/obligations nor free of overlap between scopes.
import type { Db } from './store.ts';

export interface Concentration {
  population: { active: number; withValue: number; withoutValue: number; totalUsd: number; medianUsd: number | null; p90Usd: number | null; megaCount: number; megaUsd: number; totalExMegaUsd: number };
  top: { id: number; title: string; department: string; agency: string; valueUsd: number; sharePct: number; cumulativePct: number; classification: string; release: string | null }[];
  topShares: { n: number; sharePct: number; sharePctExMega: number }[];
  byDepartment: { key: string; n: number; valueUsd: number; sharePct: number }[];
  byAgency: { key: string; n: number; valueUsd: number; sharePct: number }[];
  hhi: { agency: number; interpretation: string };
  bySize: { band: string; n: number; valueUsd: number; sharePct: number }[];
  byWindow: { band: string; n: number; valueUsd: number; sharePct: number }[];
  byClassification: { key: string; n: number; valueUsd: number; sharePct: number }[];
  caveats: string[]; vehicleCeilings: { count: number; ceilingUsd: number };
}
const MEGA = 1e9;
const sharePct = (v: number, t: number) => (t > 0 ? Math.round((v / t) * 1000) / 10 : 0);
const med = (a: number[], q: number) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const i = (s.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i); return s[lo] + (s[hi] - s[lo]) * (i - lo); };

export async function valueConcentration(db: Db, today = new Date().toISOString().slice(0, 10)): Promise<Concentration> {
  const rows = (await db.query(`select id, title, department, agency, counted_value_usd as value_usd, value_usd as ceiling_usd, value_kind, classification, sol_date, award_date, nullif(incumbent->>'endDate','') exp, fields->>'derived_release' derived from pipeline_opp where lifecycle='active' and review_state not in ('review','dismissed')`)).rows;
  const withV = rows.filter((r) => r.value_usd != null).map((r) => ({ ...r, v: Number(r.value_usd) })).sort((a, b) => b.v - a.v);
  const total = withV.reduce((a, r) => a + r.v, 0); const mega = withV.filter((r) => r.v >= MEGA); const megaUsd = mega.reduce((a, r) => a + r.v, 0); const exMega = total - megaUsd;
  const group = (keyf: (r: any) => string) => { const m = new Map<string, { n: number; v: number }>(); for (const r of withV) { const k = keyf(r); const x = m.get(k) ?? { n: 0, v: 0 }; x.n++; x.v += r.v; m.set(k, x); } return [...m.entries()].map(([key, x]) => ({ key, n: x.n, valueUsd: x.v, sharePct: sharePct(x.v, total) })).sort((a, b) => b.valueUsd - a.valueUsd); };
  const byAgency = group((r) => `${r.department} — ${r.agency}`); const hhi = Math.round(byAgency.reduce((a, g) => a + (g.valueUsd / (total || 1)) ** 2, 0) * 10000);
  let cum = 0; const top = withV.slice(0, 10).map((r) => { cum += r.v; const d = r.sol_date ?? r.award_date; return { id: r.id, title: String(r.title).slice(0, 110), department: r.department, agency: r.agency, valueUsd: r.v, sharePct: sharePct(r.v, total), cumulativePct: sharePct(cum, total), classification: r.classification, release: d ? new Date(d).toISOString().slice(0, 10) : null }; });
  const sorted = [...withV]; const exSorted = withV.filter((r) => r.v < MEGA);
  const topShares = [1, 5, 10, 25].map((n) => ({ n, sharePct: sharePct(sorted.slice(0, n).reduce((a, r) => a + r.v, 0), total), sharePctExMega: sharePct(exSorted.slice(0, n).reduce((a, r) => a + r.v, 0), exMega) }));
  const bands: [string, number, number][] = [['< $1M', 0, 1e6], ['$1M – $10M', 1e6, 1e7], ['$10M – $50M', 1e7, 5e7], ['$50M – $100M', 5e7, 1e8], ['$100M – $500M', 1e8, 5e8], ['$500M – $1B', 5e8, 1e9], ['≥ $1B (mega-vehicles)', 1e9, Infinity]];
  const bySize = bands.map(([band, lo, hi]) => { const x = withV.filter((r) => r.v >= lo && r.v < hi); const v = x.reduce((a, r) => a + r.v, 0); return { band, n: x.length, valueUsd: v, sharePct: sharePct(v, total) }; });
  const monthsOut = (r: any) => { const d = r.sol_date ?? r.award_date ?? r.derived ?? r.exp; if (!d) return null; return (new Date(d).getTime() - new Date(today).getTime()) / (30.44 * 864e5); };
  const band = (m: number) => (m < 0 ? 'Already released / date passed' : m < 6 ? '0–6 months' : m < 12 ? '6–12 months' : m < 18 ? '12–18 months' : m <= 24 ? '18–24 months' : 'Beyond 24 months');
  const win = (r: any) => { const m = monthsOut(r); if (m == null) return 'No date'; const viaExp = !r.sol_date && !r.award_date && !r.derived && !!r.exp; return viaExp ? (m < 0 ? 'Contract expiry passed (no release date)' : `Contract expires ${band(m)} (no release date)`) : band(m); };
  const order = ['0–6 months', '6–12 months', '12–18 months', '18–24 months', 'Already released / date passed', 'Contract expires 0–6 months (no release date)', 'Contract expires 6–12 months (no release date)', 'Contract expires 12–18 months (no release date)', 'Contract expires 18–24 months (no release date)', 'Contract expiry passed (no release date)', 'Contract expires Beyond 24 months (no release date)', 'No date', 'Beyond 24 months'];
  const byWindow = group(win).map((g) => ({ band: g.key, n: g.n, valueUsd: g.valueUsd, sharePct: g.sharePct })).sort((a, b) => order.indexOf(a.band) - order.indexOf(b.band));
  const veh = rows.filter((r) => r.value_kind === 'vehicle_ceiling' && r.ceiling_usd != null); const vehicleCeilings = { count: veh.length, ceilingUsd: veh.reduce((a, r) => a + Number(r.ceiling_usd), 0) };
  return {
    vehicleCeilings, population: { active: rows.length, withValue: withV.length, withoutValue: rows.length - withV.length, totalUsd: total, medianUsd: med(withV.map((r) => r.v), 0.5), p90Usd: med(withV.map((r) => r.v), 0.9), megaCount: mega.length, megaUsd, totalExMegaUsd: exMega },
    top, topShares, byDepartment: group((r) => r.department), byAgency: byAgency.slice(0, 20), hhi: { agency: hhi, interpretation: hhi < 1500 ? 'low concentration across agencies' : hhi <= 2500 ? 'moderate concentration across agencies' : 'high concentration: a few agencies hold most of the estimated value' },
    bySize, byWindow, byClassification: group((r) => r.classification),
    caveats: [`${vehicleCeilings.count} GWAC/IDIQ/multiple-award vehicle ceiling(s) totalling $${Math.round(vehicleCeilings.ceilingUsd / 1e9 * 10) / 10}B are shown for reference only and are NOT counted: value exists only once task orders are won.`, 'Values are GovWin/agency forecast estimates of total contract value including option years — not obligations or awards, and not additive with them.', 'Scopes can overlap (a recompete and its predecessor, vehicle ceilings and the task orders under them), so the total overstates distinct spend.', `${mega.length} mega-vehicle estimate(s) ≥ $1B account for ${sharePct(megaUsd, total)}% of the total; figures excluding them are shown separately.`, `${rows.length - withV.length} of ${rows.length} opportunities have no value estimate and are not in any value figure.`],
  };
}
