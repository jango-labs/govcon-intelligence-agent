import { h, mount, clear, chip, link, fmtDate, scoreBadge, verChip, TYPE_LABEL, SRC, usd, usdFull, table, drawer, debounce, toast, ago, confirmDlg } from '../ui.js';
import { api, qs } from '../api.js';

export async function showDevelopment(id) {
  const body = h('div', null, h('div', { class: 'empty' }, 'Loading…')); const dr = drawer(body);
  const d = await api.get('/api/developments/' + id); const x = d.development;
  const bd = x.score_breakdown ?? {};
  mount(body, h('h2', null, x.headline),
    h('div', { class: 'row' }, chip(TYPE_LABEL[x.event_type] ?? x.event_type, 'acc'), verChip(x.verification), x.market_category ? chip(x.market_category) : null, x.categories.map((c) => chip(c)), scoreBadge(x.score)),
    h('dl', { class: 'kv', style: { marginTop: '12px' } },
      h('dt', null, 'Agency'), h('dd', null, x.agency_text || '—'), h('dt', null, 'Awardee'), h('dd', null, x.awardee_text || '—'),
      h('dt', null, 'Identifiers'), h('dd', null, x.identifiers?.join(', ') || '—'), h('dt', null, 'Headline value'), h('dd', null, x.headline_value ? `${usd(x.headline_value)} (publisher-reported; type not stated)` : '—'),
      h('dt', null, 'Cumulative obligation'), h('dd', null, x.cumulative_obligation ? `${usd(x.cumulative_obligation)} as of ${fmtDate(x.obligation_as_of)}` : '—'), h('dt', null, 'Ceiling (all options)'), h('dd', null, x.value_ceiling ? usd(x.value_ceiling) : '—'),
      h('dt', null, 'Stage / status'), h('dd', null, [x.stage, x.protest_status].filter(Boolean).join(' / ') || '—'), h('dt', null, 'Date'), h('dd', null, fmtDate(x.occurred_at)), h('dt', null, 'License class'), h('dd', null, x.license_class.replace(/_/g, ' ')),
      h('dt', null, 'Editorial classes'), h('dd', null, x.editorial_classes?.join(', ') || '—')),
    h('h3', { style: { marginTop: '14px' } }, 'Sources (' + x.nsources + ')'), h('ul', null, x.sources.map((s) => h('li', null, chip(SRC[s.source_id] ?? s.source_id), s.url ? link(s.headline.slice(0, 80), s.url) : s.headline.slice(0, 80), ` · ${s.section ?? ''}`))),
    d.contracts.length ? [h('h3', null, 'Official records'), d.contracts.map((c) => h('div', null, link(c.piid, c.url), ` — ${c.awardee}; obligation ${usd(c.cumulative_obligation)} (as of ${fmtDate(c.obligation_as_of)}); ceiling ${usd(c.ceiling_value)}; ends ${fmtDate(c.end_date)}`))] : null,
    d.links.length ? [h('h3', null, 'Related developments'), d.links.map((l) => h('div', null, chip(l.relation), h('a', { href: '#', onclick: (e) => { e.preventDefault(); dr.close(); showDevelopment(l.id); } }, l.headline), h('div', { class: 'sub' }, l.basis)))] : null,
    h('h3', { style: { marginTop: '14px' } }, 'Why this score'), Object.entries(bd).map(([k, v]) => h('div', { style: { margin: '4px 0' } }, h('div', { class: 'row spread sub' }, h('span', null, k.replace(/_/g, ' ')), h('span', null, `${(v.value * 100).toFixed(0)}% × ${v.weight}`)), h('div', { class: 'bar' }, h('i', { style: { width: v.value * 100 + '%' } })), h('div', { class: 'sub' }, v.why))),
    x.company_fit?.matched?.length ? [h('h3', { style: { marginTop: '14px' } }, 'Company fit (indicative)'), h('div', null, x.company_fit.matched.map((m) => chip(m, 'acc')), x.company_fit.targetAgency ? chip('target agency', 'ok') : null), h('div', { class: 'sub' }, x.company_fit.note)] : null,
    h('h3', { style: { marginTop: '14px' } }, 'Correct this record'), correctForm(x, dr),
    h('div', { class: 'sub', style: { marginTop: '10px' } }, 'History: ', d.versions.map((v) => `v${v.version} ${v.changed_by} (${v.reason ?? ''})`).join(' · ')));
}
function correctForm(x, dr) {
  const sum = h('textarea', { placeholder: 'Add or revise a summary (original analysis)' }, x.summary ?? ''); const why = h('input', { type: 'text', placeholder: 'Reason for change', value: '' });
  return h('div', null, sum, h('div', { style: { height: '6px' } }), why, h('div', { class: 'row', style: { marginTop: '6px' } }, h('button', { class: 'btn sm pri', onclick: async () => { await api.patch('/api/developments/' + x.id, { summary: sum.value, reason: why.value || 'manual edit' }); toast('Saved as a new version'); } }, 'Save correction'),
    h('button', { class: 'btn sm bad', onclick: async () => { if (await confirmDlg('Suppress this item from feeds and briefings? (kept in history)', 'Confirm')) { await api.patch('/api/developments/' + x.id, { status: 'suppressed', reason: 'suppressed by user' }); dr.close(); toast('Suppressed'); } } }, 'Suppress')));
}

export async function showAward(id) {
  const body = h('div', null, h('div', { class: 'empty' }, 'Loading…')); drawer(body);
  const d = await api.get('/api/awards/detail?id=' + encodeURIComponent(id)); const a = d.award; const asOf = d.txns[0]?.actionDate ?? a.lastModified;
  mount(body, h('h2', null, `${a.recipient} — ${a.piid}`), h('div', { class: 'row' }, chip(a.typeDescription ?? 'Contract', 'acc'), verChip('government_confirmed')),
    h('dl', { class: 'kv', style: { marginTop: '12px' } }, [['Awardee', `${a.recipient}${a.uei ? ` (UEI ${a.uei})` : ''}`], ['Description', a.description || '—'], ['Agency', [a.agency, a.subAgency, a.office].filter(Boolean).join(' › ')], ['Parent vehicle', a.parentAward?.piid ?? 'None recorded'],
      ['Cumulative obligation', `${usdFull(a.totalObligation)}${asOf ? ' as of ' + fmtDate(asOf) : ''}`], ['Base + exercised', usdFull(a.baseExercised)], ['Total potential value', usdFull(a.baseAndAllOptions)], ['Period of performance', `${fmtDate(a.popStart)} to ${fmtDate(a.popEnd)}`],
      ['Competition', [a.extentCompeted, a.setAside, a.offers ? a.offers + ' offer(s)' : null].filter(Boolean).join(' · ') || 'not reported'], ['Procedures', a.procedures ?? 'not reported'], ['Solicitation', a.solicitation ?? 'not reported'], ['NAICS / PSC', `${a.naics ?? '—'} / ${a.psc ?? '—'}`]].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])),
    h('h3', { style: { marginTop: '14px' } }, `Modifications and transactions (${d.txns.length})`), table(['Date', 'Mod', 'Type', 'Obligation change'], d.txns.map((t) => h('tr', null, h('td', null, fmtDate(t.actionDate)), h('td', null, t.modNumber ?? '—'), h('td', null, t.actionType ?? 'Initial award'), h('td', { class: 'num' }, usdFull(t.obligation))))),
    h('p', { style: { marginTop: '10px' } }, link('Open in USAspending', a.url), ' · ', link('Open in G2X', d.g2xUrl)));
}

export function devList(rows, opts = {}) {
  return rows.length ? rows.map((d) => h('div', { class: 'item', onclick: () => showDevelopment(d.id) },
    h('div', { class: 'row spread' }, h('span', { class: 't' }, d.headline), scoreBadge(d.score)),
    h('div', { class: 'sub' }, chip(TYPE_LABEL[d.event_type] ?? d.event_type, 'acc'), d.agency_text ? chip(d.agency_text) : null, d.awardee_text && d.event_type !== 'leadership_contractor' ? chip(d.awardee_text) : null, d.headline_value ? chip(usd(d.headline_value) + ' (as published)') : null,
      d.nsources > 1 ? chip(d.nsources + ' sources', 'ok') : null, d.verification === 'government_confirmed' ? chip('verified', 'ok') : null, d.sources.slice(0, 3).map((s) => chip(SRC[s.source_id] ?? s.source_id)), h('span', null, ' ' + fmtDate(d.occurred_at))))) : h('div', { class: 'empty' }, opts.empty ?? 'No matching developments.');
}

export async function feed(el, params) {
  const f = { q: params.get('q') ?? '', types: '', agency: '', market: '', editorial: '', source: '', since: '', minScore: '', order: 'date' };
  const list = h('div', { class: 'card flush' }); const meta = h('div', { class: 'sub' });
  const inp = (key, ph, type = 'text') => h('input', { type, placeholder: ph, value: f[key], 'aria-label': ph, oninput: debounce((e) => { f[key] = e.target.value; load(); }, 350) });
  const sel = (key, opts, label) => h('select', { 'aria-label': label, onchange: (e) => { f[key] = e.target.value; load(); } }, opts.map(([v, t]) => h('option', { value: v, selected: f[key] === v }, t)));
  async function load() {
    const r = await api.get('/api/feed' + qs(f));
    mount(meta, `${r.total} developments · data last refreshed ${ago(r.refreshed)}`);
    mount(list, devList(r.rows));
  }
  mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Intelligence Feed'), meta)),
    h('div', { class: 'card', style: { marginBottom: '12px' } }, h('div', { class: 'grid g3' }, inp('q', 'Search headlines, agencies, awardees…', 'search'), inp('agency', 'Agency keys (e.g. DHS,CBP)'), sel('types', [['', 'All event types'], ['award', 'Awards'], ['opportunity,forecast,market_research,recompete', 'Opportunities & forecasts'], ['protest', 'Protests'], ['policy', 'Policy'], ['leadership_agency,leadership_contractor', 'Leadership'], ['event', 'Events'], ['industry,teaming', 'Industry']], 'Event type'),
      sel('market', [['', 'All markets'], ['National Security', 'National Security'], ['Federal Health', 'Federal Health'], ['Federal Civilian', 'Federal Civilian'], ['Governmentwide Acquisition', 'Governmentwide Acquisition'], ['Policy and Regulatory', 'Policy and Regulatory'], ['Industry and Competitor Intelligence', 'Industry & Competitor']], 'Market'),
      sel('editorial', [['', 'All editorial classes'], ['Health', 'G2X Health'], ['FedCiv', 'G2X FedCiv'], ['Defense', 'G2X Defense']], 'Editorial class'), sel('source', [['', 'All sources'], ['g2x_health', 'G2X Health'], ['g2x_fedciv', 'G2X FedCiv'], ['g2x_defense', 'G2X Defense'], ['orange_slices', 'Orange Slices'], ['usaspending', 'USAspending'], ['gao_reports', 'GAO']], 'Source'),
      inp('since', 'Since', 'date'), inp('minScore', 'Min score', 'number'), sel('order', [['date', 'Newest first'], ['score', 'Highest score'], ['relevance', 'Best text match']], 'Sort'))), list);
  await load();
}
