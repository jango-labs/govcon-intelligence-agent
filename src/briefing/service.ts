// Briefing lifecycle: create, edit, regenerate, approve, publish (spec §20). Publication to external channels is disabled
// until explicitly enabled in Settings, and every publish passes the compliance review for its channel.
import { q } from '../db/pool.ts';
import { getSecret } from '../secrets/keychain.ts';
import { reviewContent, redact, CHANNEL_SCOPE, type ComplianceResult } from '../compliance/review.ts';
import { renderFiles, renderHtml } from './render.ts';
import { buildDaily, buildWeekly } from './build.ts';
import type { BriefingContent } from './types.ts';
import { logger } from '../util/log.ts';

export type Status = 'draft' | 'ready_for_review' | 'approved' | 'published' | 'rejected';
const TRANSITIONS: Record<Status, Status[]> = {
  draft: ['ready_for_review', 'rejected'], ready_for_review: ['approved', 'rejected', 'draft'], approved: ['published', 'draft', 'ready_for_review'], published: ['draft'], rejected: ['draft'],
};

export async function createBriefing(c: BriefingContent, status: Status = 'draft', actor = 'system'): Promise<number> {
  const r = await q(`insert into briefing(kind, period_start, period_end, title, status, profile, content) values ($1,$2,$3,$4,$5,$6,$7) returning id`,
    [c.meta.kind, c.meta.periodStart, c.meta.periodEnd, c.meta.title, status, c.meta.profile, JSON.stringify(c)]);
  const id = Number(r.rows[0].id);
  await event(id, actor, 'created', { status });
  return id;
}
async function event(id: number, actor: string, action: string, detail: object = {}) { await q(`insert into briefing_event(briefing_id, actor, action, detail) values ($1,$2,$3,$4)`, [id, actor, action, JSON.stringify(detail)]); }

export async function getBriefing(id: number) {
  const r = await q('select * from briefing where id=$1', [id]);
  return r.rows[0] ?? null;
}

export type EditOp =
  | { op: 'headline'; section: string; index: number; value: string }
  | { op: 'text'; section: string; index: number; field: 'what' | 'why' | 'next'; value: string }
  | { op: 'remove'; section: string; index?: number; item?: 'item' | 'bullet' | 'row' | 'section' }
  | { op: 'restore'; section: string; index?: number; item?: 'item' | 'bullet' | 'section' }
  | { op: 'priority'; section: string; index: number; value: number }
  | { op: 'commentary'; section: string; index?: number; value: string }
  | { op: 'bullet'; section: string; index: number; value: string }
  | { op: 'move_section'; section: string; to: number }
  | { op: 'move_item'; section: string; index: number; to: number }
  | { op: 'title'; value: string };

/** Removing an item also removes every other mention of that development (bullets and table rows) so it cannot reappear elsewhere. */
function dropEverywhere(c: BriefingContent, devId?: number) {
  if (!devId) return;
  for (const sec of c.sections) {
    for (const b of sec.bullets ?? []) if (b.devIds?.length === 1 && b.devIds[0] === devId) b.removed = true;
    for (const it of sec.items ?? []) if (it.devId === devId) it.removed = true;
    if (sec.table?.devIds) { const keep = sec.table.devIds.map((id) => id !== devId); sec.table = { ...sec.table, rows: sec.table.rows.filter((_, i) => keep[i]), devIds: sec.table.devIds.filter((_, i) => keep[i]) }; }
  }
}
export function applyOps(content: BriefingContent, ops: EditOp[]): BriefingContent {
  const c: BriefingContent = JSON.parse(JSON.stringify(content));
  const sec = (id: string) => { const s = c.sections.find((x) => x.id === id); if (!s) throw new Error(`no section ${id}`); return s; };
  // Edit operations come from the browser: positions must be real array entries and field names known ones,
  // so that a value such as "__proto__" can never reach an object's prototype.
  const at = <T>(list: T[] | undefined, i: unknown): T => {
    if (!list || typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= list.length) throw new Error(`no entry ${String(i)}`);
    return list[i];
  };
  for (const o of ops) {
    switch (o.op) {
      case 'title': c.meta.title = o.value; break;
      case 'headline': at(sec(o.section).items, o.index).headline = o.value; break;
      case 'text': { if (o.field !== 'what' && o.field !== 'why' && o.field !== 'next') throw new Error('unknown field'); at(sec(o.section).items, o.index)[o.field] = o.value; break; }
      case 'bullet': at(sec(o.section).bullets, o.index).text = o.value; break;
      case 'priority': { const s = sec(o.section); at(s.items, o.index).priority = o.value; s.items!.sort((a, b) => b.priority - a.priority); break; }
      case 'commentary': { const s = sec(o.section); if (o.index === undefined) s.commentary = o.value; else at(s.items, o.index).commentary = o.value; break; }
      case 'remove': { const s = sec(o.section); if (o.item === 'section' || o.index === undefined) s.removed = true; else if (s.items && o.item !== 'bullet' && o.item !== 'row') { const it = at(s.items, o.index); it.removed = true; dropEverywhere(c, it.devId); } else if (o.item === 'row' && s.table) { s.table.rows.splice(o.index, 1); s.table.devIds?.splice(o.index, 1); } else if (s.bullets) at(s.bullets, o.index).removed = true; break; }
      case 'restore': { const s = sec(o.section); if (o.index === undefined) s.removed = false; else if (s.items && o.item !== 'bullet') at(s.items, o.index).removed = false; else if (s.bullets) at(s.bullets, o.index).removed = false; break; }
      case 'move_section': { const i = c.sections.findIndex((x) => x.id === o.section); const [s] = c.sections.splice(i, 1); c.sections.splice(Math.max(0, Math.min(c.sections.length, o.to)), 0, s); break; }
      case 'move_item': { const s = sec(o.section); const [it] = s.items!.splice(o.index, 1); s.items!.splice(o.to, 0, it); break; }
    }
  }
  return c;
}

export async function edit(id: number, ops: EditOp[], actor = 'user'): Promise<BriefingContent> {
  const b = await getBriefing(id); if (!b) throw new Error('briefing not found');
  if (b.status === 'published') throw new Error('published briefings are immutable; revert to draft first');
  const next = applyOps(b.content, ops);
  await q(`update briefing set content=$2, title=$3, updated_at=now(), version=version+1, status=case when status in ('approved','ready_for_review') then 'draft' else status end, compliance=null where id=$1`, [id, JSON.stringify(next), next.meta.title]);
  await event(id, actor, 'edited', { ops });
  return next;
}

export async function regenerate(id: number, actor = 'user'): Promise<BriefingContent> {
  const b = await getBriefing(id); if (!b) throw new Error('briefing not found');
  if (b.status === 'published') throw new Error('published briefings are immutable');
  const c: BriefingContent = b.content;
  const next = c.meta.kind === 'daily' ? await buildDaily(c.meta.periodEnd, { profile: c.meta.profile }) : await buildWeekly(c.meta.periodEnd, { profile: c.meta.profile });
  await q(`update briefing set content=$2, title=$3, updated_at=now(), version=version+1, status='draft', compliance=null, generated_at=now() where id=$1`, [id, JSON.stringify(next), next.meta.title]);
  await event(id, actor, 'regenerated', {});
  return next;
}

export async function setStatus(id: number, to: Status, actor = 'user', note?: string): Promise<void> {
  const b = await getBriefing(id); if (!b) throw new Error('briefing not found');
  if (!TRANSITIONS[b.status as Status]?.includes(to)) throw new Error(`cannot move from ${b.status} to ${to}`);
  if (to === 'approved') {
    const rev = await reviewContent(b.content, 'web');
    if (rev.status === 'blocked') throw new Error('compliance review blocked approval: ' + rev.summary);
  }
  await q(`update briefing set status=$2, updated_at=now(), approved_at=case when $2='approved' then now() else approved_at end where id=$1`, [id, to]);
  await event(id, actor, `status:${to}`, { from: b.status, note });
}

export async function complianceFor(id: number, channel: string, cleared: number[] = []): Promise<ComplianceResult> {
  const b = await getBriefing(id); if (!b) throw new Error('briefing not found');
  const r = await reviewContent(b.content, channel, cleared);
  await q(`update briefing set compliance=$2 where id=$1`, [id, JSON.stringify(r)]);
  await event(id, 'system', 'compliance_review', { channel, status: r.status, summary: r.summary });
  return r;
}

/** PDF/PNG are rendered on demand and cached until the briefing changes (version/status). */
export async function ensureFiles(id: number): Promise<{ html: string; pdf: string; png: string }> {
  const b = await getBriefing(id); if (!b) throw new Error('briefing not found');
  const { stat } = await import('node:fs/promises');
  if (b.pdf_path && b.png_path) {
    try { const st = await stat(b.pdf_path); if (st.mtimeMs >= new Date(b.updated_at).getTime()) return { html: b.html_path, pdf: b.pdf_path, png: b.png_path }; } catch { /* re-render */ }
  }
  const files = await renderFiles(b.content, id, { status: String(b.status).toUpperCase().replace('_', ' ') });
  await q(`update briefing set html_path=$2, pdf_path=$3, png_path=$4 where id=$1`, [id, files.html, files.pdf, files.png]);
  return files;
}
export function previewHtml(b: { content: BriefingContent; status: string }): string { return renderHtml(b.content, { status: String(b.status).toUpperCase().replace('_', ' ') }); }

// ───────── publication ─────────
type EmailSender = (o: { to: string[]; subject: string; html: string; attachments: { filename: string; path: string }[] }) => Promise<void>;
let emailSender: EmailSender | null = null;
let teamsSender: ((url: string, payload: object) => Promise<void>) | null = null;
export function __setSenders(e: EmailSender | null, t: typeof teamsSender) { emailSender = e; teamsSender = t; }

async function setting<T>(key: string, d: T): Promise<T> { const r = await q('select value from setting where key=$1', [key]); return (r.rows[0]?.value as T) ?? d; }

async function defaultEmail(o: Parameters<EmailSender>[0]): Promise<void> {
  const nodemailer = (await import('nodemailer')).default;
  const cfg = await setting('publication.email.smtp', { host: 'smtp.mail.yahoo.com', port: 465, user: '', from: '' });
  const pass = await getSecret('smtp_password');
  if (!cfg.user || !pass) throw new Error('SMTP is not configured');
  const t = nodemailer.createTransport({ host: cfg.host, port: cfg.port, secure: cfg.port === 465, auth: { user: cfg.user, pass } });
  await t.sendMail({ from: cfg.from || cfg.user, to: o.to.join(','), subject: o.subject, html: o.html, attachments: o.attachments });
}

export interface PublishResult { ok: boolean; channel: string; status: 'exported' | 'sent' | 'blocked' | 'failed'; detail: string; compliance?: ComplianceResult; files?: { html: string; pdf: string; png: string } }

export async function publish(id: number, channel: 'web' | 'html' | 'pdf' | 'email' | 'teams', opts: { actor?: string; cleared?: number[]; autoRedact?: boolean } = {}): Promise<PublishResult> {
  const actor = opts.actor ?? 'user';
  const b = await getBriefing(id); if (!b) throw new Error('briefing not found');
  const log = async (status: string, detail: object) => { await q(`insert into publication(briefing_id, channel, status, detail) values ($1,$2,$3,$4)`, [id, channel, status, JSON.stringify(detail)]); await event(id, actor, `publish:${channel}:${status}`, detail); };
  if (b.status !== 'approved' && b.status !== 'published') { const d = `briefing must be approved before publishing (status: ${b.status})`; await log('blocked', { reason: d }); return { ok: false, channel, status: 'blocked', detail: d }; }
  if (channel === 'email' || channel === 'teams') {
    const enabled = await setting<boolean>(`publication.${channel}.enabled`, false);
    if (!enabled) { const d = `${channel} publication is disabled; enable it in Settings → Publication after verifying credentials and policy`; await log('blocked', { reason: d }); return { ok: false, channel, status: 'blocked', detail: d }; }
  }
  let content: BriefingContent = b.content;
  const rev = await reviewContent(content, channel, opts.cleared);
  if (rev.status === 'blocked') {
    if (opts.autoRedact) content = redact(content, rev);
    else { await log('blocked', { reason: rev.summary, findings: rev.findings.filter((f) => f.severity === 'block').length }); return { ok: false, channel, status: 'blocked', detail: rev.summary, compliance: rev }; }
  }
  const files = await renderFiles(content, id, { status: 'PUBLISHED', classification: CHANNEL_SCOPE[channel] === 'private' ? 'Private · licensed-source analysis' : 'Internal distribution' });
  await q(`update briefing set html_path=$2, pdf_path=$3, png_path=$4, compliance=$5 where id=$1`, [id, files.html, files.pdf, files.png, JSON.stringify(rev)]);
  try {
    if (channel === 'email') {
      const to = await setting<string[]>('publication.email.recipients', []);
      if (!to.length) throw new Error('no email recipients configured');
      await (emailSender ?? defaultEmail)({ to, subject: content.meta.title, html: renderHtml(content, { status: '' }), attachments: [{ filename: `${content.meta.kind}-${content.meta.periodEnd}.pdf`, path: files.pdf }] });
    } else if (channel === 'teams') {
      const url = await getSecret('teams_webhook'); if (!url) throw new Error('Teams webhook not configured');
      const payload = { type: 'message', text: `**${content.meta.title}** is ready.\n\n${content.sections[0]?.bullets?.slice(0, 3).map((x) => `- ${x.text}`).join('\n') ?? ''}` };
      await (teamsSender ?? (async (u, p) => { const r = await fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(p) }); if (!r.ok) throw new Error(`Teams webhook HTTP ${r.status}`); }))(url, payload);
    }
  } catch (e) { await log('failed', { error: (e as Error).message }); return { ok: false, channel, status: 'failed', detail: (e as Error).message, compliance: rev, files }; }
  await q(`update briefing set status='published', published_at=now() where id=$1`, [id]);
  const st = channel === 'email' || channel === 'teams' ? 'sent' : 'exported';
  await log(st, { files });
  logger.info('briefing published', { id, channel });
  return { ok: true, channel, status: st, detail: st === 'sent' ? `sent via ${channel}` : `exported ${channel}`, compliance: rev, files };
}
