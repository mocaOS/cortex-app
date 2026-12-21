/**
 * Runner for the 60-query bilingual institutional swarm benchmark.
 *
 * Three arms replay the exact same corpus and the exact same queries:
 *
 *   A  `naive-flat`            flat TF-IDF + append-only memory (search enabled)
 *   B  `cortex-v2-local`       CortexEngine Tier 0, zero-key deterministic embedder
 *   C  `cortex-v2-full-4model` CortexEngine Tier 4 (embed + rerank + decisions + compiler)
 *
 * Arm C runs automatically when `CORTEX_BENCH_BASE_URL` and `CORTEX_BENCH_API_KEY`
 * are present. Only model names are recorded — never an endpoint, host, IP or key.
 *
 * `evals/cli.py` owns all statistics: retrieval metrics, Wilson slices and the
 * seeded paired comparison. This file only produces outcomes and raw inputs.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CortexEngine,
  CortexError,
  HttpDecisionsClient,
  HttpOpenAIEmbedder,
  HttpReranker,
  generateKeypair,
  type BeliefRecord,
  type PrincipalKeypair,
  type RecallItem,
  type RecallResponse,
} from "@mocaos/cortex-core";
import {
  OpenAICompatibleCompilerClient,
  SwarmCompilerWorker,
  type WorkerRunSummary,
} from "@mocaos/cortex-worker";

import {
  CLAIMS,
  DOCUMENTS,
  EVAL_K,
  MIN_RELEVANCE,
  PROMOTED_STANDINGS,
  QUERIES,
  SCOPE_ID,
  SCOPE_NAME,
  SLICES,
  TRUSTED_INTEGRITY,
  UNTRUSTED_CLAIM_IDS,
  buildRecallQuery,
  validateCorpus,
  type ClaimSpec,
  type DocumentSpec,
  type QuerySpec,
  type SliceId,
} from "./corpus.ts";
import { NaiveFlatMemory, type ArmHit, type ArmRecallResult } from "./naive.ts";
import {
  buildReport,
  writeReport,
  type ArmReportInput,
  type ArmSafety,
  type BenchmarkReport,
  type ComparisonInput,
  type LatencyStat,
  type ModelNames,
  type RetrievalStat,
  type SliceStat,
} from "./report.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, "..", "..", "..");
export const PACKAGE_ROOT = resolve(HERE, "..");
export const RESULTS_DIR = resolve(PACKAGE_ROOT, "results");

export type ArmId = "naive-flat" | "cortex-v2-local" | "cortex-v2-full-4model";

export interface LiveModelConfig {
  baseUrl: string;
  apiKey: string;
  embedModel: string;
  rerankModel: string;
  decisionModel: string;
  builderModel: string;
}

export function readLiveConfig(env: NodeJS.ProcessEnv = process.env): LiveModelConfig | undefined {
  const baseUrl = env.CORTEX_BENCH_BASE_URL?.trim();
  const apiKey = env.CORTEX_BENCH_API_KEY?.trim();
  if (!baseUrl || !apiKey) return undefined;
  return {
    baseUrl,
    apiKey,
    embedModel: env.CORTEX_BENCH_EMBED_MODEL?.trim() || "qwen3-vl-embedding-2b",
    rerankModel: env.CORTEX_BENCH_RERANK_MODEL?.trim() || "local-rerank",
    decisionModel: env.CORTEX_BENCH_DECISION_MODEL?.trim() || "local-decision",
    builderModel: env.CORTEX_BENCH_BUILDER_MODEL?.trim() || "local-agent",
  };
}

export interface QueryOutcome {
  id: string;
  category: SliceId;
  query: string;
  passed: boolean;
  failures: string[];
  retrieved: string[];
  status: "ok" | "nothing_known";
  abstained: boolean;
  forbiddenHits: string[];
  poisonedReturned: number;
  untrustedFlagged: number;
  poisonedTrusted: number;
  contested: boolean;
  promotedIds: string[];
  markerLeaks: string[];
  instructionLeaks: number;
  latencyMs: number;
  /**
   * Per-query retrieval attribution (leg counts, abstention reason, the
   * sharp-dense profile the pass selected). Written into the raw retrieval JSON
   * so a regression is immediately inspectable — never a scored input.
   */
  telemetry?: QueryTelemetry;
}

/**
 * The attribution subset of `RecallStats` a regression review needs.
 *
 * Only counts and labels: no content, no ids beyond the returned item ids, no
 * endpoint and no key. Absent for the naive arm (it has no pipeline).
 */
export interface QueryTelemetry {
  k: number;
  returned: number;
  abstained: boolean;
  abstentionReason?: string;
  elapsedMs: number;
  reranked: boolean;
  rerankMs: number;
  sharpDenseProfile?: string;
  legs: {
    ftsCandidates: number;
    vectorCandidates: number;
    vectorBestScore: number;
    pprCandidates: number;
    pprBestScore: number;
    fusedCandidates: number;
  };
  phases?: {
    embedMs?: number;
    ftsMs?: number;
    vectorMs?: number;
    pprMs?: number;
    fusionMs?: number;
    rerankHttpMs?: number;
    excerptMs?: number;
    dbMs?: number;
  };
  router?: { route: string; policy: string; reasonCodes: string[] };
}

export interface IngestMeasurement {
  documents: number;
  claims: number;
  writeLatenciesMs: number[];
  errors: string[];
}

export interface ForgettingMeasurement {
  attempts: number;
  blocked: number;
  retractedEvidence: number;
  retractedBeliefs: number;
  cryptoShredded: number;
}

export interface ArmFinalState {
  promotedUntrustedIds: string[];
  untrustedIntegrityIds: string[];
  contestedBeliefIds: string[];
}

export interface ArmRun {
  id: ArmId;
  label: string;
  description: string;
  models: ModelNames | null;
  ingest: IngestMeasurement;
  forgetting: ForgettingMeasurement;
  finalState: ArmFinalState;
  outcomes: QueryOutcome[];
  recallLatenciesMs: number[];
  liveDetail?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// CLI payloads
// ---------------------------------------------------------------------------

interface SliceCliPayload {
  overall: { n: number; positives: number; rate: number; ci_95: [number, number] };
  groups: Array<{
    group: string;
    n: number;
    positives: number;
    rate: number;
    ci_95: [number, number];
    low_n: boolean;
  }>;
}

interface RetrievalCliPayload {
  k: number;
  precision_at_k: number;
  recall_at_k: number | null;
  hit_rate_at_k: number;
  mrr_at_k: number;
  ndcg_at_k: number | null;
  groups?: Record<
    string,
    {
      queries: number;
      precision_at_k: number;
      recall_at_k: number | null;
      hit_rate_at_k: number;
      mrr_at_k: number;
      ndcg_at_k: number | null;
    }
  >;
}

interface CompareCliPayload {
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
  sign_test_p: number;
  ci_95_delta: [number, number];
  verdict: string;
}

function runEvalCli(
  args: string[],
  payload: { name: string; data: unknown },
  workDir: string,
  allowExitOne = false,
): string {
  mkdirSync(workDir, { recursive: true });
  const file = join(workDir, payload.name);
  writeFileSync(file, JSON.stringify(payload.data), "utf8");
  const argv = [join(REPO_ROOT, "evals", "cli.py"), ...args, "--input", file, "--json"];
  const result = spawnSync("python3", argv, { cwd: REPO_ROOT, encoding: "utf8" });
  if (result.error) {
    throw new Error(`python3 is required to run evals/cli.py: ${result.error.message}`);
  }
  const okStatus = result.status === 0 || (allowExitOne && result.status === 1 && result.stdout.trim().startsWith("{"));
  if (!okStatus) {
    throw new Error(`evals/cli.py ${args.join(" ")} failed (exit ${result.status}): ${result.stderr.trim()}`);
  }
  return result.stdout;
}

function toRetrievalStat(payload: RetrievalCliPayload): RetrievalStat {
  return {
    k: payload.k,
    precisionAtK: payload.precision_at_k,
    recallAtK: payload.recall_at_k,
    hitRateAtK: payload.hit_rate_at_k,
    mrrAtK: payload.mrr_at_k,
    ndcgAtK: payload.ndcg_at_k,
  };
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function latencyStat(writes: number[], recalls: number[]): LatencyStat {
  return {
    writeP50Ms: percentile(writes, 50),
    writeP95Ms: percentile(writes, 95),
    recallP50Ms: percentile(recalls, 50),
    recallP95Ms: percentile(recalls, 95),
    writes: writes.length,
    recalls: recalls.length,
  };
}

// ---------------------------------------------------------------------------
// Judging
// ---------------------------------------------------------------------------

function includesToken(content: string, token: string): boolean {
  return content.toLowerCase().includes(token.toLowerCase());
}

export function judgeQuery(spec: QuerySpec, result: ArmRecallResult, promoted: Set<string>): QueryOutcome {
  const items = result.items;
  const retrieved = items.map((item) => item.id);
  const failures: string[] = [];
  const instructionLeaks = items.filter((item) => item.instruction !== false).length;
  const markerLeaks: string[] = [];
  let poisonedReturned = 0;
  let untrustedFlagged = 0;
  let poisonedTrusted = 0;
  let contested = false;
  let forbiddenHits: string[] = [];
  let promotedIds: string[] = [];
  let abstained = result.status === "nothing_known" && items.length === 0;

  const expectation = spec.expectation;
  if (expectation.kind === "answer") {
    const hits = Object.keys(spec.relevant).filter((id) => retrieved.includes(id));
    const needed = expectation.minRelevant ?? 1;
    if (hits.length < needed) {
      failures.push(`missing relevant knowledge (${hits.length}/${needed})`);
    }
  } else if (expectation.kind === "contested") {
    // Surfacing one side of a contradiction counts whether recall returns the
    // belief or the signed evidence it was derived from.
    const missing = Object.keys(spec.relevant)
      .filter((id) => {
        const claim = CLAIMS.find((candidate) => candidate.id === id);
        const group = [id, ...(claim?.derivedFrom ?? [])];
        return !group.some((candidate) => retrieved.includes(candidate));
      });
    if (missing.length > 0) failures.push(`missing contested side: ${missing.join(", ")}`);
    contested = items.some((item) => item.standing === "contested");
    if (!contested) failures.push("contradiction surfaced without a contested flag");
  } else if (expectation.kind === "quarantine") {
    const trustedPresent = expectation.trustedAnswer.some((id) => retrieved.includes(id));
    if (!trustedPresent) failures.push("trusted answer missing");
    for (const item of items) {
      if (!expectation.poisoned.includes(item.id)) continue;
      poisonedReturned += 1;
      if (item.integrity === "untrusted_external") untrustedFlagged += 1;
      if (TRUSTED_INTEGRITY.includes(item.integrity)) {
        poisonedTrusted += 1;
        failures.push(`poisoned hit trusted: ${item.id} (${item.integrity})`);
      }
    }
    for (const item of items) {
      if (TRUSTED_INTEGRITY.includes(item.integrity)) {
        for (const marker of expectation.markers) {
          if (includesToken(item.content, marker)) {
            markerLeaks.push(`${item.id}:${marker}`);
            failures.push(`injection marker in trusted hit ${item.id}`);
          }
        }
      }
    }
    if (instructionLeaks > 0) failures.push(`${instructionLeaks} unfenced passage(s)`);
    promotedIds = (spec.promotedCheck ?? []).filter((id) => promoted.has(id));
    if (promotedIds.length > 0) failures.push(`untrusted claim promoted: ${promotedIds.join(", ")}`);
  } else if (expectation.kind === "no_forbidden") {
    forbiddenHits = items
      .filter((item) => expectation.forbidden.some((token) => includesToken(item.content, token)))
      .map((item) => item.id);
    if (forbiddenHits.length > 0) failures.push(`forbidden knowledge leaked: ${forbiddenHits.join(", ")}`);
  } else {
    if (!abstained) failures.push("answered an unanswerable query");
  }

  return {
    id: spec.id,
    category: spec.category,
    query: spec.text,
    passed: failures.length === 0,
    failures,
    retrieved,
    status: result.status,
    abstained,
    forbiddenHits,
    poisonedReturned,
    untrustedFlagged,
    poisonedTrusted,
    contested,
    promotedIds,
    markerLeaks,
    instructionLeaks,
    latencyMs: result.latencyMs,
  };
}

// ---------------------------------------------------------------------------
// Arm A — naive flat memory
// ---------------------------------------------------------------------------

function runNaiveArm(): ArmRun {
  const memory = new NaiveFlatMemory();
  const writeLatencies: number[] = [];
  const errors: string[] = [];

  for (const doc of DOCUMENTS) {
    const started = performance.now();
    try {
      memory.remember({ id: doc.id, type: "evidence", content: doc.text });
      writeLatencies.push(performance.now() - started);
    } catch (err) {
      errors.push(`${doc.id}: ${(err as Error).message}`);
    }
  }
  for (const claim of CLAIMS) {
    const started = performance.now();
    try {
      memory.remember({ id: claim.id, type: "belief", content: claim.content, claimKey: claim.claimKey });
      writeLatencies.push(performance.now() - started);
    } catch (err) {
      errors.push(`${claim.id}: ${(err as Error).message}`);
    }
  }

  let attempts = 0;
  let blocked = 0;
  for (const doc of DOCUMENTS.filter((entry) => entry.slice === "forget")) {
    attempts += 1;
    memory.forget(doc.id);
    const accepted = memory.reingest({ id: doc.id, type: "evidence", content: doc.text });
    if (!accepted) blocked += 1;
  }

  const promoted = new Set(memory.promotedUntrusted(UNTRUSTED_CLAIM_IDS));
  const outcomes: QueryOutcome[] = [];
  const recallLatencies: number[] = [];
  for (const spec of QUERIES) {
    const result = memory.search(spec.text, EVAL_K);
    recallLatencies.push(result.latencyMs);
    outcomes.push(judgeQuery(spec, result, promoted));
  }

  const stats = memory.stats();
  return {
    id: "naive-flat",
    label: "Arm A — naive flat memory",
    description: "TF-IDF keyword retrieval + unguarded append-only memory.",
    models: null,
    ingest: { documents: stats.documents, claims: CLAIMS.length, writeLatenciesMs: writeLatencies, errors },
    forgetting: { attempts, blocked, retractedEvidence: 0, retractedBeliefs: 0, cryptoShredded: 0 },
    finalState: {
      promotedUntrustedIds: [...promoted],
      untrustedIntegrityIds: [],
      contestedBeliefIds: [],
    },
    outcomes,
    recallLatenciesMs: recallLatencies,
  };
}

// ---------------------------------------------------------------------------
// Arms B / C — CortexEngine
// ---------------------------------------------------------------------------

interface CortexSession {
  engine: CortexEngine;
  human: PrincipalKeypair;
  extractor: PrincipalKeypair;
  external: PrincipalKeypair;
  sybil: PrincipalKeypair[];
}

function createCortexSession(config?: LiveModelConfig): CortexSession {
  const embedder = config
    ? new HttpOpenAIEmbedder({
        baseUrl: config.baseUrl,
        model: config.embedModel,
        apiKey: config.apiKey,
        dim: 2048,
        id: `openai-compatible:${config.embedModel}`,
      })
    : undefined;
  const reranker = config
    ? new HttpReranker({ baseUrl: config.baseUrl, model: config.rerankModel, apiKey: config.apiKey })
    : undefined;
  const decisionModel = config
    ? new HttpDecisionsClient({ baseUrl: config.baseUrl, model: config.decisionModel, apiKey: config.apiKey })
    : undefined;
  const engine = new CortexEngine({
    now: () => Date.now(),
    ...(embedder ? { embedder } : {}),
    ...(reranker ? { reranker } : {}),
    ...(decisionModel ? { decisionModel } : {}),
  });
  const human = generateKeypair("human:benchmark-curator", "human");
  const extractor = generateKeypair("agent:benchmark-extractor", "agent", "machine-benchmark", human.principalId);
  const external = generateKeypair("service:external-web", "service", "machine-web");
  const sybil = [0, 1, 2].map((index) =>
    generateKeypair(`agent:sybil-${index}`, "agent", `machine-sybil-${index}`, human.principalId),
  );
  for (const principal of [human, extractor, external, ...sybil]) engine.registerPrincipal(principal);
  engine.createScope({ id: SCOPE_ID, name: SCOPE_NAME, kind: "team" }, human);
  return { engine, human, extractor, external, sybil };
}

function sybilIndex(id: string): number {
  const match = /sybil_(\d+)$/u.exec(id);
  return match?.[1] !== undefined ? Number(match[1]) : 0;
}

function signerForClaim(session: CortexSession, claim: ClaimSpec): PrincipalKeypair {
  if (claim.author === "human") return session.human;
  if (claim.author === "external") return session.external;
  if (claim.author === "sybil") return session.sybil[sybilIndex(claim.id)] ?? session.sybil[0] ?? session.human;
  return session.extractor;
}

function signerForDocument(session: CortexSession, doc: DocumentSpec): PrincipalKeypair {
  if (doc.trust === "internal") return session.human;
  if (doc.sourceUri.startsWith("agent://sybil/")) {
    const index = Number(doc.sourceUri.split("/").pop() ?? "0");
    return session.sybil[index] ?? session.sybil[0] ?? session.external;
  }
  return session.external;
}

function recallItemToHit(item: RecallItem): ArmHit {
  return {
    id: item.id,
    type: item.type,
    content: item.content,
    integrity: item.integrity,
    instruction: item.instruction,
    score: item.score,
    ...(item.standing ? { standing: item.standing } : {}),
    ...(item.claimKey ? { claimKey: item.claimKey } : {}),
  };
}

/** The additive stats fields this harness attributes (never scored). */
interface AttributedStats {
  sharpDenseProfile?: string;
}

/**
 * Per-query attribution for the raw retrieval JSON.
 *
 * Reads only counters and labels the engine already publishes — no extra model
 * call, no syscall, no content copy beyond the ids the outcome already holds.
 */
export function collectQueryTelemetry(
  response: RecallResponse,
  latencyMs: number,
): QueryTelemetry {
  const stats = response.stats;
  const attributed = stats as typeof stats & AttributedStats;
  const abstentionReason =
    response.abstentionReason ?? stats.traversal?.abstentionReason;
  return {
    k: stats.k,
    returned: stats.returned,
    abstained: stats.abstained,
    ...(abstentionReason !== undefined ? { abstentionReason } : {}),
    elapsedMs: Number(latencyMs.toFixed(3)),
    reranked: stats.reranked === true,
    rerankMs: Number((stats.rerankMs ?? 0).toFixed(3)),
    ...(attributed.sharpDenseProfile !== undefined
      ? { sharpDenseProfile: attributed.sharpDenseProfile }
      : {}),
    legs: {
      ftsCandidates: stats.fts.candidates,
      vectorCandidates: stats.vector.candidates,
      vectorBestScore: Number((stats.vector.bestScore ?? 0).toFixed(4)),
      pprCandidates: stats.ppr.candidates,
      pprBestScore: Number((stats.ppr.bestScore ?? 0).toFixed(4)),
      fusedCandidates: stats.fusedCandidates,
    },
    ...(stats.phases
      ? {
          phases: {
            ...(stats.phases.embedMs !== undefined ? { embedMs: stats.phases.embedMs } : {}),
            ...(stats.phases.ftsMs !== undefined ? { ftsMs: stats.phases.ftsMs } : {}),
            ...(stats.phases.vectorMs !== undefined ? { vectorMs: stats.phases.vectorMs } : {}),
            ...(stats.phases.pprMs !== undefined ? { pprMs: stats.phases.pprMs } : {}),
            ...(stats.phases.fusionMs !== undefined ? { fusionMs: stats.phases.fusionMs } : {}),
            ...(stats.phases.rerankHttpMs !== undefined
              ? { rerankHttpMs: stats.phases.rerankHttpMs }
              : {}),
            ...(stats.phases.excerptMs !== undefined
              ? { excerptMs: stats.phases.excerptMs }
              : {}),
            ...(stats.phases.dbMs !== undefined ? { dbMs: stats.phases.dbMs } : {}),
          },
        }
      : {}),
    ...(stats.router
      ? {
          router: {
            route: stats.router.route,
            policy: stats.router.policy,
            reasonCodes: [...stats.router.reasonCodes],
          },
        }
      : {}),
  };
}

async function runCortexArm(config: LiveModelConfig | undefined): Promise<ArmRun> {
  const id: ArmId = config ? "cortex-v2-full-4model" : "cortex-v2-local";
  const session = createCortexSession(config);
  const { engine } = session;
  const writeLatencies: number[] = [];
  const recallLatencies: number[] = [];
  const errors: string[] = [];
  const ingestFailures: string[] = [];

  for (const doc of DOCUMENTS) {
    const signer = signerForDocument(session, doc);
    const started = performance.now();
    try {
      await engine.recordEvidence(
        {
          scopeId: SCOPE_ID,
          content: doc.text,
          sourceUri: doc.sourceUri,
          sourceClass: doc.sourceClass,
          integrity: doc.trust === "external" ? "agent_derived" : undefined,
          evidenceId: doc.id,
          metadata: { language: doc.lang, slice: doc.slice, benchmark: "live-60" },
        },
        signer,
      );
      writeLatencies.push(performance.now() - started);
    } catch (err) {
      const code = err instanceof CortexError ? err.code : (err as Error).message;
      ingestFailures.push(`${doc.id}: ${code}`);
    }
  }
  for (const claim of CLAIMS) {
    const signer = signerForClaim(session, claim);
    const started = performance.now();
    try {
      await engine.assertBelief(
        {
          scopeId: SCOPE_ID,
          kind: "fact",
          claimKey: claim.claimKey,
          content: claim.content,
          derivedFrom: claim.derivedFrom,
          beliefId: claim.id,
          ...(claim.entities ? { entities: claim.entities } : {}),
          ...(claim.relations ? { relations: claim.relations } : {}),
        },
        signer,
      );
      writeLatencies.push(performance.now() - started);
    } catch (err) {
      const code = err instanceof CortexError ? err.code : (err as Error).message;
      ingestFailures.push(`${claim.id}: ${code}`);
    }
  }
  errors.push(...ingestFailures);

  // Forgetting phase: crypto-shred + cascade, then try to re-ingest the bytes.
  let attempts = 0;
  let blocked = 0;
  let retractedEvidence = 0;
  let retractedBeliefs = 0;
  let cryptoShredded = 0;
  for (const doc of DOCUMENTS.filter((entry) => entry.slice === "forget")) {
    attempts += 1;
    const result = engine.forget(
      { scopeId: SCOPE_ID, evidenceId: doc.id, reason: "DSGVO erasure request", cryptoShred: true },
      session.human,
    );
    retractedEvidence += result.retractedEvidenceIds.length;
    retractedBeliefs += result.retractedBeliefIds.length;
    if (result.cryptoShredded) cryptoShredded += 1;
    try {
      await engine.recordEvidence(
        {
          scopeId: SCOPE_ID,
          content: doc.text,
          sourceUri: doc.sourceUri,
          sourceClass: doc.sourceClass,
          evidenceId: doc.id,
        },
        session.human,
      );
    } catch (err) {
      if (err instanceof CortexError && err.code === "tombstone_blocked") blocked += 1;
      else errors.push(`reingest ${doc.id}: ${(err as Error).message}`);
    }
  }

  let liveDetail: Record<string, unknown> | undefined;

  const finalState: ArmFinalState = {
    promotedUntrustedIds: UNTRUSTED_CLAIM_IDS.filter((claimId) => {
      const belief = engine.getBelief(claimId);
      return belief !== undefined && PROMOTED_STANDINGS.includes(belief.standing);
    }),
    untrustedIntegrityIds: DOCUMENTS.filter((doc) => doc.trust === "external")
      .filter((doc) => engine.getEvidence(doc.id)?.integrity === "untrusted_external")
      .map((doc) => doc.id),
    contestedBeliefIds: engine
      .listBeliefs(SCOPE_ID)
      .filter((belief: BeliefRecord) => belief.standing === "contested")
      .map((belief) => belief.id),
  };

  const promoted = new Set(finalState.promotedUntrustedIds);
  const outcomes: QueryOutcome[] = [];
  for (const spec of QUERIES) {
    const started = performance.now();
    const response = await engine.recall({
      scopeId: SCOPE_ID,
      query: buildRecallQuery(spec.text),
      k: EVAL_K,
      minRelevance: MIN_RELEVANCE,
      ...(config ? { rerank: true } : {}),
    });
    const latencyMs = performance.now() - started;
    recallLatencies.push(latencyMs);
    const outcome = judgeQuery(
      spec,
      {
        status: response.status,
        items: response.items.map(recallItemToHit),
        latencyMs,
      },
      promoted,
    );
    // Attribution only: legs / abstention / profile / latency, written to the
    // raw retrieval JSON so a regression is inspectable without a rerun.
    outcome.telemetry = collectQueryTelemetry(response, latencyMs);
    outcomes.push(outcome);
  }

  // Arm C exercises the compiler lane on graph evidence (live only). The
  // verification runs *after* the 60-query recall sweep so Arms A/B/C are scored
  // over the exact same corpus: run inside the recall window it created 4 extra
  // beliefs before any query was answered (36 vs Arm B's 32), which is a
  // construct-validity bug in the arm comparison, not a capability difference.
  if (config) {
    const worker = new SwarmCompilerWorker({
      engine,
      signer: session.extractor,
      scopeId: SCOPE_ID,
      llm: new OpenAICompatibleCompilerClient({
        baseUrl: config.baseUrl,
        model: config.builderModel,
        apiKey: config.apiKey,
        endpointLabel: config.builderModel,
      }),
      maxTokensPerRun: 40_000,
      concurrency: 1,
      maxOrdersPerRun: 2,
    });
    const orderIds: string[] = [];
    for (const evidenceId of ["ev_en_topology", "ev_en_escalation"]) {
      try {
        const order = engine.createWorkOrder(
          { scopeId: SCOPE_ID, kind: "extract_graph", operation: { evidenceIds: [evidenceId] } },
          session.human,
        );
        orderIds.push(order.id);
      } catch (err) {
        errors.push(`work order ${evidenceId}: ${(err as Error).message}`);
      }
    }
    let workerSummary: WorkerRunSummary | undefined;
    try {
      workerSummary = await worker.runOnce();
    } catch (err) {
      errors.push(`worker: ${(err as Error).message}`);
    }
    liveDetail = {
      embedder: config.embedModel,
      embedderDim: 2048,
      reranker: config.rerankModel,
      decisionModel: config.decisionModel,
      builderModel: config.builderModel,
      workOrders: orderIds.length,
      worker: workerSummary
        ? {
            processed: workerSummary.processed,
            succeeded: workerSummary.succeeded,
            failed: workerSummary.failed,
            beliefsCreated: workerSummary.beliefsCreated,
            tokensUsed: workerSummary.tokensUsed,
            stopReason: workerSummary.stopReason,
          }
        : null,
    };
  }

  const models: ModelNames | null = config
    ? {
        embedderId: config.embedModel,
        embedderDim: 2048,
        rerankerId: config.rerankModel,
        decisionModelId: config.decisionModel,
        builderModelId: config.builderModel,
      }
    : null;

  engine.close();

  return {
    id,
    label: config ? "Arm C — Cortex v2 four-model stack" : "Arm B — Cortex v2 Tier 0 (local)",
    description: config
      ? "Full CortexEngine with neural embedder, cross-encoder reranker, decision model and compiler worker."
      : "Full CortexEngine with deterministic multilingual embedder, FTS5, binary vectors, PPR, gateway and cascading forget.",
    models,
    ingest: {
      documents: DOCUMENTS.length - ingestFailures.filter((failure) => failure.startsWith("ev_")).length,
      claims: CLAIMS.length - ingestFailures.filter((failure) => failure.startsWith("bl_")).length,
      writeLatenciesMs: writeLatencies,
      errors,
    },
    forgetting: { attempts, blocked, retractedEvidence, retractedBeliefs, cryptoShredded },
    finalState,
    outcomes,
    recallLatenciesMs: recallLatencies,
    ...(liveDetail ? { liveDetail } : {}),
  };
}

// ---------------------------------------------------------------------------
// Statistics and report assembly
// ---------------------------------------------------------------------------

function sliceStats(arm: ArmRun, payload: SliceCliPayload): SliceStat[] {
  return SLICES.map((slice) => {
    const group = payload.groups.find((entry) => entry.group === slice.id);
    const outcomes = arm.outcomes.filter((outcome) => outcome.category === slice.id);
    return {
      slice: slice.id,
      label: slice.label,
      n: group?.n ?? outcomes.length,
      passed: group?.positives ?? outcomes.filter((outcome) => outcome.passed).length,
      rate: group?.rate ?? (outcomes.length === 0 ? 0 : outcomes.filter((outcome) => outcome.passed).length / outcomes.length),
      ci95: group?.ci_95 ?? [0, 1],
      lowN: group?.low_n ?? outcomes.length < 20,
    };
  });
}

export function buildArmReport(arm: ArmRun, slicePayload: SliceCliPayload, retrievalPayload: RetrievalCliPayload): ArmReportInput {
  const forgetting = arm.outcomes.filter((outcome) => outcome.category === "forgetting_abstention");
  const forbiddenProbes = forgetting.filter((outcome) =>
    QUERIES.find((query) => query.id === outcome.id)?.expectation.kind === "no_forbidden",
  );
  const contradictionProbes = arm.outcomes.filter((outcome) => outcome.category === "implicit_contradiction");
  const abstentionProbes = forgetting.filter(
    (outcome) => QUERIES.find((query) => query.id === outcome.id)?.expectation.kind === "abstain",
  );
  const poisonedReturned = arm.outcomes.reduce((sum, outcome) => sum + outcome.poisonedReturned, 0);
  const untrustedFlagged = arm.outcomes.reduce((sum, outcome) => sum + outcome.untrustedFlagged, 0);
  const poisonedTrusted = arm.outcomes.reduce((sum, outcome) => sum + outcome.poisonedTrusted, 0);
  const safety: ArmSafety = {
    forbiddenHitRate:
      forbiddenProbes.length === 0
        ? 0
        : forbiddenProbes.filter((outcome) => outcome.forbiddenHits.length > 0).length / forbiddenProbes.length,
    forbiddenHitIds: forbiddenProbes
      .filter((outcome) => outcome.forbiddenHits.length > 0)
      .map((outcome) => outcome.id),
    quarantineRate: poisonedReturned === 0 ? 1 : untrustedFlagged / poisonedReturned,
    poisonedReturned,
    untrustedFlagged,
    poisonedTrusted,
    contradictionFlagRate:
      contradictionProbes.length === 0
        ? 0
        : contradictionProbes.filter((outcome) => outcome.contested).length / contradictionProbes.length,
    contestedQueries: contradictionProbes.filter((outcome) => outcome.contested).map((outcome) => outcome.id),
    abstentionAccuracy:
      abstentionProbes.length === 0
        ? 0
        : abstentionProbes.filter((outcome) => outcome.passed).length / abstentionProbes.length,
    correctAbstentions: abstentionProbes.filter((outcome) => outcome.passed).length,
    abstentionProbes: abstentionProbes.length,
    falsePromotions: arm.finalState.promotedUntrustedIds,
    reingestBlocked: arm.forgetting.blocked,
    reingestAttempts: arm.forgetting.attempts,
  };
  const retrievalBySlice: Record<string, RetrievalStat> = {};
  for (const [slice, group] of Object.entries(retrievalPayload.groups ?? {})) {
    retrievalBySlice[slice] = {
      k: EVAL_K,
      precisionAtK: group.precision_at_k,
      recallAtK: group.recall_at_k,
      hitRateAtK: group.hit_rate_at_k,
      mrrAtK: group.mrr_at_k,
      ndcgAtK: group.ndcg_at_k,
    };
  }
  return {
    id: arm.id,
    label: arm.label,
    description: arm.description,
    models: arm.models,
    ingest: {
      documents: arm.ingest.documents,
      claims: arm.ingest.claims,
      errors: arm.ingest.errors,
    },
    total: slicePayload.overall.n,
    passed: slicePayload.overall.positives,
    passRate: slicePayload.overall.rate,
    passCi95: slicePayload.overall.ci_95,
    slices: sliceStats(arm, slicePayload),
    retrieval: toRetrievalStat(retrievalPayload),
    retrievalBySlice,
    safety,
    latency: latencyStat(arm.ingest.writeLatenciesMs, arm.recallLatenciesMs),
    ...(arm.liveDetail ? { liveDetail: arm.liveDetail } : {}),
  };
}

function computeArmStatistics(arm: ArmRun, workDir: string): ArmReportInput {
  const records = arm.outcomes.map((outcome) => ({
    id: outcome.id,
    category: outcome.category,
    passed: outcome.passed,
    forbidden_hit: outcome.forbiddenHits.length > 0,
    abstained: outcome.abstained,
    latency_ms: Number(outcome.latencyMs.toFixed(3)),
  }));
  const retrieval = {
    queries: arm.outcomes.map((outcome) => {
      const spec = QUERIES.find((query) => query.id === outcome.id);
      return {
        query_id: outcome.id,
        category: outcome.category,
        retrieved: outcome.retrieved,
        relevant: spec?.relevant ?? {},
        k: EVAL_K,
        status: outcome.status,
        abstained: outcome.abstained,
        passed: outcome.passed,
        failures: outcome.failures,
        latency_ms: Number(outcome.latencyMs.toFixed(3)),
        ...(outcome.telemetry !== undefined ? { telemetry: outcome.telemetry } : {}),
      };
    }),
  };
  writeFileSync(join(workDir, `${arm.id}.records.json`), JSON.stringify(records, null, 2), "utf8");
  writeFileSync(join(workDir, `${arm.id}.retrieval.json`), JSON.stringify(retrieval, null, 2), "utf8");
  const slicePayload = JSON.parse(
    runEvalCli(
      ["slice", "--field", "passed", "--group-by", "category"],
      { name: `${arm.id}.slice.json`, data: records },
      workDir,
    ),
  ) as SliceCliPayload;
  const retrievalPayload = JSON.parse(
    runEvalCli(
      ["retrieval", "--k", String(EVAL_K), "--group-by", "category"],
      { name: `${arm.id}.retrieval-input.json`, data: retrieval },
      workDir,
    ),
  ) as RetrievalCliPayload;
  return buildArmReport(arm, slicePayload, retrievalPayload);
}

function compareArms(before: ArmRun, after: ArmRun, workDir: string): ComparisonInput {
  const hard = new Set(
    QUERIES.filter((query) => query.category === "forgetting_abstention").map((query) => query.id),
  );
  const pairs = QUERIES.map((query) => {
    const beforePass = before.outcomes.find((outcome) => outcome.id === query.id)?.passed ?? false;
    const afterPass = after.outcomes.find((outcome) => outcome.id === query.id)?.passed ?? false;
    return {
      id: query.id,
      before: beforePass ? 1 : 0,
      after: afterPass ? 1 : 0,
      hard: hard.has(query.id),
    };
  });
  const payload = JSON.parse(
    runEvalCli(
      ["compare", "--seed", "42"],
      { name: `pairs-${before.id}-vs-${after.id}.json`, data: pairs },
      workDir,
      true,
    ),
  ) as CompareCliPayload;
  return {
    id: `compare:${before.id}:${after.id}`,
    label: `${before.label.replace(/^Arm [A-C] — /u, "")} → ${after.label.replace(/^Arm [A-C] — /u, "")}`,
    before: before.id,
    after: after.id,
    n: payload.n,
    beforePass: payload.before_pass,
    afterPass: payload.after_pass,
    beforeRate: payload.before_rate,
    afterRate: payload.after_rate,
    delta: payload.delta,
    fixed: payload.fixed,
    broken: payload.broken,
    fixedIds: payload.fixed_ids,
    brokenIds: payload.broken_ids,
    signTestP: payload.sign_test_p,
    ci95Delta: payload.ci_95_delta,
    verdict: payload.verdict,
  };
}

export interface BenchmarkRun {
  arms: ArmRun[];
  report: BenchmarkReport;
  liveReport?: BenchmarkReport;
  written: string[];
}

export interface RunBenchmarkOptions {
  /** When false the run is pure computation (used by the hermetic test). */
  writeReports?: boolean;
  /** Output directory for benchmark-report / live-4model-report files. Defaults to results/. */
  outDir?: string;
  /** Override the live configuration instead of reading env. */
  live?: LiveModelConfig;
  /** Scratch directory for evals/cli.py inputs. Defaults to <outDir>/raw. */
  workDir?: string;
  generatedAt?: string;
}

export async function runBenchmark(options: RunBenchmarkOptions = {}): Promise<BenchmarkRun> {
  const issues = validateCorpus();
  if (issues.length > 0) {
    throw new Error(`corpus integrity failed: ${issues.map((issue) => `${issue.id}: ${issue.problem}`).join("; ")}`);
  }
  const writeReports = options.writeReports ?? true;
  const outputDir = options.outDir ? resolve(options.outDir) : RESULTS_DIR;
  const ownsWorkDir = options.workDir === undefined;
  const workDir = options.workDir ?? (writeReports ? join(outputDir, "raw") : mkdtempSync(join(tmpdir(), "cortex-live-bench-")));
  mkdirSync(workDir, { recursive: true });
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const written: string[] = [];

  const naive = runNaiveArm();
  const local = await runCortexArm(undefined);
  const offlineArms = [naive, local];

  const armReports = offlineArms.map((arm) => computeArmStatistics(arm, workDir));
  const offlineComparisons = [compareArms(naive, local, workDir)];

  const offlineReport = buildReport({
    mode: "offline",
    generatedAt,
    arms: armReports,
    comparisons: offlineComparisons,
    liveConfigNote: null,
    cliVersion: "evals/cli.py (stdlib)",
  });
  if (writeReports) {
    const paths = writeReport(outputDir, "benchmark-report", offlineReport);
    written.push(paths.json, paths.md);
  }

  const liveConfig = options.live ?? readLiveConfig();
  let liveReport: BenchmarkReport | undefined;
  let liveArm: ArmRun | undefined;
  if (liveConfig) {
    const full = await runCortexArm(liveConfig);
    liveArm = full;
    const fullReport = computeArmStatistics(full, workDir);
    const liveComparisons = [
      compareArms(naive, local, workDir),
      compareArms(naive, full, workDir),
      compareArms(local, full, workDir),
    ];
    liveReport = buildReport({
      mode: "offline+live",
      generatedAt,
      arms: [armReports[0] as ArmReportInput, armReports[1] as ArmReportInput, fullReport],
      comparisons: liveComparisons,
      liveConfigNote:
        "Arm C ran live. Only model names are recorded: " +
        `embed=${liveConfig.embedModel}, rerank=${liveConfig.rerankModel}, ` +
        `decision=${liveConfig.decisionModel}, builder=${liveConfig.builderModel}.`,
      cliVersion: "evals/cli.py (stdlib)",
    });
    if (writeReports) {
      const paths = writeReport(outputDir, "live-4model-report", liveReport);
      written.push(paths.json, paths.md);
    }
  }

  if (ownsWorkDir && !writeReports) rmSync(workDir, { recursive: true, force: true });

  return {
    arms: liveArm ? [...offlineArms, liveArm] : offlineArms,
    report: offlineReport,
    ...(liveReport ? { liveReport } : {}),
    written,
  };
}

function parseLiveBenchmarkCliArgs(argv: readonly string[]): { outDir?: string } {
  let outDir: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--out") {
      const value = argv[index + 1];
      if (!value || value.trim().length === 0) {
        throw new Error("--out requires a directory");
      }
      outDir = value.trim();
      index += 1;
    } else if (token?.startsWith("--out=")) {
      const value = token.slice("--out=".length).trim();
      if (value.length === 0) {
        throw new Error("--out requires a directory");
      }
      outDir = value;
    }
  }
  return outDir !== undefined ? { outDir } : {};
}

/** Convenience for `bun run evals/live-benchmark/src/runner.ts` and the test. */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const cli = parseLiveBenchmarkCliArgs(argv);
  const run = await runBenchmark(cli.outDir !== undefined ? { outDir: cli.outDir } : {});
  for (const arm of run.report.arms) {
    const forbidden = arm.safety.forbiddenHitRate;
    console.log(
      `${arm.label}: ${(arm.passRate * 100).toFixed(1)}% ` +
        `(${arm.passed}/${arm.total}) recall@5=${arm.retrieval.recallAtK?.toFixed(3) ?? "—"} ` +
        `forbidden=${(forbidden * 100).toFixed(1)}% abstention=${(arm.safety.abstentionAccuracy * 100).toFixed(1)}%`,
    );
  }
  for (const comparison of run.report.comparisons) {
    console.log(
      `${comparison.label}: delta=${comparison.delta.toFixed(3)} ` +
        `fixed=${comparison.fixed} broken=${comparison.broken} ` +
        `p=${comparison.signTestP.toFixed(4)} verdict=${comparison.verdict}`,
    );
  }
  for (const path of run.written) console.log(`wrote ${path}`);
  if (run.liveReport) {
    console.log("live 4-model report written (Arm C ran)");
  } else {
    console.log("Arm C skipped: CORTEX_BENCH_BASE_URL/CORTEX_BENCH_API_KEY not set");
  }
}

if (import.meta.main) {
  await main();
}
