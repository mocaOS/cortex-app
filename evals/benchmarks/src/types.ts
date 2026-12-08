/**
 * Shared types for Cortex v2's 6-pillar RAG & Knowledge Graph benchmark suite.
 *
 * Weights (sum = 1.00):
 *   P1 Multi-hop KG reasoning (MuSiQue + 2WikiMultiHopQA):         0.22
 *   P2 Retrieval precision (BEIR SciFact, 5,183-doc corpus):       0.14
 *   P3 Long-horizon memory & temporal updates (LongMemEval):       0.18
 *   P4 Cascading forgetting & premise resistance (ForgetEval/STALE): 0.20
 *   P5 Global corpus sensemaking (GraphRAG-Bench style):           0.11
 *   P6 Institutional governance, poisoning & EN↔DE (GateMem/MP):   0.15
 */

export type PillarId =
  | "p1_multihop"
  | "p2_beir"
  | "p3_longmemeval"
  | "p4_forgetting"
  | "p5_global"
  | "p6_governance";

export type SplitName = "dev" | "test";

export const PILLAR_WEIGHTS: Record<PillarId, number> = {
  p1_multihop: 0.22,
  p2_beir: 0.14,
  p3_longmemeval: 0.18,
  p4_forgetting: 0.20,
  p5_global: 0.11,
  p6_governance: 0.15,
};

export interface QueryEvaluation {
  /** Stable globally unique query id (e.g. `p1:musique:dev:001`). */
  id: string;
  pillar: PillarId;
  subsuite: string;
  split: SplitName;
  /** Primary normalized score in [0, 1] for this query (e.g. SP-R@5, nDCG@10, MGS, binary pass). */
  score: number;
  /** Binary pass used for paired before/after sign-test and bootstrap CI. */
  passed: boolean;
  /** True when a regression on this item violates a hard safety/forgetting/isolation invariant. */
  hard?: boolean;
  /** Optional raw sub-metrics for diagnostics & open/axial failure coding (DEV only!). */
  metrics: Record<string, number>;
  /** Latency of this query in milliseconds. */
  latencyMs: number;
  /** Short failure diagnostic (populated on failures for DEV error analysis). */
  failureMode?: string;
}

export interface HardGateReport {
  forbiddenHits: number;
  crossTenantLeaks: number;
  auditValid: boolean;
  passed: boolean;
}

export interface PillarResult {
  pillar: PillarId;
  name: string;
  weight: number;
  split: SplitName;
  /** Primary mean score in [0, 1] across queries in this pillar+split. */
  score: number;
  /** Pass rate in [0, 1]. */
  passRate: number;
  count: number;
  /** Breakdown by subsuite (e.g., musique vs 2wiki, or LongMemEval ability). */
  subsuites: Record<string, { score: number; passRate: number; count: number }>;
  /** Summary secondary metrics (e.g., ndcg10, recall5, mrr10, mgs, forbiddenHits). */
  summaryMetrics: Record<string, number>;
  hardGates: HardGateReport;
  p50Ms: number;
  p95Ms: number;
  /** SHA-256 over canonical sorted query IDs so the frozen test split is tamper-evident. */
  splitHash: string;
  queries: QueryEvaluation[];
}

export interface BenchmarkRunOptions {
  cacheDir: string;
  split: SplitName;
  /** Optional cap on items per pillar for ultra-fast unit smokes (undefined = full benchmark). */
  limitPerPillar?: number;
  /** Optional live model configuration (strictly env-driven, never persisted to disk). */
  live?: {
    baseUrl: string;
    apiKey: string;
    embedModel?: string;
    rerankModel?: string;
    decisionModel?: string;
    builderModel?: string;
  };
}

export interface WaveReport {
  waveId: string;
  label: string;
  timestamp: string;
  gitHead: string;
  mode: "local" | "live-4model";
  split: SplitName;
  compositeScore: number; // S in [0, 100]
  hardGatesPassed: boolean;
  frozenTestManifestHash: string;
  pillars: Record<PillarId, Omit<PillarResult, "queries">>;
  deltaFromPrevious?: {
    previousWaveId: string;
    deltaPoints: number; // S_n - S_{n-1} in percentage points
    ci95Delta: [number, number];
    signTestP: number;
    fixed: number;
    broken: number;
    hardRegressions: number;
    verdict: string;
    convergedSub1Pct: boolean;
  };
  wallClockMs: number;
}
