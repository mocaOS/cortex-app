/**
 * Wave 86 — opt-in hybrid lexical + offline local ONNX RRF reranker.
 *
 * Track B.1 established across 2,029 BEIR test queries (SciFact 300q,
 * NFCorpus 323q, ArguAna 1,406q) that pure single-encoder ONNX reranking
 * regresses on scientific and argumentative corpora without lexical fusion,
 * while Reciprocal Rank Fusion over the frozen Tier A lexical head improves
 * every suite:
 *   - `rrf50` (Apache-2.0 `ms-marco-minilm`, top-40, k=20): positive 95% CI
 *     lower bounds on NFCorpus (+0.0111) and ArguAna (+0.0173), +0.0047 SciFact.
 *   - `tri_rrf` (`ms-marco-minilm` + `bge-reranker-base`, top-30, k=20):
 *     clears the combined SciFact >= 0.740 (0.7439) and NFCorpus >= 0.350
 *     (0.3625) floor while preserving exact candidate-pool Recall@100.
 *
 * Strictly opt-in (`new CortexEngine({ reranker: createOfflineHybridRrfReranker(...) })`),
 * strictly offline (`allowRemoteModels = false`, zero implicit downloads), and
 * guarded by a per-query deadline with truthful Tier A lexical fallback.
 */

import { OnnxLocalReranker } from "./cpu-reranker.ts";
import type { RerankCallOptions, Reranker, RerankResult } from "./reranker.ts";

export const P86_HYBRID_RERANK_SCHEMA = "cortex/p86-hybrid-rerank@1" as const;

export type HybridRrfMode = "rrf50" | "tri_rrf";

export interface HybridRrfTelemetry {
  schema: typeof P86_HYBRID_RERANK_SCHEMA;
  mode: HybridRrfMode;
  effectiveMode: "onnx" | "cpu";
  elapsedMs: number;
  timedOut: boolean;
  fallbackReason?: string;
  headSize: number;
  documentCount: number;
  rrfK: number;
}

export interface HybridRrfRerankerOptions {
  /** Fusion preset (`rrf50` = 1 neural + lexical; `tri_rrf` = 2 neural + lexical). */
  mode?: HybridRrfMode;
  /** Underlying neural reranker leg(s) fused with base Tier A rank order. */
  rerankers: readonly Reranker[];
  /** RRF smoothing constant (default 20). */
  rrfK?: number;
  /** Number of leading Tier A candidates reordered by neural fusion (default 40 for rrf50, 30 for tri_rrf). */
  topN?: number;
  /** Optional per-query wall-clock deadline in ms before falling back to Tier A lexical order (default 2500). */
  deadlineMs?: number;
  /** Custom reranker id. */
  id?: string;
}

export interface OfflineHybridRrfOptions {
  /** `rrf50` (Apache-2.0 fast path, default) or `tri_rrf` (high-accuracy Apache-2.0 + MIT). */
  mode?: HybridRrfMode;
  rrfK?: number;
  topN?: number;
  deadlineMs?: number;
  maxDocChars?: number;
  batchSize?: number;
  sessionOptions?: Record<string, unknown>;
}

/**
 * Pure deterministic Reciprocal Rank Fusion over a fixed Tier A candidate list.
 *
 * Indices `0..headSize-1` are fused from their base Tier A rank (`0..headSize-1`)
 * and every supplied neural ranking list. Tail indices `headSize..documentCount-1`
 * stay in exact Tier A order strictly below the fused head so Recall@K over the
 * full candidate pool is mathematically invariant.
 */
export function fuseHybridRrfScores(input: {
  documentCount: number;
  neuralScoreLists: ReadonlyArray<ReadonlyArray<RerankResult>>;
  rrfK?: number;
  topN?: number;
  weights?: readonly number[];
}): RerankResult[] {
  const n = Math.max(0, Math.floor(input.documentCount));
  if (n === 0) return [];
  const rrfK = Math.max(1, Math.floor(input.rrfK ?? 20));
  const headSize = Math.max(1, Math.min(n, Math.floor(input.topN ?? n)));
  const legs = input.neuralScoreLists;
  const totalLegs = 1 + legs.length;

  const defaultWeight = 1 / totalLegs;
  const baseWeight = input.weights?.[0] ?? defaultWeight;
  const legWeights = legs.map((_, i) => input.weights?.[i + 1] ?? defaultWeight);

  // Convert each neural score list into dense rank positions [0..headSize-1].
  const neuralRanks: Int32Array[] = legs.map((scores) => {
    const scoreByIdx = new Float64Array(headSize).fill(Number.NEGATIVE_INFINITY);
    for (const s of scores) {
      if (Number.isInteger(s.index) && s.index >= 0 && s.index < headSize && Number.isFinite(s.score)) {
        scoreByIdx[s.index] = s.score;
      }
    }
    const order = Array.from({ length: headSize }, (_, i) => i).sort((a, b) => {
      const diff = scoreByIdx[b]! - scoreByIdx[a]!;
      return diff !== 0 ? diff : a - b;
    });
    const rank = new Int32Array(headSize).fill(headSize);
    for (let r = 0; r < order.length; r += 1) rank[order[r]!] = r;
    return rank;
  });

  const headResults: RerankResult[] = [];
  for (let idx = 0; idx < headSize; idx += 1) {
    let score = baseWeight / (rrfK + idx);
    for (let l = 0; l < neuralRanks.length; l += 1) {
      score += legWeights[l]! / (rrfK + neuralRanks[l]![idx]!);
    }
    headResults.push({ index: idx, score });
  }
  headResults.sort((a, b) => b.score - a.score || a.index - b.index);

  // Assign strictly lower monotone tail scores so tail order is preserved untouched.
  const minHeadScore = headResults.length > 0 ? headResults[headResults.length - 1]!.score : 0;
  const tailResults: RerankResult[] = [];
  for (let idx = headSize; idx < n; idx += 1) {
    const offset = idx - headSize + 1;
    tailResults.push({ index: idx, score: minHeadScore * 0.5 / (1 + offset) });
  }

  return [...headResults, ...tailResults];
}

function lexicalPassThrough(documentCount: number, rrfK: number): RerankResult[] {
  const out: RerankResult[] = [];
  for (let i = 0; i < documentCount; i += 1) {
    out.push({ index: i, score: 1 / (rrfK + i) });
  }
  return out;
}

async function runWithDeadline<T>(
  promise: Promise<T>,
  deadlineMs: number,
): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; reason: string }> {
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) {
    try {
      return { ok: true, value: await promise };
    } catch (err) {
      return { ok: false, timedOut: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      promise.then((value) => ({ ok: true as const, value })),
      new Promise<{ ok: false; timedOut: true; reason: string }>((resolve) => {
        timer = setTimeout(
          () => resolve({ ok: false, timedOut: true, reason: `deadline_exceeded_${deadlineMs}ms` }),
          deadlineMs,
        );
      }),
    ]);
    return result;
  } catch (err) {
    return { ok: false, timedOut: false, reason: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Pluggable hybrid lexical + neural RRF reranker implementing `Reranker`.
 *
 * Expects `documents` ordered by Tier A base rank (the standard `CortexEngine`
 * contract) and fuses the leading `topN` documents with one or two neural
 * cross-encoders under a strict per-query deadline.
 */
export class HybridRrfReranker implements Reranker {
  readonly id: string;
  readonly mode: "onnx" = "onnx";
  readonly hybridMode: HybridRrfMode;
  readonly rrfK: number;
  readonly topN: number;
  readonly deadlineMs: number;
  private readonly rerankers: readonly Reranker[];
  private _effectiveMode: "onnx" | "cpu" = "onnx";
  private _lastTelemetry: HybridRrfTelemetry | undefined;

  constructor(options: HybridRrfRerankerOptions) {
    this.hybridMode = options.mode ?? (options.rerankers.length >= 2 ? "tri_rrf" : "rrf50");
    this.rerankers = [...options.rerankers];
    this.rrfK = Math.max(1, Math.floor(options.rrfK ?? 20));
    this.topN = Math.max(
      1,
      Math.floor(options.topN ?? (this.hybridMode === "tri_rrf" ? 30 : 40)),
    );
    this.deadlineMs = Math.max(10, Math.floor(options.deadlineMs ?? 2_500));
    this.id = options.id ?? `hybrid-rrf:${this.hybridMode}`;
  }

  get effectiveMode(): "onnx" | "cpu" {
    return this._effectiveMode;
  }

  get lastTelemetry(): HybridRrfTelemetry | undefined {
    return this._lastTelemetry ? { ...this._lastTelemetry } : undefined;
  }

  async rerank(
    query: string,
    documents: string[],
    topN?: number,
    options?: RerankCallOptions,
  ): Promise<RerankResult[]> {
    const startedAt = performance.now();
    const docCount = documents.length;
    if (docCount === 0) return [];
    const headSize = Math.max(1, Math.min(docCount, this.topN));
    const headDocs = documents.slice(0, headSize);
    const limit = topN !== undefined && topN > 0 ? Math.min(docCount, Math.floor(topN)) : docCount;

    if (this.rerankers.length === 0) {
      this._effectiveMode = "cpu";
      this._lastTelemetry = {
        schema: P86_HYBRID_RERANK_SCHEMA,
        mode: this.hybridMode,
        effectiveMode: "cpu",
        elapsedMs: Math.max(0, performance.now() - startedAt),
        timedOut: false,
        fallbackReason: "no_neural_legs",
        headSize,
        documentCount: docCount,
        rrfK: this.rrfK,
      };
      return lexicalPassThrough(docCount, this.rrfK).slice(0, limit);
    }

    const work = Promise.all(
      this.rerankers.map((leg) => leg.rerank(query, headDocs, headSize, options)),
    );
    const settled = await runWithDeadline(work, this.deadlineMs);
    const elapsedMs = Math.max(0, performance.now() - startedAt);

    if (!settled.ok) {
      this._effectiveMode = "cpu";
      this._lastTelemetry = {
        schema: P86_HYBRID_RERANK_SCHEMA,
        mode: this.hybridMode,
        effectiveMode: "cpu",
        elapsedMs,
        timedOut: settled.timedOut,
        fallbackReason: settled.reason,
        headSize,
        documentCount: docCount,
        rrfK: this.rrfK,
      };
      return lexicalPassThrough(docCount, this.rrfK).slice(0, limit);
    }

    this._effectiveMode = "onnx";
    this._lastTelemetry = {
      schema: P86_HYBRID_RERANK_SCHEMA,
      mode: this.hybridMode,
      effectiveMode: "onnx",
      elapsedMs,
      timedOut: false,
      headSize,
      documentCount: docCount,
      rrfK: this.rrfK,
    };

    const fused = fuseHybridRrfScores({
      documentCount: docCount,
      neuralScoreLists: settled.value,
      rrfK: this.rrfK,
      topN: headSize,
    });
    return fused.slice(0, limit);
  }
}

/**
 * Factory for the verified offline-only hybrid ONNX RRF presets (`rrf50`
 * Apache-2.0 fast path and `tri_rrf` high-accuracy combined-floor path).
 */
export function createOfflineHybridRrfReranker(
  options: OfflineHybridRrfOptions = {},
): HybridRrfReranker {
  const mode: HybridRrfMode = options.mode ?? "rrf50";
  const maxDocChars = options.maxDocChars ?? 1_200;
  const batchSize = options.batchSize ?? 16;
  const shared = {
    fallbackToCpu: false,
    maxDocChars,
    batchSize,
    ...(options.sessionOptions !== undefined ? { sessionOptions: options.sessionOptions } : {}),
  };
  const legs: Reranker[] =
    mode === "tri_rrf"
      ? [
          new OnnxLocalReranker({ preset: "ms-marco-minilm", ...shared }),
          new OnnxLocalReranker({ preset: "bge-reranker-base", ...shared }),
        ]
      : [new OnnxLocalReranker({ preset: "ms-marco-minilm", ...shared })];

  return new HybridRrfReranker({
    mode,
    rerankers: legs,
    ...(options.rrfK !== undefined ? { rrfK: options.rrfK } : {}),
    ...(options.topN !== undefined ? { topN: options.topN } : {}),
    ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
  });
}
