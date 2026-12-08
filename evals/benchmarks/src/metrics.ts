/**
 * Official retrieval & composite scoring helpers (judge-free, deterministic).
 *
 * Implements standard BEIR / trec_eval linear-gain nDCG@k:
 *   DCG@k  = sum_{i=1..k} rel_i / log2(i + 1)
 *   nDCG@k = DCG@k / IDCG@k
 */

import { createHash } from "node:crypto";
import {
  PILLAR_WEIGHTS,
  type HardGateReport,
  type PillarId,
  type PillarResult,
  type QueryEvaluation,
  type SplitName,
} from "./types.ts";

export function ndcgAtK(
  rankedIds: string[],
  relevance: Map<string, number>,
  k: number,
): number {
  if (relevance.size === 0 || k <= 0) return 0;
  let dcg = 0;
  const seen = new Set<string>();
  const top = rankedIds.slice(0, k);
  for (let i = 0; i < top.length; i += 1) {
    const id = top[i]!;
    if (seen.has(id)) continue;
    seen.add(id);
    const rel = relevance.get(id) ?? 0;
    if (rel > 0) dcg += rel / Math.log2(i + 2);
  }
  const ideal = [...relevance.values()]
    .filter((v) => v > 0)
    .sort((a, b) => b - a)
    .slice(0, k);
  let idcg = 0;
  for (let i = 0; i < ideal.length; i += 1) {
    idcg += ideal[i]! / Math.log2(i + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

export function recallAtK(
  rankedIds: string[],
  relevant: Set<string>,
  k: number,
): number {
  if (relevant.size === 0 || k <= 0) return 0;
  let hits = 0;
  const seen = new Set<string>();
  for (const id of rankedIds.slice(0, k)) {
    if (seen.has(id)) continue;
    seen.add(id);
    if (relevant.has(id)) hits += 1;
  }
  return hits / relevant.size;
}

export function mrrAtK(
  rankedIds: string[],
  relevant: Set<string>,
  k: number,
): number {
  if (relevant.size === 0 || k <= 0) return 0;
  const top = rankedIds.slice(0, k);
  for (let i = 0; i < top.length; i += 1) {
    if (relevant.has(top[i]!)) return 1 / (i + 1);
  }
  return 0;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

export function computeSplitHash(ids: string[]): string {
  const canonical = [...ids].sort().join("\n");
  return createHash("sha256").update(canonical).digest("hex");
}

export function deterministicSplit(index: number, devPercent = 40): SplitName {
  // Deterministic stratified 40% dev / 60% frozen test split: every 5 items -> 2 dev (0,1), 3 test (2,3,4).
  const bucket = index % 5;
  const devCutoff = Math.round((devPercent / 100) * 5);
  return bucket < devCutoff ? "dev" : "test";
}

export function summarizePillar(
  pillar: PillarId,
  name: string,
  split: SplitName,
  queries: QueryEvaluation[],
  hardGates: HardGateReport,
  extraSummary: Record<string, number> = {},
): PillarResult {
  const count = queries.length;
  const score = count === 0 ? 0 : queries.reduce((acc, q) => acc + q.score, 0) / count;
  const passRate = count === 0 ? 0 : queries.filter((q) => q.passed).length / count;
  const latencies = queries.map((q) => q.latencyMs);

  const grouped = new Map<string, QueryEvaluation[]>();
  for (const q of queries) {
    const bucket = grouped.get(q.subsuite) ?? [];
    bucket.push(q);
    grouped.set(q.subsuite, bucket);
  }
  const subsuites: Record<string, { score: number; passRate: number; count: number }> = {};
  for (const [sub, rows] of grouped.entries()) {
    subsuites[sub] = {
      score: rows.reduce((a, r) => a + r.score, 0) / rows.length,
      passRate: rows.filter((r) => r.passed).length / rows.length,
      count: rows.length,
    };
  }

  // Average numeric secondary metrics across queries where present.
  const metricSums = new Map<string, { sum: number; n: number }>();
  for (const q of queries) {
    for (const [key, val] of Object.entries(q.metrics)) {
      if (!Number.isFinite(val)) continue;
      const cur = metricSums.get(key) ?? { sum: 0, n: 0 };
      cur.sum += val;
      cur.n += 1;
      metricSums.set(key, cur);
    }
  }
  const summaryMetrics: Record<string, number> = {};
  for (const [key, { sum, n }] of metricSums.entries()) {
    summaryMetrics[key] = Number((sum / n).toFixed(4));
  }
  Object.assign(summaryMetrics, extraSummary);

  return {
    pillar,
    name,
    weight: PILLAR_WEIGHTS[pillar],
    split,
    score: Number(score.toFixed(6)),
    passRate: Number(passRate.toFixed(6)),
    count,
    subsuites,
    summaryMetrics,
    hardGates,
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    splitHash: computeSplitHash(queries.map((q) => q.id)),
    queries,
  };
}
