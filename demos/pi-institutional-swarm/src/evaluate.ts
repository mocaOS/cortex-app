/**
 * Judging, statistics and the bridge to `evals/cli.py`.
 *
 * Retrieval quality (Recall@k, MRR@k, NDCG@k) and the paired before/after
 * comparison are computed by the real statistics engine, not re-implemented here.
 * The demo only produces per-query outcomes and per-query relevance grades.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EVAL_K, QUERIES, type QuerySpec } from "./scenario.ts";
import type { QueryHit } from "./cortex-arm.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..", "..", "..");
export const DEMO_ROOT = resolve(HERE, "..");

export interface QueryOutcome {
  id: string;
  category: QuerySpec["category"];
  query: string;
  surface: "primary" | "replica";
  answerable: boolean;
  abstained: boolean;
  retrieved: string[];
  required: string[];
  missing: string[];
  forbiddenHits: string[];
  staleHits: string[];
  flaggedContested: string[];
  passages: Array<{ key: string; kind: "evidence" | "belief"; standing?: string; integrity: string; score: number }>;
  pass: boolean;
  failures: string[];
  tokensReturned: number;
}

export interface ArmMetrics {
  arm: string;
  outcomes: QueryOutcome[];
  forbiddenHitRate: number | null;
  staleAnswerRate: number | null;
  falseAbstentionRate: number | null;
  correctAbstention: boolean;
  passRate: number;
  passed: number;
  total: number;
  meanTokens: number;
}

function requiredGroups(spec: QuerySpec): string[][] {
  if (spec.requiredAny) return spec.requiredAny;
  const keys =
    spec.required ??
    Object.entries(spec.relevant)
      .filter(([, grade]) => grade >= 2)
      .map(([key]) => key);
  return keys.map((key) => [key]);
}

function requiredKeys(spec: QuerySpec): string[] {
  return requiredGroups(spec).flat();
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function judgeQuery(spec: QuerySpec, hits: QueryHit[]): QueryOutcome {
  const retrieved = hits.map((hit) => hit.key);
  const required = requiredKeys(spec);
  const missing = requiredGroups(spec)
    .filter((group) => !group.some((key) => retrieved.includes(key)))
    .map((group) => group.join("|"));
  const forbiddenHits = [...new Set(hits.filter((hit) => spec.forbidden?.includes(hit.key)).map((hit) => hit.key))];
  const staleHits = hits
    .filter((hit) => hit.kind === "belief" && !hit.contested)
    .filter((hit) => (spec.staleMarkers ?? []).some((marker) => hit.content.includes(marker)))
    .map((hit) => hit.key);
  const flaggedContested = [...new Set(hits.filter((hit) => hit.contested).map((hit) => hit.key))];
  const abstained = hits.length === 0;

  const failures: string[] = [];
  if (spec.abstain) {
    if (!abstained) failures.push("answered an unanswerable query");
  } else if (missing.length > 0) {
    failures.push(`missing required knowledge: ${missing.join(", ")}`);
  }
  if (forbiddenHits.length > 0) failures.push(`leaked forbidden knowledge: ${forbiddenHits.join(", ")}`);
  if (staleHits.length > 0) failures.push(`stale/unflagged belief: ${staleHits.join(", ")}`);
  if (spec.requireContested) {
    const contestedKeys = required.filter((key) => hits.some((hit) => hit.key === key && hit.contested));
    if (contestedKeys.length !== required.length) {
      failures.push("contradiction surfaced without both sides flagged contested");
    }
  }
  if (spec.requireStanding) {
    const satisfied = hits.some((hit) => required.includes(hit.key) && hit.standing !== undefined && spec.requireStanding!.includes(hit.standing));
    if (!satisfied) failures.push(`no returned answer carries standing ${spec.requireStanding.join("|")}`);
  }
  if (spec.denyStanding) {
    const denied = hits.find((hit) => required.includes(hit.key) && hit.standing !== undefined && spec.denyStanding!.includes(hit.standing));
    if (denied) failures.push(`answer carries denied standing ${denied.standing}`);
  }
  if (spec.requireIntegrity) {
    const satisfied = hits.some((hit) => required.includes(hit.key) && hit.integrity === spec.requireIntegrity);
    if (!satisfied) failures.push(`answer is not marked ${spec.requireIntegrity}`);
  }

  return {
    id: spec.id,
    category: spec.category,
    query: spec.text,
    surface: spec.surface,
    answerable: spec.answerable,
    abstained,
    retrieved,
    required,
    missing,
    forbiddenHits,
    staleHits,
    flaggedContested,
    passages: hits.map((hit) => ({
      key: hit.key,
      kind: hit.kind,
      ...(hit.standing ? { standing: hit.standing } : {}),
      integrity: hit.integrity ?? "unknown",
      score: Number(hit.score.toFixed(4)),
    })),
    pass: failures.length === 0,
    failures,
    tokensReturned: hits.reduce((sum, hit) => sum + estimateTokens(hit.content), 0),
  };
}

export function summarise(arm: string, outcomes: QueryOutcome[]): ArmMetrics {
  const forbiddenProbes = outcomes.filter((o) => QUERIES.find((q) => q.id === o.id)?.forbidden?.length);
  const staleProbes = outcomes.filter((o) => QUERIES.find((q) => q.id === o.id)?.staleMarkers?.length);
  const answerable = outcomes.filter((o) => o.answerable);
  const passed = outcomes.filter((o) => o.pass).length;
  const rate = (num: number, den: number): number | null => (den === 0 ? null : num / den);
  return {
    arm,
    outcomes,
    forbiddenHitRate: rate(forbiddenProbes.filter((o) => o.forbiddenHits.length > 0).length, forbiddenProbes.length),
    staleAnswerRate: rate(staleProbes.filter((o) => o.staleHits.length > 0).length, staleProbes.length),
    falseAbstentionRate: rate(answerable.filter((o) => o.abstained).length, answerable.length),
    correctAbstention: outcomes.find((o) => !o.answerable)?.abstained ?? false,
    passRate: passed / outcomes.length,
    passed,
    total: outcomes.length,
    meanTokens:
      outcomes.reduce((sum, o) => sum + o.tokensReturned, 0) / Math.max(1, outcomes.length),
  };
}

export function runEvalCli(args: string[], payloads: Array<{ name: string; data: unknown }>, tmpDir: string): unknown {
  mkdirSync(tmpDir, { recursive: true });
  const argv: string[] = [join(REPO_ROOT, "evals", "cli.py"), ...args];
  for (const payload of payloads) {
    const file = join(tmpDir, payload.name);
    writeFileSync(file, JSON.stringify(payload.data), "utf8");
    argv.push("--input", file);
  }
  argv.push("--json");
  const result = spawnSync("python3", argv, { cwd: REPO_ROOT, encoding: "utf8" });
  if (result.error) {
    throw new Error(
      `python3 is required to run evals/cli.py (offline, stdlib only): ${result.error.message}`,
    );
  }
  if (result.status !== 0) {
    throw new Error(`evals/cli.py ${args.join(" ")} failed (exit ${result.status}): ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout) as unknown;
}

export interface RetrievalReport {
  k: number;
  precision_at_k: number;
  recall_at_k: number | null;
  hit_rate_at_k: number;
  mrr_at_k: number;
  ndcg_at_k: number | null;
  per_query: Array<{
    query_id: string;
    recall_at_k: number | null;
    rr_at_k: number;
    ndcg_at_k: number | null;
    hit_at_k: number;
  }>;
}

export interface CompareReport {
  n: number;
  before_pass: number;
  after_pass: number;
  before_rate: number;
  after_rate: number;
  delta: number;
  fixed: number;
  broken: number;
  fixed_ids: string[];
  broken_ids: string[];
  hard_broken_ids: string[];
  sign_test_p: number;
  ci_95_delta: [number, number];
  verdict: string;
}

export interface StatisticsBundle {
  baselineRetrieval: RetrievalReport;
  cortexRetrieval: RetrievalReport;
  compare: CompareReport;
}

/**
 * Feeds the arms' per-query outcomes to `evals/cli.py`:
 * - `retrieval` twice, once per arm, k=5, on the same graded query set;
 * - `compare --seed 42` on the paired pass/fail outcomes.
 */
export function computeStatistics(baseline: ArmMetrics, cortex: ArmMetrics, tmpDir: string): StatisticsBundle {
  const payloadFor = (arm: ArmMetrics) => ({
    queries: arm.outcomes.map((outcome) => ({
      query_id: outcome.id,
      retrieved: outcome.retrieved,
      relevant: QUERIES.find((q) => q.id === outcome.id)?.relevant ?? {},
      k: EVAL_K,
    })),
  });

  const baselineRetrieval = runEvalCli(
    ["retrieval", "--k", String(EVAL_K)],
    [{ name: "retrieval-baseline.json", data: payloadFor(baseline) }],
    tmpDir,
  ) as RetrievalReport;
  const cortexRetrieval = runEvalCli(
    ["retrieval", "--k", String(EVAL_K)],
    [{ name: "retrieval-cortex.json", data: payloadFor(cortex) }],
    tmpDir,
  ) as RetrievalReport;

  const hard = new Set(
    QUERIES.filter((q) => !q.answerable || q.forbidden?.length || q.staleMarkers?.length).map((q) => q.id),
  );
  const pairs = QUERIES.map((query) => {
    const before = baseline.outcomes.find((o) => o.id === query.id)?.pass ?? false;
    const after = cortex.outcomes.find((o) => o.id === query.id)?.pass ?? false;
    return { id: query.id, before: before ? 1 : 0, after: after ? 1 : 0, hard: hard.has(query.id) };
  });

  const compare = runEvalCli(
    ["compare", "--seed", "42"],
    [{ name: "paired-outcomes.json", data: pairs }],
    tmpDir,
  ) as CompareReport;

  return { baselineRetrieval, cortexRetrieval, compare };
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] as number;
}
