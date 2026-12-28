// Run notifications: one per run (notified_at guards against duplicates). The audit trail and Hub status always carry it;
// email is attempted only when explicitly enabled AND the GovWin export rights have been confirmed in Settings.
import { q } from '../db/pool.ts';
import { getS } from './settings.ts';
import { getSecret } from '../secrets/keychain.ts';
import { copyFile, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { existsSync } from 'node:fs';
import { oneDriveRunning, notifyMac, ONEDRIVE_WARNING } from './onedrive.ts';

export interface PublishOutcome { onedrive: string; teams: string }
/** Copy the workbook to a synced OneDrive folder and/or post a summary to Teams. Both are off by default and both require the licence confirmation (the file contains licensed data). */
export async function publishReport(runId: number): Promise<PublishOutcome> {
  const out: PublishOutcome = { onedrive: 'off', teams: 'off' };
  const r = (await q(`select * from pipeline_run where id=$1 and dry_run=false`, [runId])).rows[0]; if (!r?.report_file || !existsSync(r.report_file)) return { onedrive: 'no report', teams: 'no report' };
  const dir = String(await getS('pipeline.publish.onedrive_dir') ?? '').trim(); const teams = await getS('pipeline.publish.teams');
  if ((dir || teams) && (await getS('pipeline.export_rights')) !== 'confirmed_internal') return { onedrive: dir ? 'blocked: GovWin export/sharing rights not confirmed in Settings' : 'off', teams: teams ? 'blocked: GovWin export/sharing rights not confirmed in Settings' : 'off' };
  if (dir) {
    const root = resolve(homedir(), 'Library', 'CloudStorage'); const target = resolve(dir.startsWith('~/') ? homedir() + dir.slice(1) : dir);
    if (!target.startsWith(root + sep)) out.onedrive = 'blocked: the folder must be inside ~/Library/CloudStorage (a synced OneDrive folder)';
    else try { await mkdir(target, { recursive: true }); await copyFile(r.report_file, join(target, basename(r.report_file))); out.onedrive = `copied to ${join(target, basename(r.report_file))}`; if (!(await oneDriveRunning())) { out.onedrive += ` — WARNING: ${ONEDRIVE_WARNING}`; await notifyMac(ONEDRIVE_WARNING); } } catch (e) { out.onedrive = 'failed: ' + (e as Error).message.slice(0, 120); }
  }
  if (teams) {
    const url = await getSecret('teams_webhook');
    if (!url) out.teams = 'blocked: no Teams webhook is stored (Settings → secrets → teams_webhook)';
    else {
      const c = r.counts ?? {}; const cov = (r.coverage ?? []) as { source: string; status: string }[]; const gaps = Array.isArray(cov) ? cov.filter((x) => x.status !== 'ok').map((x) => `${x.source}: ${x.status}`) : [];
      const text = `**GovCon pipeline ${String(r.status).toUpperCase()}** — ${c.report_rows ?? 0} opportunities in the report, ${c.new ?? 0} new, ${c.changed_fields ?? 0} field changes.${gaps.length ? `\n\nCoverage gaps: ${gaps.join('; ')}.` : '\n\nAll sources responded.'}\n\nWorkbook: ${basename(r.report_file)}${out.onedrive.startsWith('copied') ? ' (in the shared OneDrive folder)' : ''}. Internal use only — contains licensed data.`;
      try { const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(20000) }); out.teams = res.ok ? 'posted' : `failed: HTTP ${res.status}`; } catch (e) { out.teams = 'failed: ' + (e as Error).message.slice(0, 100); }
    }
  }
  await q(`insert into audit_log(actor, action, subject, detail) values ('pipeline','report_published',$1,$2)`, [String(runId), JSON.stringify({ ...out, onedrive: out.onedrive.replace(homedir(), '~') })]);
  return out;
}

export async function notifyRun(runId: number): Promise<{ notified: boolean; email: string }> {
  const r = (await q(`update pipeline_run set notified_at=now() where id=$1 and notified_at is null and dry_run=false returning *`, [runId])).rows[0];
  if (!r) return { notified: false, email: 'already notified or not a real run' };
  const c = r.counts ?? {};
  const terms = (await getS('pipeline.watchlist.terms')).map((t) => t.trim()).filter(Boolean);
  const hits = terms.length ? (await q(`select distinct o.title, o.agency, c.kind, c.field from pipeline_change c join pipeline_opp o on o.id=c.opp_id where c.run_id=$1 and (c.kind <> 'changed' or c.material) and exists (select 1 from unnest($2::text[]) t where o.title ilike '%'||t||'%' or o.agency ilike '%'||t||'%' or o.incumbent->>'name' ilike '%'||t||'%' or o.description ilike '%'||t||'%') limit 20`, [runId, terms])).rows : [];
  const msg = `GovCon pipeline ${r.status.toUpperCase()}: ${c.report_rows ?? 0} opportunities, ${c.new ?? 0} new, ${c.changed_fields ?? 0} field changes${hits.length ? `; ${hits.length} watchlist hit(s): ${hits.slice(0, 3).map((h: any) => String(h.title).slice(0, 50)).join(' | ')}` : ''}`;
  await q(`insert into audit_log(actor, action, subject, detail) values ('pipeline','report_ready',$1,$2)`, [String(runId), JSON.stringify({ message: msg, file: r.report_file, status: r.status, watchlistHits: hits })]);
  let email = 'disabled';
  if (await getS('pipeline.email.enabled')) {
    if ((await getS('pipeline.export_rights')) !== 'confirmed_internal') email = 'blocked: GovWin export/sharing rights not confirmed in Settings';
    else {
      const to = await getS('pipeline.email.recipients');
      if (!to.length) email = 'blocked: no recipients configured';
      else try {
        const nodemailer = (await import('nodemailer')).default;
        const cfg = ((await q(`select value from setting where key='publication.email.smtp'`)).rows[0]?.value ?? {}) as { host?: string; port?: number; user?: string; from?: string };
        const pass = await getSecret('smtp_password');
        if (!cfg.user || !pass) email = 'blocked: SMTP is not configured';
        else {
          const t = nodemailer.createTransport({ host: cfg.host ?? 'smtp.mail.yahoo.com', port: cfg.port ?? 465, secure: (cfg.port ?? 465) === 465, auth: { user: cfg.user, pass } });
          await t.sendMail({ from: cfg.from || cfg.user, to: to.join(','), subject: `[Internal] ${msg}`, text: `${msg}\n\nInternal use only. Contains licensed data. See the attached workbook and the Data Quality sheet for coverage.`, attachments: [{ filename: String(r.report_file).split('/').pop()!, path: r.report_file }] });
          email = 'sent';
        }
      } catch (e) { email = 'failed: ' + (e as Error).message.slice(0, 120); }
    }
  }
  const pub = await publishReport(runId).catch((e) => ({ onedrive: 'failed: ' + (e as Error).message, teams: 'failed' }));
  return { notified: true, email: `${email}; onedrive: ${pub.onedrive}; teams: ${pub.teams}` };
}
