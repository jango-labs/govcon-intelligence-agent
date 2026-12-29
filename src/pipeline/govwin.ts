// GovWin IQ Web Service API V3 client (https://services.govwin.com/neo-ws), implemented from the March 2025 Quick Reference Guide.
//  - OAuth2 password + refresh_token grants; tokens live in Keychain (never DB/logs). HTTPS only.
//  - Auth-failure guard: the guide warns of a 30-minute lock after 5 failures, so we stop after 2 until the credentials change.
//  - Organisation quota (4,000 calls / rolling hour, shared) is tracked in a local ledger with a conservative configurable ceiling.
//  - Paging: max 100 per page; every page up to meta.paging.totalCount is fetched, and incomplete retrieval is reported, never hidden.
import { scryptSync } from 'node:crypto';
import { q } from '../db/pool.ts';
import { getSecret, setSecret, deleteSecret } from '../secrets/keychain.ts';
import { SetupRequired } from '../util/http.ts';
import { logger } from '../util/log.ts';
import { getS, setS } from './settings.ts';

export const gwBase = () => (process.env.FIH_GOVWIN_BASE ?? 'https://services.govwin.com/neo-ws').replace(/\/$/, '');
export class GovWinError extends Error {
  status: number; logref?: string;
  constructor(status: number, msg: string, logref?: string) { super(msg); this.name = 'GovWinError'; this.status = status; this.logref = logref; }
}
export class BudgetExceeded extends Error { constructor(msg: string) { super(msg); this.name = 'BudgetExceeded'; } }
export class RateLimited extends Error { constructor(msg: string) { super(msg); this.name = 'RateLimited'; } }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let lastCallAt = 0;
let rateLimitedUntil = 0;
let consecutiveFailures = 0, circuitOpenUntil = 0;
const minGap = () => Number(process.env.FIH_GOVWIN_MIN_MS ?? 250);
const backoff = (n: number) => Number(process.env.FIH_GOVWIN_BACKOFF_MS ?? 1500) * 2 ** n;
export const __resetRateLimit = () => { rateLimitedUntil = 0; consecutiveFailures = 0; circuitOpenUntil = 0; };

interface Token { access: string; refresh?: string; accessExp: number; refreshExp: number }
interface Creds { clientId: string; clientSecret: string; username: string; password: string }

export async function govwinCreds(): Promise<Creds | null> {
  const [clientId, clientSecret, username, password] = await Promise.all((['govwin_client_id', 'govwin_client_secret', 'govwin_username', 'govwin_password'] as const).map((n) => getSecret(n)));
  return clientId && clientSecret && username && password ? { clientId, clientSecret, username, password } : null;
}
export async function govwinConfigured() { return !!(await govwinCreds()); }
// Stored in the database to notice changed credentials, so it uses a slow hash: it must not help anyone guess the password.
const fingerprint = (c: Creds) => scryptSync([c.clientSecret, c.username, c.password].join('\u0000'), `fih-govwin:${c.clientId}`, 8).toString('hex');

async function authLock(c: Creds): Promise<{ failures: number; fp: string } | null> {
  const r = await q(`select value from setting where key='pipeline.govwin.auth_lock'`);
  const v = r.rows[0]?.value as { fp: string; failures: number } | undefined;
  return v && v.fp === fingerprint(c) ? v : null;
}
async function noteAuth(c: Creds, ok: boolean) {
  const prev = await authLock(c);
  const v = ok ? { fp: fingerprint(c), failures: 0 } : { fp: fingerprint(c), failures: (prev?.failures ?? 0) + 1, at: new Date().toISOString() };
  await q(`insert into setting(key,value) values ('pipeline.govwin.auth_lock',$1) on conflict (key) do update set value=excluded.value, updated_at=now()`, [JSON.stringify(v)]);
}

async function tokenRequest(form: Record<string, string>): Promise<Record<string, any>> {
  const res = await fetch(`${gwBase()}/oauth/token`, {
    method: 'POST', signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ ...form, scope: 'read' }).toString(),
  });
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new GovWinError(res.status, `GovWin token request failed (HTTP ${res.status}${body.error ? ', ' + body.error : ''}${body.error_description ? ': ' + String(body.error_description).replace(/[A-Za-z0-9_-]{20,}/g, '[redacted]') : ''})`);
  return body;
}

async function saveToken(t: Token) { await setSecret('govwin_token', JSON.stringify(t)); }
async function loadToken(): Promise<Token | null> {
  const raw = await getSecret('govwin_token'); if (!raw) return null;
  try { return JSON.parse(raw) as Token; } catch { return null; }
}

/** Returns a valid access token, refreshing or re-authenticating only when necessary. */
export async function ensureToken(force = false): Promise<string> {
  const c = await govwinCreds();
  if (!c) throw new SetupRequired('GovWin credentials are not configured (Settings → Data sources → GovWin IQ)');
  const now = Date.now();
  const t = force ? null : await loadToken();
  if (t && t.accessExp - 300_000 > now) return t.access;
  const lock = await authLock(c);
  const stored = await loadToken();
  if (stored?.refresh && stored.refreshExp - 300_000 > now) {
    try {
      const b = await tokenRequest({ grant_type: 'refresh_token', refresh_token: stored.refresh, client_id: c.clientId, client_secret: c.clientSecret });
      const nt: Token = { access: b.access_token, refresh: b.refresh_token ?? stored.refresh, accessExp: now + Math.min(Number(b.expires_in ?? 43200), 43200) * 1000, refreshExp: now + 29 * 864e5 };
      await saveToken(nt); return nt.access;
    } catch (e) { logger.warn('govwin refresh failed; falling back to password grant', { status: (e as GovWinError).status }); }
  }
  if ((lock?.failures ?? 0) >= 2) throw new SetupRequired('GovWin authentication failed twice with the current credentials. Update them in Settings to try again (this avoids the documented 30-minute account lock).');
  try {
    const b = await tokenRequest({ grant_type: 'password', client_id: c.clientId, client_secret: c.clientSecret, username: c.username, password: c.password });
    const nt: Token = { access: b.access_token, refresh: b.refresh_token, accessExp: now + Math.min(Number(b.expires_in ?? 43200), 43200) * 1000, refreshExp: now + 29 * 864e5 };
    await saveToken(nt); await noteAuth(c, true); return nt.access;
  } catch (e) {
    await noteAuth(c, false); await deleteSecret('govwin_token');
    throw e;
  }
}

async function callsInLastHour(): Promise<number> { return Number((await q(`select count(*) n from govwin_call where at > now() - interval '60 minutes'`)).rows[0].n); }
export async function budgetStatus() { const budget = await getS('pipeline.govwin.budget_per_hour'); const used = await callsInLastHour(); return { budget, used, orgLimit: 4000, remaining: Math.max(0, budget - used) }; }

export interface GwParams { [k: string]: string | number | boolean | undefined }
let session = { calls: 0 };
export const sessionCalls = () => session.calls;
export const resetSessionCalls = () => { session = { calls: 0 }; };

/** One GET with budget accounting, throttling, one 401 re-auth, bounded retry on 5xx/network, and typed errors for 422/403. */
export async function gwGet<T = any>(path: string, params: GwParams = {}): Promise<T> {
  if (Date.now() < rateLimitedUntil) throw new RateLimited('GovWin rate limit was hit recently; backing off');
  if (Date.now() < circuitOpenUntil) throw new GovWinError(-1, 'GovWin appears unavailable (several consecutive failures); pausing requests briefly');
  const st = await budgetStatus();
  if (st.remaining <= 0) throw new BudgetExceeded(`Local GovWin call budget reached (${st.used}/${st.budget} in the last hour)`);
  const u = new URL(gwBase() + path);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
  let reauthed = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    const wait = lastCallAt + minGap() - Date.now(); if (wait > 0) await sleep(wait);
    lastCallAt = Date.now();
    const token = await ensureToken();
    let res: Response;
    try {
      res = await fetch(u, { signal: AbortSignal.timeout(45000), headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    } catch (e) {
      if (attempt === 3) { if (++consecutiveFailures >= 3) circuitOpenUntil = Date.now() + 120_000; throw new GovWinError(-1, 'GovWin network failure: ' + (e as Error).message); }
      await sleep(backoff(attempt)); continue;
    }
    await q(`insert into govwin_call(path,status) values ($1,$2)`, [path, res.status]); session.calls++;
    if (res.ok) { consecutiveFailures = 0; return (await res.json()) as T; }
    const body: any = await res.json().catch(() => ({}));
    if (res.status === 401 && !reauthed) { reauthed = true; await ensureToken(true); continue; }
    if (res.status === 403 && /too many/i.test(JSON.stringify(body))) { rateLimitedUntil = Date.now() + 10 * 60_000; throw new RateLimited('GovWin reported too many requests (organisation-wide limit)'); }
    if (res.status >= 500) { if (attempt < 3) { await sleep(backoff(attempt)); continue; } if (++consecutiveFailures >= 3) circuitOpenUntil = Date.now() + 120_000; }
    const e0 = body?.errors?.[0];
    throw new GovWinError(res.status, e0?.message ? String(e0.message).slice(0, 300) : `GovWin HTTP ${res.status}${body?.error ? ' ' + body.error : ''}`, e0?.logref);
  }
  throw new GovWinError(-1, 'GovWin request failed after retries');
}

export interface Paged<T> { items: T[]; totalCount: number; fetched: number; complete: boolean; pages: number; error?: string }
/** Fetch every page (max=100) of a list endpoint; `key` is the array property in the response. */
export async function gwPaged<T = any>(path: string, params: GwParams, key: string, o: { maxPages?: number; onPage?: (items: T[]) => void } = {}): Promise<Paged<T>> {
  const items: T[] = []; let total = 0; let pages = 0; let offset = 0;
  const maxPages = o.maxPages ?? (await getS('pipeline.govwin.max_pages_per_search'));
  try {
    for (;;) {
      const r: any = await gwGet(path, { ...params, max: 100, offset });
      const page: T[] = Array.isArray(r?.[key]) ? r[key] : [];
      total = Number(r?.meta?.paging?.totalCount ?? total ?? page.length);
      items.push(...page); pages++; o.onPage?.(page);
      offset += 100;
      if (!page.length || offset >= total) break;
      if (pages >= maxPages) return { items, totalCount: total, fetched: items.length, complete: false, pages, error: `stopped at page cap (${maxPages})` };
    }
  } catch (e) {
    return { items, totalCount: total, fetched: items.length, complete: false, pages, error: (e as Error).message };
  }
  return { items, totalCount: total, fetched: items.length, complete: items.length >= total, pages };
}

// ───────── typed helpers ─────────
export const govEntities = (params: GwParams) => gwPaged<any>('/govEntities', params, 'govEntities');
export const govEntityChildren = (id: number | string) => gwPaged<any>(`/govEntities/${id}/children`, {}, 'govEntities');
export const searchOpportunities = (params: GwParams, o?: Parameters<typeof gwPaged>[3]) => gwPaged<any>('/opportunities', params, 'opportunities', o);
export const getOpportunities = async (ids: string[]) => {
  const out: any[] = [];
  for (let i = 0; i < ids.length; i += 10) { const r: any = await gwGet('/opportunities/' + ids.slice(i, i + 10).map(encodeURIComponent).join(',')); out.push(...(r?.opportunities ?? [])); }
  return out;
};
/** Extended resources. The live API names the array after the resource in lower case ("contracts", "milestones", …), unlike the PDF's capitalised examples,
 *  so the first array-valued property other than links/meta is used. */
export const oppExtended = async (id: string, attr: 'contracts' | 'milestones' | 'contractVehicles' | 'companies' | 'placesOfPerformance' | 'fboNotices' | 'relatedArticles' | 'relatedDocuments' | 'verticals' | 'contacts' | 'modifications'): Promise<Paged<any>> => {
  const items: any[] = []; let total = 0, offset = 0, pages = 0;
  try {
    for (;;) {
      const r: any = await gwGet(`/opportunities/${encodeURIComponent(id)}/${attr}`, { max: 100, offset });
      const page: any[] = Object.entries(r ?? {}).filter(([k, v]) => k !== 'links' && k !== 'meta' && Array.isArray(v)).flatMap(([, v]) => v as any[]);
      total = Number(r?.meta?.paging?.totalCount ?? page.length); items.push(...page); pages++; offset += 100;
      if (!page.length || offset >= total || pages >= 3) break;
    }
  } catch (e) { return { items, totalCount: total, fetched: items.length, complete: false, pages, error: (e as Error).message }; }
  return { items, totalCount: total, fetched: items.length, complete: items.length >= total, pages };
};
export const getCompany = (id: string) => gwGet<any>(`/companies/${encodeURIComponent(id)}`);

/** Connection test: authenticates (or reuses a token) and makes one cheap documented call. */
export async function testGovWin(): Promise<{ ok: boolean; detail: string }> {
  try {
    const r: any = await gwGet('/govEntities', { max: 1, type: 'federal', root: 1 });
    await setS('pipeline.govwin.tested_ok_at', new Date().toISOString());
    return { ok: true, detail: `GovWin responded (${r?.meta?.paging?.totalCount ?? '?'} root federal entities)` };
  } catch (e) {
    if (e instanceof SetupRequired) return { ok: false, detail: e.message };
    return { ok: false, detail: (e as Error).message };
  }
}
