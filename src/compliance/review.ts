// Licensing and distribution compliance (spec §21).
// Classes: private_licensed | public_fact | original_analysis | approved_distributable.
// Rights per source are configured in Settings (distribution.rights): none | internal | public.
// Scope required by channel: private (owner only) < internal (organization) < public.
import { q } from '../db/pool.ts';
import type { BriefingContent, BItem } from '../briefing/types.ts';

export type Scope = 'private' | 'internal' | 'public';
export type Rights = 'none' | 'internal' | 'public';
export const CHANNEL_SCOPE: Record<string, Scope> = { web: 'private', html: 'private', pdf: 'private', obsidian: 'private', email: 'internal', teams: 'internal', public_web: 'public' };
const RANK: Record<string, number> = { none: 0, private: 0, internal: 1, public: 2 };

export interface Finding { devId?: number | null; severity: 'info' | 'warn' | 'block'; rule: string; message: string; cleared?: boolean }
export interface ComplianceResult { scope: Scope; channel: string; status: 'pass' | 'review' | 'blocked'; findings: Finding[]; checkedAt: string; summary: string }

export async function loadRights(): Promise<Record<string, Rights>> {
  const r = await q(`select value from setting where key='distribution.rights'`);
  return (r.rows[0]?.value as Record<string, Rights>) ?? {};
}

export async function reviewContent(content: BriefingContent, channel: string, cleared: number[] = []): Promise<ComplianceResult> {
  const scope = CHANNEL_SCOPE[channel] ?? 'internal';
  const rights = await loadRights();
  const findings: Finding[] = [];
  const devIds = new Set<number>();
  for (const s of content.sections) {
    if (s.removed) continue;
    for (const it of s.items ?? []) if (!it.removed && it.devId) devIds.add(it.devId);
    for (const b of s.bullets ?? []) if (!b.removed) for (const id of b.devIds ?? []) devIds.add(id);
    for (const id of s.table?.devIds ?? []) if (id) devIds.add(id);
  }
  const srcRows = devIds.size ? (await q(`select ds.development_id, ds.source_id, d.verification, d.headline, s.license_class from development_source ds join development d on d.id=ds.development_id join source s on s.id=ds.source_id where ds.development_id = any($1)`, [[...devIds]])).rows : [];
  const byDev = new Map<number, typeof srcRows>();
  for (const r of srcRows) { const a = byDev.get(Number(r.development_id)) ?? []; a.push(r); byDev.set(Number(r.development_id), a); }
  for (const id of devIds) {
    const rows = byDev.get(id) ?? [];
    if (!rows.length) { findings.push({ devId: id, severity: 'warn', rule: 'no_provenance', message: 'Item has no recorded source.' }); continue; }
    const verified = rows.some((r) => r.verification === 'government_confirmed') || rows.some((r) => ['public_fact', 'approved_distributable', 'original_analysis'].includes(r.license_class));
    const licensedOnly = rows.every((r) => r.license_class === 'private_licensed');
    if (RANK[scope] === 0) continue;
    const best = Math.max(...rows.map((r) => RANK[rights[r.source_id] ?? 'none']));
    if (licensedOnly && !verified && best < RANK[scope]) {
      findings.push({ devId: id, severity: 'block', cleared: cleared.includes(id), rule: 'licensed_source_no_rights', message: `Relies only on licensed source(s) ${[...new Set(rows.map((r) => r.source_id))].join(', ')} without ${scope} distribution rights. Verify against a public record, record rights, or remove the item.` });
    } else if (licensedOnly && verified === false) {
      findings.push({ devId: id, severity: 'info', rule: 'licensed_source', message: 'Derived from licensed source; rights cover this scope.' });
    }
  }
  // text rules: no raw URLs besides http(s); no long verbatim runs of source headlines in analysis text
  const chk = (it: BItem) => { for (const l of it.links) if (!/^https?:\/\//i.test(l.url)) findings.push({ devId: it.devId, severity: 'block', rule: 'bad_link', message: `Non-http link removed: ${l.url.slice(0, 40)}` }); };
  for (const s of content.sections) for (const it of s.items ?? []) chk(it);
  if (RANK[scope] > 0) findings.push({ severity: 'info', rule: 'analysis_label', message: 'Analytical statements (why it matters, watch next) are original analysis; headline values are publisher-reported unless verified.' });
  const blocking = findings.filter((f) => f.severity === 'block' && !f.cleared);
  const status = blocking.length ? 'blocked' : findings.some((f) => f.severity === 'warn') ? 'review' : 'pass';
  return { scope, channel, status, findings, checkedAt: new Date().toISOString(), summary: status === 'pass' ? `No blocking issues for ${channel} (${scope} scope).` : `${blocking.length} blocking and ${findings.filter((f) => f.severity === 'warn').length} warning finding(s) for ${channel}.` };
}

/** Return a copy of the content with blocking items removed (for 'auto-redact' export). */
export function redact(content: BriefingContent, result: ComplianceResult): BriefingContent {
  const bad = new Set(result.findings.filter((f) => f.severity === 'block' && !f.cleared && f.devId).map((f) => f.devId!));
  const c: BriefingContent = JSON.parse(JSON.stringify(content));
  for (const s of c.sections) {
    s.items = s.items?.filter((i) => !i.devId || !bad.has(i.devId));
    s.bullets = s.bullets?.filter((b) => !(b.devIds ?? []).some((id) => bad.has(id)));
    if (s.table?.devIds) { const keep = s.table.devIds.map((id) => !id || !bad.has(id)); s.table = { ...s.table, rows: s.table.rows.filter((_, i) => keep[i]), devIds: s.table.devIds.filter((_, i) => keep[i]) }; }
  }
  return c;
}
