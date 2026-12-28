// HTML email → NLine[] adapter (same line/link model as the PDF adapter) and provider detection.
import * as cheerio from 'cheerio';
import type { NLine, NewsletterParse } from './newsletter.ts';
import { parseG2X, parseOrangeSlices, cleanUrl } from './newsletter.ts';

const BLOCK = new Set(['p', 'div', 'td', 'th', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'table', 'ul', 'ol', 'section', 'article', 'blockquote', 'center', 'body']);

export function htmlToLines(html: string): NLine[] {
  const $ = cheerio.load(html);
  $('script, style, head, noscript, title').remove();
  $('[style*="display:none"], [style*="display: none"], [hidden], [style*="mso-hide:all"]').remove();
  $('img').each((_, el) => { const alt = $(el).attr('alt'); $(el).replaceWith(alt && alt.length > 3 ? ` ${alt} ` : ' '); });
  $('br').replaceWith('\n');
  const lines: NLine[] = [];
  const cur: { text: string; links: string[] } = { text: '', links: [] };
  const flush = () => {
    const t = cur.text.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();
    if (t) lines.push({ text: t, links: [...new Set(cur.links)] });
    cur.text = ''; cur.links = [];
  };
  const walk = (node: any, link?: string) => {
    if (node.type === 'text') {
      const parts = (node.data as string).split('\n');
      parts.forEach((part, i) => {
        if (i > 0) flush();
        const t = part.replace(/\s+/g, ' ');
        if (!t.trim() && !cur.text) return;
        cur.text += t;
        if (link && t.trim()) cur.links.push(cleanUrl(link));
      });
      return;
    }
    if (node.type !== 'tag') return;
    const name = node.name.toLowerCase();
    const isBlock = BLOCK.has(name);
    if (isBlock) flush();
    if (name === 'a' && node.attribs?.href) {
      // split the line at anchor boundaries so unlinked lead-in text and linked call-to-action stay separate segments
      flush();
      for (const ch of node.children ?? []) walk(ch, node.attribs.href);
      flush();
      return;
    }
    for (const ch of node.children ?? []) walk(ch, link);
    if (isBlock) flush();
  };
  for (const el of $('body').length ? $('body').toArray() : $.root().toArray()) walk(el);
  flush();
  return lines;
}

export type Provider = 'g2x' | 'orange_slices' | 'unknown';
export function detectProvider(from: string, subject = '', body = ''): Provider {
  const f = from.toLowerCase();
  if (/g2xchange\.com|g2x\.com/.test(f) || /(Health|FedCiv|Defense) Daily Take/i.test(subject)) return 'g2x';
  if (/orangeslices\.ai/.test(f) || /fresh squeezed/i.test(subject + body.slice(0, 2000))) return 'orange_slices';
  return 'unknown';
}

export function parseEmailHtml(html: string, meta: { from: string; subject?: string; date?: Date }): NewsletterParse | null {
  const provider = detectProvider(meta.from, meta.subject ?? '', html);
  if (provider === 'unknown') return null;
  const lines = htmlToLines(html);
  const parse = provider === 'g2x' ? parseG2X(lines) : parseOrangeSlices(lines);
  // header values are authoritative for dates/sender when the body lacks them
  if (meta.date) {
    const iso = meta.date.toISOString();
    parse.sentAt ??= iso.slice(0, 16);
    parse.editionDate ??= iso.slice(0, 10);
  }
  if (provider === 'g2x' && !parse.editorialClass) {
    const m = /(Health|FedCiv|Defense)/i.exec(`${meta.subject ?? ''} ${meta.from}`);
    if (m) { parse.editorialClass = (m[1][0].toUpperCase() + m[1].slice(1).toLowerCase()).replace('Fedciv', 'FedCiv') as any; parse.sourceId = ({ Health: 'g2x_health', FedCiv: 'g2x_fedciv', Defense: 'g2x_defense' } as any)[parse.editorialClass!]; }
  }
  parse.sender ??= meta.from;
  return parse;
}
