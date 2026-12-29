import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
const store = new Map<string, string>();
import { execFileSync } from 'node:child_process';
const pgPw = () => process.env.FIH_PG_PASSWORD || execFileSync('/usr/bin/security', ['find-generic-password', '-s', 'fih.postgres', '-a', 'fih', '-w']).toString().trim();
vi.mock('../../src/secrets/keychain.ts', () => ({
  getSecret: async (n: string) => (n === 'postgres' ? pgPw() : store.get(n) ?? null), setSecret: async (n: string, v: string) => { store.set(n, v); }, deleteSecret: async (n: string) => { store.delete(n); }, hasSecret: async (n: string) => store.has(n),
}));
import { resetDb, closePool } from '../helpers.ts';
import { buildApp } from '../../src/server/app.ts';
import { createUser } from '../../src/server/auth.ts';
import { ingestHtmlEmail } from '../../src/ingest/pipeline.ts';
import { q } from '../../src/db/pool.ts';

let app: Awaited<ReturnType<typeof buildApp>>; let cookie = '';
const PW = 'Correct-Horse-Battery-9';
const H = { 'x-fih': '1', 'content-type': 'application/json' };
const call = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => app.inject({ method: method as any, url, payload: payload === undefined ? undefined : JSON.stringify(payload), headers: { ...H, ...(cookie ? { cookie } : {}), ...headers } });

beforeAll(async () => {
  await resetDb(); await createUser('tester', PW);
  await ingestHtmlEmail(readFileSync('tests/fixtures/synthetic-g2x.html', 'utf8'), { from: 'G2X <admin@g2xchange.com>', subject: 'Health Daily Take', date: new Date('2026-03-03T14:44:00Z'), messageId: '<s@x>' });
  app = await buildApp();
});
afterAll(async () => { await app.close(); await closePool(); });

describe('authentication and request protection', () => {
  it('rejects unauthenticated API access and serves the SPA shell without auth', async () => {
    expect((await call('GET', '/api/overview')).statusCode).toBe(401);
    const idx = await app.inject({ method: 'GET', url: '/' }); expect(idx.statusCode).toBe(200); expect(idx.body).toContain('Federal Intelligence Hub');
    expect(idx.headers['content-security-policy']).toContain("default-src 'self'"); expect(idx.headers['x-content-type-options']).toBe('nosniff');
  });
  it('requires the CSRF header and same-origin Origin on state-changing requests', async () => {
    expect((await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'tester', password: PW } })).statusCode).toBe(403);
    expect((await call('POST', '/api/login', { username: 'tester', password: PW }, { origin: 'https://evil.example', host: 'localhost:8790' })).statusCode).toBe(403);
  });
  it('logs in with hardened cookie flags and rejects wrong passwords', async () => {
    expect((await call('POST', '/api/login', { username: 'tester', password: 'wrong-password-123' })).statusCode).toBe(401);
    const ok = await call('POST', '/api/login', { username: 'tester', password: PW }); expect(ok.statusCode).toBe(200);
    const sc = String(ok.headers['set-cookie']); expect(sc).toMatch(/HttpOnly/i); expect(sc).toMatch(/SameSite=Strict/i);
    cookie = sc.split(';')[0];
    expect((await call('GET', '/api/me')).json().user.username).toBe('tester');
  });
  it('stores the password as a salted scrypt hash, never plaintext', async () => {
    const h = (await q(`select password_hash from app_user where username='tester'`)).rows[0].password_hash; expect(h).toMatch(/^scrypt\$/); expect(h).not.toContain(PW);
  });
  it('enforces password strength', async () => { await expect(createUser('x', 'short')).rejects.toThrow(/12 characters/); });
  it('throttles repeated failed logins', async () => {
    let last = 0; for (let i = 0; i < 10; i++) last = (await call('POST', '/api/login', { username: 'victim', password: 'nope-nope-nope-1' }, { 'x-forwarded-for': '203.0.113.9' })).statusCode;
    expect(last).toBe(429);
  });
  it('caps how many requests one client can make per minute', async () => {
    const small = await buildApp({ rateLimitPerMinute: 3 });
    try { const codes: number[] = []; for (let i = 0; i < 5; i++) codes.push((await small.inject({ method: 'GET', url: '/api/health' })).statusCode); expect(codes).toEqual([200, 200, 200, 429, 429]); } finally { await small.close(); }
  });
});

describe('secrets handling', () => {
  const KEY = 'sam-super-secret-key-12345';
  it('accepts secrets write-only and never returns them', async () => {
    expect((await call('PUT', '/api/secrets/sam_gov_api_key', { value: KEY })).json()).toEqual({ ok: true, set: true });
    const s = await call('GET', '/api/settings'); expect(s.body).not.toContain(KEY); expect(s.json().secrets.sam_gov_api_key).toBe(true);
    const audit = await call('GET', '/api/audit'); expect(audit.body).not.toContain(KEY); expect(audit.body).toContain('secret_set');
    expect((await call('PUT', '/api/secrets/not_a_secret', { value: KEY })).statusCode).toBe(400);
  });
  it('rejects unknown settings and invalid weights', async () => {
    expect((await call('PUT', '/api/settings/evil.key', { value: 1 })).statusCode).toBe(400);
    expect((await call('PUT', '/api/settings/scoring.weights', { value: { mission_relevance: 999 } })).statusCode).toBe(400);
    expect((await call('PUT', '/api/settings/scoring.weights', { value: { mission_relevance: 20 } })).statusCode).toBe(200);
  });
});

describe('application API', () => {
  it('serves overview, feed filters, development detail, versioned corrections and exports', async () => {
    expect((await call('GET', '/api/overview')).json().day).toBe('2026-03-03');
    const feed = (await call('GET', '/api/feed?types=award&agency=VA')).json(); expect(feed.rows.length).toBeGreaterThan(0); expect(feed.rows.every((r: any) => r.event_type === 'award')).toBe(true);
    const id = feed.rows[0].id; const d = (await call('GET', `/api/developments/${id}`)).json(); expect(d.development.sources.length).toBeGreaterThan(0);
    const p = await call('PATCH', `/api/developments/${id}`, { summary: 'Analyst note', reason: 'test' }); expect(p.json().version).toBe(2);
    expect((await call('GET', `/api/developments/${id}`)).json().versions.length).toBe(2);
  });
  it('creates sessions through Ask Intelligence and exports them, stripping licensed lines', async () => {
    const r = (await call('POST', '/api/ask', { question: 'What are the latest VA awards?' })).json(); expect(r.sessionId).toBeGreaterThan(0);
    const md = await call('GET', `/api/sessions/${r.sessionId}/export?format=md`); expect(md.statusCode).toBe(200); expect(md.body).toContain('Q: What are the latest VA awards?'); expect(md.body).not.toMatch(/Publisher-reported:/);
  });
  it('watchlists produce alerts on sweep; briefing lifecycle works through the API', async () => {
    const w = (await call('POST', '/api/watchlists', { name: 'Core' })).json();
    await call('POST', `/api/watchlists/${w.id}/items`, { kind: 'agency', value: 'VA' });
    const { watchlistSweep } = await import('../../src/intel/watchlist.ts'); expect((await watchlistSweep()).alerts).toBeGreaterThan(0);
    expect((await call('GET', '/api/watchlists')).json().alerts.length).toBeGreaterThan(0);
    const b = (await call('POST', '/api/briefings/generate', { kind: 'daily', date: '2026-03-03' })).json();
    expect((await call('POST', `/api/briefings/${b.id}/status`, { to: 'approved' })).statusCode).toBe(400);
    expect((await call('POST', `/api/briefings/${b.id}/status`, { to: 'ready_for_review' })).statusCode).toBe(200);
    expect((await call('POST', `/api/briefings/${b.id}/status`, { to: 'approved' })).statusCode).toBe(200);
    expect((await call('POST', `/api/briefings/${b.id}/publish`, { channel: 'email' })).statusCode).toBe(409);
    const html = await call('GET', `/api/briefings/${b.id}/html`); expect(html.statusCode).toBe(200); expect(html.headers['content-security-policy']).toContain('sandbox');
    const pdf = await call('GET', `/api/briefings/${b.id}/pdf`); expect(pdf.rawPayload.subarray(0, 4).toString()).toBe('%PDF');
  });
  it('does not expose job kinds that are not scheduled handlers', async () => { expect((await call('POST', '/api/jobs/run', { kind: 'rm -rf' })).statusCode).toBe(400); });
});

describe('standalone: no machine-token access', () => {
  it('ignores any service-token header; only a web session authenticates the API', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/overview', headers: { 'x-hub-service': 'bridge-token-0123456789abcdef0123456789', 'x-hub-actor': 'owner' } });
    expect(r.statusCode).toBe(401);
  });
});

describe('body-less requests with a JSON content-type (regression: saved research could not be deleted)', () => {
  it('deletes a research session', async () => {
    const r = (await call('POST', '/api/ask', { question: 'What are the latest VA awards?' })).json();
    const del = await app.inject({ method: 'DELETE', url: `/api/sessions/${r.sessionId}`, headers: { 'x-fih': '1', 'content-type': 'application/json', cookie } });
    expect(del.statusCode).toBe(200);
    expect((await q('select count(*)::int n from research_session where id=$1', [r.sessionId])).rows[0].n).toBe(0);
    expect((await app.inject({ method: 'POST', url: '/api/ask', headers: { 'x-fih': '1', 'content-type': 'application/json', cookie }, payload: '{bad' })).statusCode).toBe(400);
  });
});

describe('award detail', () => {
  it('returns the official record, every modification and a G2X link; rejects malformed ids', async () => {
    const orig = globalThis.fetch;
    const award = { generated_unique_award_id: 'CONT_AWD_TEST0001_7014_-NONE-_-NONE-', piid: 'TEST0001', category: 'contract', type_description: 'DEFINITIVE CONTRACT', description: 'SYNTHETIC', total_obligation: 5, base_and_all_options: 9, base_exercised_options: 5, date_signed: '2026-01-01', recipient: { recipient_name: 'SYNTH CO', recipient_uei: 'UEI123456789' }, awarding_agency: { toptier_agency: { name: 'T' }, subtier_agency: { name: 'S' } }, period_of_performance: { start_date: '2026-01-02', end_date: '2027-01-01' }, latest_transaction_contract_data: { extent_competed_description: 'FULL AND OPEN COMPETITION', number_of_offers_received: '3' } };
    globalThis.fetch = (async (u: any) => new Response(JSON.stringify(String(u).includes('/transactions/') ? { results: [{ action_date: '2026-06-01', modification_number: 'P00001', federal_action_obligation: 2 }, { action_date: '2026-01-01', modification_number: '0', federal_action_obligation: 3 }] } : award), { status: 200 })) as any;
    try {
      const r = (await call('GET', '/api/awards/detail?id=CONT_AWD_TEST0001_7014_-NONE-_-NONE-')).json();
      expect(r.award.piid).toBe('TEST0001'); expect(r.award.totalObligation).toBe(5); expect(r.award.baseAndAllOptions).toBe(9); expect(r.txns).toHaveLength(2); expect(r.g2xUrl).toContain('/awards/contracts/CONT_AWD_TEST0001'); expect(r.award.extentCompeted).toBe('FULL AND OPEN COMPETITION');
    } finally { globalThis.fetch = orig; }
    expect((await call('GET', '/api/awards/detail?id=../../etc/passwd')).statusCode).toBe(400);
    expect((await call('GET', '/api/awards/detail')).statusCode).toBe(400);
  });
});

describe('clear all saved research', () => {
  it('deletes every session in one call and records it in the audit log', async () => {
    await call('POST', '/api/ask', { question: 'What are the latest VA awards?' }); await call('POST', '/api/ask', { question: 'What are the latest NIH awards?' });
    expect((await q('select count(*)::int n from research_session')).rows[0].n).toBeGreaterThan(1);
    const r = await app.inject({ method: 'DELETE', url: '/api/sessions', headers: { 'x-fih': '1', 'content-type': 'application/json', cookie } });
    expect(r.statusCode).toBe(200); expect(r.json().deleted).toBeGreaterThan(1);
    expect((await q('select count(*)::int n from research_session')).rows[0].n).toBe(0);
    expect((await q(`select count(*)::int n from audit_log where action='sessions_cleared'`)).rows[0].n).toBe(1);
  });
});
