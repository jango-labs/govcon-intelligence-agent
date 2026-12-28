// Tiny DOM helpers. Text is always set via textContent/createTextNode (no innerHTML), so source content cannot inject markup.
export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v; else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v; else if (v === true) el.setAttribute(k, ''); else el.setAttribute(k, v);
  }
  // Rows and cards made clickable with onclick are also keyboard-operable: focusable, Enter/Space activates.
  if (attrs && typeof attrs.onclick === 'function' && !['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'SUMMARY', 'LABEL'].includes(el.tagName.toUpperCase()) && !/\bscrim\b/.test(attrs.class ?? '')) {
    el.tabIndex = 0;
    el.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === el) { e.preventDefault(); el.click(); } });
  }
  add(el, kids); return el;
}
function add(el, kids) { for (const k of kids.flat(Infinity)) { if (k === null || k === undefined || k === false) continue; el.append(k instanceof Node ? k : document.createTextNode(String(k))); } }
export const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };
export const mount = (el, ...kids) => { clear(el); add(el, kids); return el; };
export const safeUrl = (u) => (/^https?:\/\//i.test(u || '') ? u : null);
export const link = (text, url) => { const s = safeUrl(url); return s ? h('a', { href: s, target: '_blank', rel: 'noopener noreferrer' }, text) : document.createTextNode(text); };
export const chip = (t, cls = '') => h('span', { class: 'chip ' + cls }, t);
export function toast(msg, ms = 3200) { const t = h('div', { class: 'toast', role: 'status', 'aria-live': 'polite' }, msg); document.body.append(t); setTimeout(() => t.remove(), ms); }
export const fmtDate = (d) => (d ? String(d).slice(0, 10) : '—');
export const fmtDT = (d) => (d ? new Date(d).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—');
export const ago = (d) => { if (!d) return 'never'; const s = (Date.now() - new Date(d).getTime()) / 1000; if (s < 90) return 'just now'; if (s < 5400) return Math.round(s / 60) + ' min ago'; if (s < 129600) return Math.round(s / 3600) + ' h ago'; return Math.round(s / 86400) + ' d ago'; };
export const usd = (n) => (n === null || n === undefined || n === '' ? '—' : Number(n) >= 1e9 ? '$' + (n / 1e9).toFixed(2) + 'B' : Number(n) >= 1e6 ? '$' + (n / 1e6).toFixed(1) + 'M' : '$' + Number(n).toLocaleString());
export const usdFull = (n) => (n === null || n === undefined ? '—' : '$' + Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export const VER = { government_confirmed: ['Government-confirmed', 'ok'], publisher_reported: ['Publisher-reported', 'warn'], analytical: ['Analytical', 'acc'], unverified: ['Unverified', ''] };
export const verChip = (v) => { const [t, c] = VER[v] ?? [v, '']; return chip(t, c); };
export const scoreBadge = (s) => h('span', { class: 'score ' + (s >= 55 ? '' : s >= 35 ? 'mid' : 'lo'), title: 'Relevance score (0–100)' }, s === null || s === undefined ? '–' : Number(s).toFixed(0));
export const SRC = { g2x_health: 'G2X Health', g2x_fedciv: 'G2X FedCiv', g2x_defense: 'G2X Defense', orange_slices: 'Orange Slices', usaspending: 'USAspending', sam_gov: 'SAM.gov', g2x_cli: 'G2X research', gao_reports: 'GAO', manual: 'Manual' };
export const TYPE_LABEL = { award: 'Award', modification: 'Modification', opportunity: 'Opportunity', forecast: 'Forecast', market_research: 'Market research', recompete: 'Recompete', protest: 'Protest', policy: 'Policy', leadership_agency: 'Agency leadership', leadership_contractor: 'Contractor leadership', industry: 'Industry', event: 'Event', teaming: 'Teaming', job: 'Job', promo: 'Promo', other: 'Other' };
export function table(headers, rows, opts = {}) {
  return h('div', { class: 'scroll' }, h('table', null, h('thead', null, h('tr', null, headers.map((x) => h('th', { scope: 'col', class: opts.num?.includes(x) ? 'num' : '' }, x)))), h('tbody', null, rows.length ? rows : h('tr', null, h('td', { colspan: headers.length, class: 'empty' }, opts.empty ?? 'Nothing to show.')))));
}
/** Side drawer: a modal dialog. Focus moves in, Tab is contained, Esc or Close dismisses it, and focus returns to what opened it. */
export function drawer(content, onClose) {
  const opener = document.activeElement;
  const scrim = h('div', { class: 'scrim', 'aria-hidden': 'true', onclick: close });
  const closeBtn = h('button', { class: 'btn sm', onclick: close, 'aria-label': 'Close details' }, 'Close');
  const d = h('aside', { class: 'drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Details', tabindex: '-1' }, h('div', { class: 'row spread', style: { marginBottom: '10px' } }, h('span'), closeBtn), content);
  function close() { document.removeEventListener('keydown', key, true); scrim.remove(); d.remove(); if (opener && opener.isConnected) opener.focus(); onClose?.(); }
  function key(e) {
    if (document.querySelector('dialog[open]')) return;   // a confirmation on top of the drawer handles its own Esc/Tab
    if (e.key === 'Escape') { e.stopPropagation(); close(); return; }
    if (e.key !== 'Tab') return;
    const f = [...d.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select,textarea,summary,[tabindex]:not([tabindex="-1"])')].filter((x) => x.offsetParent !== null);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && (document.activeElement === first || document.activeElement === d)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
  document.addEventListener('keydown', key, true);
  document.body.append(scrim, d); closeBtn.focus(); return { close, el: d };
}
/** Native confirmation dialog (replaces window.confirm). Resolves true on the action button, false on Cancel / Esc. Cancel is focused first. */
export function confirmDlg(body, action = 'Confirm', title = 'Are you sure?') {
  return new Promise((resolve) => {
    const opener = document.activeElement; let result = false;
    const dlg = h('dialog', { class: 'dlg', 'aria-labelledby': 'dlg-h' }, h('div', { class: 'dlg-in' }, h('h2', { id: 'dlg-h' }, title), h('div', null, body),
      h('div', { class: 'dlg-foot' }, h('button', { class: 'btn', autofocus: true, onclick: () => dlg.close() }, 'Cancel'), h('button', { class: 'btn bad', onclick: () => { result = true; dlg.close(); } }, action))));
    dlg.addEventListener('close', () => { dlg.remove(); if (opener && opener.isConnected) opener.focus(); resolve(result); });
    document.body.append(dlg); dlg.showModal();
  });
}
export const THEME_KEY = 'fih-theme';
export function setTheme(t) { try { localStorage.setItem(THEME_KEY, t); } catch { /* ignore */ } if (t === 'paper') document.documentElement.setAttribute('data-theme', 'paper'); else document.documentElement.removeAttribute('data-theme'); }
export const isPaper = () => document.documentElement.getAttribute('data-theme') === 'paper';
export const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
export const busy = async (btn, fn) => { btn.disabled = true; const old = btn.textContent; btn.textContent = '…'; try { return await fn(); } finally { btn.disabled = false; btn.textContent = old; } };

/** Gives every form control an accessible name when a view left it without one (placeholder, preceding label text, or its type). Applied after each render. */
export function nameControls(root = document) {
  for (const el of root.querySelectorAll('input:not([type=hidden]),select,textarea')) {
    if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || (el.labels && el.labels.length) || el.title) continue;
    let name = el.getAttribute('placeholder') || '';
    if (!name) { let prev = el.previousElementSibling; while (prev && !name) { if (prev.tagName === 'LABEL' || (prev.textContent && prev.textContent.trim().length < 60 && !prev.querySelector('input,select,textarea'))) name = prev.textContent.trim(); prev = null; } }
    if (!name) { const p = el.parentElement; const lab = p && [...p.children].find((c) => c.tagName === 'LABEL' && c.textContent.trim()); if (lab) name = lab.textContent.trim(); }
    if (!name) name = el.tagName === 'SELECT' ? 'Choose an option' : el.type === 'checkbox' ? 'Option' : 'Field';
    el.setAttribute('aria-label', name.replace(/\s+/g, ' ').slice(0, 80));
  }
}

/** The animated AI Universe mark (see universe.css). Built with createElementNS, no innerHTML. */
export function aiuLogo(size = 26) {
  const NS = 'http://www.w3.org/2000/svg';
  const mk = (tag, attrs) => { const e = document.createElementNS(NS, tag); for (const k in attrs) e.setAttribute(k, attrs[k]); return e; };
  const svg = mk('svg', { class: 'uni-logo', viewBox: '0 0 64 64', width: size, height: size, 'aria-hidden': 'true', focusable: 'false' });
  const g = mk('g', { fill: 'none', 'stroke-width': '3' });
  g.append(mk('ellipse', { class: 'orbit orbit-a', cx: 32, cy: 32, rx: 25, ry: 10, stroke: 'currentColor', transform: 'rotate(-24 32 32)' }), mk('ellipse', { class: 'orbit orbit-b', cx: 32, cy: 32, rx: 25, ry: 10, stroke: '#a78bfa', transform: 'rotate(36 32 32)' }));
  svg.append(g, mk('circle', { class: 'core', cx: 32, cy: 32, r: 5, fill: '#8b5cf6' }));
  return svg;
}
