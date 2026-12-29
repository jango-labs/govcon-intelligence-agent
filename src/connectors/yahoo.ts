// Yahoo Mail IMAP connector for forwarded/subscribed newsletters (Orange Slices, optionally G2X).
// Auth: Yahoo app password (stored in macOS Keychain as fih.yahoo_app_password). Read-only: messages are never moved or deleted.
import { ImapFlow } from 'imapflow';
import { simpleParser, type ParsedMail } from 'mailparser';
import { q } from '../db/pool.ts';
import { getSecret } from '../secrets/keychain.ts';
import { ingestHtmlEmail, type IngestResult } from '../ingest/pipeline.ts';
import { detectProvider } from '../ingest/html.ts';
import { logger } from '../util/log.ts';
import { SetupRequired } from '../util/http.ts';
import { escapeRegExp } from '../util/text.ts';

export interface YahooConfig { username: string; trustedForwarders: string[]; folders: { folder: string; allowlist: string[] }[] }
/** The two newsletter feeds are switched on and configured separately: each has its own mailbox folder and sender list. */
export const FEEDS = { g2x: ['g2xchange.com', 'g2x.com'], osai: ['orangeslices.ai'] } as const;
export const DEFAULT_ALLOWLIST: string[] = [...FEEDS.g2x, ...FEEDS.osai];

async function setting<T>(key: string, dflt: T): Promise<T> { const r = await q('select value from setting where key=$1', [key]); return (r.rows[0]?.value as T) ?? dflt; }
async function save(key: string, value: unknown) { await q(`insert into setting(key,value) values ($1,$2) on conflict (key) do update set value=excluded.value, updated_at=now()`, [key, JSON.stringify(value)]); }

export async function loadYahooConfig(): Promise<YahooConfig> {
  const folders = new Map<string, string[]>();   // feeds that share a folder are read in one pass
  for (const [id, senders] of Object.entries(FEEDS)) {
    if (!(await setting(`feeds.${id}.enabled`, false))) continue;
    const folder = await setting<string>(`feeds.${id}.folder`, 'Newsletters');
    folders.set(folder, [...(folders.get(folder) ?? []), ...(await setting<string[]>(`feeds.${id}.allowlist`, [...senders]))]);
  }
  return { username: await setting('yahoo.username', ''), trustedForwarders: await setting<string[]>('yahoo.trusted_forwarders', []), folders: [...folders].map(([folder, allowlist]) => ({ folder, allowlist })) };
}

export interface Verdict { accept: boolean; reason: string; provider: string; html?: string; from?: string; forwarded: boolean }

const domainOf = (addr: string) => (addr.split('@')[1] ?? '').toLowerCase().replace(/>$/, '');
const inAllowlist = (d: string, list: string[]) => list.some((x) => d === x || d.endsWith('.' + x));

/** Sender verification (pure, unit-tested). Direct mail needs a passing DKIM/SPF result aligned with the claimed domain;
 *  mail from a trusted forwarder must carry the original newsletter sender inside the forwarded body or attachment. */
export function evaluateMessage(m: ParsedMail, cfg: { allowlist: string[]; trustedForwarders: string[] }): Verdict {
  const fromAddr = (m.from?.value[0]?.address ?? '').toLowerCase();
  const fromDom = domainOf(fromAddr);
  const html = typeof m.html === 'string' ? m.html : '';
  // Only the topmost Authentication-Results header counts: the receiving server adds it above anything the sender wrote.
  const results = m.headers.get('authentication-results');
  const auth = String((Array.isArray(results) ? results[0] : results) ?? '');
  // The signing domain must be the claimed domain or a subdomain of it: "notg2x.com" and "g2x.com.example.net" do not count.
  const authPass = (dom: string) => {
    const aligned = `(?:[\\w-]+\\.)*${escapeRegExp(dom)}(?![\\w-]|\\.\\w)`;
    return new RegExp(`dkim=pass[^;]*header\\.[di]=(?:[\\w.+-]*@)?${aligned}`, 'i').test(auth) || (/spf=pass/i.test(auth) && new RegExp(`smtp\\.mailfrom=(?:[^;\\s@]*@)?${aligned}`, 'i').test(auth));
  };
  if (inAllowlist(fromDom, cfg.allowlist)) {
    if (!authPass(fromDom)) return { accept: false, reason: `From ${fromDom} is allow-listed but DKIM/SPF did not verify`, provider: 'unknown', forwarded: false, from: fromAddr };
    const prov = detectProvider(fromAddr, m.subject ?? '', html);
    return html ? { accept: true, reason: 'allow-listed sender, authentication passed', provider: prov, html, from: m.from?.text ?? fromAddr, forwarded: false } : { accept: false, reason: 'no HTML body', provider: prov, forwarded: false, from: fromAddr };
  }
  if (cfg.trustedForwarders.map((x) => x.toLowerCase()).includes(fromAddr)) {
    // A From line is easy to fake, so the forwarder's own domain has to pass the same check as a newsletter sender.
    if (!authPass(fromDom)) return { accept: false, reason: `trusted forwarder ${fromAddr} but DKIM/SPF did not verify`, provider: 'unknown', forwarded: true, from: fromAddr };
    // forwarded: original From line inside the body ("From: X <x@orangeslices.ai>") or an attached message
    const text = `${m.text ?? ''}\n${html.replace(/<[^>]+>/g, ' ')}`;
    const orig = /From:\s*(?:[^<\n]*<)?([\w.+-]+@[\w.-]+)>?/i.exec(text);
    if (orig && inAllowlist(domainOf(orig[1]), cfg.allowlist) && html) return { accept: true, reason: `forwarded by trusted forwarder ${fromAddr}; original sender ${orig[1]}`, provider: detectProvider(orig[1], m.subject ?? '', html), html, from: orig[1], forwarded: true };
    return { accept: false, reason: `trusted forwarder ${fromAddr} but no allow-listed original sender found`, provider: 'unknown', forwarded: true, from: fromAddr };
  }
  return { accept: false, reason: `sender ${fromDom || 'unknown'} not allow-listed`, provider: 'unknown', forwarded: false, from: fromAddr };
}

export interface PollResult { fetched: number; ingested: number; rejected: { uid: number; reason: string }[]; errors: { uid: number; error: string }[]; results: IngestResult[] }

export async function pollYahoo(opts: { sinceDate?: Date; maxMessages?: number } = {}): Promise<PollResult> {
  const cfg = await loadYahooConfig();
  const pass = await getSecret('yahoo_app_password');
  if (!cfg.username || !pass) throw new SetupRequired('Yahoo Mail is not configured: add the address and app password in Settings → Data Sources');
  const client = new ImapFlow({ host: 'imap.mail.yahoo.com', port: 993, secure: true, auth: { user: cfg.username, pass }, logger: false, socketTimeout: 60000 });
  if (!cfg.folders.length) throw new SetupRequired('No email feed is switched on: enable the G2X or OSAI feed in Settings → Data Sources');
  const out: PollResult = { fetched: 0, ingested: 0, rejected: [], errors: [], results: [] };
  await client.connect();
  try {
    for (const feed of cfg.folders) {
    const key = `yahoo.state.${feed.folder}`;
    const state = await setting<{ lastUid: number; uidValidity?: number }>(key, { lastUid: 0 });
    const lock = await client.getMailboxLock(feed.folder);
    try {
      const uv = Number((client.mailbox as any)?.uidValidity ?? 0);
      let last = state.lastUid;
      if (state.uidValidity && uv && state.uidValidity !== uv) { logger.warn('IMAP UIDVALIDITY changed; rescanning folder'); last = 0; }
      const search: any = opts.sinceDate ? { since: opts.sinceDate } : { uid: `${last + 1}:*` };
      const uids = ((await client.search(search, { uid: true })) || []).filter((u: number) => opts.sinceDate || u > last).sort((a: number, b: number) => a - b).slice(0, opts.maxMessages ?? 200);
      let maxOk = last;
      for (const uid of uids) {
        out.fetched++;
        try {
          const msg = await client.fetchOne(String(uid), { source: true, uid: true }, { uid: true });
          if (!msg || !msg.source) throw new Error('empty message');
          if (msg.source.length > 8_000_000) throw new Error('message exceeds 8 MB limit');
          const parsed = await simpleParser(msg.source);
          const v = evaluateMessage(parsed, { allowlist: feed.allowlist, trustedForwarders: cfg.trustedForwarders });
          if (!v.accept) { out.rejected.push({ uid, reason: v.reason }); await q(`insert into audit_log(actor, action, subject, detail) values ('yahoo','message_rejected',$1,$2)`, [String(uid), JSON.stringify({ reason: v.reason })]); maxOk = Math.max(maxOk, uid); continue; }
          const r = await ingestHtmlEmail(v.html!, { from: v.from ?? '', subject: parsed.subject, date: parsed.date ?? undefined, messageId: parsed.messageId });
          if (r) { out.ingested++; out.results.push(r); }
          maxOk = Math.max(maxOk, uid);
        } catch (e) {
          out.errors.push({ uid, error: (e as Error).message });
          logger.warn('yahoo message failed', { uid, err: (e as Error).message });
          const fails = await setting<Record<string, number>>(`yahoo.failures.${feed.folder}`, {});
          fails[uid] = (fails[uid] ?? 0) + 1;
          await save(`yahoo.failures.${feed.folder}`, fails);
          // retry on later polls; after 3 failures the message is quarantined so it cannot block the mailbox
          if (fails[uid] < 3) break;
          out.rejected.push({ uid, reason: `quarantined after 3 failed attempts: ${(e as Error).message}` });
          maxOk = Math.max(maxOk, uid);
        }
      }
      await save(key, { lastUid: maxOk, uidValidity: uv || state.uidValidity });
    } finally { lock.release(); }
    }
  } finally { await client.logout().catch(() => {}); }
  return out;
}
