// G2X GovCon CLI connector (official `govcon` npm CLI, pinned in package.json).
// The CLI stores its OAuth session in ~/.govcon/credentials.json (0600) and renews it itself, so unattended
// scheduled runs work after a one-time interactive `govcon login`. All calls use --json and map documented exit codes.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { logger } from '../util/log.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const GOVCON_BIN = process.env.FIH_GOVCON_BIN ?? join(ROOT, 'node_modules', 'govcon', 'dist', 'index.js');

export const EXIT: Record<number, { code: string; retryable: boolean }> = {
  1: { code: 'failed', retryable: true }, 2: { code: 'invalid_input', retryable: false }, 3: { code: 'unauthenticated', retryable: false },
  4: { code: 'not_in_plan', retryable: false }, 5: { code: 'not_found', retryable: false }, 6: { code: 'rate_limited', retryable: true }, 7: { code: 'unavailable', retryable: true },
};
export class G2XError extends Error {
  code: string; retryable: boolean; exit: number;
  constructor(code: string, message: string, retryable: boolean, exit: number) { super(message); this.code = code; this.retryable = retryable; this.exit = exit; }
}
export const DATASETS = ['opportunities', 'contracts', 'idvs', 'vehicles', 'protests', 'forecasts', 'grants', 'subawards', 'otas', 'entities', 'notices', 'agencies', 'naics', 'psc'] as const;
export type Dataset = (typeof DATASETS)[number];

export interface G2XEnvelope<T = any> { ok: boolean; data?: T; error?: { code: string; message: string; retryable?: boolean }; schema_version?: string }

// G2X throttles bursts ("temporarily unavailable"); at most 2 calls run at once, spaced 120 ms apart.
let active = 0; const waiting: (() => void)[] = []; let lastStart = 0;
async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= 2) await new Promise<void>((r) => waiting.push(r));
  active++;
  try { const wait = lastStart + 120 - Date.now(); if (wait > 0) await new Promise((r) => setTimeout(r, wait)); lastStart = Date.now(); return await fn(); }
  finally { active--; waiting.shift()?.(); }
}
export function govcon<T = any>(args: string[], opts: { timeoutMs?: number; stdin?: string } = {}): Promise<G2XEnvelope<T>> { return slot(() => govconRaw<T>(args, opts)); }
async function govconRaw<T = any>(args: string[], opts: { timeoutMs?: number; stdin?: string } = {}): Promise<G2XEnvelope<T>> {
  return new Promise((resolve, reject) => {
    // a .js/.mjs CLI is run through node, which also works on Windows where shebang scripts cannot be spawned
    const script = /\.(m?js|cjs)$/.test(GOVCON_BIN);
    const p = spawn(script ? process.execPath : GOVCON_BIN, [...(script ? [GOVCON_BIN] : []), ...args, '--json'], { env: { ...process.env, NO_COLOR: '1', BROWSER: 'none' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill('SIGKILL'); reject(new G2XError('timeout', 'govcon timed out', true, -1)); }, opts.timeoutMs ?? 60000);
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('error', (e) => { clearTimeout(timer); reject(new G2XError('spawn_failed', e.message, false, -1)); });
    p.on('close', (code) => {
      clearTimeout(timer);
      let env: G2XEnvelope<T> | null = null;
      try { env = JSON.parse(out) as G2XEnvelope<T>; } catch { /* non-JSON */ }
      if (code === 0 && env) return resolve(env);
      const meta = EXIT[code ?? 1] ?? EXIT[1];
      const msg = env?.error?.message ?? (err.trim().slice(0, 300) || `govcon exited ${code}`);
      reject(new G2XError(env?.error?.code ?? meta.code, msg, env?.error?.retryable ?? meta.retryable, code ?? 1));
    });
    if (opts.stdin) p.stdin.write(opts.stdin);
    p.stdin.end();
  });
}

export interface G2XStatus { signedIn: boolean; detail: string; raw?: unknown; checkedAt: string }
export async function g2xStatus(): Promise<G2XStatus> {
  const checkedAt = new Date().toISOString();
  try {
    const r = await govcon(['whoami'], { timeoutMs: 20000 });
    return { signedIn: !!r.ok, detail: 'signed in', raw: r.data, checkedAt };
  } catch (e) {
    const ge = e as G2XError;
    return { signedIn: false, detail: ge.code === 'unauthenticated' ? 'not signed in — run `npx govcon login` once on this Mac' : `${ge.code}: ${ge.message}`, checkedAt };
  }
}

export interface G2XRow { id?: string; title?: string; record_url?: string; facts?: Record<string, unknown>; [k: string]: unknown }
export interface G2XSearchResult { rows: G2XRow[]; total?: number; nextCursor?: string; partial: boolean; kind?: string; raw: unknown }

/** `govcon search <dataset> <query>` equivalent. Filters use the CLI's `key=value` / `key:=number` syntax. */
export async function g2xSearch(dataset: Dataset, query: string, o: { filters?: string[]; limit?: number; cursor?: string } = {}): Promise<G2XSearchResult> {
  const args: string[] = ['search', dataset, query];
  for (const f of o.filters ?? []) args.push('--filter', f);
  if (o.limit) args.push('--limit', String(o.limit));
  if (o.cursor) args.push('--cursor', o.cursor);
  return shape(await govcon(args));
}

function shape(env: G2XEnvelope): G2XSearchResult {
  const d: any = env.data ?? {};
  const rows: G2XRow[] = d.rows ?? d.results ?? d.opportunities ?? d.companies ?? [];
  return { rows, total: d.total, nextCursor: d.next_cursor, partial: d.provenance?.outcome === 'partial', kind: d.kind, raw: env };
}
const flags = (o: Record<string, string | number | undefined>) => Object.entries(o).filter(([, v]) => v !== undefined && v !== '').flatMap(([k, v]) => [`--${k}`, String(v)]);

/** Awards whose period of performance ends in a window (incumbent / recompete research). */
export async function g2xExpiring(o: { endsAfter?: string; endsBefore?: string; agencyCode?: string; minObligated?: number; naics?: string; psc?: string; uei?: string; limit?: number }) {
  return shape(await govcon(['expiring', ...flags({ 'ends-after': o.endsAfter, 'ends-before': o.endsBefore, 'agency-code': o.agencyCode, 'min-obligated': o.minObligated, naics: o.naics, psc: o.psc, uei: o.uei, limit: o.limit })]));
}
export async function g2xRecompetes(o: { uei?: string; naics?: string; psc?: string; fromMonth?: number; toMonth?: number; limit?: number }) {
  return shape(await govcon(['recompetes', ...flags({ uei: o.uei, naics: o.naics, psc: o.psc, 'from-month': o.fromMonth, 'to-month': o.toMonth, limit: o.limit })]));
}
export async function g2xEvents(query: string, o: { from?: string; to?: string; limit?: number } = {}) {
  return shape(await govcon(['events', query, ...flags({ from: o.from, to: o.to, limit: o.limit })].filter(Boolean) as string[]));
}

export async function g2xTools(): Promise<unknown> { return (await govcon(['tools'])).data; }
export async function g2xCall(tool: string, input: object): Promise<unknown> { return (await govcon(['call', tool, '--input', JSON.stringify(input)])).data; }
export async function g2xUsage(): Promise<unknown> { return (await govcon(['usage'])).data; }

export function logG2xFailure(e: unknown) { const ge = e as G2XError; logger.warn('g2x call failed', { code: ge.code, msg: ge.message }); }

// ───────── G2X MCP tools called directly (same tools the hosted MCP exposes; typed JSON input, real cursors) ─────────
export interface McpPage { rows: G2XRow[]; nextCursor?: string; total?: number; partial: boolean; raw: unknown }
async function mcp(tool: string, input: Record<string, unknown>): Promise<McpPage> {
  const env = await govcon(['call', tool, '--input', JSON.stringify(input)]);
  const d: any = env.data ?? {};
  return { rows: d.rows ?? d.results ?? [], nextCursor: d.next_cursor ?? undefined, total: d.total ?? undefined, partial: d.provenance?.outcome === 'partial', raw: env };
}
/** g2x_search_records: filters is a typed object (numbers/booleans stay typed), e.g. { agency_code: '7014', fiscal_year: 2026, recipient_uei: '…', active: true }. */
export const g2xSearchRecords = (dataset: Dataset, query: string, o: { filters?: Record<string, unknown>; limit?: number; cursor?: string } = {}) =>
  mcp('g2x_search_records', { dataset, query: query || undefined, filters: o.filters, limit: o.limit ?? 50, cursor: o.cursor });
/** g2x_expiring_awards: soonest-ending first, paged by cursor. */
export const g2xExpiringAwards = (o: { agencyCode?: string; start: string; end: string; obligatedMin?: number; naics?: string[]; recipientUei?: string[]; limit?: number; cursor?: string }) =>
  mcp('g2x_expiring_awards', { dataset: 'contracts', agency_code: o.agencyCode, pop_end_date_range: { start: o.start, end: o.end }, obligated_min: o.obligatedMin, naics: o.naics, recipient_uei: o.recipientUei, limit: o.limit ?? 50, cursor: o.cursor });
export const g2xSearchCompanies = (query: string) => mcp('g2x_search_companies', { query, limit: 8 });
/** Company rows carry the name as legal_business_name (plus dba_name); directory rows from g2x_search_records use title. */
export const companyName = (r: G2XRow): string => String((r as any).legal_business_name ?? (r as any).dba_name ?? r.title ?? '');
export const companyUei = (r: G2XRow): string => String((r as any).uei ?? r.id ?? '');
