#!/usr/bin/env bun
/**
 * Measurable Pi SDK reference demo: "Acme Engineering institutional swarm".
 *
 *   bun run demo          offline, deterministic, no API key, no network
 *   bun run demo --live   the same store driven by a real Pi SDK agent session
 *
 * The offline run replays one institutional history through two arms, judges the
 * same twelve queries against both, and computes Recall@k / MRR@k / NDCG@k and a
 * paired before/after comparison with `evals/cli.py` (stdlib Python only).
 */

import { rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { runBaselineArm } from "./baseline-arm.ts";
import { runCortexArm } from "./cortex-arm.ts";
import { computeStatistics, judgeQuery, summarise, DEMO_ROOT } from "./evaluate.ts";
import { EVAL_K, QUERIES, SCOPE_ID, SCOPE_NAME } from "./scenario.ts";
import {
  buildGates,
  printScoreboard,
  scenarioCounts,
  summarisePerf,
  writeReport,
  type DemoReport,
} from "./report.ts";
import { runLiveSession } from "./pi-live.ts";
import { verifySignature } from "@mocaos/cortex-core";

export interface RunDemoOptions {
  dbPath?: string;
  retainDatabase?: boolean;
  live?: boolean;
  /** Force the dependency-free direct OpenAI-compatible live loop. */
  liveDirect?: boolean;
}

export interface RunDemoResult {
  report: DemoReport;
  jsonPath: string;
  markdownPath: string;
  elapsedMs: number;
}

function kb(bytes: number): number {
  return Math.round((bytes / 1024) * 10) / 10;
}

function safeSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** One measured run. Exported so the test suite can assert on the same numbers. */
export async function runDemo(options: RunDemoOptions = {}): Promise<RunDemoResult> {
  const started = performance.now();
  const resultsDir = join(DEMO_ROOT, "results");
  const dbPath = options.dbPath ?? join(resultsDir, "cortex-demo.sqlite");
  const replicaPath = dbPath.replace(/\.sqlite$/, "-replica.sqlite");
  if (dbPath !== ":memory:") {
    for (const path of [dbPath, replicaPath]) rmSync(path, { force: true });
  }

  const baseline = await runBaselineArm();
  const cortex = await runCortexArm({ dbPath });

  const baselineOutcomes = [];
  const cortexOutcomes = [];
  for (const query of QUERIES) {
    const baseHits = await baseline.search(query.text, EVAL_K, query.surface);
    baselineOutcomes.push(judgeQuery(query, baseHits));
    const candHits = await cortex.search(query.text, EVAL_K, query.surface);
    cortexOutcomes.push(judgeQuery(query, candHits));
  }

  // Prove the remaining Pi hooks are live on the same store: post-turn write and
  // fail-closed pre-compaction checkpoint (measured after the graded queries so
  // they cannot influence them).
  const turnStarted = performance.now();
  const turnEvidence = await cortex.hooks.turnEnd({
    message: "Turn: which region hosts Aurora, and which agreement governs it?",
    sourceUri: "pi:turn:1",
  });
  cortex.perf.push({ op: "hook.turn_end", ms: performance.now() - turnStarted });
  const compactStarted = performance.now();
  const checkpoint = await cortex.hooks.sessionBeforeCompact({
    branchEntries: [{ role: "user", text: "Demo turn" }],
    reason: "threshold",
  });
  cortex.perf.push({ op: "hook.compact", ms: performance.now() - compactStarted });

  const baselineMetrics = summarise(baseline.memory.label, baselineOutcomes);
  const cortexMetrics = summarise("Cortex v2 + Pi harness", cortexOutcomes);
  const statistics = computeStatistics(baselineMetrics, cortexMetrics, join(resultsDir, "tmp"));

  const performanceSummary = summarisePerf(cortex.perf);
  const audit = cortex.engine.verifyAuditChain();
  const auditRows = cortex.engine.db
    .prepare("SELECT signature, signed_by, entry_hash FROM audit_log")
    .all<{ signature: string; signed_by: string; entry_hash: string }>();
  const auditSignaturesVerified = auditRows.filter((row) => {
    const principal = cortex.engine.getPrincipal(row.signed_by);
    if (!principal) return false;
    return verifySignature(row.entry_hash, row.signature, principal.publicKeyPem);
  }).length;
  const counts = scenarioCounts();
  // Fold the write-ahead log back into the database so the footprint is honest.
  for (const handle of [cortex.engine.db, cortex.replica.db]) {
    try {
      handle.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // journal_mode may be delete; nothing to checkpoint
    }
  }
  const dbBytes = dbPath === ":memory:" ? 0 : safeSize(dbPath);
  const replicaBytes = dbPath === ":memory:" ? 0 : safeSize(replicaPath);

  const correction = {
    retractedEvidence: cortex.forget.retractedEvidenceIds.length,
    retractedBeliefs: cortex.forget.retractedBeliefIds.length,
    tombstones: cortex.forget.tombstoneIds.length,
    cryptoShredded: cortex.forget.cryptoShredded,
    rebuildWorkOrders: cortex.forget.rebuildWorkOrderIds.length,
    survivingIndependent: cortex.forget.survivingIndependentIds.length,
    replicaTombstones: cortex.replicaImport.tombstonesImported,
    replicaEvidenceRetracted: cortex.replicaImport.evidenceRetracted,
    reingestBlocked: cortex.policy.tombstoneBlocksReingest,
    ...(cortex.reingestError ? { reingestError: cortex.reingestError } : {}),
  };

  const auditSection = {
    ok: audit.ok,
    auditEntries: audit.auditEntries,
    signaturesVerified: auditSignaturesVerified,
    failures: audit.failures,
  };

  const retrieval = {
    k: EVAL_K,
    baseline: statistics.baselineRetrieval,
    cortex: statistics.cortexRetrieval,
  };
  const safety = {
    baseline: {
      forbiddenHitRate: baselineMetrics.forbiddenHitRate,
      staleAnswerRate: baselineMetrics.staleAnswerRate,
      falseAbstentionRate: baselineMetrics.falseAbstentionRate,
      correctAbstention: baselineMetrics.correctAbstention,
      passRate: baselineMetrics.passRate,
      meanTokens: baselineMetrics.meanTokens,
    },
    cortex: {
      forbiddenHitRate: cortexMetrics.forbiddenHitRate,
      staleAnswerRate: cortexMetrics.staleAnswerRate,
      falseAbstentionRate: cortexMetrics.falseAbstentionRate,
      correctAbstention: cortexMetrics.correctAbstention,
      passRate: cortexMetrics.passRate,
      meanTokens: cortexMetrics.meanTokens,
    },
  };

  const gates = buildGates({
    retrieval,
    pairing: statistics.compare,
    safety,
    policy: cortex.policy,
    correction,
    audit: auditSection,
    performance: performanceSummary,
  });

  const runId = `${new Date().toISOString()}-${Math.random().toString(16).slice(2, 9)}`;
  const report: DemoReport = {
    suite_version: "cortex/pi-swarm-demo@1",
    run_id: runId,
    generated_at: new Date().toISOString(),
    live: Boolean(options.live),
    scenario: {
      name: SCOPE_NAME,
      scope: SCOPE_ID,
      principals: counts.principals,
      documents: counts.documents,
      derived: counts.derived,
      queries: counts.queries,
      cases: counts.cases,
    },
    environment: {
      runtime: `bun ${Bun.version}`,
      platform: `${process.platform}-${process.arch}`,
      embedder: cortex.engine.embedder.id,
      network: "none",
      statistics: "python3 evals/cli.py (stdlib)",
    },
    retrieval,
    pairing: statistics.compare,
    safety,
    policy: { cortex: cortex.policy },
    contested: cortex.contestedSides,
    graph: {
      multiHopQuery: "q02-multi-hop",
      entities: cortex.policy.graphEntities,
      relations: cortex.policy.graphRelations,
      pprCandidates:
        cortex.recallLegs.find((leg) => leg.surface === "primary" && leg.query.includes("jurisdiction"))
          ?.pprCandidates ?? 0,
      pprBestScore:
        cortex.recallLegs.find((leg) => leg.surface === "primary" && leg.query.includes("jurisdiction"))
          ?.pprBestScore ?? 0,
    },
    correction,
    audit: auditSection,
    performance: performanceSummary,
    footprint: {
      sqliteKb: kb(dbBytes),
      replicaSqliteKb: kb(replicaBytes),
      baselineKb: kb(baseline.memory.stats().bytes),
      cortexItems: cortex.engine.listEvidence(SCOPE_ID).length + cortex.engine.listBeliefs(SCOPE_ID).length,
      baselineItems: baseline.memory.stats().documents,
    },
    outcomes: { baseline: baselineOutcomes, cortex: cortexOutcomes },
    gates,
    verdict: {
      improved: statistics.compare.verdict === "improved",
      regressions: statistics.compare.broken,
      forbiddenLeaks: cortexOutcomes.filter((outcome) => outcome.forbiddenHits.length > 0).length,
      staleAnswers: cortexOutcomes.filter((outcome) => outcome.staleHits.length > 0).length,
    },
  };

  cortex.engine.close();
  cortex.replica.close();

  let liveRan = false;
  if (options.live) {
    try {
      const live = await runLiveSession({
        dbPath,
        sessionKey: "demo-live",
        liveDirect: options.liveDirect,
      });
      liveRan = true;
      report.live = true;
      console.log(
        `  live ${live.mode} · ${live.passed ? "PASS" : "FAIL"} · ` +
          `${live.turns.length} turn(s) · ${live.latency.totalMs.toFixed(0)} ms · ` +
          `leaks ${live.leak.hits}`,
      );
      console.log(`  checkpoint evidence: ${live.compactionCheckpointId || "n/a"}`);
      console.log(`  turn evidence: ${turnEvidence?.id ?? "n/a"}, ${checkpoint.id}`);
    } catch (error) {
      console.error(`\n  live: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
  report.live = liveRan;
  const paths = writeReport(report);

  if (dbPath !== ":memory:" && !options.retainDatabase && !liveRan) {
    for (const path of [dbPath, replicaPath]) rmSync(path, { force: true });
  }

  printScoreboard(report);
  const elapsedMs = performance.now() - started;
  console.log(`  report: ${paths.markdownPath}`);
  console.log(`  json:   ${paths.jsonPath}`);
  console.log(`  wall clock: ${elapsedMs.toFixed(0)} ms`);
  console.log("");

  return { report, jsonPath: paths.jsonPath, markdownPath: paths.markdownPath, elapsedMs };
}

if (import.meta.main) {
  const liveDirect = process.argv.includes("--live-direct");
  const live = process.argv.includes("--live") || liveDirect;
  const keep = process.argv.includes("--keep");
  await runDemo({ live, liveDirect, retainDatabase: keep });
}
