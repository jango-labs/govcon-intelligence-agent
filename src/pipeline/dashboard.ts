// Executive-summary dashboard: KPI tiles and charts drawn as one crisp image (headless Chromium, local) and placed at the top of the first sheet. A failure is non-fatal: the sheet
// still carries every figure as ordinary cells below, and the failure is noted in Data Quality.
export interface DashboardData {
  tiles: { label: string; value: string; sub?: string; tone?: 'navy' | 'teal' | 'amber' }[];
  timing: [string, number][]; classes: [string, number][]; priority: [string, number][]; components: [string, number][]; departments: [string, number][]; valueByWindow: [string, number][];
  note?: string;
}
export const DASH_W = 1180;
const esc = (t: string) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const PAL = ['#1F3A5F', '#2F5D8A', '#0F766E', '#5EA9A3', '#9DB7D1', '#C9D6E3'];
const fmtUsd = (n: number) => n >= 1e9 ? `$${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `$${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)}M` : n >= 1e3 ? `$${Math.round(n / 1e3)}K` : `$${Math.round(n)}`;

const card = (title: string, body: string, span = 1) => `<div class="card" style="grid-column:span ${span}"><div class="ct">${esc(title)}</div>${body}</div>`;
const hbars = (items: [string, number][], fmt: (n: number) => string = (n) => String(n), color = '#2F5D8A') => {
  const max = Math.max(1, ...items.map((i) => i[1]));
  return items.length ? `<div class="hb">${items.map(([k, v]) => `<div class="hr"><div class="hl" title="${esc(k)}">${esc(k)}</div><div class="ht"><div class="hf" style="width:${Math.max(2, (v / max) * 100)}%;background:${color}"></div></div><div class="hv">${fmt(v)}</div></div>`).join('')}</div>` : '<div class="empty">No data</div>';
};
const donut = (items: [string, number][]) => {
  const total = items.reduce((a, i) => a + i[1], 0); if (!total) return '<div class="empty">No data</div>';
  const R = 52, C = 2 * Math.PI * R; let off = 0;
  const segs = items.map(([, v], i) => { const len = (v / total) * C; const s = `<circle r="${R}" cx="70" cy="70" fill="none" stroke="${PAL[i % PAL.length]}" stroke-width="26" stroke-dasharray="${len} ${C - len}" stroke-dashoffset="${-off}" transform="rotate(-90 70 70)"/>`; off += len; return s; }).join('');
  return `<div class="dn"><svg width="140" height="140" viewBox="0 0 140 140">${segs}<text x="70" y="68" text-anchor="middle" class="dnv">${total.toLocaleString('en-US')}</text><text x="70" y="86" text-anchor="middle" class="dnl">total</text></svg>
    <div class="lg">${items.map(([k, v], i) => `<div class="li"><span class="sw" style="background:${PAL[i % PAL.length]}"></span><span class="lk">${esc(k)}</span><span class="lv">${v.toLocaleString('en-US')} <i>${Math.round((v / total) * 100)}%</i></span></div>`).join('')}</div></div>`;
};
const columns = (items: [string, number][]) => {
  const max = Math.max(1, ...items.map((i) => i[1]));
  return items.length ? `<div class="cols">${items.map(([k, v]) => `<div class="col"><div class="cv">${v.toLocaleString('en-US')}</div><div class="cb" style="height:${Math.max(3, (v / max) * 130)}px"></div><div class="ck">${esc(k)}</div></div>`).join('')}</div>` : '<div class="empty">No data</div>';
};

export function dashboardHtml(d: DashboardData): string {
  const tone = { navy: '#1F3A5F', teal: '#0F766E', amber: '#B45309' };
  const tiles = d.tiles.map((t) => `<div class="tile"><div class="tl">${esc(t.label)}</div><div class="tv" style="color:${tone[t.tone ?? 'navy']}">${esc(t.value)}</div><div class="ts">${esc(t.sub ?? '')}</div></div>`).join('');
  return `<html><head><style>
  *{box-sizing:border-box} body{margin:0;background:#F4F6F9;font-family:-apple-system,"Segoe UI",Helvetica,Arial,sans-serif;color:#1f2937;width:${DASH_W}px;padding:14px}
  .tiles{display:grid;grid-template-columns:repeat(${Math.max(1, d.tiles.length)},1fr);gap:12px;margin-bottom:12px}
  .tile{background:#fff;border:1px solid #E1E6ED;border-top:4px solid #1F3A5F;border-radius:6px;padding:12px 14px;min-height:94px}
  .tl{font-size:11px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:#6B7280}.tv{font-size:30px;font-weight:700;margin-top:6px;line-height:1.1}.ts{font-size:11px;color:#6B7280;margin-top:5px}
  .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}.card{background:#fff;border:1px solid #E1E6ED;border-radius:6px;padding:14px 16px;min-height:236px}
  .ct{font-size:13px;font-weight:700;color:#1F3A5F;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid #EEF1F5}
  .hr{display:flex;align-items:center;gap:8px;margin:7px 0}.hl{width:42%;font-size:11.5px;color:#374151;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ht{flex:1;background:#EEF1F5;height:12px;border-radius:6px;overflow:hidden}.hf{height:100%;border-radius:6px}.hv{width:56px;text-align:right;font-size:11.5px;font-weight:600;color:#1F3A5F}
  .dn{display:flex;align-items:center;gap:14px}.dnv{font-size:22px;font-weight:700;fill:#1F3A5F}.dnl{font-size:10px;fill:#6B7280}.lg{flex:1}.li{display:flex;align-items:center;gap:7px;margin:6px 0;font-size:11.5px}.sw{width:10px;height:10px;border-radius:2px;flex:none}.lk{flex:1;color:#374151}.lv{font-weight:600;color:#1F3A5F}.lv i{font-style:normal;font-weight:400;color:#6B7280}
  .cols{display:flex;align-items:flex-end;gap:10px;height:196px}.col{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end}.cb{width:100%;max-width:46px;background:#2F5D8A;border-radius:4px 4px 0 0}.cv{font-size:12px;font-weight:700;color:#1F3A5F;margin-bottom:4px}.ck{font-size:10px;color:#4B5563;margin-top:6px;text-align:center;line-height:1.2;height:26px}
  .empty{color:#9CA3AF;font-size:12px;padding:30px 0;text-align:center}.foot{font-size:10px;color:#6B7280;margin-top:10px}
  </style></head><body><div class="tiles">${tiles}</div><div class="grid">
  ${card('Opportunities by timing window', columns(d.timing))}${card('Recompete classification', donut(d.classes))}${card('Capture priority', donut(d.priority))}
  ${card('Top components', hbars(d.components))}${card('Counted value by timing window', hbars(d.valueByWindow, fmtUsd, '#0F766E'))}${card('By department', hbars(d.departments, undefined, '#5EA9A3'))}
  </div>${d.note ? `<div class="foot">${esc(d.note)}</div>` : ''}</body></html>`;
}

export async function renderDashboard(d: DashboardData): Promise<{ png: Buffer; width: number; height: number } | null> {
  try {
    const { chromium } = await import('playwright-core'); const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: DASH_W, height: 900 }, deviceScaleFactor: 2 }); await page.setContent(dashboardHtml(d));
      const h = await page.evaluate(() => Math.ceil(Math.max(...[...document.body.children].map((c) => c.getBoundingClientRect().bottom)) + 14));
      return { png: await page.screenshot({ clip: { x: 0, y: 0, width: DASH_W, height: h }, type: 'png' }), width: DASH_W, height: h };
    } finally { await browser.close(); }
  } catch { return null; }
}
