import { h, mount, clear, chip, link, ago, debounce, toast, fmtDT, verChip, confirmDlg } from '../ui.js';
import { api, qs } from '../api.js';
import { showAward } from './feed.js';
import { cookbookCard } from './cookbook.js';

const EXAMPLES = ["Who won CDC's Emergency Mass Notification System contract, and how much was obligated?", 'What cybersecurity awards has CBP made this year?', 'Which contractors are winning AI-related work at VA?', 'Show me upcoming DHS recompetes over $25 million.', 'What are the most significant developments in federal health IT this week?', 'Which opportunities align with Example Co\'s capabilities?', 'Summarize all recent protests involving CBP.', 'Find contracts where Peraton is the incumbent and the period of performance expires within 18 months.'];

export function renderAnswer(a) {
  const body = h('div', { class: 'ans' });
  body.append(h('p', { class: 'direct' }, a.direct));
  if (a.facts?.length) body.append(h('div', { class: 'scroll' }, h('table', null, h('thead', null, h('tr', null, ['Fact', 'Value', 'Basis'].map((x) => h('th', null, x)))),
    h('tbody', null, a.facts.map((f) => h('tr', null, h('td', null, f.label), h('td', null, f.value, f.asOf ? h('div', { class: 'sub' }, 'as of ' + f.asOf) : null), h('td', null, f.money ? chip(f.money.replace(/_/g, ' '), 'acc') : null, verChip(f.verification), f.cite.map((n) => h('sup', null, `[${n}]`)))))))));
  if (a.table) body.append(h('div', { class: 'scroll' }, h('table', null, h('thead', null, h('tr', null, a.table.headers.map((x) => h('th', null, x)))), h('tbody', null, a.table.rows.map((r, i) => { const ref = a.table.refs?.[i]; return h('tr', ref ? { style: { cursor: 'pointer' }, title: 'Click for award details', onclick: () => showAward(ref).catch((e) => toast(e.message)) } : null, r.map((c) => h('td', null, c))); })))));
  if (a.details?.length) body.append(h('ul', null, a.details.map((d) => h('li', null, d))));
  if (a.caveats?.length) body.append(h('div', null, a.caveats.map((c) => h('div', { class: 'cav' }, c))));
  if (a.citations?.length) body.append(h('div', { class: 'src' }, h('strong', null, 'Sources'), h('ol', { style: { margin: '4px 0', paddingLeft: '20px' } }, a.citations.map((c) => h('li', null, c.url ? link(c.label, c.url) : c.label, ` — ${c.source}${c.retrievedAt ? ', retrieved ' + fmtDT(c.retrievedAt) : ''}`)))));
  body.append(h('div', { class: 'row' }, chip('Confidence: ' + a.confidence, a.confidence === 'high' ? 'ok' : a.confidence === 'low' ? 'warn' : ''), verChip(a.verification),
    a.sources?.map((s) => chip(`${s.name}: ${s.status}${s.refreshedAt ? ' · ' + ago(s.refreshedAt) : ''}`, s.status === 'used' ? 'ok' : s.status === 'unavailable' ? 'bad' : ''))));
  if (a.trace?.length) body.append(h('details', null, h('summary', null, `Research trace (${a.trace.length} tool calls)`), h('ul', null, a.trace.map((t) => h('li', null, `${t.ok ? '✓' : '✗'} ${t.tool}${t.count !== undefined ? ` → ${t.count}` : ''} · ${t.ms} ms${t.note ? ' · ' + t.note : ''}`)))));
  return body;
}

export async function askView(el, params) {
  let sid = params.get('session') ? Number(params.get('session')) : null;
  const msgs = h('div', { class: 'msgs', 'aria-live': 'polite' });
  const hist = h('div', { class: 'card flush hist' });
  const input = h('textarea', { placeholder: 'Ask about awards, obligations, recompetes, opportunities, protests, contractors…', 'aria-label': 'Question', rows: 2 });
  const sendBtn = h('button', { class: 'btn pri' }, 'Ask');
  const search = h('input', { type: 'search', 'aria-label': 'Search research history', placeholder: 'Search history', style: { margin: '8px', width: 'calc(100% - 16px)' } });
  async function loadHist() {
    const rows = await api.get('/api/sessions' + qs({ q: search.value }));
    mount(hist, search, rows.length ? rows.map((s) => h('div', { class: 'item' + (s.id === sid ? ' on' : ''), onclick: () => open(s.id) }, h('div', null, s.title), h('div', { class: 'sub row spread' }, h('span', null, ago(s.updated_at)), h('button', { class: 'btn sm', title: 'Delete', onclick: async (e) => { e.stopPropagation(); if (await confirmDlg('Delete this research session?', 'Confirm')) { await api.del('/api/sessions/' + s.id); if (sid === s.id) { sid = null; clear(msgs); welcome(); } loadHist(); } } }, '×')))) : h('div', { class: 'empty' }, 'No saved sessions'));
  }
  search.addEventListener('input', debounce(loadHist, 300));
  function welcome() { msgs.append(h('div', { class: 'card' }, h('h2', null, 'Ask Intelligence'), h('div', { class: 'sub' }, 'Answers combine official award data (USAspending), SAM.gov and G2X when connected, and the hub archive. Every figure is labelled by type — obligation, ceiling, or publisher headline value — with a source and date.'), h('div', { class: 'fup' }, EXAMPLES.map((x) => h('button', { onclick: () => { input.value = x; send(); } }, x)))), cookbookCard({ h, cls: { card: '' }, use: (t) => { input.value = t; input.focus(); }, copy: async (t) => { try { await navigator.clipboard.writeText(t); toast('Prompt copied'); } catch { toast('Copy failed — select the text and copy it manually', 'error'); } } })); }
  async function open(id) { sid = id; const d = await api.get('/api/sessions/' + id); clear(msgs); for (const m of d.messages) addMsg(m); loadHist(); msgs.scrollTop = msgs.scrollHeight; history.replaceState(null, '', '#/ask?session=' + id); }
  function addMsg(m) {
    if (m.role === 'user') msgs.append(h('div', { class: 'q' }, m.content));
    else if (m.answer) { const b = renderAnswer(m.answer); if (m.answer.followUps?.length) b.append(h('div', { class: 'fup' }, m.answer.followUps.map((f) => h('button', { onclick: () => { input.value = f; send(); } }, f)))); msgs.append(b); }
    else msgs.append(h('div', { class: 'ans' }, m.content));
  }
  async function send() {
    const q = input.value.trim(); if (!q) return; input.value = ''; sendBtn.disabled = true;
    msgs.querySelector('.card')?.remove();
    msgs.append(h('div', { class: 'q' }, q)); const pending = h('div', { class: 'ans sub' }, 'Researching — querying official sources…'); msgs.append(pending); msgs.scrollTop = msgs.scrollHeight;
    try {
      const r = await api.post('/api/ask', { question: q, sessionId: sid ?? undefined }); sid = r.sessionId; pending.remove();
      const b = renderAnswer(r.answer);
      b.append(h('div', { class: 'fup' }, (r.answer.followUps ?? []).map((f) => h('button', { onclick: () => { input.value = f; send(); } }, f))));
      b.append(h('div', { class: 'row', style: { marginTop: '8px' } }, h('a', { class: 'btn sm', href: `/api/sessions/${sid}/export?format=md` }, 'Export Markdown'), h('a', { class: 'btn sm', href: `/api/sessions/${sid}/export?format=pdf` }, 'Export PDF')));
      msgs.append(b); loadHist();
    } catch (e) { pending.remove(); msgs.append(h('div', { class: 'banner bad' }, e.message)); }
    sendBtn.disabled = false; msgs.scrollTop = msgs.scrollHeight; input.focus();
  }
  sendBtn.addEventListener('click', send);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } });
  mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Ask Intelligence'), h('div', { class: 'sub' }, 'Natural-language research with citations · follow-ups keep context')), h('div', { class: 'row' }, h('button', { class: 'btn bad', onclick: async () => { if (await confirmDlg('Delete ALL saved research sessions? This cannot be undone.', 'Confirm')) { await api.del('/api/sessions'); sid = null; clear(msgs); welcome(); history.replaceState(null, '', '#/ask'); loadHist(); toast('All saved searches cleared'); } } }, 'Clear all saved searches'), h('button', { class: 'btn', onclick: () => { sid = null; clear(msgs); welcome(); history.replaceState(null, '', '#/ask'); loadHist(); } }, 'New session'))),
    h('div', { class: 'ask' }, hist, h('div', { class: 'chat card' }, msgs, h('div', { class: 'composer' }, input, sendBtn))));
  await loadHist();
  if (sid) await open(sid); else welcome();
  input.focus();
}
