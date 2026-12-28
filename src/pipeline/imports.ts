// Imported lists: user-supplied workbooks (e.g. a GovWin task-order export) stored once and replayed into every daily pipeline pull.
// Rows are contract/task-order records, so they enter as "contract expiring — no follow-on identified" candidates with the incumbent filled from the list;
// the list's spending figure is kept as an unverified note and official obligations are filled from FPDS by the normal verification step.
import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { q } from '../db/pool.ts';
import { normalizeOrg } from './scope.ts';
import { toDate } from './normalize.ts';
import type { Candidate } from './types.ts';

const cell = (v: unknown): unknown => (v && typeof v === 'object' && !(v instanceof Date) ? (v as any).text ?? (v as any).result ?? null : v);
const dateOf = (v: unknown): string | null => { if (v instanceof Date) return v.toISOString().slice(0, 10); const s = String(v ?? '').replace(/"/g, '').trim(); return toDate(s); };
const num = (v: unknown): number | null => { const n = Number(String(v ?? '').replace(/[$,\s]/g, '')); return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : null; };
const str = (v: unknown) => { const t = String(v ?? '').trim(); return t || undefined; };

export async function importWorkbook(path: string, name?: string): Promise<{ id: number; rows: number; created: boolean }> {
  const buf = await readFile(path); const sha = createHash('sha256').update(buf).digest('hex');
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf as any); const ws = wb.worksheets[0]; if (!ws) throw new Error('the workbook has no sheets');
  const head = (ws.getRow(1).values as unknown[]).slice(1).map((h) => String(cell(h) ?? '').trim());
  const need = ['Task Order / BPA Number', 'Task Order Name']; for (const n of need) if (!head.includes(n)) throw new Error(`expected column "${n}" is missing`);
  const rows: { no: number; piid: string; payload: Record<string, unknown> }[] = [];
  ws.eachRow((r, i) => { if (i === 1) return; const o: Record<string, unknown> = {}; head.forEach((h, k) => { const v = cell((r.values as unknown[])[k + 1]); if (v !== null && v !== undefined && v !== '') o[h] = v instanceof Date ? v.toISOString() : v; }); const piid = str(o['Task Order / BPA Number']); if (piid) rows.push({ no: i, piid, payload: o }); });
  const ex = (await q(`select id from pipeline_import where sha256=$1`, [sha])).rows[0];
  if (ex) return { id: ex.id, rows: rows.length, created: false };
  const id = (await q(`insert into pipeline_import(name, filename, sha256, row_count) values ($1,$2,$3,$4) returning id`, [name ?? basename(path).replace(/\.xlsx$/i, ''), basename(path), sha, rows.length])).rows[0].id;
  for (const r of rows) await q(`insert into pipeline_import_row(import_id, row_no, piid, payload) values ($1,$2,$3,$4) on conflict do nothing`, [id, r.no, r.piid, JSON.stringify(r.payload)]);
  return { id, rows: rows.length, created: true };
}

export function candidateFromRow(p: Record<string, any>, importName: string): Candidate | null {
  const piid = str(p['Task Order / BPA Number']); if (!piid) return null;
  const org = normalizeOrg(str(p['Buying Org: Level 1']), str(p['Buying Org: Level 2']));
  const name = str(p['Task Order Name']) ?? piid; const desc = str(p['Description']);
  const exp = dateOf(p['Task Order Ultimate Expiration Date']); const start = dateOf(p['Task Order Start Date']); const lastOrder = dateOf(p['Task Order Last Date to Order']);
  const ceiling = num(p['Task Order Ceiling Value ($K)']), spend = num(p['Task Order Spending to Date ($K)']);
  const naics = /^\d{4,6}/.exec(String(p['NAICS'] ?? ''))?.[0];
  const note = str(p['Review Notes']); const overlap = /overlap/i.test(String(p['Comparison Result'] ?? ''));
  return {
    source: 'imported_list', sourceId: piid, piid, title: `Contract expiring: ${name.slice(0, 120)}`, description: desc && desc !== name ? desc : name,
    department: org.department, agency: org.agency || String(p['Buying Org: Level 1'] ?? ''), subagency: org.subagency || String(p['Buying Org: Level 2'] ?? ''),
    naics, setAside: str(p['Set-Aside Type'])?.replace(/\.$/, ''), status: `Task order ${String(p['Task Order Status'] ?? '').toLowerCase()} (contract ${String(p['Contract Status'] ?? '').toLowerCase()}); ultimate expiration ${exp ?? 'unknown'}`, stage: 'expiring',
    vehicle: str(p['Contract Vehicle / Program']), solBasis: 'unknown', awardBasis: 'unknown',
    incumbent: { name: str(p['Contractors']), piid, parentVehicle: str(p['Contract Vehicle / Program']), value: ceiling == null ? null : ceiling * 1000, valueType: 'task order ceiling (supplied GovWin export, $K × 1,000; not obligations)', awardDate: start ?? undefined, endDate: exp ?? undefined,
      optionsRemaining: lastOrder ? `last date to order ${lastOrder}` : undefined, spendingToDate: spend == null ? null : spend * 1000, source: 'GovWin export (imported list)' },
    classHint: 'expiring_no_followon', classEvidence: `task order from the supplied list "${importName}" approaching ultimate expiration (${exp ?? 'unknown'}); no solicitation, forecast or notice citing it was found`,
    other: [overlap ? `Import review note (possible program overlap): ${note}` : null, `Supplied list: ${importName}`, spend != null ? `Spending to date per list: $${Math.round(spend * 1000).toLocaleString('en-US')} (unverified; official obligations come from FPDS)` : null].filter(Boolean).join(' • '),
    userRelevant: String(p['Keyword Mentioned'] ?? '').trim().toUpperCase() === 'Y', raw: p,
  };
}

export async function loadImportCandidates(): Promise<{ candidates: Candidate[]; lists: { id: number; name: string; rows: number; importedAt: string }[] }> {
  const lists = (await q(`select id, name, imported_at, row_count from pipeline_import where enabled order by id`)).rows;
  const out = new Map<string, Candidate>();
  for (const l of lists) for (const r of (await q(`select payload from pipeline_import_row where import_id=$1 order by row_no`, [l.id])).rows) { const c = candidateFromRow(r.payload, l.name); if (c && !out.has(c.sourceId)) out.set(c.sourceId, c); }
  return { candidates: [...out.values()], lists: lists.map((l: any) => ({ id: l.id, name: l.name, rows: l.row_count, importedAt: new Date(l.imported_at).toISOString() })) };
}
