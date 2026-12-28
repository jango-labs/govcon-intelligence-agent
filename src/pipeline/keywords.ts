// Keyword dictionary: import from Keywords for Pipeline.docx (authoritative), editable afterwards, with explainable matching.
//  - Exact phrase (hyphen/space/slash tolerant), curated synonyms, acronym-aware (short all-caps tokens need uppercase and word boundaries).
//  - Exclusion phrases suppress a hit when found next to it. No LLM is involved in deciding a match.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { q } from '../db/pool.ts';
const exec = promisify(execFile);

export interface Keyword { id?: number; term: string; category: string; synonyms: string[]; exclusions: string[]; weight: number; enabled: boolean }

/** Read paragraphs from a .docx (zip of XML) without any extra dependency. */
export async function readDocxParagraphs(path: string): Promise<string[]> {
  const { stdout } = await exec('/usr/bin/unzip', ['-p', path, 'word/document.xml'], { maxBuffer: 20 * 1024 * 1024 });
  return stdout.split(/<\/w:p>/).map((p) => p.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/\s+/g, ' ').trim()).filter(Boolean);
}

// Default category and curated synonyms by term (the user can edit both in the UI; the DOCX stays authoritative for the term list).
const CAT: [RegExp, string][] = [
  [/quantum|optimization|operations research|combinatorial/i, 'Quantum & Optimization'],
  [/ai\b|artificial|agent|intelligen|hyperautomation|automation|decision|digital twin|knowledge graph|ontology|fusion|fabric/i, 'AI & Automation'],
  [/data|analytics/i, 'Data & Analytics'],
  [/cloud|aws|devsecops|modernization|migration|software|systems integration|it operations|enterprise it/i, 'Cloud & Modernization'],
  [/cyber|identity vetting/i, 'Cyber & Identity'],
  [/health|biomedical|scientific/i, 'Health & Science IT'],
  [/workflow|case management|operational/i, 'Mission Operations'],
];
const SYN: Record<string, string[]> = {
  'artificial intelligence': ['AI', 'A.I.'], 'ai/ml': ['AI/ML', 'AI-ML', 'ML/AI', 'machine learning'], devsecops: ['DevSecOps', 'dev sec ops', 'DevOps'], 'enterprise it': ['enterprise information technology', 'Enterprise IT'],
  'health it': ['health information technology', 'healthcare IT', 'health IT'], aws: ['AWS', 'Amazon Web Services'], cybersecurity: ['cyber security', 'cyber-security'], 'it operations': ['IT operations', 'information technology operations', 'IT O&M'],
  'systems integration': ['system integration', 'systems integrator'], 'ai agents': ['AI agent', 'intelligent agents'], 'agentic ai': ['agentic', 'agentic AI'], 'enterprise ai': ['enterprise AI'], 'ai platform': ['AI platform'], 'ai orchestration': ['AI orchestration'],
  'quantum ai': ['quantum AI'], 'cloud migration': ['migrate to the cloud', 'cloud migrations'], 'cloud modernization': ['cloud moderni[sz]ation'], 'application modernization': ['app moderni[sz]ation', 'legacy application moderni[sz]ation'],
  'identity vetting': ['vetting', 'identity proofing'], 'supply-chain optimization': ['supply chain optimization'], 'data fusion': ['sensor fusion', 'multi-int fusion'], 'digital twin': ['digital twins'],
};
export const defaultCategory = (term: string) => CAT.find(([re]) => re.test(term))?.[1] ?? 'General';
export const defaultSynonyms = (term: string) => SYN[term.toLowerCase()] ?? [];

/** Import (insert-only) every term from the DOCX; existing edits are preserved; terms removed from the doc are left (flagged by origin) for the user to disable. */
export async function importKeywordDoc(path: string): Promise<{ read: number; added: number; existing: number }> {
  const terms = [...new Set(await readDocxParagraphs(path))];
  let added = 0;
  for (const term of terms) {
    const r = await q(`insert into pipeline_keyword(term, category, synonyms) values ($1,$2,$3) on conflict (term) do nothing`, [term, defaultCategory(term), defaultSynonyms(term)]);
    added += r.rowCount ?? 0;
  }
  return { read: terms.length, added, existing: terms.length - added };
}
export async function loadKeywords(onlyEnabled = true): Promise<Keyword[]> {
  return (await q(`select id, term, category, synonyms, exclusions, weight::float weight, enabled from pipeline_keyword ${onlyEnabled ? 'where enabled' : ''} order by term`)).rows;
}

// ───────── matching ─────────
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function phraseRegex(p: string): RegExp {
  // synonyms may contain simple regex fragments such as moderni[sz]ation; otherwise escape. Hyphen/space/slash are interchangeable.
  const isRe = /\[[^\]]+\]/.test(p);
  const body = (isRe ? p : esc(p)).replace(/(\\-|-|\s+|\\\/|\/)/g, '[\\s\\-/]*');
  const short = p.replace(/[^A-Za-z]/g, '').length <= 3 && /^[A-Z0-9./&\- ]+$/.test(p);   // acronym: AI, ML, AWS, A.I.
  const infl = short ? body : body.replace(/iz(ation|e|ing|ed)/gi, 'i[sz]$1') + (isRe ? '' : '(?:s|es)?');   // US/UK spelling and an optional plural
  return new RegExp(`(?<![A-Za-z0-9])${infl}(?![A-Za-z0-9])`, short ? '' : 'i');          // acronyms are case-sensitive: "AI" must not match "said"
}
export interface KeywordHit { term: string; category: string; via: 'phrase' | 'synonym'; where: 'title' | 'description' | 'other'; evidence: string; weight: number }
export interface MatchResult { suppressedAcronym?: boolean; hits: KeywordHit[]; matched: string[]; category: string | null; score: number; rationale: string; tier: 'qualifying' | 'review' | 'none' }

export function compile(kws: Keyword[]) {
  return kws.map((k) => ({ k, phrase: phraseRegex(k.term), syn: k.synonyms.map(phraseRegex), excl: k.exclusions.map((e) => new RegExp(esc(e), 'i')) }));
}
function excerpt(text: string, idx: number, len: number) {
  const a = Math.max(0, idx - 60), b = Math.min(text.length, idx + len + 60);
  return (a > 0 ? '…' : '') + text.slice(a, b).replace(/\s+/g, ' ').trim() + (b < text.length ? '…' : '');
}
/** Match a record's fields against the dictionary. Title hits count double; description hits once; diminishing returns. */
export function matchKeywords(fields: { title?: string | null; description?: string | null; other?: string | null }, compiled: ReturnType<typeof compile>, threshold = 25): MatchResult {
  const parts: [KeywordHit['where'], string][] = [['title', fields.title ?? ''], ['description', fields.description ?? ''], ['other', fields.other ?? '']];
  const hits: KeywordHit[] = []; let suppressedAcronym = false;
  for (const c of compiled) {
    let best: KeywordHit | null = null;
    for (const [where, text] of parts) {
      if (!text) continue;
      const upper = (text.match(/[A-Z]/g)?.length ?? 0) / Math.max(1, text.match(/[A-Za-z]/g)?.length ?? 1);
      const tryRe = (re: RegExp, via: 'phrase' | 'synonym') => {
        const acronym = !re.flags.includes('i');
        if (acronym && upper > 0.7) { if (re.test(text)) suppressedAcronym = true; return; }                   // ALL-CAPS text (e.g. SAM supply titles): "AI" cannot be told apart from an abbreviation
        const m = re.exec(text); if (!m) return;
        const near = text.slice(Math.max(0, m.index - 40), m.index + m[0].length + 40);
        if (c.excl.some((x) => x.test(near))) return;
        const h: KeywordHit = { term: c.k.term, category: c.k.category, via, where, evidence: excerpt(text, m.index, m[0].length), weight: c.k.weight * (via === 'synonym' ? 0.9 : 1) * (acronym ? 0.7 : 1) * (where === 'title' ? 2 : where === 'description' ? 1 : 0.5) };
        if (!best || h.weight > best.weight) best = h;
      };
      tryRe(c.phrase, 'phrase'); for (const s of c.syn) tryRe(s, 'synonym');
    }
    if (best) hits.push(best);
  }
  const sum = hits.reduce((a, h) => a + h.weight, 0);
  const score = Math.round(100 * (1 - Math.exp(-sum / 3)));
  const byCat = new Map<string, number>(); for (const h of hits) byCat.set(h.category, (byCat.get(h.category) ?? 0) + h.weight);
  const category = [...byCat.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const tier: MatchResult['tier'] = !hits.length ? 'none' : score >= threshold ? 'qualifying' : 'review';
  const rationale = hits.length ? `${hits.length} keyword${hits.length > 1 ? 's' : ''}: ` + hits.map((h) => `${h.term} (${h.where}${h.via === 'synonym' ? ', synonym' : ''})`).join('; ') : 'No dictionary keyword found in title or description';
  return { suppressedAcronym, hits, matched: hits.map((h) => h.term), category, score, rationale, tier };
}

/** Strong evidence = a keyword in the TITLE, or two or more DISTINCT dictionary keywords, or a high score. A lone description-only mention (e.g. "cybersecurity" once in a long summary) is weak. */
export function isStrong(m: MatchResult): boolean { return m.hits.some((h) => h.where === 'title') || new Set(m.hits.map((h) => h.term)).size >= 2 || m.score >= 40; }
