// Optional model providers (spec §25). Default is "deterministic": no model, zero cost. Models never supply facts: they may only
// rewrite text that the deterministic engine already produced, and the output is rejected if it introduces any number or
// proper-noun-like token absent from the source text ("no new facts" guard). Paid usage is capped and ledgered.
import { q } from '../db/pool.ts';
import { getSecret } from '../secrets/keychain.ts';
import { logger } from '../util/log.ts';

export interface LlmResult { text: string; inputTokens: number; outputTokens: number; model: string; costUsd: number }
export interface LlmProvider { name: string; complete(system: string, user: string, o?: { maxTokens?: number }): Promise<LlmResult> }

const PRICES: Record<string, [number, number]> = { 'claude-sonnet-5-5': [3, 15], 'claude-haiku-5-5': [1, 5], 'claude-opus-5-5': [15, 75] };   // USD per million tokens (input, output) — verify against current Anthropic pricing before enabling

async function setting<T>(k: string, d: T): Promise<T> { const r = await q('select value from setting where key=$1', [k]); return (r.rows[0]?.value as T) ?? d; }

export async function monthSpendUsd(): Promise<number> { return Number((await q(`select coalesce(sum(est_cost_usd),0) s from llm_usage where at >= date_trunc('month', now())`)).rows[0].s); }

export async function getProvider(): Promise<LlmProvider | null> {
  const kind = await setting('llm.provider', 'deterministic');
  const model = await setting<string>('llm.model', '');
  if (kind === 'ollama') {
    return { name: 'ollama', async complete(system, user, o) {
      const r = await fetch('http://127.0.0.1:11434/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(120000),
        body: JSON.stringify({ model: model || 'qwen3.5:9b', stream: false, think: false, options: { temperature: 0.2, num_predict: o?.maxTokens ?? 600 }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }) });
      if (!r.ok) throw new Error(`ollama HTTP ${r.status}`);
      const d: any = await r.json();
      return { text: String(d.message?.content ?? '').trim(), inputTokens: d.prompt_eval_count ?? 0, outputTokens: d.eval_count ?? 0, model: model || 'qwen3.5:9b', costUsd: 0 };
    } };
  }
  if (kind === 'anthropic') {
    const key = await getSecret('anthropic_api_key'); if (!key) return null;
    const cap = await setting('llm.monthly_cost_cap_usd', 0);
    return { name: 'anthropic', async complete(system, user, o) {
      if (cap <= 0 || (await monthSpendUsd()) >= cap) throw new Error('monthly LLM cost cap reached or not set');
      const m = model || 'claude-haiku-5-5';
      const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(60000),
        body: JSON.stringify({ model: m, max_tokens: o?.maxTokens ?? 600, system, messages: [{ role: 'user', content: user }] }) });
      if (!r.ok) throw new Error(`anthropic HTTP ${r.status}`);
      const d: any = await r.json(); const [pi, po] = PRICES[m] ?? [3, 15];
      const cost = ((d.usage?.input_tokens ?? 0) * pi + (d.usage?.output_tokens ?? 0) * po) / 1e6;
      return { text: String(d.content?.[0]?.text ?? '').trim(), inputTokens: d.usage?.input_tokens ?? 0, outputTokens: d.usage?.output_tokens ?? 0, model: m, costUsd: cost };
    } };
  }
  return null;
}

/** True when `out` introduces numbers or capitalized multi-letter tokens that are not in `src`. */
export function introducesNewFacts(src: string, out: string): boolean {
  const nums = (t: string) => new Set(t.match(/\$?\d[\d,.]*\s?[KMB]?\b/g)?.map((x) => x.replace(/[\s,]/g, '')) ?? []);
  const caps = (t: string) => new Set(t.match(/\b[A-Z][A-Za-z0-9&]{2,}\b/g) ?? []);
  const sn = nums(src), sc = caps(src);
  for (const n of nums(out)) if (!sn.has(n)) return true;
  for (const c of caps(out)) if (!sc.has(c) && !/^(The|This|These|That|And|For|With|Watch|Expect|Why|What|Large|Given)$/.test(c)) return true;
  return false;
}

export async function polish(text: string, purpose: string, provider?: LlmProvider | null): Promise<{ text: string; used: boolean; reason?: string }> {
  const p = provider === undefined ? await getProvider() : provider;
  if (!p) return { text, used: false, reason: 'no model configured' };
  try {
    const r = await p.complete('You edit executive intelligence bullets for a federal-contracting audience. Rewrite the text to be concise and fluent. Do NOT add, remove or change any fact, number, name or date. Output only the rewritten text.', text, { maxTokens: 400 });
    await q(`insert into llm_usage(provider, model, purpose, input_tokens, output_tokens, est_cost_usd) values ($1,$2,$3,$4,$5,$6)`, [p.name, r.model, purpose, r.inputTokens, r.outputTokens, r.costUsd]);
    if (!r.text || introducesNewFacts(text, r.text)) return { text, used: false, reason: 'rejected: model output introduced new facts or was empty' };
    return { text: r.text, used: true };
  } catch (e) { logger.warn('llm polish failed', { err: (e as Error).message }); return { text, used: false, reason: (e as Error).message }; }
}
