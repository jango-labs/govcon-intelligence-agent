// HTTP helper: timeout, bounded retries with backoff, per-host spacing, and a Postgres-backed response cache.
import { createHash } from 'node:crypto';
import { q } from '../db/pool.ts';
import { logger } from './log.ts';

const lastCall = new Map<string, number>();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface FetchOpts {
  method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: unknown; timeoutMs?: number;
  retries?: number; minIntervalMs?: number; cacheTtlSec?: number; cacheKey?: string; noCache?: boolean;
}
export class HttpError extends Error {
  status: number; retryable: boolean;
  constructor(status: number, msg: string, retryable: boolean) { super(msg); this.status = status; this.retryable = retryable; }
}

export async function fetchJson<T = any>(url: string, o: FetchOpts = {}): Promise<{ data: T; cached: boolean; fetchedAt: Date }> {
  const method = o.method ?? 'GET';
  const cacheKey = o.cacheTtlSec ? createHash('sha256').update(`${method} ${url} ${o.body ? JSON.stringify(o.body) : ''}`).digest('hex') : null;
  if (cacheKey && !o.noCache) {
    const hit = await q(`select value, fetched_at from api_cache where key=$1 and expires_at > now()`, [cacheKey]).catch(() => null);
    if (hit?.rowCount) return { data: hit.rows[0].value as T, cached: true, fetchedAt: hit.rows[0].fetched_at };
  }
  const host = new URL(url).host;
  const retries = o.retries ?? 3;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const wait = (lastCall.get(host) ?? 0) + (o.minIntervalMs ?? 250) - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall.set(host, Date.now());
    try {
      const res = await fetch(url, {
        method, signal: AbortSignal.timeout(o.timeoutMs ?? 30000),
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'FederalIntelligenceHub/0.1 (personal research)', ...o.headers },
        body: o.body === undefined ? undefined : JSON.stringify(o.body),
      });
      if (!res.ok) {
        const txt = (await res.text().catch(() => '')).slice(0, 300);
        const retryable = res.status === 429 || res.status >= 500;
        if (retryable && attempt < retries) {
          const ra = Number(res.headers.get('retry-after'));
          await sleep(ra ? ra * 1000 : 500 * 2 ** attempt);
          continue;
        }
        throw new HttpError(res.status, `HTTP ${res.status} from ${host}: ${txt}`, retryable);
      }
      const data = (await res.json()) as T;
      const fetchedAt = new Date();
      if (cacheKey) await q(`insert into api_cache(key, value, fetched_at, expires_at) values ($1,$2,now(), now() + ($3 || ' seconds')::interval) on conflict (key) do update set value=excluded.value, fetched_at=now(), expires_at=excluded.expires_at`, [cacheKey, JSON.stringify(data), String(o.cacheTtlSec)]).catch(() => {});
      return { data, cached: false, fetchedAt };
    } catch (e) {
      lastErr = e;
      if (e instanceof HttpError && !e.retryable) throw e;
      if (attempt < retries) { logger.warn('http retry', { host, attempt, err: (e as Error).message }); await sleep(500 * 2 ** attempt); }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('request failed');
}

/** Thrown by connectors that need a one-time human step (credentials, interactive login). Not a failure: the job completes and the source shows "needs setup". */
export class SetupRequired extends Error { constructor(msg: string) { super(msg); this.name = 'SetupRequired'; } }
