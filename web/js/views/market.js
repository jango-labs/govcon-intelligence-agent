import { h, mount, chip, link, fmtDate, usd, usdFull, scoreBadge, debounce, TYPE_LABEL, SRC, table } from '../ui.js';
import { api, qs } from '../api.js';
import { showDevelopment, devList, showAward } from './feed.js';

export async function opportunities(el) {
  const f = { type: '', q: '', agency: '' };
  const list = h('div', { class: 'card flush' }); const samBox = h('div', { class: 'card' });
  async function load() {
    const r = await api.get('/api/opportunities' + qs(f));
    const fitById = Object.fromEntries(r.fit.map((x) => [x.id, x.fit]));
    mount(list, r.rows.length ? r.rows.map((d) => h('div', { class: 'item', onclick: () => showDevelopment(d.id) }, h('div', { class: 'row spread' }, h('span', { class: 't' }, d.headline), scoreBadge(d.score)),
      h('div', { class: 'sub' }, chip(TYPE_LABEL[d.event_type], 'acc'), d.stage ? chip(d.stage.replace(/_/g, ' ')) : null, d.agency_text ? chip(d.agency_text) : null, d.identifiers[0] ? chip(d.identifiers[0]) : null, d.headline_value ? chip(usd(d.headline_value) + ' (as published)') : null,
        fitById[d.id]?.matched?.length ? chip('fit ' + fitById[d.id].fit.toFixed(2) + ': ' + fitById[d.id].matched.slice(0, 2).join(', '), 'ok') : null, d.sources.map((s) => chip(SRC[s.source_id] ?? s.source_id))))) : h('div', { class: 'empty' }, 'No opportunities match.'));
    mount(samBox, h('h2', null, 'SAM.gov notices'), r.sam.length ? table(['Notice', 'Agency', 'Type', 'Posted', 'Response due'], r.sam.map((n) => h('tr', null, h('td', null, link(n.title, n.url), h('div', { class: 'sub' }, n.solicitation_number)), h('td', null, n.agency), h('td', null, n.notice_type), h('td', null, fmtDate(n.posted_date)), h('td', null, fmtDate(n.response_deadline))))) : h('div', { class: 'sub' }, 'No SAM.gov notices retrieved. Add the API key in Settings → Data Sources → SAM.gov, then search from Sources.'));
  }
  mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Opportunities'), h('div', { class: 'sub' }, 'Forecasts, market research, solicitations and recompetes · verify dates in SAM.gov before acting'))),
    h('div', { class: 'card', style: { marginBottom: '12px' } }, h('div', { class: 'grid g3' }, h('input', { type: 'search', placeholder: 'Search opportunities', oninput: debounce((e) => { f.q = e.target.value; load(); }) }), h('input', { type: 'text', placeholder: 'Agency keys, e.g. DHS,CBP', oninput: debounce((e) => { f.agency = e.target.value.toUpperCase(); load(); }) }),
      h('select', { onchange: (e) => { f.type = e.target.value; load(); } }, [['', 'All stages'], ['forecast', 'Forecasts'], ['market_research', 'Market research / RFI'], ['opportunity', 'Solicitations / open'], ['recompete', 'Recompetes']].map(([v, t]) => h('option', { value: v }, t))))),
    h('div', { class: 'grid g-main' }, list, samBox));
  await load();
}

export async function awards(el) {
  const f = { q: '', agency: '', awardee: '', minValue: '' };
  const dev = h('div', { class: 'card flush' }); const official = h('div', { class: 'card flush' });
  async function load() {
    const r = await api.get('/api/awards' + qs(f));
    mount(dev, h('div', { style: { padding: '12px 14px 4px' } }, h('h2', null, 'Reported awards'), h('div', { class: 'sub' }, 'From newsletters; “headline value” is publisher-reported and does not state whether it is a ceiling or an obligation')), devList(r.rows));
    mount(official, h('div', { style: { padding: '12px 14px 4px' } }, h('h2', null, 'Official award records (USAspending)'), h('div', { class: 'sub' }, 'Cumulative obligation, ceiling and base value are shown separately, each with its as-of date')),
      table(['Award', 'Awardee', 'Agency', 'Obligated', 'As of', 'Base+exercised', 'Ceiling', 'Ends', 'Competition'], r.contracts.map((c) => h('tr', c.gen_id ? { style: { cursor: 'pointer' }, title: 'Click for award details', onclick: (e) => { if (e.target.tagName !== 'A') showAward(c.gen_id); } } : null, h('td', null, link(c.piid, c.url), h('div', { class: 'sub' }, (c.description ?? '').slice(0, 60))), h('td', null, c.awardee), h('td', null, c.sub_agency ?? c.agency), h('td', { class: 'num' }, usdFull(c.cumulative_obligation)), h('td', null, fmtDate(c.obligation_as_of)), h('td', { class: 'num' }, usdFull(c.base_value)), h('td', { class: 'num' }, usdFull(c.ceiling_value)), h('td', null, fmtDate(c.end_date)), h('td', null, c.competition ?? '—'))),
        { num: ['Obligated', 'Base+exercised', 'Ceiling'], empty: 'No official records yet — ask about a specific contract in Ask Intelligence, or run verification from Sources.' }));
  }
  mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Awards'), h('div', { class: 'sub' }, 'Contract awards, contractors, obligations'))),
    h('div', { class: 'card', style: { marginBottom: '12px' } }, h('div', { class: 'grid g3' }, h('input', { type: 'search', placeholder: 'Search awards', oninput: debounce((e) => { f.q = e.target.value; load(); }) }), h('input', { type: 'text', placeholder: 'Agency keys', oninput: debounce((e) => { f.agency = e.target.value.toUpperCase(); load(); }) }), h('input', { type: 'text', placeholder: 'Awardee', oninput: debounce((e) => { f.awardee = e.target.value; load(); }) }))),
    h('div', { class: 'grid' }, official, dev));
  await load();
}
