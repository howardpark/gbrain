/**
 * Exact widening glue for the `search` and `query` ops (search/exact-widen.ts for the rules): runs the literal
 * scan `search_exact` uses, through the same caller read policy (scanExactForCaller), for the query's content terms
 * as a phrase, and merges the pages it finds into the returned rows. Any failure leaves the rows as they were.
 */
import type { OperationContext } from './contract.ts';
import type { SearchResult, PageType } from '../types.ts';
import { scanExactForCaller } from './search-exact.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';
import { applySearchFactsArm } from '../search/query-arms.ts';
import { filterExcludedRows, type ParsedQueryOperators } from '../search/query-operators.ts';
import type { SearchTimings } from '../search/stage-timings.ts';
import { EXACT_MAX_LIMIT } from '../search/exact-scan.ts';
import { enforceTokenBudget, resultTokens } from '../search/token-budget.ts';
import { EXACT_WIDEN_MAX_PAGES, EXACT_WIDEN_SECONDS, exactWidenEnabled, mergeExactHits, widenPhrase, widenReason } from '../search/exact-widen.ts';

/** The facts arm for `search` (search/query-arms.ts applySearchFactsArm) under the op's scope and read policy, timed as the `facts_arm` stage. */
export function searchFactsArm(ctx: OperationContext, p: Record<string, unknown>, query: string, results: SearchResult[],
  o: { scope: ExactWidenInput['scope']; excludePrivate: boolean; filtered: boolean; queryEmbedding: Float32Array | null; limit: number; timings: SearchTimings; operators?: ParsedQueryOperators }): Promise<SearchResult[]> {
  const remote = appliesRemoteReadPolicy(ctx.remote);
  return o.timings.stage('facts_arm', () => applySearchFactsArm(ctx.engine, p, query, results, { ...o.scope, excludePrivate: o.excludePrivate, requireSafeChunks: remote,
    filtered: o.filtered, remote, queryEmbedding: o.queryEmbedding, rowCap: async () => o.limit, operators: o.operators }));
}

export interface ExactWidenInput {
  scope: { sourceId?: string; sourceIds?: string[]; minTrust?: import('../trust/tier.ts').TrustTier };
  /** The caller's row count. */
  limit: number;
  degraded?: ReadonlyArray<{ stage?: string; reason?: string }>;
  /** The call's own timings: `exactWidened` is set on it when the scan runs. */
  timings: SearchTimings;
  /** types, where or a language or symbol constraint: the scan cannot honor them, so none runs. */
  filtered: boolean;
  /** The query's exclusions (-word, -"phrase"): a scan hit that matches one is dropped, as on every other arm. */
  operators?: ParsedQueryOperators;
  /** The caller's own row budget (query's token_budget without an evidence plan), which already cut `results`: merged rows take only what is left of it and replace nothing, as fact rows do. */
  tokenBudget?: number;
}

export interface ExactWidened {
  results: SearchResult[];
  added: SearchResult[];
  /** The evidence delivery made before widening, or undefined once a row was merged: `results` is then delivered as one list, so a merged row gets the same date header, budget and delivery record as the others. */
  delivered: <D>(d: D | undefined) => D | undefined;
}

export async function exactWiden(ctx: OperationContext, p: Record<string, unknown>, query: string, results: SearchResult[], o: ExactWidenInput): Promise<ExactWidened> {
  const unchanged: ExactWidened = { results, added: [], delivered: d => d };
  try {
    if (p.offset || p.cursor || p.match === 'keyword' || o.filtered || p.since || p.until || p.lang || p.symbol_kind || p.near_symbol) return unchanged;
    if (!await exactWidenEnabled(ctx.engine)) return unchanged;
    let left = o.tokenBudget ? o.tokenBudget - enforceTokenBudget(results, o.tokenBudget).meta.used : Infinity;
    if (left <= 0) return unchanged;
    const phrase = widenPhrase(query);
    const reason = phrase && widenReason(results, phrase.terms, o.degraded);
    if (!phrase || !reason) return unchanged;
    o.timings.exactWidened = true;
    const scan = await scanExactForCaller(ctx, { phrase: phrase.phrase, scope: o.scope, ...(o.scope.minTrust ? { minTrust: o.scope.minTrust } : {}),
      limit: Math.min(EXACT_MAX_LIMIT, results.length + EXACT_WIDEN_MAX_PAGES), deadlineMs: Date.now() + EXACT_WIDEN_SECONDS * 1000, ftsTerms: phrase.terms });
    if (!scan.visible.length) return unchanged;
    const hits: SearchResult[] = scan.visible.filter(m => m.snippets.length).map(m => {
      const first = m.snippets[0]!;
      return { slug: m.slug, page_id: m.page_id, title: m.title, type: m.type as PageType, chunk_text: m.snippets.map(s => s.text).join('\n'), chunk_source: first.chunk_source as SearchResult['chunk_source'],
        chunk_id: first.chunk_id ?? 0, chunk_index: first.chunk_index, score: 0, stale: false, source_id: m.source_id, widened: 'exact' as const };
    });
    const merged = mergeExactHits(results, filterExcludedRows(hits, o.operators), o.limit, reason === 'thin' && !o.tokenBudget);
    const added = merged.added.filter(r => { const cost = resultTokens(r); if (cost > left) return false; left -= cost; return true; });
    if (!added.length) return unchanged;
    return { results: [...merged.rows.slice(0, merged.rows.length - merged.added.length), ...added], added, delivered: () => undefined };
  } catch {
    return unchanged;
  }
}
