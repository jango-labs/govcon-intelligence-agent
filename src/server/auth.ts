// Single-user (extensible) password auth with scrypt hashes, hashed opaque session tokens, and login throttling.
import { randomBytes, scrypt as _scrypt, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { q } from '../db/pool.ts';
const scrypt = promisify(_scrypt) as (pw: string, salt: Buffer, len: number, o: object) => Promise<Buffer>;

const N = 16384;
export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  const h = await scrypt(pw, salt, 32, { N, r: 8, p: 1 });
  return `scrypt$${N}$${salt.toString('base64')}$${h.toString('base64')}`;
}
export async function verifyPassword(pw: string, stored: string): Promise<boolean> {
  const [alg, n, s, h] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const got = await scrypt(pw, Buffer.from(s, 'base64'), 32, { N: Number(n), r: 8, p: 1 });
  const want = Buffer.from(h, 'base64');
  return got.length === want.length && timingSafeEqual(got, want);
}
export function passwordProblem(pw: string): string | null {
  if (pw.length < 12) return 'password must be at least 12 characters';
  if (!/[a-z]/.test(pw) || !/[A-Z0-9]/.test(pw)) return 'password needs mixed case or digits';
  return null;
}
export async function createUser(username: string, pw: string) {
  const bad = passwordProblem(pw); if (bad) throw new Error(bad);
  await q(`insert into app_user(username, password_hash) values ($1,$2) on conflict (username) do update set password_hash=excluded.password_hash`, [username, await hashPassword(pw)]);
}

const attempts = new Map<string, { n: number; first: number }>();
export function throttled(key: string): boolean {
  const a = attempts.get(key); const now = Date.now();
  if (!a || now - a.first > 15 * 60e3) return false;
  return a.n >= 8;
}
export function noteFailure(key: string) { const now = Date.now(); const a = attempts.get(key); if (!a || now - a.first > 15 * 60e3) attempts.set(key, { n: 1, first: now }); else a.n++; }
export function clearFailures(key: string) { attempts.delete(key); }

const sha = (t: string) => createHash('sha256').update(t).digest('hex');
export async function login(username: string, pw: string): Promise<{ token: string; userId: number } | null> {
  const u = (await q('select id, password_hash from app_user where username=$1', [username])).rows[0];
  // constant-ish work even when the user is unknown
  const ok = await verifyPassword(pw, u?.password_hash ?? 'scrypt$16384$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=');
  if (!u || !ok) return null;
  const token = randomBytes(32).toString('base64url');
  await q(`insert into app_session(user_id, token_hash, expires_at) values ($1,$2, now() + interval '12 hours')`, [u.id, sha(token)]);
  return { token, userId: u.id };
}
export async function sessionUser(token: string | undefined): Promise<{ id: number; username: string } | null> {
  if (!token) return null;
  const r = await q(`update app_session s set last_seen_at=now() from app_user u where s.token_hash=$1 and s.expires_at > now() and u.id=s.user_id returning u.id, u.username`, [sha(token)]);
  return r.rows[0] ?? null;
}
export async function logout(token: string | undefined) { if (token) await q('delete from app_session where token_hash=$1', [sha(token)]); }
