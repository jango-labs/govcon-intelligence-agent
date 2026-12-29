import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { simpleParser } from 'mailparser';
import { htmlToLines, parseEmailHtml } from '../../src/ingest/html.ts';
import { extractCandidates, parseMoney, findIds, normName } from '../../src/ingest/extract.ts';
import { cleanUrl, parseG2X, type NLine } from '../../src/ingest/newsletter.ts';
import { evaluateMessage } from '../../src/connectors/yahoo.ts';

const g2xHtml = readFileSync('tests/fixtures/synthetic-g2x.html', 'utf8');
const osHtml = readFileSync('tests/fixtures/synthetic-os.html', 'utf8');

describe('url cleaning', () => {
  it('unwraps Outlook SafeLinks', () => {
    expect(cleanUrl('https://nam02.safelinks.protection.outlook.com/?url=https%3A%2F%2Forangeslices.ai%2Fa%2F&data=x')).toBe('https://orangeslices.ai/a/');
  });
  it('leaves normal urls', () => expect(cleanUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1'));
});

describe('money and ids', () => {
  it('parses headline money with multipliers', () => {
    expect(parseMoney('lands $318M DHA')?.value).toBe(318e6);
    expect(parseMoney('wins $8B contract')?.value).toBe(8e9);
    expect(parseMoney('USCIS $100M+ APEX')?.value).toBe(100e6);
    expect(parseMoney('no money here')).toBeNull();
  });
  it('finds solicitation identifiers', () => {
    expect(findIds('VA QGenda On-Call - 36C10B26Q0837')).toContain('36C10B26Q0837');
    expect(findIds('FCC RFP: USAC Enterprise Data Platform - IT-26-148')).toContain('IT-26-148');
    expect(findIds('GAO B-424433.23 decision')).toContain('B-424433.23');
  });
  it('normalizes contractor names', () => {
    expect(normName('Leidos, Inc.')).toBe('leidos');
    expect(normName('The Hatcher Group')).toBe(normName('Hatcher Group'));
  });
});

describe('HTML email parsing (G2X-style)', () => {
  const parse = parseEmailHtml(g2xHtml, { from: 'G2X Health <admin@g2xchange.com>', subject: 'Health Daily Take', date: new Date('2026-03-03T14:44:00Z') })!;
  it('detects provider, class and edition', () => {
    expect(parse.provider).toBe('g2x'); expect(parse.editorialClass).toBe('Health'); expect(parse.sourceId).toBe('g2x_health'); expect(parse.editionDate).toBe('2026-03-03');
  });
  it('finds every editorial item and drops navigation/sponsor/unsubscribe', () => {
    const by = Object.fromEntries(['topics', 'awards', 'opps', 'moves'].map((s) => [s, parse.items.filter((i) => i.section === s).length]));
    expect(by).toEqual({ topics: 2, awards: 3, opps: 1, moves: 1 });
    expect(parse.items.some((i) => /unsubscribe|View All|Sponsor blurb/i.test(i.text))).toBe(false);
    expect(parse.items.every((i) => i.url && !/unsubscribe/.test(i.url))).toBe(true);
  });
  it('keeps the unlinked paragraph with its "More here" link as one item', () => {
    const t = parse.items.find((i) => /data summit/i.test(i.text))!;
    expect(t.url).toBe('https://track.example/t2');
  });
  it('extracts awards without inventing values', () => {
    const c = extractCandidates(parse).filter((x) => x.section === 'awards');
    expect(c[0]).toMatchObject({ awardee: 'Acme Federal', value: 52e6, agencyKeys: ['VA'], eventType: 'award', valueKind: 'headline_unspecified' });
    expect(c[1]).toMatchObject({ awardee: 'Contoso Systems', agencyKeys: ['CDC', 'HHS'] });
    expect(c[1].value).toBeUndefined();
    expect(c[2].eventType).toBe('modification');
  });
  it('extracts solicitation numbers from opportunity headlines', () => {
    const c = extractCandidates(parse).find((x) => x.section === 'opps')!;
    expect(c.identifiers).toContain('36C10B26Q0999'); expect(c.agencyKeys).toEqual(['VA']);
  });
});

describe('HTML email parsing (Orange Slices-style)', () => {
  const parse = parseEmailHtml(osHtml, { from: 'OrangeSlices <OSFreshSqueezedDaily@orangeslices.ai>', subject: 'OS Fresh Squeezed Daily', date: new Date('2026-03-03T13:12:00Z') })!;
  it('separates sections and drops the sponsor', () => {
    expect(parse.provider).toBe('orange_slices');
    expect(parse.items.filter((i) => i.section === 'gao')).toHaveLength(2);
    expect(parse.items.filter((i) => i.section === 'key_awards')).toHaveLength(2);
    expect(parse.items.some((i) => /sponsor/i.test(i.text))).toBe(false);
  });
  it('parses protests with status, value, identifiers and protester', () => {
    const c = extractCandidates(parse).filter((x) => x.eventType === 'protest');
    expect(c[0]).toMatchObject({ protestStatus: 'filed', value: 90e6, agencyKeys: ['CBP'] });
    expect(c[1]).toMatchObject({ protestStatus: 'dismissed', protester: 'Example Consulting' });
    expect(c[1].identifiers).toContain('70CTD026Q00000099');
  });
  it('parses key awards', () => {
    const c = extractCandidates(parse).filter((x) => x.section === 'key_awards');
    expect(c[0]).toMatchObject({ awardee: 'Acme Federal', value: 52e6 });
    expect(c[1]).toMatchObject({ awardee: 'Fabrikam', agencyKeys: ['NIH'] });
  });
});

describe('line adapter', () => {
  it('splits a paragraph at anchor boundaries', () => {
    const lines: NLine[] = htmlToLines('<p>Intro text <a href="https://x.test/a">Read more</a> tail</p>');
    expect(lines.map((l) => [l.text, l.links.length])).toEqual([['Intro text', 0], ['Read more', 1], ['tail', 0]]);
  });
  it('parseG2X tolerates a missing edition date', () => {
    expect(parseG2X([{ text: 'Trending Awards', links: [] }, { text: 'Foo wins $5M DOT Bar task', links: ['https://x.test/1'] }]).warnings).toContain('edition date not found');
  });
});

describe('mailbox sender verification', () => {
  const cfg = { allowlist: ['g2xchange.com', 'orangeslices.ai'], trustedForwarders: ['me@example.com'] };
  const eml = (from: string, auth: string, body = '<p>hi</p>') => `From: ${from}\r\nTo: a@b.c\r\nSubject: Health Daily Take\r\nMessage-ID: <1@x>\r\nDate: Tue, 3 Mar 2026 09:00:00 -0500\r\nAuthentication-Results: mx.test; ${auth}\r\nContent-Type: text/html\r\n\r\n${body}`;
  it('accepts allow-listed sender with DKIM pass', async () => {
    const m = await simpleParser(eml('G2X <admin@g2xchange.com>', 'dkim=pass header.d=g2xchange.com'));
    expect(evaluateMessage(m, cfg).accept).toBe(true);
  });
  it('rejects spoofed sender without matching DKIM', async () => {
    const m = await simpleParser(eml('G2X <admin@g2xchange.com>', 'dkim=pass header.d=evil.example'));
    expect(evaluateMessage(m, cfg).accept).toBe(false);
  });
  it('rejects a lookalike signing domain and accepts a real subdomain', async () => {
    const from = 'News <admin@news.example>', allow = { ...cfg, allowlist: ['news.example'] };
    for (const auth of ['dkim=pass header.d=notnews.example', 'dkim=pass header.d=news.example.evil.example', 'spf=pass smtp.mailfrom=bounce@notnews.example', 'spf=pass smtp.mailfrom=news.example.evil.example'])
      expect(evaluateMessage(await simpleParser(eml(from, auth)), allow).accept, auth).toBe(false);
    for (const auth of ['dkim=pass header.d=mail.news.example', 'dkim=pass header.i=@news.example', 'dkim=pass header.i=news@news.example', 'spf=pass smtp.mailfrom=bounce@news.example'])
      expect(evaluateMessage(await simpleParser(eml(from, auth)), allow).accept, auth).toBe(true);
  });
  it('ignores an Authentication-Results header the sender added', async () => {
    const m = await simpleParser(eml('G2X <admin@g2xchange.com>', 'dkim=fail header.d=g2xchange.com\r\nAuthentication-Results: forged; dkim=pass header.d=g2xchange.com'));
    expect(evaluateMessage(m, cfg).accept).toBe(false);
  });
  it('rejects forwarded mail when the forwarder itself does not verify', async () => {
    const fwd = cfg.trustedForwarders[0], dom = fwd.split('@')[1];
    const body = '<p>From: OrangeSlices &lt;OSFreshSqueezedDaily@orangeslices.ai&gt;<br>stuff</p>';
    for (const auth of [`dkim=fail header.d=${dom}`, 'dkim=pass header.d=evil.example'])
      expect(evaluateMessage(await simpleParser(eml(fwd, auth, body)), cfg).accept, auth).toBe(false);
  });
  it('rejects unknown senders', async () => {
    const m = await simpleParser(eml('x@evil.example', 'dkim=pass header.d=evil.example'));
    expect(evaluateMessage(m, cfg)).toMatchObject({ accept: false });
  });
  it('accepts trusted forwarder only when the original allow-listed sender is present', async () => {
    const ok = await simpleParser(eml('me@example.com', 'dkim=pass header.d=example.com', '<p>---------- Forwarded message ---------<br>From: OrangeSlices &lt;OSFreshSqueezedDaily@orangeslices.ai&gt;<br>stuff</p>'));
    expect(evaluateMessage(ok, cfg)).toMatchObject({ accept: true, forwarded: true });
    const bad = await simpleParser(eml('me@example.com', 'dkim=pass header.d=example.com', '<p>From: scam@evil.example</p>'));
    expect(evaluateMessage(bad, cfg).accept).toBe(false);
  });
});
