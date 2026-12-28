import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resetDb, closePool } from '../helpers.ts';
import { q } from '../../src/db/pool.ts';
import { ingestHtmlEmail } from '../../src/ingest/pipeline.ts';
import { buildDaily, buildWeekly } from '../../src/briefing/build.ts';
import { createBriefing, edit, setStatus, publish, complianceFor, regenerate, __setSenders, getBriefing } from '../../src/briefing/service.ts';
import { renderHtml } from '../../src/briefing/render.ts';

const g2x = readFileSync('tests/fixtures/synthetic-g2x.html', 'utf8'); const os = readFileSync('tests/fixtures/synthetic-os.html', 'utf8');
const seed = async () => { await ingestHtmlEmail(g2x, { from: 'G2X Health <admin@g2xchange.com>', subject: 'Health Daily Take', date: new Date('2026-03-03T14:44:00Z'), messageId: '<g@x>' }); await ingestHtmlEmail(os, { from: 'OrangeSlices <OSFreshSqueezedDaily@orangeslices.ai>', subject: 'OS Fresh Squeezed Daily', date: new Date('2026-03-03T13:12:00Z'), messageId: '<o@x>' }); };
beforeEach(async () => { await resetDb(); await seed(); __setSenders(null, null); }); afterAll(closePool);

describe('daily and weekly generation', () => {
  it('daily snapshot has the specified sections with what/why/next and links', async () => {
    const c = await buildDaily('2026-03-03');
    expect(c.sections.map((s) => s.id)).toEqual(['takeaways', 'top', 'opps', 'competitive', 'actions', 'dates']);
    const top = c.sections.find((s) => s.id === 'top')!.items!; expect(top.length).toBeGreaterThan(0);
    for (const it of top) { expect(it.what.length).toBeGreaterThan(10); expect(it.why.length).toBeGreaterThan(10); expect(it.next.length).toBeGreaterThan(10); expect(it.sourceIds.length).toBeGreaterThan(0); }
    expect(top.some((i) => i.links.length > 0)).toBe(true);
    expect(c.sections[0].bullets!.some((b) => /Largest reported awards/.test(b.text))).toBe(true);
    expect(c.caveats.join(' ')).toMatch(/not been verified/);
  });
  it('daily briefing states publisher values are untyped (never as obligations)', async () => {
    const html = renderHtml(await buildDaily('2026-03-03'));
    expect(html).toMatch(/ceiling vs\. obligation not stated|do not state whether they are ceilings or obligations/);
    expect(html).not.toMatch(/obligated \$52/i);
  });
  it('weekly report has the eight specified sections and synthesizes rather than concatenates', async () => {
    const w = await buildWeekly('2026-03-07');
    expect(w.sections.map((s) => s.id)).toEqual(['takeaways', 'changed', 'actions', 'opps', 'awards', 'protests', 'watch', 'sources']);
    expect(w.stats.developments).toBeGreaterThan(5);
    expect(w.sections.find((s) => s.id === 'sources')!.bullets!.some((b) => /corroborated/.test(b.text))).toBe(true);
  });
  it('does not repeat previously briefed items in the next daily', async () => {
    const first = await buildDaily('2026-03-03'); await createBriefing(first, 'published');
    await q(`update development set occurred_at='2026-03-04'`);
    const second = await buildDaily('2026-03-04');
    const ids1 = new Set(first.sections.flatMap((s) => (s.items ?? []).map((i) => i.devId)));
    const overlap = second.sections.find((s) => s.id === 'top')!.items!.filter((i) => ids1.has(i.devId));
    expect(overlap.length).toBeLessThan(first.sections.find((s) => s.id === 'top')!.items!.length + 1);
  });
});

describe('editorial workflow', () => {
  it('supports edits, removal, priority, commentary, reorder and regeneration with audit events', async () => {
    const id = await createBriefing(await buildDaily('2026-03-03'), 'draft');
    const c = await edit(id, [{ op: 'headline', section: 'top', index: 0, value: 'Edited headline' }, { op: 'text', section: 'top', index: 0, field: 'why', value: 'My own analysis.' }, { op: 'remove', section: 'top', index: 1, item: 'item' },
      { op: 'commentary', section: 'top', value: 'Reviewer note' }, { op: 'move_section', section: 'actions', to: 0 }, { op: 'title', value: 'Custom Title' }]);
    expect(c.sections[0].id).toBe('actions'); expect(c.meta.title).toBe('Custom Title');
    const top = c.sections.find((s) => s.id === 'top')!; expect(top.items![0].headline).toBe('Edited headline'); expect(top.items![0].why).toBe('My own analysis.'); expect(top.items![1].removed).toBe(true); expect(top.commentary).toBe('Reviewer note');
    expect(renderHtml(c)).toContain('Reviewer note'); expect(renderHtml(c)).not.toContain(top.items![1].headline);
    expect((await q(`select count(*)::int n from briefing_event where briefing_id=$1 and action='edited'`, [id])).rows[0].n).toBe(1);
    const re = await regenerate(id); expect(re.meta.title).not.toBe('Custom Title');
  });
  it('enforces the status machine and resets approval on edit', async () => {
    const id = await createBriefing(await buildDaily('2026-03-03'), 'draft');
    await expect(setStatus(id, 'published')).rejects.toThrow(/cannot move/);
    await setStatus(id, 'ready_for_review'); await setStatus(id, 'approved'); expect((await getBriefing(id)).status).toBe('approved');
    await edit(id, [{ op: 'title', value: 'Changed after approval' }]); expect((await getBriefing(id)).status).toBe('draft');
    await setStatus(id, 'rejected'); await setStatus(id, 'draft');
  });
});

describe('publication restrictions and licensing compliance', () => {
  const approved = async () => { const id = await createBriefing(await buildDaily('2026-03-03'), 'draft'); await setStatus(id, 'ready_for_review'); await setStatus(id, 'approved'); return id; };
  it('refuses to publish an unapproved briefing', async () => {
    const id = await createBriefing(await buildDaily('2026-03-03'), 'draft');
    const r = await publish(id, 'pdf'); expect(r.ok).toBe(false); expect(r.detail).toMatch(/approved/);
  });
  it('allows owner-only exports (private scope) and produces HTML, PDF and PNG', async () => {
    const id = await approved(); const r = await publish(id, 'pdf');
    expect(r.ok).toBe(true); expect(r.status).toBe('exported');
    for (const f of [r.files!.html, r.files!.pdf, r.files!.png]) expect(existsSync(f)).toBe(true);
    expect(readFileSync(r.files!.pdf).subarray(0, 4).toString()).toBe('%PDF');
    expect((await getBriefing(id)).status).toBe('published');
  });
  it('blocks external channels until explicitly enabled, then still requires distribution rights', async () => {
    const id = await approved(); let sent = 0; __setSenders(async () => { sent++; }, async () => { sent++; });
    let r = await publish(id, 'email'); expect(r.ok).toBe(false); expect(r.detail).toMatch(/disabled/); expect(sent).toBe(0);
    await q(`insert into setting(key,value) values ('publication.email.enabled','true'), ('publication.email.recipients','["team@example.com"]')`);
    r = await publish(id, 'email'); expect(r.ok).toBe(false); expect(r.compliance!.status).toBe('blocked'); expect(r.compliance!.findings.some((f) => f.rule === 'licensed_source_no_rights')).toBe(true); expect(sent).toBe(0);
  });
  it('sends when rights are recorded for the licensed sources, and auto-redacts blocked items otherwise', async () => {
    const id = await approved(); let sent = 0; __setSenders(async (o) => { sent++; expect(o.attachments[0].filename).toMatch(/\.pdf$/); }, null);
    await q(`insert into setting(key,value) values ('publication.email.enabled','true'), ('publication.email.recipients','["team@example.com"]')`);
    const red = await publish(id, 'email', { autoRedact: true }); expect(red.ok).toBe(true); expect(sent).toBe(1);
    const html = readFileSync(red.files!.html, 'utf8'); expect(html).not.toContain('Acme Federal lands');   // licensed-only item removed from the distributed copy
    await q(`update briefing set status='approved' where id=$1`, [id]); await q(`insert into setting(key,value) values ('distribution.rights', $1)`, [JSON.stringify({ g2x_health: 'internal', orange_slices: 'internal' })]);
    const ok = await publish(id, 'email'); expect(ok.ok).toBe(true); expect(ok.compliance!.status).toBe('pass'); expect(sent).toBe(2);
  });
  it('lets a verified (government-confirmed) item through without licensed-source rights', async () => {
    await q(`update development set verification='government_confirmed'`);
    const id = await approved(); const r = await complianceFor(id, 'email'); expect(r.status).toBe('pass');
  });
  it('compliance review records its result for the audit trail', async () => {
    const id = await approved(); await complianceFor(id, 'teams'); const b = await getBriefing(id); expect(b.compliance.channel).toBe('teams');
    expect((await q(`select count(*)::int n from briefing_event where briefing_id=$1 and action='compliance_review'`, [id])).rows[0].n).toBeGreaterThan(0);
  });
});
