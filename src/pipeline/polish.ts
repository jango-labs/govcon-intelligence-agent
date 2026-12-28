// Presentation pass for the daily workbook: a consistent title band, header styling, readable body type, zebra rows, priority/status colouring and print setup.
// It never moves, adds or removes data cells (tests and downstream readers rely on the fixed positions); it only changes how cells look.
import type ExcelJS from 'exceljs';

const NAVY = 'FF1F3A5F', TEAL = 'FF0F766E', INK = 'FF1F2937', MUTED = 'FF6B7280', LINE = 'FFE1E6ED', ZEBRA = 'FFF7F9FC';
const fill = (argb: string): ExcelJS.Fill => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const cfFill = (argb: string) => ({ fill: { type: 'pattern' as const, pattern: 'solid' as const, bgColor: { argb } } });

export interface PolishOpts {
  title: string; subtitle: string; description: string; lastCol: number; headerRow?: number; firstData?: number; lastData?: number;
  zebra?: boolean; table?: boolean;                       // table = the sheet's rows are an Excel table (it already stripes its own rows)
  priorityCol?: number; classCol?: number; scoreCol?: number; statusCol?: number; landscape?: boolean;
}

export function polishSheet(ws: ExcelJS.Worksheet, o: PolishOpts) {
  const last = o.lastCol;
  // title band: navy title, teal subtitle strip, muted licence note, one-line "how to read this sheet"
  for (let c = 1; c <= last; c++) { ws.getCell(1, c).fill = fill(NAVY); ws.getCell(2, c).fill = fill(TEAL); }
  const t = ws.getCell(1, 1); t.value = o.title; t.font = { name: 'Calibri', bold: true, size: 18, color: { argb: 'FFFFFFFF' } }; t.alignment = { vertical: 'middle', indent: 1, wrapText: false }; ws.getRow(1).height = 36;
  const s = ws.getCell(2, 1); s.value = o.subtitle; s.font = { name: 'Calibri', size: 10, color: { argb: 'FFFFFFFF' } }; s.alignment = { vertical: 'middle', indent: 1, wrapText: false }; ws.getRow(2).height = 22;
  ws.getCell(3, 1).font = { name: 'Calibri', size: 8, italic: true, color: { argb: MUTED } }; ws.getCell(3, 1).alignment = { indent: 1 };
  const d = ws.getCell(4, 1); d.value = o.description; d.font = { name: 'Calibri', size: 10, color: { argb: INK } }; d.alignment = { vertical: 'middle', indent: 1, wrapText: false }; ws.getRow(4).height = 22;
  ws.views = [{ ...(ws.views?.[0] ?? {}), showGridLines: false }];

  const hr = o.headerRow ?? 5; const first = o.firstData ?? hr + 1; const lastRow = o.lastData ?? ws.rowCount;
  if (o.headerRow !== 0) {
    const row = ws.getRow(hr); row.height = 34;
    for (let c = 1; c <= last; c++) { const cell = row.getCell(c); cell.font = { name: 'Calibri', bold: true, size: 10, color: { argb: 'FFFFFFFF' } }; cell.fill = fill(NAVY); cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true }; cell.border = { bottom: { style: 'medium', color: { argb: TEAL } } }; }
  }
  for (let r = first; r <= lastRow; r++) {
    const row = ws.getRow(r); let any = false;
    for (let c = 1; c <= last; c++) {
      const cell = row.getCell(c); if (cell.value != null && cell.value !== '') any = true;
      const f = cell.font ?? {}; cell.font = { ...f, name: 'Calibri', size: 10, color: f.color ?? { argb: INK } };
      const al = cell.alignment ?? {}; cell.alignment = { vertical: 'top', ...al, horizontal: al.horizontal ?? (typeof cell.value === 'number' || cell.value instanceof Date ? 'right' : undefined) };
      cell.border = { bottom: { style: 'thin', color: { argb: LINE } } };
      if (o.zebra && !o.table && (r - first) % 2 === 1 && !cell.fill) cell.fill = fill(ZEBRA);
    }
    if (!any && r > first) break;
  }
  const endRow = Math.max(first, lastRow);
  const cfRange = (col: number) => `${ws.getColumn(col).letter}${first}:${ws.getColumn(col).letter}${Math.max(first, endRow)}`;
  let pri = 1;
  const text = (col: number, txt: string, argb: string, fontArgb: string) => ws.addConditionalFormatting({ ref: cfRange(col), rules: [{ type: 'containsText', operator: 'containsText', text: txt, priority: pri++, style: { ...cfFill(argb), font: { bold: true, color: { argb: fontArgb } } } } as any] });
  if (o.priorityCol) { text(o.priorityCol, 'High', 'FFD1FAE5', 'FF065F46'); text(o.priorityCol, 'Medium', 'FFFEF3C7', 'FF92400E'); text(o.priorityCol, 'Low', 'FFE5E7EB', 'FF374151'); text(o.priorityCol, 'Watch', 'FFF3F4F6', 'FF6B7280'); }
  if (o.classCol) { text(o.classCol, 'Confirmed', 'FFD1FAE5', 'FF065F46'); text(o.classCol, 'Likely', 'FFDBEAFE', 'FF1E40AF'); text(o.classCol, 'Possible', 'FFFEF3C7', 'FF92400E'); text(o.classCol, 'no follow-on', 'FFFEE2E2', 'FF991B1B'); }
  if (o.statusCol) { const eq = (txt: string, argb: string, fontArgb: string) => ws.addConditionalFormatting({ ref: cfRange(o.statusCol!), rules: [{ type: 'cellIs', operator: 'equal', formulae: [`"${txt}"`], priority: pri++, style: { ...cfFill(argb), font: { bold: true, color: { argb: fontArgb } } } } as any] });
    eq('OK', 'FFD1FAE5', 'FF065F46'); eq('PARTIAL', 'FFFEF3C7', 'FF92400E'); eq('FAILED', 'FFFEE2E2', 'FF991B1B'); eq('SKIPPED', 'FFF3F4F6', 'FF6B7280'); }
  if (o.scoreCol && endRow >= first) ws.addConditionalFormatting({ ref: cfRange(o.scoreCol), rules: [{ type: 'dataBar', priority: pri++, cfvo: [{ type: 'num', value: 0 }, { type: 'num', value: 100 }], color: { argb: 'FF5EA9A3' } } as any] });

  ws.pageSetup = { orientation: o.landscape === false ? 'portrait' : 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 1 as any, margins: { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 }, printTitlesRow: o.headerRow === 0 ? undefined : `${hr}:${hr}` };
  ws.headerFooter = { oddFooter: '&L&8GovCon Pipeline — internal use only&C&8&A&R&8Page &P of &N' };
}

/** Executive Summary: the dashboard image owns the top; this tidies the cell tables below it. */
export function polishExecTables(ws: ExcelJS.Worksheet, fromRow: number) {
  const NAVY_F = 'FF1F3A5F';
  for (let r = fromRow; r <= ws.rowCount; r++) {
    const row = ws.getRow(r); const a = row.getCell(1); const v = a.value;
    const isHeader = (a.fill as any)?.fgColor?.argb === TEAL || (a.fill as any)?.fgColor?.argb === NAVY_F;
    const isSection = a.font?.bold && a.font?.size === 12;
    if (isSection) { for (let c = 1; c <= 6; c++) row.getCell(c).border = { bottom: { style: 'medium', color: { argb: TEAL } } }; row.height = 24; a.alignment = { vertical: 'middle' }; continue; }
    if (isHeader) { for (let c = 1; c <= 3; c++) { const cell = row.getCell(c); if (cell.value != null) { cell.alignment = { vertical: 'middle', horizontal: c === 1 ? 'left' : 'center', wrapText: true, indent: c === 1 ? 1 : 0 }; } } continue; }
    if (v != null && v !== '') for (let c = 1; c <= 3; c++) { const cell = row.getCell(c); const f = cell.font ?? {}; cell.font = { ...f, name: 'Calibri', size: 10, color: f.color ?? { argb: INK } }; cell.border = { bottom: { style: 'thin', color: { argb: LINE } } }; cell.alignment = { vertical: 'top', ...(cell.alignment ?? {}), horizontal: c > 1 && (typeof cell.value === 'number') ? 'center' : cell.alignment?.horizontal }; }
  }
  ws.pageSetup = { orientation: 'portrait', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 1 as any, margins: { left: 0.4, right: 0.4, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 } };
  ws.headerFooter = { oddFooter: '&L&8GovCon Pipeline — internal use only&C&8&A&R&8Page &P of &N' };
}
