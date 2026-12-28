// Optional Obsidian export (spec §24). Writes ONLY inside "<vault>/Federal Intelligence/" and never modifies or deletes anything else.
// Notes are idempotent (stable filenames, `fih_id` frontmatter); licensed newsletter text is never written — only facts, our own
// analysis and links, and licensed-only items are exported only when distribution rights allow.
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { q } from '../db/pool.ts';
import { loadRights } from '../compliance/review.ts';

const safe = (s: string) => s.replace(/[\\/:*?"<>|#^\[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
const yaml = (o: Record<string, unknown>) => '---\n' + Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '').map(([k, v]) => `${k}: ${Array.isArray(v) ? JSON.stringify(v) : typeof v === 'string' ? JSON.stringify(v) : v}`).join('\n') + '\n---\n';

async function put(dir: string, name: string, body: string): Promise<boolean> {
  await mkdir(dir, { recursive: true });
  const file = join(dir, safe(name) + '.md');
  try { if ((await readFile(file, 'utf8')) === body) return false; } catch { /* new */ }
  await writeFile(file, body); return true;
}

export async function exportObsidian(): Promise<{ written: number; skipped: number; root: string }> {
  const cfg = (await q(`select key, value from setting where key in ('obsidian.enabled','obsidian.path')`)).rows.reduce((a: any, r) => ((a[r.key] = r.value), a), {});
  if (cfg['obsidian.enabled'] !== true || !cfg['obsidian.path']) throw new Error('Obsidian export is disabled or no vault path is configured (Settings → Integrations)');
  const root = join(String(cfg['obsidian.path']), 'Federal Intelligence');
  const rights = await loadRights();
  let written = 0, skipped = 0;
  const count = (w: boolean) => (w ? written++ : skipped++);

  // Briefings (approved or published only)
  for (const b of (await q(`select id, kind, title, period_end, status, content from briefing where status in ('approved','published') order by period_end`)).rows) {
    const c = b.content; const dir = join(root, b.kind === 'daily' ? 'Daily Briefings' : 'Weekly Briefings');
    const parts: string[] = [`# ${c.meta.title}`, ''];
    for (const s of c.sections.filter((x: any) => !x.removed)) {
      parts.push(`## ${s.title}`, '');
      for (const it of (s.items ?? []).filter((i: any) => !i.removed)) parts.push(`### ${it.headline}`, `- **What happened:** ${it.what}`, `- **Why it matters:** ${it.why}`, `- **Next:** ${it.next}`, `- Verification: ${it.verification}${it.links?.length ? ' · ' + it.links.map((l: any) => `[${l.label}](${l.url})`).join(' · ') : ''}`, '');
      for (const bl of (s.bullets ?? []).filter((x: any) => !x.removed)) parts.push(`- ${bl.text}`);
      if (s.table?.rows?.length) { parts.push('', `| ${s.table.headers.join(' | ')} |`, `|${s.table.headers.map(() => '---').join('|')}|`, ...s.table.rows.map((r: string[]) => `| ${r.map((x) => String(x).replace(/\|/g, '/')).join(' | ')} |`)); }
      parts.push('');
    }
    parts.push('> Original analysis. Licensed source text is not reproduced; see source links.');
    count(await put(dir, `${b.kind === 'daily' ? 'Daily' : 'Weekly'} ${String(b.period_end).slice(0, 10)}`, yaml({ fih_id: `briefing-${b.id}`, type: b.kind + '-briefing', date: String(b.period_end).slice(0, 10), status: b.status, tags: ['federal-intelligence', b.kind] }) + parts.join('\n')));
  }
  // Contracts (official records, public facts)
  for (const r of (await q(`select * from contract_record order by id limit 500`)).rows) {
    const body = yaml({ fih_id: `contract-${r.id}`, type: 'contract', piid: r.piid, awardee: r.awardee, agency: r.agency, sub_agency: r.sub_agency, obligation_as_of: r.obligation_as_of ? String(r.obligation_as_of).slice(0, 10) : undefined, verification: 'government_confirmed', source: r.url, tags: ['federal-intelligence', 'contract'] })
      + `# ${r.piid} — ${r.description ?? ''}\n\n- Awardee: [[${safe(r.awardee ?? 'unknown')}]]\n- Agency: [[${safe(r.sub_agency ?? r.agency ?? 'unknown')}]]\n- Cumulative obligation: ${r.cumulative_obligation ?? 'not reported'} (as of ${r.obligation_as_of ? String(r.obligation_as_of).slice(0, 10) : 'n/a'})\n- Ceiling (base + all options): ${r.ceiling_value ?? 'not reported'}\n- Period of performance end: ${r.end_date ? String(r.end_date).slice(0, 10) : 'n/a'}\n- Competition: ${r.competition ?? 'not reported'}\n- Source: ${r.url ?? ''}\n`;
    count(await put(join(root, 'Contracts'), `${r.piid}`, body));
  }
  // Contractors and agencies with government-confirmed activity
  for (const r of (await q(`select e.id, e.name, count(distinct c.id)::int contracts from entity e join contract_record c on lower(c.awardee) like lower(left(e.name, 12)) || '%' where e.kind='contractor' group by e.id, e.name`)).rows) {
    count(await put(join(root, 'Contractors'), r.name, yaml({ fih_id: `contractor-${r.id}`, type: 'contractor', tags: ['federal-intelligence', 'contractor'] }) + `# ${r.name}\n\nContracts on record: ${r.contracts}\n`));
  }
  // Developments verified or with rights
  const allowed = Object.entries(rights).filter(([, v]) => v !== 'none').map(([k]) => k);
  const devs = (await q(`select d.id, d.headline, d.event_type, d.agency_text, d.verification, d.occurred_at, d.identifiers, d.title_text, d.awardee_text,
        (select array_agg(distinct source_id) from development_source s where s.development_id=d.id) srcs, (select min(url) from development_source s where s.development_id=d.id and url is not null) url
     from development d where status='active' and event_type in ('award','protest','opportunity','forecast') order by id desc limit 500`)).rows;
  for (const d of devs) {
    const ok = d.verification === 'government_confirmed' || (d.srcs ?? []).every((s: string) => allowed.includes(s) || ['usaspending', 'sam_gov', 'gao_reports'].includes(s));
    if (!ok) { skipped++; continue; }
    const folder = d.event_type === 'award' ? 'Awards' : d.event_type === 'protest' ? 'Protests' : 'Opportunities';
    count(await put(join(root, folder), `${d.occurred_at ? String(d.occurred_at).slice(0, 10) : 'undated'} ${d.headline}`, yaml({ fih_id: `dev-${d.id}`, type: d.event_type, agency: d.agency_text, date: d.occurred_at ? String(d.occurred_at).slice(0, 10) : undefined, verification: d.verification, identifiers: d.identifiers, tags: ['federal-intelligence', d.event_type] }) + `# ${d.headline}\n\n${d.url ? `Source: ${d.url}\n` : ''}`));
  }
  return { written, skipped, root };
}
