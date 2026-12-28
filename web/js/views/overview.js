import { h, mount, chip, fmtDate, ago, usd, scoreBadge, TYPE_LABEL, SRC, drawer } from '../ui.js';
import { api } from '../api.js';
import { showDevelopment } from './feed.js';

export async function overview(el) {
  const [o, st] = await Promise.all([api.get('/api/overview'), api.get('/api/status')]);
  const stale = o.stale.filter((s) => !['usaspending', 'sam_gov', 'manual', 'analysis'].includes(s.id) || s.last_error);
  mount(el,
    h('div', { class: 'top' }, h('div', null, h('h1', null, 'Overview'), h('div', { class: 'sub' }, o.day ? `Latest intelligence day: ${o.day} · ` : 'No intelligence ingested yet · ', `${st.counts.developments} developments · ${st.counts.contracts} official contract records · last ingest ${ago(st.counts.last_ingest)}`)),
      h('div', { class: 'row' }, h('a', { class: 'btn pri', href: '#/ask' }, 'Ask Intelligence'), h('a', { class: 'btn', href: '#/briefings' }, 'Briefings'))),
    (o.warnings ?? []).map((w) => h('div', { class: 'banner warn' }, h('strong', null, 'Warning: '), w)),
    stale.length ? h('div', { class: 'banner warn' }, h('strong', null, 'Source attention: '), stale.map((s) => `${s.name}${s.last_error ? ' — ' + s.last_error.slice(0, 90) : s.last_success_at ? ' — stale' : ' — never succeeded'}`).join(' · '), ' ', h('a', { href: '#/sources' }, 'Open Sources')) : null,
    !o.g2x.signedIn ? h('div', { class: 'banner warn' }, 'G2X live research is not connected. ', o.g2x.detail) : null,
    h('div', { class: 'grid g-main' },
      h('div', { class: 'grid' },
        h('section', { class: 'card flush' }, h('div', { style: { padding: '12px 14px 4px' } }, h('h2', null, 'Important developments'), h('div', { class: 'sub' }, 'Highest relevance score for the latest day, all sources consolidated')),
          o.top.length ? o.top.map((d) => h('div', { class: 'item', onclick: () => showDevelopment(d.id) }, h('div', { class: 'row spread' }, h('span', { class: 't' }, d.headline), scoreBadge(d.score)),
            h('div', { class: 'sub' }, chip(TYPE_LABEL[d.event_type] ?? d.event_type, 'acc'), d.agency_text ? chip(d.agency_text) : null, d.nsources > 1 ? chip(`${d.nsources} sources`, 'ok') : null, d.sources.map((s) => chip(SRC[s.source_id] ?? s.source_id))))) : h('div', { class: 'empty' }, 'No developments yet. Import a newsletter in Sources.')),
        h('section', { class: 'card flush' }, h('div', { style: { padding: '12px 14px 4px' } }, h('h2', null, 'Contracts ending within 180 days'), h('div', { class: 'sub' }, 'Official period-of-performance end dates for records the hub has retrieved')),
          o.expiring.length ? h('div', { class: 'scroll' }, h('table', null, h('tbody', null, o.expiring.map((c) => h('tr', null, h('td', null, c.piid), h('td', null, c.awardee), h('td', null, c.sub_agency ?? c.agency), h('td', { class: 'num' }, fmtDate(c.end_date)), h('td', { class: 'num' }, usd(c.cumulative_obligation))))))) : h('div', { class: 'empty' }, 'No expiring contracts on record yet.'))),
      h('div', { class: 'grid' },
        h('section', { class: 'card' }, h('h2', null, 'Watchlist alerts'), o.alerts.length ? o.alerts.map((a) => h('div', { class: 'item', style: { padding: '6px 0' }, onclick: () => showDevelopment(a.dev_id) }, h('div', null, a.headline), h('div', { class: 'sub' }, a.reason))) : h('div', { class: 'sub' }, 'No open alerts. Add items in ', h('a', { href: '#/watchlists' }, 'Watchlists'), '.')),
        h('section', { class: 'card' }, h('h2', null, 'Briefings'), o.briefing.length ? o.briefing.map((b) => h('div', { class: 'row spread', style: { padding: '5px 0' } }, h('a', { href: '#/briefings?id=' + b.id }, b.title), chip(b.status.replace(/_/g, ' '), b.status === 'published' ? 'ok' : ''))) : h('div', { class: 'sub' }, 'None generated yet.')),
        h('section', { class: 'card' }, h('h2', null, 'Upcoming events'), o.deadlines.length ? o.deadlines.map((d) => h('div', { style: { padding: '4px 0' } }, d.headline.slice(0, 90), h('div', { class: 'sub' }, d.agency_text))) : h('div', { class: 'sub' }, 'No events yet.')),
        h('section', { class: 'card' }, h('h2', null, 'System status'), st.sources.filter((s) => s.enabled).map((s) => h('div', { class: 'row spread', style: { padding: '3px 0' } }, h('span', null, s.name), s.last_error ? chip('error', 'bad') : s.last_success_at ? chip(ago(s.last_success_at), 'ok') : chip('idle'))),
          h('div', { class: 'sub', style: { marginTop: '8px' } }, 'Jobs (7 d): ', st.jobs.map((j) => `${j.n} ${j.status}`).join(', ') || 'none'))))
  );
}
