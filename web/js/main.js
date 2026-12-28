import { h, mount, toast, setTheme, isPaper, nameControls, aiuLogo } from './ui.js';
import { api } from './api.js';
import { overview } from './views/overview.js';
import { askView } from './views/ask.js';
import { feed } from './views/feed.js';
import { opportunities, awards } from './views/market.js';
import { pipeline } from './views/pipeline.js';
import { agencies, companies } from './views/entities.js';
import { watchlists } from './views/watchlists.js';
import { briefings, editorial } from './views/briefings.js';
import { sources } from './views/sources.js';
import { settings } from './views/settings.js';

const ROUTES = [
  ['', 'Overview', overview], ['ask', 'Ask Intelligence', askView], ['feed', 'Intelligence Feed', feed], ['pipeline', 'Pipeline', pipeline], ['opportunities', 'Opportunities', opportunities], ['awards', 'Awards', awards],
  ['agencies', 'Agencies', agencies], ['companies', 'Companies', companies], ['watchlists', 'Watchlists', watchlists], ['briefings', 'Briefings', briefings],
  ['review', 'Editorial Review', editorial], ['sources', 'Sources', sources], ['settings', 'Settings', settings],
];
const root = document.getElementById('app');
let me = null;

function loginView() {
  const err = h('div', { class: 'banner bad', role: 'alert', style: { display: 'none' } });
  const u = h('input', { id: 'lg-u', type: 'text', autocomplete: 'username', value: 'admin' }); const p = h('input', { id: 'lg-p', type: 'password', autocomplete: 'current-password' });
  const go = async (e) => { e.preventDefault(); try { await api.post('/api/login', { username: u.value, password: p.value }); me = (await api.get('/api/me')).user; render(); } catch (x) { err.style.display = ''; err.textContent = x.message; } };
  mount(root, h('main', { id: 'main', tabindex: '-1' }, h('form', { class: 'login card', 'aria-label': 'Sign in', onsubmit: go }, h('div', { class: 'brand uni-brand' }, aiuLogo(), h('div', null, 'Federal Intelligence Hub', h('small', null, 'Private GovCon intelligence'))), err, h('label', { for: 'lg-u' }, 'Username'), u, h('div', { style: { height: '10px' } }), h('label', { for: 'lg-p' }, 'Password'), p, h('div', { style: { height: '14px' } }), h('button', { class: 'btn pri', style: { width: '100%' } }, 'Sign in'))));
  p.focus();
}

function themeBtn() {
  const b = h('button', { type: 'button', class: 'btn sm themebtn', 'aria-pressed': String(isPaper()), title: 'Switch between the Oracle (dark) and Paper (light, for reading and printing) themes', onclick: () => { setTheme(isPaper() ? 'oracle' : 'paper'); b.setAttribute('aria-pressed', String(isPaper())); b.textContent = isPaper() ? 'Paper' : 'Oracle'; } }, isPaper() ? 'Paper' : 'Oracle');
  return b;
}
let first = true;
async function render() {
  if (!me) { try { me = (await api.get('/api/me')).user; } catch { return loginView(); } }
  const path = location.hash.replace(/^#\/?/, '').split('?')[0].split('/')[0];
  const route = ROUTES.find((r) => r[0] === path) ?? ROUTES[0];
  const content = h('main', { id: 'main', tabindex: '-1' }, h('div', { class: 'empty' }, 'Loading…'));
  const nav = h('nav', { class: 'side', 'aria-label': 'Primary' }, h('div', { class: 'brand uni-brand' }, aiuLogo(), h('div', null, 'Federal Intelligence', h('small', null, 'Hub'))),
    ROUTES.map(([p, label], i) => [i === 1 || i === 8 || i === 11 ? h('div', { class: 'grp' }, i === 1 ? 'Research' : i === 8 ? 'Publish' : 'System') : null, h('a', { href: '#/' + p, class: p === route[0] ? 'on' : '', 'aria-current': p === route[0] ? 'page' : undefined }, label)]),
    h('div', { class: 'me' }, me.username, ' · ', h('a', { href: '#', onclick: async (e) => { e.preventDefault(); await api.post('/api/logout'); me = null; render(); } }, 'Sign out'), themeBtn()));
  mount(root, h('div', { class: 'shell' }, nav, content));
  document.title = route[1] + ' · Federal Intelligence Hub';
  if (!first) content.focus({ preventScroll: true }); first = false;
  try { await route[2](content, location.hash.includes('?') ? new URLSearchParams(location.hash.split('?')[1]) : new URLSearchParams()); }
  catch (e) { mount(content, h('div', { class: 'banner bad' }, 'Could not load this view: ' + e.message)); }
}
document.addEventListener('click', (e) => { const a = e.target.closest && e.target.closest('a.skip'); if (a) { e.preventDefault(); document.getElementById('main')?.focus(); } });
let nameTimer; new MutationObserver(() => { clearTimeout(nameTimer); nameTimer = setTimeout(() => nameControls(document), 60); }).observe(document.body, { childList: true, subtree: true });   // views re-render asynchronously; keep every control named
window.addEventListener('hashchange', render);
window.addEventListener('fih-auth', () => { me = null; loginView(); });
render();
export { toast };
