import { h, mount, chip, link, fmtDate, usd, usdFull, table, debounce } from '../ui.js';
import { api, qs } from '../api.js';
import { devList } from './feed.js';

export async function agencies(el, params) {
  const key = params.get('key');
  if (key) return agencyDetail(el, key);
  const rows = await api.get('/api/agencies');
  mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Agencies'), h('div', { class: 'sub' }, 'Procurement activity by awarding agency (as tagged in the archive)'))),
    h('div', { class: 'card flush' }, table(['Agency', 'Parent', 'Market', 'Items', 'Awards', 'Opportunities', 'Latest'], rows.map((r) => h('tr', null, h('td', null, h('a', { href: '#/agencies?key=' + encodeURIComponent(r.key) }, r.key), h('div', { class: 'sub' }, r.name)), h('td', null, r.parent ?? '—'), h('td', null, r.market ?? '—'), h('td', { class: 'num' }, r.n), h('td', { class: 'num' }, r.awards), h('td', { class: 'num' }, r.opps), h('td', null, fmtDate(r.latest)))), { num: ['Items', 'Awards', 'Opportunities'] })));
}
async function agencyDetail(el, key) {
  const d = await api.get('/api/agencies/' + encodeURIComponent(key));
  mount(el, h('div', { class: 'top' }, h('div', null, h('a', { href: '#/agencies' }, '← Agencies'), h('h1', null, d.agency.key + ' — ' + d.agency.name), h('div', { class: 'sub' }, d.agency.market, d.agency.parent ? ` · part of ${d.agency.parent}` : '', d.children.length ? ` · sub-agencies: ${d.children.join(', ')}` : '')),
    h('a', { class: 'btn', href: '#/ask?q=' }, 'Ask about ' + d.agency.key)),
    h('div', { class: 'grid g-main' }, h('div', { class: 'grid' }, h('section', { class: 'card flush' }, h('div', { style: { padding: '12px 14px 4px' } }, h('h2', null, 'Recent intelligence')), devList(d.recent)), h('section', { class: 'card flush' }, h('div', { style: { padding: '12px 14px 4px' } }, h('h2', null, 'Opportunities & forecasts')), devList(d.opps))),
      h('div', { class: 'grid' }, h('section', { class: 'card' }, h('h2', null, 'Reported awardees'), d.awardees.length ? table(['Contractor', 'Awards', 'Headline total'], d.awardees.map((a) => h('tr', null, h('td', null, a.name), h('td', { class: 'num' }, a.n), h('td', { class: 'num' }, usd(a.total)))), { num: ['Awards', 'Headline total'] }) : h('div', { class: 'sub' }, 'None yet.')),
        h('section', { class: 'card' }, h('h2', null, 'Official contracts on record'), d.contracts.length ? d.contracts.map((c) => h('div', { style: { padding: '4px 0' } }, link(c.piid, c.url), ` — ${c.awardee}`, h('div', { class: 'sub' }, `${usdFull(c.cumulative_obligation)} obligated · ends ${fmtDate(c.end_date)}`))) : h('div', { class: 'sub' }, 'None retrieved yet.')))));
}

export async function companies(el, params) {
  const id = params.get('id');
  if (id) return companyDetail(el, id);
  const list = h('div', { class: 'card flush' });
  async function load(q = '') { const rows = await api.get('/api/companies' + qs({ q })); mount(list, table(['Contractor', 'Reported awards', 'Headline total', 'Latest'], rows.map((r) => h('tr', null, h('td', null, h('a', { href: '#/companies?id=' + r.id }, r.name)), h('td', { class: 'num' }, r.n), h('td', { class: 'num' }, usd(r.total)), h('td', null, fmtDate(r.latest)))), { num: ['Reported awards', 'Headline total'] })); }
  mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Companies'), h('div', { class: 'sub' }, 'Contractors appearing as awardees in the archive'))), h('div', { class: 'card', style: { marginBottom: '12px' } }, h('input', { type: 'search', placeholder: 'Search contractors', oninput: debounce((e) => load(e.target.value)) })), list);
  await load();
}
async function companyDetail(el, id) {
  const d = await api.get('/api/companies/' + id);
  mount(el, h('a', { href: '#/companies' }, '← Companies'), h('h1', null, d.company.name), h('div', { class: 'sub' }, 'Aliases: ' + (d.company.aliases.join(', ') || '—')),
    h('div', { class: 'grid g-main', style: { marginTop: '12px' } }, h('section', { class: 'card flush' }, h('div', { style: { padding: '12px 14px 4px' } }, h('h2', null, 'Reported developments')), devList(d.developments)),
      h('div', { class: 'grid' }, h('section', { class: 'card' }, h('h2', null, 'Agencies'), d.byAgency.map((a) => h('div', { class: 'row spread' }, h('span', null, a.a || '—'), chip(String(a.n))))),
        h('section', { class: 'card' }, h('h2', null, 'Official contracts'), d.contracts.length ? d.contracts.map((c) => h('div', { style: { padding: '4px 0' } }, link(c.piid, c.url), h('div', { class: 'sub' }, `${c.sub_agency ?? c.agency} · ${usdFull(c.cumulative_obligation)} obligated (as of ${fmtDate(c.obligation_as_of)}) · ends ${fmtDate(c.end_date)}`))) : h('div', { class: 'sub' }, 'None retrieved yet.')))));
}
