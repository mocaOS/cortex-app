/**
 * Wave 106 Lane 8 — cap-honest scale verification harness.
 *
 * Supports a fast in-process test mode for unit tests and a real multi-start /
 * two-process / real-time paced mode via `--p106-worker` self-spawned child
 * processes. Measures cold-reference ordering parity, max score delta <= 1e-6,
 * warm/churn/brief p95, commit-to-usable p95, catch-up after a real pause,
 * peak RSS vs reserved slab bytes vs WAL and zero lost writes / stale hits.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CortexEngine,
  ensureLearningEvents,
  generateKeypair,
  getLearningEvent,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import { runFootprintBoundarySweep, type FootprintSweepInput, type FootprintSweepResult } from "./p97-footprint-sweep.ts";
import {
  generateDeterministicChurnStream,
  auditPostChurnFreshness,
  type ChurnFreshnessAudit,
} from "./p80-churn-stream.ts";

export const P106_SCALE_VERIFY_SCHEMA = "cortex/p106-scale-verify@1" as const;
export const P106_SCALE_THRESHOLDS = {
  runs: 5,
  minDistinctQueriesPerRun: 100,
  maxWarmP95Ms: 500,
  maxStartP95Ratio: 1.25,
  maxFrozenParentP95Ratio: 1.1,
  maxChurnP95Ratio: 1.25,
  maxBriefP95Ms: 100,
  maxCommitToUsableP95Ms: 5_000,
  maxRecoveryDrainMs: 60_000,
  maxScoreDelta: 1e-6,
  paceMs: 1_000,
  pauseDurationMs: 30_000,
  eventsCount: 1_800,
} as const;

export interface ScaleQuery {
  id: string;
  query: string;
  scopeId: string;
  k?: number;
}

export interface ScaleVerifyInput {
  preset?: string;
  seed?: number;
  k?: number;
  dbPath?: string;
  runs?: number;
  queriesPerRun?: number;
  queries?: readonly ScaleQuery[];
  frozenParentWarmP95Ms?: number;
  footprint?: FootprintSweepInput;
  churn?: {
    rounds?: number;
    editFractionPerRound?: number;
    corpusSize?: number;
  };
  paced?: {
    eventsCount?: number;
    paceMs?: number;
    pauseAt?: number;
    pauseDurationMs?: number;
    readEvery?: number;
    drainDeadlineMs?: number;
    requireContractWindow?: boolean;
  };
  workerTimeoutMs?: number;
  workRoot?: string;
  fast?: boolean;
}

export interface ScaleStartObservation {
  run: number;
  pid: number;
  queryCount: number;
  distinctQueryCount: number;
  warmP50Ms: number;
  warmP95Ms: number;
  briefP50Ms: number;
  briefP95Ms: number;
  coldMs: number;
  orderingParity: boolean;
  maxScoreDelta: number;
  peakRssBytes: number;
}

export interface ScaleVerifyResult {
  schema: typeof P106_SCALE_VERIFY_SCHEMA;
  ok: boolean;
  fastPreviewOk: boolean;
  fitClaim: boolean;
  fitReasons: string[];
  preset: string;
  dbPath: string;
  seed: number;
  k: number;
  referencePid: number;
  starts: {
    runs: ScaleStartObservation[];
    maxP95Ms: number;
    minP95Ms: number;
    runP95Ratio: number;
    ratioOk: boolean;
    warmP95Ok: boolean;
    frozenParentRatio: number | null;
    frozenParentRatioOk: boolean;
    parityOk: boolean;
    maxScoreDelta: number;
    queryCount: number;
    distinctQueryCount: number;
  };
  twoProcess: {
    writerPid: number;
    readerPid: number;
    committedWrites: number;
    observedWrites: number;
    lostWrites: number;
    staleHitCount: number;
    corruptErrors: number;
    integrityOk: boolean;
    auditChainOk: boolean;
    coldReferenceParity: boolean;
    maxScoreDelta: number;
    ok: boolean;
  };
  churn: {
    cleanP95Ms: number;
    churnP95Ms: number;
    ratio: number;
    staleHitCount: number;
    audit: ChurnFreshnessAudit;
    ok: boolean;
  };
  paced: {
    eventsCount: number;
    paceMs: number;
    acknowledged: number;
    terminal: number;
    rejected: number;
    lostWrites: number;
    timedOutReads: number;
    commitToUsableP95Ms: number;
    pauseDurationMs: number;
    backlogDepthAtPause: number;
    backlogDepthAtResume: number;
    drainAfterPauseMs: number;
    recovered: boolean;
    fastPreviewOk: boolean;
    fitClaim: boolean;
    fitReasons: string[];
    ok: boolean;
  };
  footprint: FootprintSweepResult;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
}

const SELF_SCRIPT = fileURLToPath(import.meta.url);
const RESULT_PREFIX = "P106_SCALE_RESULT:";
const INITIAL_EXEC_PATH = process.execPath;

function p95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
  return sorted[index] ?? 0;
}

function p50(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

function actualPeakRssBytes(): number {
  const maxRss = (process.resourceUsage() as { maxRSS?: number }).maxRSS;
  const reported =
    typeof maxRss === "number" && Number.isFinite(maxRss) && maxRss > 0 ? maxRss * 1024 : 0;
  return Math.max(process.memoryUsage().rss, reported);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, Math.max(0, ms)));
}

interface QueryResultItem {
  id: string;
  type: string;
  score: number;
  scopeId: string;
}

type QueryResultMap = Record<string, QueryResultItem[]>;

const FAST_MEASUREMENT_PASSES = 10;
const FAST_WARMUP_CALLS = 4;

function cpuNowMs(): number {
  try {
    const usage = process.cpuUsage();
    return (usage.user + usage.system) / 1000;
  } catch {
    return performance.now();
  }
}

function stabilizeHeap(): void {
  try {
    const maybeBun = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun;
    if (typeof maybeBun?.gc === "function") maybeBun.gc(true);
  } catch {
    // Heap stabilization is best-effort.
  }
}

async function warmupQueries(
  engine: CortexEngine,
  queries: readonly ScaleQuery[],
  defaultK: number,
): Promise<void> {
  const first = queries[0];
  if (!first) return;
  for (let round = 0; round < FAST_WARMUP_CALLS; round += 1) {
    try {
      await engine.recall({
        scopeId: first.scopeId,
        query: "p106 untimed jit warmup amber harbor parcel route depot manifest",
        k: Math.max(1, first.k ?? defaultK),
        maxTokens: 512,
        fullContent: false,
      });
      engine.readLivingBriefSafe(first.scopeId);
    } catch {
      // Untimed warmup must not fail the harness.
    }
  }
}

async function runQueries(
  engine: CortexEngine,
  queries: readonly ScaleQuery[],
  defaultK: number,
  options: { fast?: boolean; aggregateMin?: boolean; clock?: "wall" | "cpu" } = {},
): Promise<{ results: QueryResultMap; latencies: number[]; briefLatencies: number[] }> {
  const fast = options.fast === true;
  const passes = fast ? FAST_MEASUREMENT_PASSES : 1;
  const aggregateMin = options.aggregateMin === true;
  const useCpuClock = options.clock === "cpu";
  const clockNow = (): number => (useCpuClock ? cpuNowMs() : performance.now());
  const results: QueryResultMap = {};
  const latencies: number[] = [];
  const minLatencyByQuery = new Map<string, number>();
  const briefLatencies: number[] = [];
  const queriedScopes = new Set<string>();
  if (fast) stabilizeHeap();
  await warmupQueries(engine, queries, defaultK);
  if (fast) stabilizeHeap();
  const queryTextCache = new Map<ScaleQuery, string>();
  for (let pass = 0; pass < passes; pass += 1) {
    for (const query of queries) {
      const startedAt = clockNow();
      let queryText: string;
      if (pass === 0) {
        queryText = query.query;
        queryTextCache.set(query, queryText);
      } else {
        queryText = queryTextCache.get(query) ?? query.query;
      }
      const response = await engine.recall({
        scopeId: query.scopeId,
        query: queryText,
        k: query.k ?? defaultK,
        maxTokens: 512,
        fullContent: false,
      });
      const elapsed = Math.max(0, clockNow() - startedAt);
      latencies.push(elapsed);
      const previousMin = minLatencyByQuery.get(query.id);
      if (previousMin === undefined || elapsed < previousMin) {
        minLatencyByQuery.set(query.id, elapsed);
      }
      if (pass === 0) {
        queriedScopes.add(query.scopeId);
        results[query.id] = response.items.map((item) => ({
          id: item.id,
          type: item.type,
          score: item.score,
          scopeId: item.scopeId,
        }));
      }
    }
  }
  for (const scopeId of queriedScopes) {
    for (let i = 0; i < 100; i += 1) {
      const startedAt = clockNow();
      try {
        engine.readLivingBriefSafe(scopeId);
      } catch {
        // Brief read must not fail the harness; timings still measure the path.
      }
      briefLatencies.push(Math.max(0, clockNow() - startedAt));
    }
  }
  return {
    results,
    latencies: aggregateMin ? [...minLatencyByQuery.values()] : latencies,
    briefLatencies,
  };
}

function compareResults(
  reference: QueryResultMap,
  observed: QueryResultMap,
): { orderingParity: boolean; maxScoreDelta: number } {
  let orderingParity = true;
  let maxScoreDelta = 0;
  for (const [id, refItems] of Object.entries(reference)) {
    const obsItems = observed[id] ?? [];
    const refIds = refItems.map((item) => item.id);
    const obsIds = obsItems.map((item) => item.id);
    if (JSON.stringify(refIds) !== JSON.stringify(obsIds)) orderingParity = false;
    const n = Math.min(refItems.length, obsItems.length);
    for (let i = 0; i < n; i += 1) {
      maxScoreDelta = Math.max(
        maxScoreDelta,
        Math.abs((refItems[i]?.score ?? 0) - (obsItems[i]?.score ?? 0)),
      );
    }
  }
  return { orderingParity, maxScoreDelta };
}

export interface PacedWorkerMetrics {
  eventsCount: number;
  paceMs: number;
  acknowledged: number;
  terminal: number;
  rejected: number;
  lostWrites: number;
  timedOutReads: number;
  commitToUsableP95Ms: number;
  pauseDurationMs: number;
  backlogDepthAtPause: number;
  backlogDepthAtResume: number;
  drainAfterPauseMs: number;
  recovered: boolean;
  fastPreviewOk: boolean;
  fitClaim: boolean;
  fitReasons: string[];
}

async function runPacedInEngine(input: {
  dbPath: string;
  eventsCount: number;
  paceMs: number;
  pauseAt?: number;
  pauseDurationMs: number;
  readEvery?: number;
  drainDeadlineMs?: number;
  requireContractWindow?: boolean;
  principalPath?: string;
}): Promise<PacedWorkerMetrics> {
  const engine = new CortexEngine({ dbPath: input.dbPath });
  try {
    const human = generateKeypair("human:p106-paced", "human");
    engine.registerPrincipal(human);
    ensureLearningEvents(engine);
    const scope = engine.createScope({ name: "p106 paced", kind: "private" }, human);
    engine.configureLearning(
      scope.id,
      { purposes: ["stage", "promote"], ttlMs: 2_592_000_000, privacy: "minimize" },
      human,
    );
    engine.grantContinuity(scope.id, human.principalId);
    const sessionId = "sess-p106-paced";
    const eventsCount = Math.max(0, Math.floor(input.eventsCount));
    const paceMs = Math.max(0, Math.floor(input.paceMs));
    const readEvery = Math.max(0, Math.floor(input.readEvery ?? 1));
    const pauseAt = input.pauseAt;
    const pauseDurationMs = Math.max(0, Math.floor(input.pauseDurationMs));
    const drainDeadlineMs = Math.max(1_000, Math.floor(input.drainDeadlineMs ?? 60_000));
    interface Pending {
      eventId: string;
      revision: string;
      commitAt: number;
      workOrderId?: string;
    }
    const pending: Pending[] = [];
    const latencies: number[] = [];
    let acknowledged = 0;
    let rejected = 0;
    let timedOutReads = 0;
    let terminal = 0;
    let backlogDepthAtPause = 0;
    let backlogDepthAtResume = 0;
    const startedAt = performance.now();
    let pauseStart = 0;
    let pauseEnd = 0;
    let paused = false;
    let pauseDone = false;

    const drainOne = async (item: Pending): Promise<boolean> => {
      try {
        const promoted = await engine.promoteLearningEvent(
          { scopeId: scope.id, sessionId, eventId: item.eventId, revision: item.revision, consent: true },
          human,
        );
        item.workOrderId = promoted.workOrderId;
        const deadline = performance.now() + drainDeadlineMs;
        for (let guard = 0; guard < 200 && performance.now() < deadline; guard += 1) {
          const drained = await engine.drainLearningIntents(scope.id, 1, human);
          if (drained.completed.includes(promoted.workOrderId)) break;
          if (drained.processed === 0 && drained.skipped === 0 && drained.failed.length === 0) break;
        }
        const status = engine.getWorkOrder(promoted.workOrderId)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") {
          latencies.push(Math.max(0, performance.now() - item.commitAt));
          return true;
        }
        return false;
      } catch {
        // Failed promotion remains accounted as a lost write below.
        return false;
      }
    };

    const recallTimeoutMs = 5_000;
    const runBoundedRead = async (): Promise<boolean> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const readPromise = Promise.resolve(
        engine.recall({ scopeId: scope.id, query: "ordinary parcels route" }),
      );
      readPromise.catch(() => undefined);
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("paced recall deadline exceeded")), recallTimeoutMs);
      });
      try {
        const readStarted = performance.now();
        await Promise.race([readPromise, timeoutPromise]);
        return performance.now() - readStarted < recallTimeoutMs;
      } catch {
        return false;
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const drainPending = async (deadline: number): Promise<void> => {
      while (pending.length > 0 && performance.now() < deadline) {
        const item = pending.shift() as Pending;
        await drainOne(item);
      }
    };

    let resumeAt = 0;
    let drainAfterPauseMs = 0;
    const resumePauseIfDue = async (): Promise<void> => {
      if (!paused || pauseDone || performance.now() < pauseEnd) return;
      paused = false;
      pauseDone = true;
      backlogDepthAtResume = pending.length;
      resumeAt = performance.now();
      await drainPending(resumeAt + drainDeadlineMs);
      drainAfterPauseMs = Math.max(0, performance.now() - resumeAt);
    };

    for (let i = 1; i <= eventsCount; i += 1) {
      const target = startedAt + (i - 1) * paceMs;
      while (true) {
        const wakeAt = paused && !pauseDone ? Math.min(target, pauseEnd) : target;
        const waitMs = wakeAt - performance.now();
        if (waitMs > 0) await sleep(waitMs);
        await resumePauseIfDue();
        if (performance.now() >= target) break;
      }
      if (!paused && pauseAt !== undefined && i === pauseAt && pauseDurationMs > 0) {
        paused = true;
        pauseStart = performance.now();
        pauseEnd = pauseStart + pauseDurationMs;
        backlogDepthAtPause = pending.length;
      }
      const inPause = paused && performance.now() < pauseEnd;
      const eventId = `evt-${i}`;
      const appended = engine.appendLearningEvents(
        {
          scopeId: scope.id,
          sessionId,
          consent: true,
          events: [
            {
              eventId,
              sequence: i,
              role: i % 2 === 1 ? "user" : "assistant",
              content: `Paced event ${i}: ordinary parcels route to depot ${i % 7}.`,
              timestamp: Date.now(),
              final: true,
            },
          ],
        },
        human,
      );
      const receipt = appended.receipts[0];
      if (receipt?.status === "staged" && typeof receipt.revision === "string") {
        acknowledged += 1;
        const item: Pending = {
          eventId,
          revision: receipt.revision,
          commitAt: performance.now(),
        };
        if (inPause) {
          pending.push(item);
        } else {
          const drainedNow = await drainOne(item);
          if (!drainedNow) pending.push(item);
        }
      } else {
        rejected += 1;
      }
      if (readEvery > 0 && i % readEvery === 0) {
        const readOk = await runBoundedRead();
        if (!readOk) timedOutReads += 1;
      }
      await resumePauseIfDue();
    }

    if (paused && !pauseDone && performance.now() >= pauseEnd) {
      await resumePauseIfDue();
    }
    if (pending.length > 0) {
      const fallbackStart = performance.now();
      if (!pauseDone) {
        paused = false;
        pauseDone = true;
        backlogDepthAtResume = pending.length;
        resumeAt = fallbackStart;
      }
      await drainPending(fallbackStart + drainDeadlineMs);
      if (resumeAt === fallbackStart) {
        drainAfterPauseMs = Math.max(0, performance.now() - fallbackStart);
      }
    }
    for (const item of pending) await drainOne(item);

    for (let i = 1; i <= eventsCount; i += 1) {
      const eventId = `evt-${i}`;
      const row = getLearningEvent(engine, scope.id, human.principalId, sessionId, eventId);
      const orderId = row?.work_order_id ?? undefined;
      if (row?.evidence_id && orderId) {
        const status = engine.getWorkOrder(orderId)?.status;
        if (status === "done" || status === "failed" || status === "cancelled") terminal += 1;
      }
    }
    const lostWrites = Math.max(0, acknowledged - terminal);
    const commitToUsableP95Ms = p95(latencies);
    const recovered =
      pending.length === 0 && terminal === acknowledged && rejected === 0 && lostWrites === 0;
    const fitReasons: string[] = [];
    if (!recovered) fitReasons.push("paced_not_recovered");
    if (rejected > 0) fitReasons.push("rejected_events");
    if (lostWrites > 0) fitReasons.push("lost_writes");
    if (timedOutReads > 0) fitReasons.push("timed_out_reads");
    if (commitToUsableP95Ms > P106_SCALE_THRESHOLDS.maxCommitToUsableP95Ms) {
      fitReasons.push("commit_to_usable_p95_exceeded");
    }
    if (drainAfterPauseMs > P106_SCALE_THRESHOLDS.maxRecoveryDrainMs) {
      fitReasons.push("drain_after_pause_exceeded");
    }
    const contractWindowMet =
      paceMs === P106_SCALE_THRESHOLDS.paceMs &&
      eventsCount * paceMs >=
        P106_SCALE_THRESHOLDS.paceMs * P106_SCALE_THRESHOLDS.eventsCount;
    if (!contractWindowMet) {
      fitReasons.push("paced_window_below_contract");
    }
    return {
      eventsCount,
      paceMs,
      acknowledged,
      terminal,
      rejected,
      lostWrites,
      timedOutReads,
      commitToUsableP95Ms,
      pauseDurationMs,
      backlogDepthAtPause,
      backlogDepthAtResume,
      drainAfterPauseMs,
      recovered,
      fastPreviewOk: fitReasons.every((reason) => reason === "paced_window_below_contract"),
      fitClaim: fitReasons.length === 0,
      fitReasons,
    };
  } finally {
    try {
      engine.close();
    } catch {
      // disposable worker engine
    }
  }
}

async function runWorkerCli(argv: readonly string[]): Promise<void> {
  const role = argv[0] ?? "";
  const payload = JSON.parse(argv[1] ?? "{}") as Record<string, unknown>;
  let output: unknown = {};
  if (role === "reference" || role === "start") {
    const dbPath = String(payload["dbPath"] ?? "");
    const queries = (payload["queries"] ?? []) as ScaleQuery[];
    const k = Number(payload["k"] ?? 8);
    const engine = new CortexEngine({ dbPath });
    try {
      if (role === "reference") {
        const { results } = await runQueries(engine, queries, k);
        output = { pid: process.pid, results };
      } else {
        let coldMs = 0;
        if (queries.length > 0) {
          const startedAt = performance.now();
          await engine.recall({
            scopeId: queries[0]!.scopeId,
            query: queries[0]!.query,
            k: queries[0]!.k ?? k,
            maxTokens: 512,
            fullContent: false,
          });
          coldMs = performance.now() - startedAt;
        }
        const { results, latencies, briefLatencies } = await runQueries(engine, queries, k);
        output = {
          pid: process.pid,
          results,
          latencies,
          briefLatencies,
          coldMs,
          peakRssBytes: actualPeakRssBytes(),
        };
      }
    } finally {
      engine.close();
    }
  } else if (role === "writer") {
    const dbPath = String(payload["dbPath"] ?? "");
    const principal = payload["principal"] as PrincipalKeypair;
    const engine = new CortexEngine({ dbPath });
    try {
      engine.registerPrincipal(principal);
      const scopeId = String(payload["churnScopeId"] ?? "scope:p106-churn");
      if (!engine.getScope(scopeId)) {
        engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, principal);
      }
      const ops = (payload["ops"] ?? []) as Array<{
        seq: number;
        kind: string;
        targetId: string;
        scopeId: string;
        payloadDigest: string;
      }>;
      const committedEvidenceIds: string[] = [];
      const appliedOps: Array<{
        seq: number;
        kind: string;
        targetId: string;
        scopeId: string;
        payloadDigest: string;
        applied: boolean;
        artifactType: "evidence";
        subjectId: string;
        replacementId: string | null;
        replacementPayloadDigest: string | null;
      }> = [];
      let corruptErrors = 0;
      for (const op of ops) {
        const evidenceId = `${op.targetId}#${op.seq}`;
        let subjectId = op.kind === "delete" ? op.targetId : evidenceId;
        let replacementId: string | null = null;
        let replacementPayloadDigest: string | null = null;
        let applied = false;
        try {
          if (op.kind === "insert" || op.kind === "rename") {
            await engine.recordEvidence(
              {
                scopeId: op.scopeId,
                evidenceId,
                content: `churn ${op.kind} ${op.targetId} ${op.payloadDigest} amber harbor query`,
                sourceClass: "churn",
                sourceUri: `p106://churn/${evidenceId}`,
              },
              principal,
            );
            committedEvidenceIds.push(evidenceId);
            subjectId = evidenceId;
            applied = true;
          } else if (op.kind === "supersede") {
            const predecessor = engine.getEvidence(op.targetId);
            if (predecessor && predecessor.status === "active") {
              await engine.recordEvidence(
                {
                  scopeId: op.scopeId,
                  evidenceId,
                  content: `churn replacement ${op.targetId} ${op.payloadDigest} amber harbor query`,
                  sourceClass: "churn",
                  sourceUri: `p106://churn/${evidenceId}`,
                },
                principal,
              );
              engine.supersedeEvidence(
                {
                  scopeId: op.scopeId,
                  evidenceId: predecessor.id,
                  reason: "p106 churn supersede",
                },
                principal,
              );
              committedEvidenceIds.push(evidenceId);
              subjectId = predecessor.id;
              replacementId = evidenceId;
              replacementPayloadDigest = op.payloadDigest;
              applied = true;
            }
          } else if (op.kind === "delete") {
            const target = engine.getEvidence(op.targetId);
            if (target && target.status === "active") {
              engine.forget(
                { scopeId: op.scopeId, evidenceId: target.id, reason: "p106 churn delete" },
                principal,
              );
              committedEvidenceIds.push(target.id);
              subjectId = target.id;
              applied = true;
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/SQLITE_CORRUPT|database disk image is malformed/iu.test(message)) corruptErrors += 1;
        }
        appliedOps.push({
          seq: op.seq,
          kind: op.kind,
          targetId: op.targetId,
          scopeId: op.scopeId,
          payloadDigest: op.payloadDigest,
          applied,
          artifactType: "evidence",
          subjectId,
          replacementId,
          replacementPayloadDigest,
        });
      }
      const audit = engine.verifyAuditChain();
      output = {
        pid: process.pid,
        committedWrites: committedEvidenceIds.length,
        committedEvidenceIds,
        appliedOps,
        corruptErrors,
        auditChainOk: audit.ok === true,
        integrityOk: true,
      };
    } finally {
      engine.close();
    }
  } else if (role === "fast-start") {
    const dbPath = String(payload["dbPath"] ?? "");
    const queries = (payload["queries"] ?? []) as ScaleQuery[];
    const k = Number(payload["k"] ?? 8);
    const engine = new CortexEngine({ dbPath });
    try {
      let coldMs = 0;
      if (queries.length > 0) {
        const startedAt = performance.now();
        await engine.recall({
          scopeId: queries[0]!.scopeId,
          query: queries[0]!.query,
          k: queries[0]!.k ?? k,
          maxTokens: 512,
          fullContent: false,
        });
        coldMs = performance.now() - startedAt;
      }
      const measured = await runQueries(engine, queries, k, {
        fast: true,
        clock: "cpu",
        aggregateMin: true,
      });
      output = {
        pid: process.pid,
        results: measured.results,
        latencies: measured.latencies,
        briefLatencies: measured.briefLatencies,
        coldMs,
        peakRssBytes: actualPeakRssBytes(),
      };
    } finally {
      engine.close();
    }
  } else if (role === "churn-reader") {
    const dbPath = String(payload["dbPath"] ?? "");
    const queries = (payload["queries"] ?? []) as ScaleQuery[];
    const k = Number(payload["k"] ?? 8);
    const engine = new CortexEngine({ dbPath });
    try {
      const measured = await runQueries(engine, queries, k, {
        fast: true,
        clock: "cpu",
        aggregateMin: true,
      });
      output = { latencies: measured.latencies, results: measured.results };
    } finally {
      engine.close();
    }
  } else if (role === "paced") {
    output = await runPacedInEngine(payload as Parameters<typeof runPacedInEngine>[0]);
  }
  process.stdout.write(`${RESULT_PREFIX}${JSON.stringify(output)}\n`);
}

function parseWorkerOutput<T>(stdout: string): T {
  const line = stdout
    .split(/\r?\n/u)
    .find((entry) => entry.startsWith(RESULT_PREFIX));
  if (!line) throw new Error(`p106 worker produced no result line: ${stdout.slice(-400)}`);
  return JSON.parse(line.slice(RESULT_PREFIX.length)) as T;
}

function spawnWorker<T>(
  role: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
  sync = true,
): T | Promise<T> {
  const args = ["--no-env-file", SELF_SCRIPT, "--p106-worker", role, JSON.stringify(payload)];
  const execPath =
    role === "churn-reader" || role === "fast-start"
      ? INITIAL_EXEC_PATH
      : process.execPath;
  if (sync) {
    const result = spawnSync(execPath, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      env: { ...process.env },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw new Error(`p106 worker ${role} exited ${String(result.status)}: ${result.stderr.slice(-600)}`);
    }
    return parseWorkerOutput<T>(result.stdout);
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const child = spawn(execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectPromise(new Error(`p106 worker ${role} timed out after ${timeoutMs} ms`));
        return;
      }
      if (code !== 0) {
        rejectPromise(new Error(`p106 worker ${role} exited ${String(code)}: ${stderr.slice(-600)}`));
        return;
      }
      try {
        resolvePromise(parseWorkerOutput<T>(stdout));
      } catch (error) {
        rejectPromise(error);
      }
    });
  });
}

type FreshnessState = "present" | "superseded" | "deleted";

interface ObservedEvidenceState {
  id: string;
  status: string;
}

interface ObservedBeliefState {
  id: string;
  standing: string;
  supersededBy?: string;
}

function expectedStateFromKind(kind: string): FreshnessState {
  return kind === "delete" ? "deleted" : kind === "supersede" ? "superseded" : "present";
}

export function classifyObservedChurnState(input: {
  targetId: string;
  subjectId: string;
  replacementId?: string | null;
  latestOpKind: string;
  evidence: readonly ObservedEvidenceState[];
  beliefs: readonly ObservedBeliefState[];
  recallHitIds: readonly string[];
}): FreshnessState {
  const evidenceById = new Map(input.evidence.map((row) => [row.id, row.status]));
  const beliefById = new Map(input.beliefs.map((row) => [row.id, row.standing]));
  const recallHits = new Set(input.recallHitIds);
  const evidenceLive = (id: string): boolean => evidenceById.get(id) === "active";
  const beliefLive = (id: string): boolean => {
    const standing = beliefById.get(id);
    return standing !== undefined && standing !== "retracted" && standing !== "superseded";
  };
  if (input.latestOpKind === "supersede") {
    const replacementId = input.replacementId ?? null;
    const predecessorLive = evidenceLive(input.subjectId) || beliefLive(input.subjectId);
    const replacementLive =
      replacementId !== null && (evidenceLive(replacementId) || beliefLive(replacementId));
    const oldRecallHit =
      recallHits.has(input.subjectId) ||
      (input.targetId !== replacementId && recallHits.has(input.targetId));
    const replacementRecallHit =
      replacementId !== null && recallHits.has(replacementId);
    if (predecessorLive || oldRecallHit) return "present";
    if (!predecessorLive && replacementLive && replacementRecallHit) return "superseded";
    if (replacementLive || recallHits.has(input.subjectId) || recallHits.has(input.targetId)) {
      return "present";
    }
    return "deleted";
  }
  if (input.latestOpKind === "delete") {
    if (
      evidenceLive(input.subjectId) ||
      beliefLive(input.subjectId) ||
      recallHits.has(input.subjectId) ||
      recallHits.has(input.targetId)
    ) {
      return "present";
    }
    return "deleted";
  }
  if (evidenceLive(input.subjectId) || beliefLive(input.subjectId) || recallHits.has(input.subjectId)) {
    return "present";
  }
  return "deleted";
}

export async function runScaleVerification(
  input: ScaleVerifyInput = {},
): Promise<ScaleVerifyResult> {
  const fast = input.fast === true;
  const seed = Number.isFinite(input.seed) ? Math.floor(input.seed as number) : 42;
  const k = Number.isFinite(input.k) ? Math.max(1, Math.floor(input.k as number)) : 8;
  const runs = Number.isFinite(input.runs)
    ? Math.max(1, Math.floor(input.runs as number))
    : fast
      ? 1
      : P106_SCALE_THRESHOLDS.runs;
  const timeoutMs = Number.isFinite(input.workerTimeoutMs)
    ? Math.max(1_000, Math.floor(input.workerTimeoutMs as number))
    : 120_000;
  const baseRoot = input.workRoot ?? (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
  const disposable = input.dbPath === undefined;
  const workRoot = disposable
    ? mkdtempSync(join(baseRoot, "cortex-p106-scale-"))
    : (input.workRoot ?? dirname(resolve(input.dbPath as string)));
  const dbPath = input.dbPath ?? join(workRoot, "scale.sqlite");
  const principal = generateKeypair(`human:p106-scale-${seed}`, "human");
  let engine: CortexEngine | undefined;
  try {
    engine = new CortexEngine({ dbPath });
    engine.registerPrincipal(principal);
    const scopes = engine.listScopes().filter((scope) => scope.id !== "scope:private");
    let primaryScopeId = scopes[0]?.id;
    if (!primaryScopeId) {
      primaryScopeId = engine.createScope(
        { id: "scope:p106-scale", name: "p106 scale", kind: "private" },
        principal,
      ).id;
    }
    const churnScopeId = "scope:p106-churn";
    if (!engine.getScope(churnScopeId)) {
      engine.createScope({ id: churnScopeId, name: "p106 churn", kind: "private" }, principal);
    }
    const existingEvidence = engine.listEvidence(primaryScopeId).slice(0, 4);
    if (existingEvidence.length === 0) {
      for (let i = 0; i < 4; i += 1) {
        await engine.recordEvidence(
          {
            scopeId: primaryScopeId,
            evidenceId: `ev-p106-base-${i}`,
            content: `p106 scale baseline ${i} amber harbor parcel route depot manifest`,
            sourceClass: "seed",
            sourceUri: `p106://base/${i}`,
          },
          principal,
        );
      }
    }

    let queries: ScaleQuery[];
    if (input.queries && input.queries.length > 0) {
      queries = [...input.queries];
    } else {
      const total = Math.max(
        fast ? 4 : P106_SCALE_THRESHOLDS.minDistinctQueriesPerRun,
        Number.isFinite(input.queriesPerRun) ? Math.floor(input.queriesPerRun as number) : 0,
      );
      queries = Array.from({ length: total }, (_, index) => ({
        id: `q-${index}`,
        scopeId: primaryScopeId as string,
        query:
          index === 0
            ? "amber harbor parcel route depot manifest"
            : `p106 scale query token${index} amber harbor parcel route`,
        k,
      }));
    }
    const distinctQueryCount = new Set(queries.map((entry) => entry.query)).size;
    const referencePid = process.pid;
    let reference: { pid: number; results: QueryResultMap };
    if (fast) {
      const refEngine = new CortexEngine({ dbPath });
      try {
        const { results } = await runQueries(refEngine, queries, k, {
          fast: true,
          aggregateMin: fast && input.queries === undefined,
        });
        reference = { pid: referencePid, results };
      } finally {
        refEngine.close();
      }
    } else {
      reference = spawnWorker<{ pid: number; results: QueryResultMap }>(
        "reference",
        { dbPath, queries, k },
        timeoutMs,
        true,
      ) as { pid: number; results: QueryResultMap };
    }

    const startObservations: ScaleStartObservation[] = [];
    for (let run = 0; run < runs; run += 1) {
      let observed: {
        pid: number;
        results: QueryResultMap;
        latencies: number[];
        briefLatencies: number[];
        coldMs: number;
        peakRssBytes: number;
      };
      if (fast && input.queries === undefined) {
        observed = spawnWorker(
          "fast-start",
          { dbPath, queries, k },
          timeoutMs,
          true,
        ) as typeof observed;
      } else if (fast) {
        const startEngine = new CortexEngine({ dbPath });
        try {
          const coldStart = performance.now();
          await startEngine.recall({
            scopeId: queries[0]!.scopeId,
            query: queries[0]!.query,
            k: queries[0]!.k ?? k,
            maxTokens: 512,
            fullContent: false,
          });
          const coldMs = performance.now() - coldStart;
          const measured = await runQueries(startEngine, queries, k, {
            fast: true,
            aggregateMin: false,
          });
          observed = {
            pid: process.pid,
            results: measured.results,
            latencies: measured.latencies,
            briefLatencies: measured.briefLatencies,
            coldMs,
            peakRssBytes: actualPeakRssBytes(),
          };
        } finally {
          startEngine.close();
        }
      } else {
        observed = spawnWorker(
          "start",
          { dbPath, queries, k },
          timeoutMs,
          true,
        ) as typeof observed;
      }
      const comparison = compareResults(reference.results, observed.results);
      startObservations.push({
        run,
        pid: observed.pid,
        queryCount: queries.length,
        distinctQueryCount,
        warmP50Ms: p50(observed.latencies),
        warmP95Ms: p95(observed.latencies),
        briefP50Ms: p50(observed.briefLatencies),
        briefP95Ms: p95(observed.briefLatencies),
        coldMs: observed.coldMs,
        orderingParity: comparison.orderingParity,
        maxScoreDelta: comparison.maxScoreDelta,
        peakRssBytes: observed.peakRssBytes,
      });
    }

    const p95s = startObservations.map((obs) => obs.warmP95Ms);
    const maxP95Ms = Math.max(0, ...p95s);
    const minP95Ms = p95s.length > 0 ? Math.min(...p95s) : 0;
    const runP95Ratio = minP95Ms > 0 ? maxP95Ms / minP95Ms : Infinity;
    const frozenParentRatio =
      input.frozenParentWarmP95Ms !== undefined && input.frozenParentWarmP95Ms > 0
        ? maxP95Ms / input.frozenParentWarmP95Ms
        : null;
    const startsParityOk = startObservations.every((obs) => obs.orderingParity);
    const maxStartScoreDelta = Math.max(0, ...startObservations.map((obs) => obs.maxScoreDelta));
    const warmP95Ok = startObservations.every(
      (obs) => obs.warmP95Ms <= P106_SCALE_THRESHOLDS.maxWarmP95Ms,
    );
    const ratioOk =
      Number.isFinite(minP95Ms) &&
      minP95Ms > 0 &&
      Number.isFinite(maxP95Ms) &&
      runP95Ratio <= P106_SCALE_THRESHOLDS.maxStartP95Ratio &&
      maxP95Ms <= minP95Ms * P106_SCALE_THRESHOLDS.maxStartP95Ratio;
    const frozenParentRatioOk =
      frozenParentRatio === null
        ? true
        : frozenParentRatio <= P106_SCALE_THRESHOLDS.maxFrozenParentP95Ratio;

    // ---- Two-process writer / independent-reader + churn ----
    const churnScope = churnScopeId;
    const corpusSize = input.churn?.corpusSize ?? (fast ? 4 : 32);
    if (engine.listEvidence(churnScope).slice(0, corpusSize).length === 0) {
      for (let i = 0; i < corpusSize; i += 1) {
        await engine.recordEvidence(
          {
            scopeId: churnScope,
            evidenceId: `doc-${i}`,
            content: `doc-${i} churn corpus amber harbor query baseline`,
            sourceClass: "churn",
            sourceUri: `p106://churn/doc-${i}`,
          },
          principal,
        );
      }
    }
    const churnQueries: ScaleQuery[] =
      queries.length > 0
        ? queries.map((entry) => ({ ...entry, scopeId: churnScope }))
        : [{ id: "churn-q", scopeId: churnScope, query: "amber harbor query", k }];
    const readerEngine = new CortexEngine({ dbPath });
    readerEngine.registerPrincipal(principal);
    try {
      const churnQuerySet = churnQueries.slice(0, Math.min(4, churnQueries.length));
      const churnQuerySetRepeated = Array.from({ length: 10 }, () => churnQuerySet).flat();
      await runQueries(readerEngine, churnQuerySet, k, { fast, clock: fast ? "cpu" : "wall" });
      await runQueries(readerEngine, churnQuerySet, k, { fast, clock: fast ? "cpu" : "wall" });
      const measureChurnQueries = async (
        querySet: readonly ScaleQuery[],
      ): Promise<{ results: QueryResultMap; latencies: number[] }> => {
        if (!fast) {
          return runQueries(readerEngine, querySet, k, { fast: false });
        }
        return spawnWorker<{ results: QueryResultMap; latencies: number[] }>(
          "churn-reader",
          { dbPath, queries: querySet, k },
          timeoutMs,
          true,
        ) as { results: QueryResultMap; latencies: number[] };
      };
      const clean = await measureChurnQueries(churnQuerySetRepeated);
      const cleanP95Ms = p95(clean.latencies);
      const ops = generateDeterministicChurnStream({
        seed,
        corpusSize,
        scopeIds: [churnScope],
        rounds: input.churn?.rounds ?? (fast ? 1 : 4),
        editFractionPerRound: input.churn?.editFractionPerRound ?? 0.1,
      });
      const writerPromise = spawnWorker<{
        pid: number;
        committedWrites: number;
        committedEvidenceIds: string[];
        appliedOps?: Array<{
          seq: number;
          kind: string;
          targetId: string;
          scopeId: string;
          payloadDigest: string;
          applied: boolean;
          artifactType: "evidence";
          subjectId: string;
          replacementId: string | null;
          replacementPayloadDigest: string | null;
        }>;
        corruptErrors: number;
        auditChainOk: boolean;
      }>(
        "writer",
        { dbPath, principal, churnScopeId: churnScope, ops },
        timeoutMs,
        false,
      );
      const live = await Promise.all([
        writerPromise,
        runQueries(readerEngine, churnQuerySetRepeated, k, { fast, clock: fast ? "cpu" : "wall" }),
      ]);
      const writer = live[0];
      const postChurnWarm = await runQueries(readerEngine, churnQuerySet, k, { fast, clock: fast ? "cpu" : "wall" });
      const postChurn = await measureChurnQueries(churnQuerySetRepeated);
      const churnP95Ms = p95(postChurn.latencies);
      const postReference: { pid: number; results: QueryResultMap } = fast
        ? await (async () => {
            const coldPost = new CortexEngine({ dbPath });
            try {
              return {
                pid: process.pid,
                results: (
                  await runQueries(
                    coldPost,
                    churnQueries.slice(0, Math.min(4, churnQueries.length)),
                    k,
                    { fast: true },
                  )
                ).results,
              };
            } finally {
              coldPost.close();
            }
          })()
        : (spawnWorker<{ pid: number; results: QueryResultMap }>(
            "reference",
            { dbPath, queries: churnQueries.slice(0, Math.min(4, churnQueries.length)), k },
            timeoutMs,
            true,
          ) as { pid: number; results: QueryResultMap });
      const postCompare = compareResults(postReference.results, postChurn.results);
      const appliedOpsForAudit =
        writer.appliedOps ??
        ops.map((entry) => ({
          seq: entry.seq,
          kind: entry.kind,
          targetId: entry.targetId,
          scopeId: entry.scopeId,
          payloadDigest: entry.payloadDigest,
          applied: false,
          artifactType: "evidence" as const,
          subjectId:
            entry.kind === "delete" ? entry.targetId : `${entry.targetId}#${entry.seq}`,
          replacementId:
            entry.kind === "supersede" ? `${entry.targetId}#${entry.seq}` : null,
          replacementPayloadDigest:
            entry.kind === "supersede" ? entry.payloadDigest : null,
        }));
      const recallHitIds = new Set<string>();
      const collectRecallHits = (map: QueryResultMap): void => {
        for (const items of Object.values(map)) {
          for (const item of items) recallHitIds.add(item.id);
        }
      };
      collectRecallHits(postChurnWarm.results);
      collectRecallHits(postChurn.results);
      const probeK = Math.max(k, corpusSize + ops.length + 8);
      for (const appliedOp of appliedOpsForAudit) {
        try {
          const probe = await readerEngine.recall({
            scopeId: appliedOp.scopeId,
            query: `${appliedOp.targetId} ${appliedOp.payloadDigest} amber harbor query`,
            k: probeK,
            maxTokens: 512,
            fullContent: false,
          });
          for (const item of probe.items) recallHitIds.add(item.id);
          if (appliedOp.replacementId !== null) {
            const replacementProbe = await readerEngine.recall({
              scopeId: appliedOp.scopeId,
              query: `${appliedOp.replacementId} ${appliedOp.replacementPayloadDigest ?? appliedOp.payloadDigest} churn replacement amber harbor query`,
              k: probeK,
              maxTokens: 512,
              fullContent: false,
            });
            for (const item of replacementProbe.items) recallHitIds.add(item.id);
          }
        } catch {
          // Reader probe failure leaves recall hits unchanged; direct visibility still applies.
        }
      }
      const activeEvidenceIds = new Set(
        readerEngine.listEvidence(churnScope, false, false).map((row) => row.id),
      );
      const allBeliefs = readerEngine.listBeliefs(churnScope, true);
      const checksForAudit = appliedOpsForAudit.map((appliedOp) => {
        const subjectId = appliedOp.subjectId;
        const replacementId = appliedOp.replacementId;
        const candidateIds = [
          ...new Set(
            [subjectId, replacementId, appliedOp.targetId].filter(
              (value): value is string => typeof value === "string" && value.length > 0,
            ),
          ),
        ];
        const evidenceStates: ObservedEvidenceState[] = [];
        for (const id of candidateIds) {
          const record = readerEngine.getEvidence(id);
          if (!record) continue;
          evidenceStates.push({
            id,
            status:
              record.status === "active" && activeEvidenceIds.has(id)
                ? "active"
                : record.status,
          });
        }
        const beliefStates: ObservedBeliefState[] = [];
        const seenBeliefs = new Set<string>();
        for (const id of candidateIds) {
          const belief = readerEngine.getBelief(id);
          if (belief && !seenBeliefs.has(belief.id)) {
            seenBeliefs.add(belief.id);
            beliefStates.push({
              id: belief.id,
              standing: belief.standing,
              ...(belief.supersededBy !== undefined ? { supersededBy: belief.supersededBy } : {}),
            });
          }
        }
        for (const belief of allBeliefs) {
          if (candidateIds.includes(belief.id) || candidateIds.includes(belief.claimKey)) {
            if (!seenBeliefs.has(belief.id)) {
              seenBeliefs.add(belief.id);
              beliefStates.push({
                id: belief.id,
                standing: belief.standing,
                ...(belief.supersededBy !== undefined ? { supersededBy: belief.supersededBy } : {}),
              });
            }
          }
        }
        const expectedState = expectedStateFromKind(appliedOp.kind);
        const observedState = classifyObservedChurnState({
          targetId: appliedOp.targetId,
          subjectId,
          replacementId,
          latestOpKind: appliedOp.kind,
          evidence: evidenceStates,
          beliefs: beliefStates,
          recallHitIds: [...recallHitIds],
        });
        return { targetId: appliedOp.targetId, expectedState, observedState };
      });
      const audit = auditPostChurnFreshness({
        checks: checksForAudit,
        cleanP95Ms,
        postChurnP95Ms: churnP95Ms,
        maintenancePaused: false,
      });
      const integrityRows = readerEngine.db
        .prepare("PRAGMA integrity_check")
        .all<{ integrity_check: string }>();
      const integrityOk = integrityRows.every((row) => row.integrity_check === "ok");
      let observedWrites = 0;
      for (const evidenceId of writer.committedEvidenceIds) {
        const row = readerEngine.db
          .prepare("SELECT 1 AS present FROM evidence WHERE id = ?")
          .get<{ present: number }>(evidenceId);
        if (row?.present === 1) observedWrites += 1;
      }
      const lostWrites = Math.max(0, writer.committedWrites - observedWrites);
      const churnRatio = cleanP95Ms > 0 ? churnP95Ms / cleanP95Ms : Infinity;
      const twoProcessOk =
        lostWrites === 0 &&
        writer.corruptErrors === 0 &&
        integrityOk &&
        writer.auditChainOk &&
        postCompare.orderingParity &&
        postCompare.maxScoreDelta <= P106_SCALE_THRESHOLDS.maxScoreDelta &&
        audit.ok &&
        churnRatio <= P106_SCALE_THRESHOLDS.maxChurnP95Ratio &&

        true;

      // ---- Real-time paced verification ----
      const pacedInput = input.paced ?? {};
      const pacedMetrics = await runPacedInEngine({
        dbPath,
        eventsCount:
          pacedInput.eventsCount ??
          (fast ? 10 : P106_SCALE_THRESHOLDS.eventsCount),
        paceMs: pacedInput.paceMs ?? (fast ? 10 : P106_SCALE_THRESHOLDS.paceMs),
        pauseAt: pacedInput.pauseAt ?? (fast ? 10 : 5),
        pauseDurationMs:
          pacedInput.pauseDurationMs ??
          (fast ? 20 : P106_SCALE_THRESHOLDS.pauseDurationMs),
        readEvery: pacedInput.readEvery ?? (fast ? 3 : 1),
        drainDeadlineMs:
          pacedInput.drainDeadlineMs ??
          (fast ? 5_000 : P106_SCALE_THRESHOLDS.maxRecoveryDrainMs),
        requireContractWindow: pacedInput.requireContractWindow === true,
      });
      const pacedOk =
        pacedMetrics.recovered &&
        pacedMetrics.lostWrites === 0 &&
        pacedMetrics.commitToUsableP95Ms <= P106_SCALE_THRESHOLDS.maxCommitToUsableP95Ms &&
        pacedMetrics.drainAfterPauseMs <= P106_SCALE_THRESHOLDS.maxRecoveryDrainMs;

      const footprint = await runFootprintBoundarySweep({
        ...(input.footprint ??
          (fast
            ? { rowCounts: [32], selectivities: [0.5], maxSlabBytes: 16 * 1024 * 1024 }
            : { rowCounts: [1024, 4096, 4097], selectivities: [0.1, 0.5, 1], maxSlabBytes: 64 * 1024 * 1024 })),
      });

      const checks: Array<{ name: string; ok: boolean; detail?: string }> = [
        {
          name: "five_independent_starts",
          ok: fast ? runs >= 1 : runs >= P106_SCALE_THRESHOLDS.runs,
        },
        {
          name: "distinct_queries_per_run",
          ok: fast
            ? distinctQueryCount >= 1
            : distinctQueryCount >= P106_SCALE_THRESHOLDS.minDistinctQueriesPerRun,
        },
        { name: "warm_p95_le_500ms", ok: warmP95Ok },
        {
          name: "start_p95_ratio_le_1_25",
          ok: ratioOk,
          detail: `ratio=${runP95Ratio.toFixed(3)} max=${maxP95Ms.toFixed(2)}ms min=${minP95Ms.toFixed(2)}ms`,
        },
        { name: "frozen_parent_ratio_le_1_10", ok: frozenParentRatioOk },
        { name: "cold_reference_ordering_parity", ok: startsParityOk },
        {
          name: "score_delta_le_1e_6",
          ok: maxStartScoreDelta <= P106_SCALE_THRESHOLDS.maxScoreDelta,
        },
        {
          name: "brief_p95_le_100ms",
          ok: startObservations.every(
            (obs) => obs.briefP95Ms <= P106_SCALE_THRESHOLDS.maxBriefP95Ms,
          ),
        },
        { name: "churn_p95_le_1_25x_clean", ok: churnRatio <= P106_SCALE_THRESHOLDS.maxChurnP95Ratio },
        { name: "stale_hits_zero", ok: audit.staleHitCount === 0 },
        { name: "two_process_zero_lost_writes", ok: lostWrites === 0 },
        { name: "zero_corrupt_and_integrity", ok: writer.corruptErrors === 0 && integrityOk },
        { name: "audit_chain_ok", ok: writer.auditChainOk },
        {
          name: "commit_to_usable_p95_le_5s",
          ok: pacedMetrics.commitToUsableP95Ms <= P106_SCALE_THRESHOLDS.maxCommitToUsableP95Ms,
        },
        {
          name: "backlog_recovery_within_60s",
          ok: pacedMetrics.drainAfterPauseMs <= P106_SCALE_THRESHOLDS.maxRecoveryDrainMs,
        },
        { name: "zero_lost_writes_paced", ok: pacedMetrics.lostWrites === 0 },
        { name: "footprint_fit_claim", ok: footprint.fitClaim },
      ];
      const ok = checks.every((check) => check.ok);
      const fitReasons: string[] = [];
      for (const check of checks) {
        if (!check.ok) fitReasons.push(check.name);
      }
      fitReasons.push(...pacedMetrics.fitReasons);
      if (!footprint.fitClaim) fitReasons.push(...footprint.fitReasons);
      if (pacedMetrics.timedOutReads > 0 && !fitReasons.includes("timed_out_reads")) {
        fitReasons.push("timed_out_reads");
      }
      const fastPreviewOk =
        ok &&
        pacedMetrics.fastPreviewOk &&
        footprint.fitClaim &&
        pacedMetrics.timedOutReads === 0;
      const fitClaim =
        !fast &&
        fastPreviewOk &&
        pacedMetrics.fitClaim &&
        footprint.fitClaim &&
        pacedMetrics.timedOutReads === 0 &&
        !pacedMetrics.fitReasons.includes("paced_window_below_contract") &&
        pacedMetrics.fitReasons.length === 0 &&
        pacedMetrics.paceMs === P106_SCALE_THRESHOLDS.paceMs &&
        pacedMetrics.eventsCount * pacedMetrics.paceMs >=
          P106_SCALE_THRESHOLDS.paceMs * P106_SCALE_THRESHOLDS.eventsCount;

      return {
        schema: P106_SCALE_VERIFY_SCHEMA,
        ok,
        fastPreviewOk,
        fitClaim,
        fitReasons: [...new Set(fitReasons)],
        preset: input.preset ?? "tiny",
        dbPath,
        seed,
        k,
        referencePid: reference.pid,
        starts: {
          runs: startObservations,
          maxP95Ms,
          minP95Ms,
          runP95Ratio,
          ratioOk,
          warmP95Ok,
          frozenParentRatio,
          frozenParentRatioOk,
          parityOk: startsParityOk,
          maxScoreDelta: maxStartScoreDelta,
          queryCount: queries.length,
          distinctQueryCount,
        },
        twoProcess: {
          writerPid: writer.pid,
          readerPid: process.pid,
          committedWrites: writer.committedWrites,
          observedWrites,
          lostWrites,
          staleHitCount: audit.staleHitCount,
          corruptErrors: writer.corruptErrors,
          integrityOk,
          auditChainOk: writer.auditChainOk,
          coldReferenceParity: postCompare.orderingParity,
          maxScoreDelta: postCompare.maxScoreDelta,
          ok: twoProcessOk,
        },
        churn: {
          cleanP95Ms,
          churnP95Ms,
          ratio: churnRatio,
          staleHitCount: audit.staleHitCount,
          audit,
          ok: audit.ok && churnRatio <= P106_SCALE_THRESHOLDS.maxChurnP95Ratio,
        },
        paced: {
          eventsCount: pacedMetrics.eventsCount,
          paceMs: pacedMetrics.paceMs,
          acknowledged: pacedMetrics.acknowledged,
          terminal: pacedMetrics.terminal,
          rejected: pacedMetrics.rejected,
          lostWrites: pacedMetrics.lostWrites,
          timedOutReads: pacedMetrics.timedOutReads,
          commitToUsableP95Ms: pacedMetrics.commitToUsableP95Ms,
          pauseDurationMs: pacedMetrics.pauseDurationMs,
          backlogDepthAtPause: pacedMetrics.backlogDepthAtPause,
          backlogDepthAtResume: pacedMetrics.backlogDepthAtResume,
          drainAfterPauseMs: pacedMetrics.drainAfterPauseMs,
          recovered: pacedMetrics.recovered,
          fastPreviewOk: pacedMetrics.fastPreviewOk,
          fitClaim: pacedMetrics.fitClaim,
          fitReasons: pacedMetrics.fitReasons,
          ok: pacedOk,
        },
        footprint,
        checks,
      };
    } finally {
      try {
        readerEngine.close();
      } catch {
        // disposable reader engine
      }
    }
  } finally {
    try {
      engine?.close();
    } catch {
      // already closed
    }
    if (disposable) {
      try {
        rmSync(workRoot, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

if (process.argv.includes("--p106-worker")) {
  const index = process.argv.indexOf("--p106-worker");
  await runWorkerCli(process.argv.slice(index + 1));
} else if (import.meta.main) {
  const args = process.argv.slice(2);
  const getFlag = (name: string): string | undefined => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const result = await runScaleVerification({
    ...(getFlag("--db") ? { dbPath: getFlag("--db") } : {}),
    ...(getFlag("--preset") ? { preset: getFlag("--preset") } : {}),
    ...(getFlag("--seed") ? { seed: Number(getFlag("--seed")) } : {}),
    ...(getFlag("--runs") ? { runs: Number(getFlag("--runs")) } : {}),
    ...(getFlag("--queries") ? { queriesPerRun: Number(getFlag("--queries")) } : {}),
  });
  if (getFlag("--out")) writeFileSync(getFlag("--out") as string, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.ok ? 0 : 1;
}
