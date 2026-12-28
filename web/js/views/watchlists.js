import { h, mount, chip, fmtDT, toast } from '../ui.js';
import { api } from '../api.js';
import { showDevelopment } from './feed.js';

export async function watchlists(el) {
  async function load() {
    const d = await api.get('/api/watchlists');
    const name = h('input', { type: 'text', placeholder: 'New watchlist name' });
    mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Watchlists'), h('div', { class: 'sub' }, 'Track agencies, programs, contracts, opportunities and contractors; matches raise alerts after each sweep'))),
      h('div', { class: 'grid g-main' }, h('div', { class: 'grid' },
        d.lists.map((l) => { const kind = h('select', null, ['agency', 'contractor', 'program', 'contract', 'opportunity', 'keyword'].map((k) => h('option', null, k))); const val = h('input', { type: 'text', placeholder: 'e.g. CBP, Peraton, 36C10B26Q0999, “zero trust”' });
          return h('section', { class: 'card' }, h('h2', null, l.name), d.items.filter((i) => i.watchlist_id === l.id).map((i) => h('div', { class: 'row spread', style: { padding: '4px 0' } }, h('span', null, chip(i.kind, 'acc'), i.value, i.open_alerts ? chip(i.open_alerts + ' open', 'warn') : null), h('button', { class: 'btn sm', onclick: async () => { await api.del('/api/watchlist-items/' + i.id); load(); } }, 'Remove'))),
            h('div', { class: 'row', style: { marginTop: '8px' } }, kind, val, h('button', { class: 'btn pri sm', onclick: async () => { if (!val.value.trim()) return; await api.post(`/api/watchlists/${l.id}/items`, { kind: kind.value, value: val.value.trim() }); toast('Added; sweep queued'); load(); } }, 'Add'))); }),
        h('section', { class: 'card' }, h('h2', null, 'New watchlist'), h('div', { class: 'row' }, name, h('button', { class: 'btn pri', onclick: async () => { if (name.value.trim()) { await api.post('/api/watchlists', { name: name.value.trim() }); load(); } } }, 'Create')))),
        h('section', { class: 'card flush' }, h('div', { style: { padding: '12px 14px 4px' } }, h('h2', null, 'Alerts')), d.alerts.length ? d.alerts.map((a) => h('div', { class: 'item' + (a.acknowledged_at ? ' ack' : '') }, h('div', { onclick: () => showDevelopment(a.dev_id) }, a.headline), h('div', { class: 'row spread sub' }, h('span', null, a.reason + ' · ' + fmtDT(a.created_at)), a.acknowledged_at ? null : h('button', { class: 'btn sm', onclick: async () => { await api.post(`/api/alerts/${a.id}/ack`); load(); } }, 'Acknowledge')))) : h('div', { class: 'empty' }, 'No alerts yet.'))));
  }
  await load();
}
