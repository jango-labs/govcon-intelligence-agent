// Thin fetch wrapper. All state-changing calls send x-fih (CSRF defence) and JSON.
export class ApiError extends Error { constructor(status, msg, body) { super(msg); this.status = status; this.body = body; } }
async function call(method, url, body) {
  const res = await fetch(url, { method, headers: { 'content-type': 'application/json', 'x-fih': '1' }, body: body === undefined ? undefined : JSON.stringify(body), credentials: 'same-origin' });
  let data = null; try { data = await res.json(); } catch { /* none */ }
  if (res.status === 401) { window.dispatchEvent(new Event('fih-auth')); throw new ApiError(401, 'authentication required'); }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? res.statusText, data);
  return data;
}
export const api = {
  get: (u) => call('GET', u), post: (u, b) => call('POST', u, b ?? {}), put: (u, b) => call('PUT', u, b), patch: (u, b) => call('PATCH', u, b), del: (u) => call('DELETE', u),
  upload: async (files, qs = '') => {
    const fd = new FormData(); for (const f of files) fd.append('file', f, f.name);
    const res = await fetch('/api/import' + qs, { method: 'POST', headers: { 'x-fih': '1' }, body: fd, credentials: 'same-origin' });
    const d = await res.json(); if (!res.ok) throw new ApiError(res.status, d.error ?? 'upload failed'); return d;
  },
};
export const qs = (o) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== null && v !== '') p.set(k, v); const s = p.toString(); return s ? '?' + s : ''; };
