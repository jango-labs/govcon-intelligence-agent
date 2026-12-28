import { h, mount, clear, chip, fmtDate, fmtDT, toast, busy, table, verChip, confirmDlg } from '../ui.js';
import { api } from '../api.js';

const STATUS_CLS = { draft: '', ready_for_review: 'warn', approved: 'acc', published: 'ok', rejected: 'bad' };

export async function briefings(el, params) {
  const sel = params.get('id');
  async function load() {
    const rows = await api.get('/api/briefings');
    const gen = (kind) => h('button', { class: 'btn pri', onclick: async (e) => busy(e.target, async () => { const r = await api.post('/api/briefings/generate', { kind, date: dateIn.value || undefined, profile: prof.value }); toast('Draft generated'); location.hash = '#/review?id=' + r.id; }) }, kind === 'daily' ? 'Generate daily snapshot' : 'Generate weekly report');
    const dateIn = h('input', { type: 'date', style: { width: '160px' }, 'aria-label': 'Briefing date' });
    const prof = h('select', { style: { width: '170px' }, 'aria-label': 'Lens' }, [['neutral', 'Neutral market view'], ['company', 'Company lens']].map(([v, t]) => h('option', { value: v }, t)));
    const viewer = h('div', { class: 'card' }, h('div', { class: 'sub' }, 'Select a briefing to preview.'));
    mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Briefings'), h('div', { class: 'sub' }, 'Daily snapshots and weekly reports · nothing is sent externally without approval and explicit channel enablement')), h('div', { class: 'row' }, dateIn, prof, gen('daily'), gen('weekly'))),
      h('div', { class: 'grid g-main' }, h('div', { class: 'card flush' }, table(['Briefing', 'Period', 'Status', 'Updated', ''], rows.map((b) => h('tr', { style: { cursor: 'pointer' }, onclick: () => show(b.id) }, h('td', null, b.title), h('td', null, fmtDate(b.period_end)), h('td', null, chip(b.status.replace(/_/g, ' '), STATUS_CLS[b.status])), h('td', null, fmtDT(b.updated_at)), h('td', null, h('a', { href: '#/review?id=' + b.id, onclick: (e) => e.stopPropagation() }, 'Review →')))), { empty: 'No briefings yet. Generate one.' })), viewer));
    async function show(id) {
      const d = await api.get('/api/briefings/' + id); const b = d.briefing;
      mount(viewer, h('div', { class: 'row spread' }, h('div', null, h('strong', null, b.title), h('div', { class: 'sub' }, `v${b.version} · ${b.status.replace(/_/g, ' ')}`)), h('div', { class: 'row' }, h('a', { class: 'btn sm', href: `/api/briefings/${id}/pdf?download=1` }, 'PDF'), h('a', { class: 'btn sm', href: `/api/briefings/${id}/png?download=1` }, 'PNG'), h('a', { class: 'btn sm', href: `/api/briefings/${id}/html?download=1` }, 'HTML'))),
        h('iframe', { class: 'prev', src: `/api/briefings/${id}/html`, sandbox: '', title: b.title, style: { marginTop: '8px' } }));
    }
    if (sel) show(Number(sel));
  }
  await load();
}

const CHANNELS = [['web', 'Internal web'], ['pdf', 'PDF download'], ['html', 'HTML'], ['email', 'Email'], ['teams', 'Teams']];

export async function editorial(el, params) {
  const all = await api.get('/api/briefings');
  let id = params.get('id') ? Number(params.get('id')) : (all.find((b) => ['ready_for_review', 'draft', 'approved'].includes(b.status)) ?? all[0])?.id;
  if (!id) return mount(el, h('div', { class: 'top' }, h('h1', null, 'Editorial Review')), h('div', { class: 'card empty' }, 'No briefings to review. Generate one in Briefings.'));
  const pick = h('select', { onchange: (e) => { location.hash = '#/review?id=' + e.target.value; }, 'aria-label': 'Briefing' }, all.map((b) => h('option', { value: b.id, selected: b.id === id }, `${b.title} — ${b.status.replace(/_/g, ' ')}`)));
  const area = h('div'); const side = h('div', { class: 'grid' });
  let cur = null; let previewKey = 0;

  async function refresh() {
    const d = await api.get('/api/briefings/' + id); cur = d;
    const b = d.briefing; const c = b.content; const locked = b.status === 'published';
    const op = async (ops) => { try { await api.post(`/api/briefings/${id}/edit`, { ops }); await refresh(); } catch (e) { toast(e.message); } };
    const secEls = c.sections.map((s, si) => h('div', { class: 'card' + (s.removed ? ' edit-item rm' : ''), style: { marginBottom: '12px' } },
      h('div', { class: 'row spread' }, h('h2', { style: { margin: 0 } }, s.title), h('div', { class: 'row' },
        h('button', { class: 'btn sm', disabled: locked || si === 0, title: 'Move up', onclick: () => op([{ op: 'move_section', section: s.id, to: si - 1 }]) }, '↑'), h('button', { class: 'btn sm', disabled: locked || si === c.sections.length - 1, title: 'Move down', onclick: () => op([{ op: 'move_section', section: s.id, to: si + 1 }]) }, '↓'),
        s.removed ? h('button', { class: 'btn sm', disabled: locked, onclick: () => op([{ op: 'restore', section: s.id }]) }, 'Restore') : h('button', { class: 'btn sm bad', disabled: locked, onclick: () => op([{ op: 'remove', section: s.id, item: 'section' }]) }, 'Remove section'))),
      s.commentary ? h('div', { class: 'banner' }, 'Commentary: ' + s.commentary) : null,
      (s.items ?? []).map((it, ii) => itemEditor(s, it, ii, op, locked)),
      (s.bullets ?? []).map((bl, bi) => h('div', { class: 'edit-item' + (bl.removed ? ' rm' : '') }, h('textarea', { disabled: locked || bl.removed, onchange: (e) => op([{ op: 'bullet', section: s.id, index: bi, value: e.target.value }]) }, bl.text),
        h('div', { class: 'row', style: { marginTop: '4px' } }, bl.removed ? h('button', { class: 'btn sm', disabled: locked, onclick: () => op([{ op: 'restore', section: s.id, index: bi, item: 'bullet' }]) }, 'Restore') : h('button', { class: 'btn sm bad', disabled: locked, onclick: () => op([{ op: 'remove', section: s.id, index: bi, item: 'bullet' }]) }, 'Remove')))),
      s.table?.rows?.length ? h('div', null, table(s.table.headers.concat(['']), s.table.rows.map((r, ri) => h('tr', null, r.map((x) => h('td', null, x)), h('td', null, h('button', { class: 'btn sm', disabled: locked, onclick: () => op([{ op: 'remove', section: s.id, index: ri, item: 'row' }]) }, 'Remove'))))), '') : null,
      h('div', { class: 'row', style: { marginTop: '6px' } }, h('input', { type: 'text', placeholder: 'Add section commentary (visible in the briefing)', value: s.commentary ?? '', disabled: locked, onchange: (e) => op([{ op: 'commentary', section: s.id, value: e.target.value }]) }))));
    const statusBtns = [['ready_for_review', 'Mark ready for review'], ['approved', 'Approve'], ['rejected', 'Reject'], ['draft', 'Return to draft']].filter(([to]) => ({ draft: ['ready_for_review', 'rejected'], ready_for_review: ['approved', 'rejected', 'draft'], approved: ['draft', 'ready_for_review'], published: ['draft'], rejected: ['draft'] }[b.status] ?? []).includes(to))
      .map(([to, t]) => h('button', { class: 'btn' + (to === 'approved' ? ' pri' : to === 'rejected' ? ' bad' : ''), onclick: async (e) => busy(e.target, async () => { try { await api.post(`/api/briefings/${id}/status`, { to }); toast('Status: ' + to.replace(/_/g, ' ')); await refresh(); } catch (x) { toast(x.message, 6000); } }) }, t));
    mount(area, h('div', { class: 'row spread', style: { marginBottom: '10px' } }, h('div', null, chip(b.status.replace(/_/g, ' '), STATUS_CLS[b.status]), chip('v' + b.version), chip(c.meta.profile === 'company' ? 'Company lens' : 'Neutral'), h('span', { class: 'sub' }, ' ' + c.meta.periodStart + ' → ' + c.meta.periodEnd)), h('div', { class: 'row' }, statusBtns,
      h('button', { class: 'btn', disabled: locked, onclick: async (e) => busy(e.target, async () => { if (await confirmDlg('Regenerate from current data? Manual edits will be replaced.', 'Confirm')) { await api.post(`/api/briefings/${id}/regenerate`); toast('Regenerated'); refresh(); } }) }, 'Regenerate'))),
      h('div', { class: 'card', style: { marginBottom: '12px' } }, h('label', null, 'Title'), h('input', { type: 'text', 'aria-label': 'Briefing title', value: c.meta.title, disabled: locked, onchange: (e) => op([{ op: 'title', value: e.target.value }]) })), secEls);
    mount(side, previewCard(), complianceCard(b, d), publishCard(b, d), historyCard(d));
  }
  function itemEditor(s, it, ii, op, locked) {
    const t = (field, label) => h('div', null, h('label', null, label), h('textarea', { disabled: locked || it.removed, onchange: (e) => op([{ op: 'text', section: s.id, index: ii, field, value: e.target.value }]) }, it[field]));
    return h('div', { class: 'edit-item' + (it.removed ? ' rm' : '') }, h('div', { class: 'row spread' }, h('input', { type: 'text', 'aria-label': 'Headline', style: { fontWeight: 500 }, value: it.headline, disabled: locked || it.removed, onchange: (e) => op([{ op: 'headline', section: s.id, index: ii, value: e.target.value }]) }),
      h('div', { class: 'row', style: { flexWrap: 'nowrap' } }, h('button', { class: 'btn sm', title: 'Raise priority', disabled: locked, onclick: () => op([{ op: 'priority', section: s.id, index: ii, value: it.priority + 5 }]) }, '▲'), h('button', { class: 'btn sm', title: 'Lower priority', disabled: locked, onclick: () => op([{ op: 'priority', section: s.id, index: ii, value: it.priority - 5 }]) }, '▼'),
        it.removed ? h('button', { class: 'btn sm', disabled: locked, onclick: () => op([{ op: 'restore', section: s.id, index: ii, item: 'item' }]) }, 'Restore') : h('button', { class: 'btn sm bad', disabled: locked, onclick: () => op([{ op: 'remove', section: s.id, index: ii, item: 'item' }]) }, 'Remove'))),
      h('div', { class: 'sub', style: { margin: '4px 0' } }, [it.agency, it.value].filter(Boolean).join(' · '), ' ', verChip(it.verification), chip(it.license.replace(/_/g, ' ')), it.sourceIds.map((x) => chip(x))), t('what', 'What happened'), t('why', 'Why it matters'), t('next', 'Watch / do next'),
      h('div', null, h('label', null, 'Commentary'), h('input', { type: 'text', 'aria-label': 'Commentary', value: it.commentary ?? '', disabled: locked || it.removed, onchange: (e) => op([{ op: 'commentary', section: s.id, index: ii, value: e.target.value }]) })));
  }
  function previewCard() { return h('div', { class: 'card' }, h('div', { class: 'row spread' }, h('h2', { style: { margin: 0 } }, 'Preview'), h('div', { class: 'row' }, h('a', { class: 'btn sm', href: `/api/briefings/${id}/pdf?download=1` }, 'PDF'), h('a', { class: 'btn sm', href: `/api/briefings/${id}/html?download=1` }, 'HTML'))), h('iframe', { class: 'prev', style: { height: '60vh', marginTop: '8px' }, sandbox: '', title: 'Briefing preview', src: `/api/briefings/${id}/html?v=${++previewKey}` })); }
  function complianceCard(b, d) {
    const box = h('div'); const channel = h('select', null, CHANNELS.map(([v, t]) => h('option', { value: v }, t)));
    const show = (r) => mount(box, h('div', { class: 'banner ' + (r.status === 'pass' ? 'ok' : r.status === 'blocked' ? 'bad' : 'warn') }, r.summary), r.findings.filter((f) => f.severity !== 'info').slice(0, 8).map((f) => h('div', { class: 'sub' }, `${f.severity.toUpperCase()}${f.cleared ? ' (cleared)' : ''}: ${f.message}${f.devId ? ' [dev ' + f.devId + ']' : ''}`)), r.findings.filter((f) => f.severity === 'info').slice(0, 2).map((f) => h('div', { class: 'sub' }, f.message)));
    if (b.compliance) show(b.compliance);
    return h('div', { class: 'card' }, h('h2', null, 'Compliance review'), h('div', { class: 'sub' }, 'Checks licensing and distribution rights for the chosen channel before publication.'), h('div', { class: 'row', style: { margin: '8px 0' } }, channel, h('button', { class: 'btn', onclick: async (e) => busy(e.target, async () => show(await api.post(`/api/briefings/${id}/compliance`, { channel: channel.value }))) }, 'Run review')), box);
  }
  function publishCard(b, d) {
    const out = h('div');
    return h('div', { class: 'card' }, h('h2', null, 'Publish'), h('div', { class: 'sub' }, b.status === 'approved' || b.status === 'published' ? 'Approved. Choose a channel; external channels stay blocked until enabled in Settings → Publication.' : 'Approve the briefing first.'),
      h('div', { class: 'row', style: { margin: '8px 0' } }, CHANNELS.map(([ch, label]) => h('button', { class: 'btn', disabled: !['approved', 'published'].includes(b.status), onclick: async (e) => busy(e.target, async () => { try { const r = await api.post(`/api/briefings/${id}/publish`, { channel: ch }); mount(out, h('div', { class: 'banner ok' }, r.detail)); toast(r.detail); await refresh(); } catch (x) { mount(out, h('div', { class: 'banner bad' }, x.body?.detail ?? x.message)); } }) }, label))), out,
      d.publications.length ? h('div', { class: 'sub' }, 'Recent: ', d.publications.slice(0, 4).map((p) => `${p.channel}:${p.status}`).join(', ')) : null);
  }
  function historyCard(d) { return h('div', { class: 'card' }, h('h2', null, 'Audit trail'), d.events.slice(0, 12).map((e) => h('div', { class: 'sub' }, `${fmtDT(e.at)} · ${e.actor} · ${e.action}`))); }

  mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Editorial Review'), h('div', { class: 'sub' }, 'Edit headlines and summaries, remove or reorder items, add commentary, regenerate, approve, publish')), h('div', { style: { minWidth: '320px' } }, pick)), h('div', { class: 'grid g-main' }, area, side));
  await refresh();
}
