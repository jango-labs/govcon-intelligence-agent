// GAO public reports RSS (official). The bid-protest docket search is protected by bot detection and is NOT scraped.
import { createHash } from 'node:crypto';
import { q, tx } from '../db/pool.ts';
import { findAgencies } from '../intel/agencies.ts';
import { classify } from '../intel/classify.ts';
import { scoreDevelopment } from '../intel/score.ts';
import { loadWeights } from '../intel/store.ts';

const FEED = 'https://www.gao.gov/rss/reports.xml';
const RELEVANT = /\b(acquisition|procurement|contract(s|ing|or)?|IT\b|information technology|cyber|artificial intelligence|\bAI\b|cloud|moderni[sz]ation|software|data|telecommunications|EIS|legacy|portfolio|DOD|DHS|VA\b|health|CMS|IRS)\b/i;

export interface RssItem { title: string; link: string; description: string; pubDate: string | null }
export function parseRss(xml: string): RssItem[] {
  const items: RssItem[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const g = (tag: string) => (new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`).exec(m[1])?.[1] ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/\s+/g, ' ').trim();
    items.push({ title: g('title'), link: g('link'), description: g('description'), pubDate: g('pubDate') || null });
  }
  return items;
}

export async function pullGaoProtests(o: { days?: number; xml?: string } = {}): Promise<{ fetched: number; created: number; skipped: number }> {
  const xml = o.xml ?? await (await fetch(FEED, { headers: { 'user-agent': 'FederalIntelligenceHub/0.1 (personal research)' }, signal: AbortSignal.timeout(30000) })).text();
  const items = parseRss(xml);
  const weights = await loadWeights();
  let created = 0, skipped = 0;
  for (const it of items) {
    if (!RELEVANT.test(`${it.title} ${it.description.slice(0, 600)}`)) { skipped++; continue; }
    const hash = createHash('sha256').update('gao_reports|' + it.link).digest('hex').slice(0, 32);
    const day = it.pubDate ? new Date(it.pubDate).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
    const agencies = findAgencies(it.title + ' ' + it.description.slice(0, 300)).slice(0, 2);
    const keys = agencies.map((a) => a.key);
    const cls = classify({ eventType: 'policy', text: it.title, agencyKeys: keys });
    const sc = scoreDevelopment({ eventType: 'policy', text: it.title + ' ' + it.description.slice(0, 300), agencyKeys: keys, nSources: 1, verification: 'government_confirmed', categories: cls.categories, market: cls.market, isNew: true }, weights);
    const did = await tx(async (c) => {
      if ((await c.query(`select 1 from development_source where source_id='gao_reports' and item_hash=$1`, [hash])).rowCount) return null;
      const r = await c.query(`insert into development(headline, event_type, summary, market_category, categories, agency_text, agency_keys, identifiers, verification, license_class, score, score_breakdown, occurred_at)
        values ($1,'policy',$2,$3,$4,$5,$6,$7,'government_confirmed','public_fact',$8,$9,$10) returning id`,
        [it.title, it.description.slice(0, 500), cls.market, cls.categories, keys.join(' '), keys, [/gao-\d+-\d+/i.exec(it.link)?.[0]?.toUpperCase()].filter(Boolean), sc.score, JSON.stringify(sc.breakdown), day]);
      await c.query(`insert into development_source(development_id, source_id, section, headline_as_published, url, item_hash) values ($1,'gao_reports','reports',$2,$3,$4)`, [r.rows[0].id, it.title, it.link, hash]);
      return r.rows[0].id;
    });
    if (did) created++; else skipped++;
  }
  void q;
  return { fetched: items.length, created, skipped };
}
