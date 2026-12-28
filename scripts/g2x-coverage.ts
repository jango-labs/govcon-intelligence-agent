// Run AFTER `npx govcon login`: measures how much of each reference newsletter is retrievable through the G2X CLI/MCP.
// For every award/opportunity/event item in the archived newsletters we query G2X by identifier (preferred) or distinctive title
// words and score a match. Output: docs/G2X_COVERAGE.md (counts + per-section coverage; no licensed text) and setting coverage.g2x.
import { writeFileSync } from 'node:fs';
import { q, closePool } from '../src/db/pool.ts';
import { g2xStatus, g2xSearch, g2xEvents, type G2XRow } from '../src/connectors/g2x.ts';
import { sigTokens, jaccard } from '../src/intel/dedupe.ts';

const st = await g2xStatus(); if (!st.signedIn) { console.error('Not signed in: ' + st.detail); await closePool(); process.exit(3); }
const items = (await q(`select d.id, d.event_type, d.headline, d.title_text, d.identifiers, d.awardee_text, d.agency_text, array_agg(distinct s.source_id) srcs, min(s.section) section
   from development d join development_source s on s.development_id=d.id where s.source_id in ('g2x_health','g2x_fedciv','g2x_defense') and d.event_type in ('award','opportunity','forecast','event','protest','modification')
   group by d.id order by d.id`)).rows;
const rowText = (r: G2XRow) => `${r.title ?? ''} ${JSON.stringify(r.facts ?? {})}`;
const res: Record<string, { n: number; found: number; partial: number; errors: number; missing: string[] }> = {};
for (const it of items) {
  const bucket = `${it.srcs[0]}:${it.event_type}`; const b = (res[bucket] ??= { n: 0, found: 0, partial: 0, errors: 0, missing: [] }); b.n++;
  try {
    const dataset = it.event_type === 'opportunity' || it.event_type === 'forecast' ? 'opportunities' : it.event_type === 'protest' ? 'protests' : 'contracts';
    let rows: G2XRow[] = [];
    if (it.event_type === 'event') rows = (await g2xEvents(it.headline.split(' – ')[0], { limit: 5 })).rows;
    else { const query = it.identifiers[0] ?? [it.awardee_text, it.title_text ?? it.headline].filter(Boolean).join(' ').slice(0, 120); const r = await g2xSearch(dataset as any, query, { limit: 10 }); rows = r.rows; if (r.partial) b.partial++; }
    const tt = sigTokens(it.title_text ?? it.headline);
    const hit = rows.some((r) => (it.identifiers[0] && rowText(r).includes(it.identifiers[0])) || jaccard(tt, sigTokens(rowText(r))) >= 0.4);
    if (hit) b.found++; else b.missing.push(String(it.id));
  } catch (e) { b.errors++; }
}
const out = [`# G2X MCP/CLI coverage of reference newsletters`, `Measured ${new Date().toISOString()} for ${items.length} editorial items (awards, opportunities, forecasts, events, protests).`, '', '| Newsletter : type | Items | Retrievable via G2X | Partial results | Errors | Coverage |', '|---|---|---|---|---|---|'];
let tn = 0, tf = 0;
for (const [k, v] of Object.entries(res)) { tn += v.n; tf += v.found; out.push(`| ${k} | ${v.n} | ${v.found} | ${v.partial} | ${v.errors} | ${((v.found / v.n) * 100).toFixed(0)}% |`); }
out.push('', `**Overall: ${tf}/${tn} (${((tf / tn) * 100).toFixed(0)}%)**`, '', 'Decision rule: if coverage of awards/opportunities is ≥ 90% the newsletter e-mail path is kept only as a supplemental/fallback source; editorial items (Trending Topics, Industry Moves) are not in G2X datasets and always need newsletter ingestion.', '', 'Missing development ids are stored in setting `coverage.g2x` (ids only).');
writeFileSync('docs/G2X_COVERAGE.md', out.join('\n'));
await q(`insert into setting(key,value) values ('coverage.g2x',$1) on conflict (key) do update set value=excluded.value, updated_at=now()`, [JSON.stringify({ measuredAt: new Date().toISOString(), total: tn, found: tf, byBucket: res })]);
console.log(out.join('\n')); await closePool();
