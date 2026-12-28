// Extracts text lines and hyperlink annotations from a PDF (newsletter printed to PDF).
// Each line carries the URLs of link annotations whose rectangles overlap its text runs.
import { readFile } from 'node:fs/promises';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

export interface PdfLine { page: number; y: number; x: number; text: string; links: string[]; size: number }

export async function extractPdfLines(path: string): Promise<PdfLine[]> {
  const data = new Uint8Array(await readFile(path));
  const doc = await getDocument({ data, useSystemFonts: true, verbosity: 0 }).promise;
  const out: PdfLine[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    const anns = (await page.getAnnotations()).filter((a: any) => a.subtype === 'Link' && a.url);
    type Run = { str: string; x: number; y: number; w: number; h: number; links: string[] };
    const runs: Run[] = [];
    for (const it of tc.items as any[]) {
      if (!it.str) continue;
      const x = it.transform[4], y = it.transform[5], w = it.width, h = it.height || Math.abs(it.transform[3]);
      const links: string[] = [];
      for (const a of anns) {
        const [x1, y1, x2, y2] = a.rect as number[];
        const cx = x + w / 2, cy = y + h / 2;
        if (cx >= Math.min(x1, x2) - 1 && cx <= Math.max(x1, x2) + 1 && cy >= Math.min(y1, y2) - 1 && cy <= Math.max(y1, y2) + 1) links.push(a.url);
      }
      runs.push({ str: it.str, x, y, w, h, links });
    }
    // group runs into lines by y (tolerance), sort by x
    runs.sort((a, b) => b.y - a.y || a.x - b.x);
    const lines: Run[][] = [];
    for (const r of runs) {
      const last = lines[lines.length - 1];
      if (last && Math.abs(last[0].y - r.y) < 2.5) last.push(r); else lines.push([r]);
    }
    for (const l of lines) {
      l.sort((a, b) => a.x - b.x);
      let text = '';
      let prevEnd = -1;
      for (const r of l) {
        if (prevEnd >= 0 && r.x - prevEnd > 1.5 && !text.endsWith(' ') && !r.str.startsWith(' ')) text += ' ';
        text += r.str; prevEnd = r.x + r.w;
      }
      const links = [...new Set(l.flatMap((r) => r.links))];
      out.push({ page: p, y: l[0].y, x: l[0].x, text: text.replace(/\s+/g, ' ').trim(), links, size: Math.max(...l.map((r) => r.h)) });
    }
  }
  return out.filter((l) => l.text);
}
