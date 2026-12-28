// Briefing rendering: HTML (screen + print), PDF and PNG via headless Chromium (Playwright).
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BriefingContent, BSection, BItem } from './types.ts';
import { STATE_DIR } from '../ingest/pipeline.ts';

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const VER: Record<string, string> = { government_confirmed: 'Government-confirmed', publisher_reported: 'Publisher-reported', analytical: 'Analytical', unverified: 'Unverified' };

const CSS = `
:root{--ink:#14202e;--muted:#5b6877;--rule:#d5dce4;--accent:#0b4f6c;--accent2:#1f7a8c;--bg:#fff;--panel:#f4f7fa;--warn:#8a5a00}
*{box-sizing:border-box}html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0;background:#eef2f6;color:var(--ink);font:9.6pt/1.36 "Charter","Iowan Old Style","Georgia",serif}
.page{max-width:8.5in;margin:0 auto;background:var(--bg);padding:.45in .55in .5in}
header.mast{border-bottom:3px solid var(--accent);padding-bottom:10px;margin-bottom:14px;display:flex;justify-content:space-between;align-items:flex-end;gap:12px}
.brand{font:700 8.5pt/1 "Helvetica Neue",Arial,sans-serif;letter-spacing:.14em;text-transform:uppercase;color:var(--accent)}
h1{font:700 19pt/1.15 "Helvetica Neue",Arial,sans-serif;margin:5px 0 3px;color:var(--ink)}
.sub{font:9pt "Helvetica Neue",Arial,sans-serif;color:var(--muted)}
.badge{font:700 7.5pt "Helvetica Neue",Arial,sans-serif;letter-spacing:.06em;text-transform:uppercase;border:1px solid var(--accent);color:var(--accent);padding:2px 6px;border-radius:3px;white-space:nowrap}
h2{font:700 10.5pt "Helvetica Neue",Arial,sans-serif;color:var(--accent);margin:12px 0 5px;padding-bottom:3px;border-bottom:1px solid var(--rule);text-transform:uppercase;letter-spacing:.04em}
.item{break-inside:avoid;margin:0 0 7px;padding:6px 9px;background:var(--panel);border-left:3px solid var(--accent2)}
.item h3{margin:0 0 2px;font:700 10pt/1.25 "Helvetica Neue",Arial,sans-serif}
.item p{margin:2px 0}.lbl{font:700 7.5pt "Helvetica Neue",Arial,sans-serif;text-transform:uppercase;letter-spacing:.05em;color:var(--accent2);margin-right:4px}
.meta{font:8pt "Helvetica Neue",Arial,sans-serif;color:var(--muted);margin-top:3px}.meta a{color:var(--accent)}
.note{font-style:italic;color:var(--warn);font-size:9pt}
ul.b{margin:3px 0 0 16px;padding:0}ul.b li{margin:0 0 4px}
table{border-collapse:collapse;width:100%;font:8.8pt/1.3 "Helvetica Neue",Arial,sans-serif;margin:3px 0}
th{background:var(--accent);color:#fff;text-align:left;padding:4px 6px;font-weight:600}td{padding:4px 6px;border-bottom:1px solid var(--rule);vertical-align:top}
tr:nth-child(even) td{background:#f8fafc}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:0 10px}.grid2 .item{margin-bottom:6px}.comm{margin-top:4px;padding:4px 8px;background:#fff8e6;border-left:3px solid #d9a400;font:9pt "Helvetica Neue",Arial,sans-serif}
footer{margin-top:16px;padding-top:8px;border-top:1px solid var(--rule);font:8pt/1.35 "Helvetica Neue",Arial,sans-serif;color:var(--muted)}
.status{font:700 8pt "Helvetica Neue",Arial,sans-serif;color:var(--muted)}
@media print{body{background:#fff}.page{max-width:none;padding:0}@page{size:Letter;margin:.55in .6in}}
`;

function link(l: { label: string; url: string }) { return `<a href="${esc(l.url)}">${esc(l.label)}</a>`; }

function item(it: BItem): string {
  if (it.removed) return '';
  return `<div class="item"><h3>${esc(it.headline)}</h3>
<p><span class="lbl">What happened</span>${esc(it.what)}</p>
<p><span class="lbl">Why it matters</span>${esc(it.why)}</p>
<p><span class="lbl">Watch / do next</span>${esc(it.next)}</p>
${it.commentary ? `<div class="comm">${esc(it.commentary)}</div>` : ''}
<div class="meta">${[it.agency, it.value, VER[it.verification] ?? it.verification].filter(Boolean).map(esc).join(' · ')}${it.links.length ? ' · ' + it.links.map(link).join(' · ') : ''}</div></div>`;
}

function section(s: BSection, daily = false): string {
  if (s.removed) return '';
  let h = `<h2>${esc(s.title)}</h2>`;
  if (s.intro) h += `<p class="sub">${esc(s.intro)}</p>`;
  if (s.commentary) h += `<div class="comm">${esc(s.commentary)}</div>`;
  if (s.items?.length) h += daily && s.items.length > 2 ? `<div class="grid2">${s.items.map(item).join('')}</div>` : s.items.map(item).join('');
  const bullets = (s.bullets ?? []).filter((b) => !b.removed);
  if (bullets.length) h += `<ul class="b">${bullets.map((b) => `<li>${esc(b.text)}</li>`).join('')}</ul>`;
  if (s.table?.rows.length) h += `<table><thead><tr>${s.table.headers.map((x) => `<th>${esc(x)}</th>`).join('')}</tr></thead><tbody>${s.table.rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
  if (!s.items?.length && !bullets.length && !s.table?.rows.length) h += `<p class="sub">No qualifying items for this period.</p>`;
  return h;
}

export interface RenderOpts { status?: string; classification?: string }
export function renderHtml(c: BriefingContent, o: RenderOpts = {}): string {
  const kind = c.meta.kind === 'daily' ? 'Daily Intelligence Snapshot' : 'Weekly Intelligence Report';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(c.meta.title)}</title><style>${CSS}</style></head><body><div class="page">
<header class="mast"><div><div class="brand">Federal Intelligence Hub · ${esc(kind)}</div><h1>${esc(c.meta.title)}</h1><div class="sub">${esc(c.meta.periodStart === c.meta.periodEnd ? c.meta.periodStart : `${c.meta.periodStart} to ${c.meta.periodEnd}`)} · Generated ${esc(c.meta.generatedAt.slice(0, 16).replace('T', ' '))} UTC${c.meta.company ? ` · Company lens: ${esc(c.meta.company)}` : ' · Neutral market view'}</div></div>
<div style="text-align:right"><span class="badge">${esc(o.classification ?? 'Internal · licensed-source analysis')}</span>${o.status ? `<div class="status">${esc(o.status)}</div>` : ''}</div></header>
${c.sections.map((s) => section(s, c.meta.kind === 'daily')).join('\n')}
<footer>${c.sourcesNote ? `<p>${esc(c.sourcesNote)}</p>` : ''}<p><strong>Analytical caveats.</strong> ${c.caveats.map(esc).join(' ')}</p><p>Prepared by the Federal Intelligence Hub. Original analysis; subscriber content from third-party publishers is summarized as facts with links and is not reproduced.</p></footer>
</div></body></html>`;
}

export async function renderFiles(c: BriefingContent, id: number, o: RenderOpts = {}): Promise<{ html: string; pdf: string; png: string }> {
  const dir = join(STATE_DIR, 'briefings'); await mkdir(dir, { recursive: true, mode: 0o700 });
  const base = join(dir, `${c.meta.kind}-${c.meta.periodEnd}-${id}`);
  const html = renderHtml(c, o);
  await writeFile(base + '.html', html, { mode: 0o600 });
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1000, height: 1300 } });
    await page.setContent(html, { waitUntil: 'load' });
    await page.pdf({ path: base + '.pdf', format: 'Letter', printBackground: true, margin: { top: '0.5in', bottom: '0.55in', left: '0.6in', right: '0.6in' }, displayHeaderFooter: true,
      headerTemplate: '<span></span>', footerTemplate: `<div style="font:7pt Helvetica,Arial;color:#667;width:100%;text-align:center">Federal Intelligence Hub · ${esc(c.meta.title)} · page <span class="pageNumber"></span> of <span class="totalPages"></span></div>` });
    await page.screenshot({ path: base + '.png', clip: { x: 0, y: 0, width: 1000, height: 1300 } });
  } finally { await browser.close(); }
  return { html: base + '.html', pdf: base + '.pdf', png: base + '.png' };
}
