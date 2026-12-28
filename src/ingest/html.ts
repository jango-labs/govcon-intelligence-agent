// HTML email → NLine[] adapter (same line/link model as the PDF adapter) and provider detection.
import { parse } from 'parse5';
import type { NLine, NewsletterParse } from './newsletter.ts';
import { parseG2X, parseOrangeSlices, cleanUrl } from './newsletter.ts';

const BLOCK = new Set(['p', 'div', 'td', 'th', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'table', 'ul', 'ol', 'section', 'article', 'blockquote', 'center', 'body']);

const SKIP = new Set(['script', 'style', 'head', 'noscript', 'title']);
const attr = (n: any, name: string): string | undefined => n.attrs?.find((a: { name: string }) => a.name === name)?.value;
const hidden = (n: any) => attr(n, 'hidden') !== undefined || /display: ?none|mso-hide:all/.test(attr(n, 'style') ?? '');

export function htmlToLines(html: string): NLine[] {
  const lines: NLine[] = [];
  const cur: { text: string; links: string[] } = { text: '', links: [] };
  const flush = () => {
    const t = cur.text.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();
    if (t) lines.push({ text: t, links: [...new Set(cur.links)] });
    cur.text = ''; cur.links = [];
  };
  const walk = (node: any, link?: string) => {
    if (node.nodeName === '#text') {
      const parts = (node.value as string).split('\n');
      parts.forEach((part, i) => {
        if (i > 0) flush();
        const t = part.replace(/\s+/g, ' ');
        if (!t.trim() && !cur.text) return;
        cur.text += t;
        if (link && t.trim()) cur.links.push(cleanUrl(link));
      });
      return;
    }
    if (!node.tagName) { for (const ch of node.childNodes ?? []) walk(ch, link); return; }   // document root; comments have no children
    const name = node.tagName.toLowerCase();
    if (SKIP.has(name) || hidden(node)) return;
    if (name === 'br') return flush();
    if (name === 'img') { const alt = attr(node, 'alt'); walk({ nodeName: '#text', value: alt && alt.length > 3 ? ` ${alt} ` : ' ' }, link); return; }
    const isBlock = BLOCK.has(name);
    if (isBlock) flush();
    const href = name === 'a' ? attr(node, 'href') : undefined;
    if (href) {
      // split the line at anchor boundaries so unlinked lead-in text and linked call-to-action stay separate segments
      flush();
      for (const ch of node.childNodes ?? []) walk(ch, href);
      flush();
      return;
    }
    for (const ch of node.childNodes ?? []) walk(ch, link);
    if (isBlock) flush();
  };
  walk(parse(html));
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
