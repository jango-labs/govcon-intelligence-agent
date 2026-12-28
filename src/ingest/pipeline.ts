// Newsletter ingestion pipeline: raw → restricted storage → parse → extract → consolidate → classify/score.
import { mkdir, writeFile, chmod } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { simpleParser } from 'mailparser';
import { extractPdfLines } from './pdf.ts';
import { toNLines, parseG2X, parseOrangeSlices, type NewsletterParse } from './newsletter.ts';
import { parseEmailHtml, detectProvider } from './html.ts';
import { extractCandidates } from './extract.ts';
import { registerSourceDocument, ingestCandidates, type IngestStats } from '../intel/store.ts';
import { q } from '../db/pool.ts';
import { logger } from '../util/log.ts';

export const STATE_DIR = process.env.FIH_STATE_DIR ?? join(homedir(), 'FedIntelState');

export interface IngestResult { sourceId: string; edition?: string; docId: number; items: number; stats: IngestStats; warnings: string[]; stored?: string; duplicateDocument: boolean }

async function keepRaw(): Promise<boolean> {
  const r = await q(`select value from setting where key='storage.keep_raw'`);
  return r.rows[0]?.value !== false;                       // default: keep originals in restricted storage
}

async function storeRaw(sourceId: string, edition: string | undefined, data: Buffer | string, ext: string): Promise<string | undefined> {
  if (!(await keepRaw())) return undefined;
  const dir = join(STATE_DIR, 'raw', sourceId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const buf = typeof data === 'string' ? Buffer.from(data) : data;
  const file = join(dir, `${edition ?? 'undated'}-${createHash('sha256').update(buf).digest('hex').slice(0, 10)}.${ext}`);
  await writeFile(file, buf, { mode: 0o600 });
  await chmod(file, 0o600);
  return file;
}

async function finish(parse: NewsletterParse, opts: { externalId?: string; title?: string; storagePath?: string }): Promise<IngestResult> {
  const prior = await q(`select id from source_document where source_id=$1 and external_id=$2`, [parse.sourceId, opts.externalId ?? `${parse.sourceId}:${parse.editionDate ?? 'unknown'}`]);
  const docId = await registerSourceDocument(parse, opts);
  const cands = extractCandidates(parse);
  const stats = await ingestCandidates(cands, docId);
  await q(`update source set last_attempt_at=now(), last_success_at=now(), last_error=null, consecutive_failures=0 where id=$1`, [parse.sourceId]);
  logger.info('newsletter ingested', { source: parse.sourceId, edition: parse.editionDate, parsed: parse.items.length, ...stats });
  return { sourceId: parse.sourceId, edition: parse.editionDate, docId, items: parse.items.length, stats, warnings: parse.warnings, stored: opts.storagePath, duplicateDocument: !!prior.rowCount };
}

export async function ingestPdf(path: string, hint?: { sourceId?: string }): Promise<IngestResult> {
  const { readFile } = await import('node:fs/promises');
  const lines = toNLines(await extractPdfLines(path));
  const isOS = lines.some((l) => /OrangeSlices|Orange Slices/i.test(l.text)) && !lines.some((l) => /Daily Take/i.test(l.text));
  const parse = isOS ? parseOrangeSlices(lines) : parseG2X(lines, hint);
  const stored = await storeRaw(parse.sourceId, parse.editionDate, await readFile(path), 'pdf');
  return finish(parse, { externalId: `pdf:${parse.sourceId}:${parse.editionDate}`, title: `${parse.sourceId} ${parse.editionDate ?? ''}`, storagePath: stored });
}

export interface EmailMeta { from: string; subject?: string; date?: Date; messageId?: string }
export async function ingestHtmlEmail(html: string, meta: EmailMeta): Promise<IngestResult | null> {
  const parse = parseEmailHtml(html, meta);
  if (!parse) return null;
  const stored = await storeRaw(parse.sourceId, parse.editionDate, html, 'html');
  return finish(parse, { externalId: meta.messageId ?? `email:${parse.sourceId}:${parse.editionDate}`, title: meta.subject, storagePath: stored });
}

export async function ingestEml(buf: Buffer): Promise<IngestResult | null> {
  const m = await simpleParser(buf);
  const from = m.from?.value[0]?.address ?? m.from?.text ?? '';
  const html = (typeof m.html === 'string' ? m.html : '') || '';
  if (!html) return null;
  return ingestHtmlEmail(html, { from: `${m.from?.text ?? from}`, subject: m.subject, date: m.date ?? undefined, messageId: m.messageId });
}
void detectProvider;
