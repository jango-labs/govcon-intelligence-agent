// Newsletter structure parser (G2X Daily Takes, Orange Slices Fresh Squeezed Daily).
// Input is a provider-neutral list of lines with link URLs (produced from a PDF print or an HTML email).
// Output is sectioned items with cleaned article URLs. Advertising, sponsorship, navigation and
// subscription boilerplate are dropped here so downstream code only sees editorial candidates.
import type { PdfLine } from './pdf.ts';

export interface NLine { text: string; links: string[] }
export type SectionId =
  | 'topics' | 'awards' | 'opps' | 'events' | 'jobs' | 'moves'                         // G2X
  | 'buzz' | 'insider' | 'teaming' | 'event_news' | 'gao' | 'hot_takes' | 'juice'      // Orange Slices
  | 'key_awards' | 'presses' | 'solicitations' | 'sponsored' | 'other';

export interface NItem {
  section: SectionId;
  title: string;            // headline as published (paraphrase-free: first line/anchor text)
  text: string;             // full joined text of the item
  url?: string;             // cleaned destination (tracking wrappers resolved where possible)
  rawUrl?: string;
  extraUrls: string[];
}
export interface NewsletterParse {
  provider: 'g2x' | 'orange_slices';
  sourceId: string;
  editorialClass?: 'Health' | 'FedCiv' | 'Defense';
  editionDate?: string;     // YYYY-MM-DD
  sentAt?: string;
  sender?: string;
  outlook?: string;
  items: NItem[];
  dropped: { reason: string; text: string }[];
  warnings: string[];
}

// ───────── helpers ─────────
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}\u{2B50}\u{2B06}]/gu;
export const stripEmoji = (s: string) => s.replace(EMOJI, '').replace(/\s+/g, ' ').trim();

/** Remove Outlook SafeLinks wrapping; leave mailchimp/other click-trackers intact (they are resolved lazily and never for unsubscribe links). */
export function cleanUrl(u: string): string {
  let cur = u;
  for (let i = 0; i < 3; i++) {
    try {
      const p = new URL(cur);
      if (/safelinks\.protection\.outlook\.com$/i.test(p.hostname)) { const inner = p.searchParams.get('url'); if (inner) { cur = inner; continue; } }
    } catch { /* not a URL */ }
    break;
  }
  return cur;
}

const JUNK_URL = /unsubscribe|\/profile\?|list-manage\.com\/(unsubscribe|profile|forward)|manage-preferences|mailto:|tel:|view-in-browser|forward-to-a-friend|\/preferences/i;
export const isJunkUrl = (u: string) => JUNK_URL.test(u);

function joinLines(parts: string[]): string {
  let out = '';
  for (const p of parts) {
    if (!out) { out = p; continue; }
    // hyphenated identifiers wrapped across lines ("SARSAT-OMS-" + "SSN") rejoin without a space
    if (/[A-Za-z0-9]-$/.test(out) && /^[A-Z0-9]/.test(p) && !/ -$/.test(out)) out += p; else out += ' ' + p;
  }
  return out.trim();
}

export function toNLines(lines: PdfLine[]): NLine[] {
  return lines.map((l) => ({ text: l.text, links: l.links.map(cleanUrl) }));
}

// ───────── generic grouping ─────────
const CTA = /\b(Details here|Listen here|Read on here|More here|Meet them here)\.?$/i;
interface Group { lines: string[]; url?: string; allUrls: string[] }

/** Group consecutive lines that carry the same first link into one item (wrapped headlines). */
function groupByLink(lines: NLine[]): { linked: Group[]; unlinkedBefore: string[][] } {
  const linked: Group[] = [];
  const unlinkedBefore: string[][] = [];
  let pending: string[] = [];
  for (const l of lines) {
    const url = l.links.find((u) => !isJunkUrl(u));
    if (!url) { pending.push(l.text); continue; }
    const last = linked[linked.length - 1];
    if (last && last.url === url && pending.length === 0) { last.lines.push(l.text); continue; }
    // "intro text ... Read on here." — only the closing call-to-action is hyperlinked
    const lead = pending.length > 0 && CTA.test(l.text) ? pending : [];
    linked.push({ lines: [...lead, l.text], url, allUrls: l.links.filter((x) => !isJunkUrl(x)) });
    unlinkedBefore.push(lead.length ? [] : pending);
    pending = [];
  }
  return { linked, unlinkedBefore };
}

// ───────── G2X ─────────
const G2X_HEAD: Record<string, SectionId> = {
  'trending topics': 'topics', 'trending awards': 'awards', 'trending opps': 'opps', 'trending events': 'events',
  'trending jobs/talent': 'jobs', 'trending industry moves': 'moves',
};
const G2X_AD_LINE = [
  /^GovCon intelligence for every growth workflow/i, /^GovCon MCP connects ChatGPT/i, /^Connect your agent/i,
  /^Research and qualify with Lumen/i, /^Lumen is G2X/i, /^Open Lumen/i, /^The Daily Take sponsor/i,
  /^2027 Daily Take Sponsorship/i, /^Interested in getting your organization/i, /^Have news to share/i,
  /^Intelligence is everywhere/i, /^The intelligence and execution layer/i, /^Research, capture, partner/i, /^Explore G2X/i,
  /^You may have noticed some changes/i, /^Want to change how you receive/i, /^You can update your preferences/i,
  /^Our mailing address/i, /^G2X$/, /^1604 Spring Hill/i, /^Vienna, VA/i, /^Copyright/i, /^Events of the Day$/i,
  /^\+ View All/i, /^G2X Docs\b/i, /^Tailor|^insight, intelligence or news/i,
];

export function parseG2X(lines: NLine[], hint?: { sourceId?: string }): NewsletterParse {
  const res: NewsletterParse = { provider: 'g2x', sourceId: hint?.sourceId ?? 'g2x_health', items: [], dropped: [], warnings: [] };
  const sections = new Map<SectionId, NLine[]>();
  let cur: SectionId | null = null;
  let i = 0;
  const lineAds: NLine[] = [];
  for (; i < lines.length; i++) {
    const t = lines[i].text.trim();
    const ed = /^(Mon|Tues|Wednes|Thurs|Fri|Satur|Sun)day,\s+([A-Za-z]+)\s+(\d{1,2}),\s+(\d{4})/.exec(t);
    if (ed) { res.editionDate = toIso(ed[2], +ed[3], +ed[4]); continue; }
    const kind = /^(Health|FedCiv|Defense|Civilian)\s+Daily Take$/i.exec(t);
    if (kind) { res.editorialClass = (kind[1][0].toUpperCase() + kind[1].slice(1).toLowerCase()).replace('Fedciv', 'FedCiv') as any; if (kind[1].toLowerCase() === 'civilian') res.editorialClass = 'FedCiv'; continue; }
    if (/^Outlook$/i.test(t)) { const nxt = lines[i + 1]?.text; if (nxt) { res.outlook = nxt.trim(); i++; } continue; }
    const from = /^From (G2X[\w ]*) <([^>]+)>/.exec(t);
    if (from) { res.sender = from[2]; continue; }
    const dt = /^Date \w{3} (\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}) (AM|PM)/.exec(t);
    if (dt) { res.sentAt = `${dt[3]}-${dt[1].padStart(2, '0')}-${dt[2].padStart(2, '0')}T${to24(+dt[4], dt[6])}:${dt[5]}`; continue; }
    if (/^To .*<.*>$/.test(t) || /^(Wednesday|Thursday|Monday|Tuesday|Friday)\b.*View Online/.test(t)) continue;
    const h = G2X_HEAD[t.toLowerCase()];
    if (h) { cur = h; if (!sections.has(h)) sections.set(h, []); continue; }
    if (!cur) { lineAds.push(lines[i]); continue; }
    sections.get(cur)!.push(lines[i]);
  }
  // a sponsor blurb is identified by its link: the sponsor line's own link, or (HTML) the anchor split off right after it
  const sponsorUrls = new Set(lines.flatMap((l, i) => (/^The Daily Take sponsor/i.test(l.text) ? (l.links.length ? l.links : (lines[i + 1]?.links ?? [])) : [])));
  const trimmed = (arr: NLine[]) => arr.filter((l) => !G2X_AD_LINE.some((re) => re.test(l.text)));
  const dropAds = (arr: NLine[]) => { for (const l of arr) if (G2X_AD_LINE.some((re) => re.test(l.text))) res.dropped.push({ reason: 'boilerplate/ad', text: l.text.slice(0, 80) }); };

  for (const [sec, arr] of sections) {
    dropAds(arr);
    const body = trimmed(arr).filter((l) => !l.links.some((u) => sponsorUrls.has(u)));
    if (sec === 'events' || sec === 'topics') { parseG2XTopics(body, res, sec); continue; }
    // list-style sections: every item is a linked headline (possibly wrapped over lines)
    const { linked, unlinkedBefore } = groupByLink(body);
    linked.forEach((g, idx) => {
      res.items.push(mkItem(sec, g.lines, g.url, g.allUrls));
      const stray = unlinkedBefore[idx].filter((s) => s.length > 3);
      if (stray.length) res.dropped.push({ reason: `unlinked text in ${sec}`, text: stray.join(' ').slice(0, 100) });
    });
    const tailStart = body.length;
    void tailStart;
  }
  if (!res.editionDate) res.warnings.push('edition date not found');
  if (!res.editorialClass) res.warnings.push('editorial class (Health/FedCiv/Defense) not found');
  if (res.editorialClass) res.sourceId = ({ Health: 'g2x_health', FedCiv: 'g2x_fedciv', Defense: 'g2x_defense' } as const)[res.editorialClass];
  return res;
}

function parseG2XTopics(body: NLine[], res: NewsletterParse, sec: SectionId = 'topics') {
  // Topics are either linked headlines, or "headline + paragraph ... More here." where only the last words link.
  let pending: string[] = [];
  let lastGroup: { lines: string[]; url: string; all: string[] } | null = null;
  const flush = () => { if (lastGroup) { res.items.push(mkItem(sec, lastGroup.lines, lastGroup.url, lastGroup.all)); lastGroup = null; } };
  for (const l of body) {
    const url = l.links.find((u) => !isJunkUrl(u));
    if (!url) {
      flush();
      pending.push(l.text); continue;
    }
    const isMore = /\bMore here\b/i.test(l.text);
    if (pending.length && isMore) {
      res.items.push(mkItem(sec, [...pending, l.text], url, l.links.filter((u) => !isJunkUrl(u)), sec === 'topics' ? pending[0] : undefined));
      pending = []; lastGroup = null; continue;
    }
    if (pending.length) { res.dropped.push({ reason: 'unlinked topic text', text: pending.join(' ').slice(0, 100) }); pending = []; }
    if (sec === 'events') { res.dropped.push({ reason: 'event link without description', text: l.text.slice(0, 80) }); continue; }
    if (lastGroup && lastGroup.url === url) { lastGroup.lines.push(l.text); continue; }
    flush();
    lastGroup = { lines: [l.text], url, all: l.links.filter((u) => !isJunkUrl(u)) };
  }
  flush();
}

function mkItem(section: SectionId, lines: string[], url?: string, all: string[] = [], title?: string): NItem {
  const text = joinLines(lines);
  const ev = section === 'events' ? /^(.*?\s[–-]\s[A-Z][a-z]{2}\.?\s\d{1,2}(?:\s?-\s?\d{1,2})?(?:,\s*[A-Z]{2})?)(?=\s[A-Z]|$)/.exec(text) : null;
  const t = title ?? ev?.[1] ?? (lines.length > 1 && lines.length <= 3 && url ? text : lines[0]);
  return { section, title: t.slice(0, 240), text, url, rawUrl: url, extraUrls: all.filter((u) => u !== url) };
}

function toIso(mon: string, d: number, y: number): string {
  const m = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(mon.slice(0, 3).toLowerCase()) + 1;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function to24(h: number, ap: string) { const x = (h % 12) + (ap === 'PM' ? 12 : 0); return String(x).padStart(2, '0'); }

// ───────── Orange Slices ─────────
const OS_HEADS: [RegExp, SectionId][] = [
  [/^The Morning Buzz/i, 'buzz'], [/^OS Insider/i, 'insider'], [/^GAO and the Courts/i, 'gao'],
  [/^Industry Hot Takes/i, 'hot_takes'], [/^The Juice/i, 'juice'], [/^Check out some of the newly announced key awards/i, 'key_awards'],
  [/^Hot Off The Presses/i, 'presses'], [/^\S+ shares Solicitation Updates/i, 'solicitations'],
  [/^Just Launched: 'Teaming Partners/i, 'teaming'], [/^Key Event News/i, 'event_news'], [/^Two BIG VA Events/i, 'event_news'],
];
const OS_END = [/^Looking for news related to a specific agency/i, /^Was this Newsletter shared/i, /^Have news to share, feedback/i, /^OrangeSlices\.ai$/i, /^About OrangeSlices/i];
const OS_AD = [/^This month's OS Fresh Squeezed Daily News sponsor/i, /^NextStage is an AI growth platform/i, /^Just Announced: Building, Growing/i,
  /^Snowbird Agility/i, /^Participate from anywhere/i, /^Early bird/i, /^Wondering if you missed any key opportunities/i, /^Have Solicitation Questions/i,
  /^Missed OS industry moves/i, /^key hire\?/i, /^Did we miss/i, /^Already have an OrangeSlices login/i, /^yet have\?/i, /^Not Yet an OS$/i,
  /^Track More GovCon Events/i, /^OS Insiders can/i, /^🍊OS Insiders can/i, /^Insider\? Plans start/i, /^Subscribe here/i];

export function parseOrangeSlices(lines: NLine[]): NewsletterParse {
  const res: NewsletterParse = { provider: 'orange_slices', sourceId: 'orange_slices', items: [], dropped: [], warnings: [] };
  let cur: SectionId = 'other';
  const buckets = new Map<SectionId, NLine[]>();
  let lead = true;
  let ended = false;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].text.trim();
    const t = stripEmoji(raw);
    const dt = /^Date \w{3} (\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}) (AM|PM)/.exec(raw);
    if (dt) { res.sentAt = `${dt[3]}-${dt[1].padStart(2, '0')}-${dt[2].padStart(2, '0')}T${to24(+dt[4], dt[6])}:${dt[5]}`; res.editionDate = `${dt[3]}-${dt[1].padStart(2, '0')}-${dt[2].padStart(2, '0')}`; continue; }
    const from = /^From .*<([^>]+)>/.exec(raw);
    if (from) { res.sender = from[1]; continue; }
    if (/^Outlook$/i.test(raw)) { const n = lines[i + 1]?.text; if (n) { res.outlook = n.trim(); i++; } continue; }
    if (/^To .*<.*>$/.test(raw) || /^View this email in your browser/i.test(raw)) continue;
    if (OS_END.some((re) => re.test(t))) { ended = true; }
    if (ended) continue;
    const head = OS_HEADS.find(([re]) => re.test(t));
    if (head) {
      lead = false; cur = head[1];
      // heading line may also carry inline content (e.g. "OS Insider: <headline> | <headline>")
      if (cur === 'insider' || cur === 'juice') { buckets.set(cur, [...(buckets.get(cur) ?? []), lines[i]]); }
      else if (!buckets.has(cur)) buckets.set(cur, []);
      continue;
    }
    if (lead) { cur = 'sponsored'; }
    // 'Hot takes' ends where the RELI feature starts; 'Juice' ends at 'Missed OS industry moves'
    if (/^Missed OS industry moves/i.test(t) || /^AFCEA Bethesda/i.test(t)) { cur = 'other'; }
    if (/^In Helping Fed Clients/i.test(t) || /^Nava launches/.test(t) && cur !== 'hot_takes') cur = cur;
    if (/^\S+ shares Solicitation/i.test(t)) continue;
    (buckets.get(cur) ?? buckets.set(cur, []).get(cur)!).push(lines[i]);
  }
  for (const [sec, arr] of buckets) {
    const body = arr.filter((l) => {
      const t = stripEmoji(l.text);
      const ad = OS_AD.some((re) => re.test(t));
      if (ad) res.dropped.push({ reason: 'ad/boilerplate', text: t.slice(0, 80) });
      return !ad;
    });
    if (sec === 'sponsored') { for (const l of body) res.dropped.push({ reason: 'lead sponsor/promo', text: l.text.slice(0, 80) }); continue; }
    if (sec === 'juice') { parseJuice(body, res); continue; }
    const { linked, unlinkedBefore } = groupByLink(body.map((l) => ({ ...l, text: stripEmoji(l.text) })));
    linked.forEach((g, idx) => {
      const url = g.url!;
      // pure promotion / membership upsell lines carry no editorial value
      if (/Insiders can|Plans start at|sign up|Register Here|Learn more \/ Register|Subscribe/i.test(g.lines.join(' ')) && g.lines.join(' ').length < 90) { res.dropped.push({ reason: 'promo link', text: g.lines.join(' ').slice(0, 80) }); return; }
      res.items.push(mkItem(sec, g.lines, url, g.allUrls));
      void unlinkedBefore[idx];
    });
  }
  // The OS Insider paragraph wraps two headlines separated by "|" under one heading
  res.items = splitInsider(res.items);
  if (!res.editionDate) res.warnings.push('edition date not found');
  return res;
}

function splitInsider(items: NItem[]): NItem[] {
  const out: NItem[] = [];
  for (const it of items) {
    if (it.section === 'insider' && it.text.includes(' | ')) {
      for (const part of it.text.split(' | ')) out.push({ ...it, title: part.replace(/^OS Insider:\s*/i, '').trim(), text: part.replace(/^OS Insider:\s*/i, '').trim() });
    } else if (it.section === 'insider') out.push({ ...it, title: it.text.replace(/^OS Insider:\s*/i, '').replace(/\s*Not Yet an OS.*$/i, '').trim(), text: it.text.replace(/^OS Insider:\s*/i, '').replace(/\s*Not Yet an OS.*$/i, '').trim() });
    else out.push(it);
  }
  return out;
}

function parseJuice(body: NLine[], res: NewsletterParse) {
  // Industry moves: one linked item per entry, then a closing pipe-separated paragraph of individual moves.
  const clean = body.map((l) => ({ ...l, text: stripEmoji(l.text) }));
  const tailAt = clean.findIndex((l) => /^and several Growth-Minded Execs/i.test(l.text));
  const head = tailAt >= 0 ? clean.slice(0, tailAt) : clean;
  const tail = tailAt >= 0 ? clean.slice(tailAt) : [];
  const { linked } = groupByLink(head);
  for (const g of linked) {
    const text = joinLines(g.lines).replace(/^The Juice:?\s*These firms and agencies are making strategic moves:?\s*/i, '');
    if (text) res.items.push(mkItem('juice', [text], g.url, g.allUrls));
  }
  if (tail.length) {
    const full = joinLines(tail.map((l) => l.text)).replace(/^and several Growth-Minded Execs take on new roles:\s*/i, '');
    for (const part of full.split(/\s\|\s/)) {
      const p = part.trim(); if (!p) continue;
      const first = p.split(' ')[0];
      const url = tail.find((l) => l.text.includes(first) && l.links.length)?.links[0] ?? tail.find((l) => l.links.length)?.links[0];
      res.items.push({ section: 'juice', title: p, text: p, url, rawUrl: url, extraUrls: [] });
    }
  }
}
