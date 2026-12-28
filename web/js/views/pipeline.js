import { h, mount, chip, fmtDate, fmtDT, usd, toast, link, drawer } from '../ui.js';
import { api } from '../api.js';
import { buildPipeline } from './pipeline-core.js';

const KINDS = { green: 'ok', blue: 'acc', amber: 'warn', red: 'bad', gray: '' };
const kit = {
  primary: 'btn pri', h, chip: (t, k = '') => chip(t, KINDS[k] ?? k), section: (title, ...kids) => h('section', { class: 'card' }, h('h2', null, title), ...kids),
  call: (method, path, body) => (method === 'GET' ? api.get('/api' + path) : method === 'POST' ? api.post('/api' + path, body) : method === 'PUT' ? api.put('/api' + path, body) : api.del('/api' + path)),
  href: (path) => '/api' + path, toast: (m) => toast(m), modal: (title, body) => drawer(h('div', null, h('h2', null, title), body)),
  usd, date: fmtDate, dt: fmtDT, ext: (url, text) => link(text, url),
};
const P = buildPipeline(kit);
export async function pipeline(el, params) {
  const tab = params.get('tab') ?? 'radar';
  mount(el, h('div', { class: 'top' }, h('div', null, h('h1', null, 'Pipeline Discovery'), h('div', { class: 'sub' }, 'DoD/DoW, DHS, DOJ, HHS (NIH, CMS, CDC…) and VA opportunities in the next 24 months — GovWin IQ, SAM.gov, agency forecasts and expiring awards, with evidence and provenance'))));
  const body = h('div'); el.append(body);
  await P.render(body, { tab }, (id) => { location.hash = '#/pipeline?tab=' + id; });
}
