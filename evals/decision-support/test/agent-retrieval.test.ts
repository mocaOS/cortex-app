/**
 * W56 bind56 — tests for the thin agent-retrieval evaluation driver.
 *
 * Exercises every phase (baseline, targets, handoff, ranking, paths,
 * efficiency, qualification) on isolated temp out/base dirs, verifies the
 * versioned report + summary atomic write, all CLI rejection paths, base vs
 * candidate digest recording, identical-resolution rejection for post-baseline
 * phases, and oracle discrimination controls.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";

import {
  AGENT_RETRIEVAL_PHASES,
  AGENT_RETRIEVAL_REPORT_SCHEMA,
  AgentRetrievalResolutionError,
  AgentRetrievalUsageError,
  computeTreeDigest,
  parseAgentRetrievalCliArgs,
  resolvePhaseRoots,
  runAgentRetrievalCli,
  runAgentRetrievalPhase,
  type AgentRetrievalReport,
  type AgentRetrievalCliIo,
} from "../src/agent-retrieval.ts";
import {
  ORACLE_CONTROL_IDS,
  allOracleControlsSatisfied,
  runOracleDiscriminationControls,
} from "../src/p56-controls.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : "/tmp";
const FIXED_NOW = () => new Date("2026-12-24T12:00:00.000Z");

let workspaceRoot: string;
let tempBase: string;
let emptyCache: string;

function makeTempBase(root: string): string {
  const base = join(root, "base");
  mkdirSync(base, { recursive: true });
  symlinkSync(join(REPO_ROOT, "packages"), join(base, "packages"), "dir");
  copyFileSync(join(REPO_ROOT, "package.json"), join(base, "package.json"));
  copyFileSync(join(REPO_ROOT, "bun.lock"), join(base, "bun.lock"));
  return base;
}

beforeAll(() => {
  workspaceRoot = mkdtempSync(join(TMP_ROOT, "p56-agent-retrieval-test-"));
  tempBase = makeTempBase(workspaceRoot);
  emptyCache = join(workspaceRoot, "cache");
  mkdirSync(emptyCache, { recursive: true });
});

afterAll(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

async function runPhase(
  phase: (typeof AGENT_RETRIEVAL_PHASES)[number],
  options: { routeProbe?: boolean; viaCli?: boolean } = {},
): Promise<AgentRetrievalReport> {
  const outDir = join(workspaceRoot, `out-${phase}-${Math.random().toString(36).slice(2, 8)}`);
  const routeProbeOptions = options.routeProbe
    ? { tmpRoot: TMP_ROOT, surfaces: ["embedded" as const] }
    : undefined;
  if (options.viaCli) {
    const lines: string[] = [];
    const errLines: string[] = [];
    const code = await runAgentRetrievalCli(
      ["--phase", phase, "--base", tempBase, "--out", outDir],
      {
        cwd: REPO_ROOT,
        candidateRoot: REPO_ROOT,
        stdout: (line) => lines.push(line),
        stderr: (line) => errLines.push(line),
        now: FIXED_NOW,
        cacheDir: emptyCache,
        ...(routeProbeOptions !== undefined ? { routeProbeOptions } : {}),
      },
    );
    expect(errLines).toEqual([]);
    expect(code).toBe(0);
    const printed = JSON.parse(lines.join("\n")) as {
      phase: string;
      measurementPass: boolean;
      productPass: boolean;
      reportPath: string;
      summaryPath: string;
    };
    expect(printed.phase).toBe(phase);
    expect(printed.measurementPass).toBe(true);
    const report = JSON.parse(readFileSync(join(outDir, "report.json"), "utf8")) as AgentRetrievalReport;
    return report;
  }
  return runAgentRetrievalPhase({
    phase,
    baseRoot: tempBase,
    candidateRoot: REPO_ROOT,
    outDir,
    now: FIXED_NOW,
    cacheDir: emptyCache,
    ...(routeProbeOptions !== undefined ? { routeProbeOptions } : {}),
  });
}

describe("agent-retrieval CLI contract", () => {
  test("parses the frozen phase flags and rejects every invalid shape", () => {
    const parsed = parseAgentRetrievalCliArgs(
      ["--phase", "baseline", "--base", "/tmp/base", "--out", "/tmp/out"],
      REPO_ROOT,
    );
    expect(parsed).toEqual({
      phase: "baseline",
      baseRoot: "/tmp/base",
      outDir: "/tmp/out",
      help: false,
    });
    const inline = parseAgentRetrievalCliArgs(
      ["--phase=ranking", "--base=/tmp/base", "--out=/tmp/out"],
      REPO_ROOT,
    );
    expect(inline.phase).toBe("ranking");
    expect(parseAgentRetrievalCliArgs(["--help"]).help).toBe(true);

    expect(() => parseAgentRetrievalCliArgs([])).toThrow(AgentRetrievalUsageError);
    expect(() => parseAgentRetrievalCliArgs(["--phase", "bogus", "--base", "/tmp/b", "--out", "/tmp/o"])).toThrow(/unknown --phase/u);
    expect(() => parseAgentRetrievalCliArgs(["--phase", "baseline", "--out", "/tmp/o"])).toThrow(/--base/u);
    expect(() => parseAgentRetrievalCliArgs(["--phase", "baseline", "--base", "/tmp/b"])).toThrow(/--out/u);
    expect(() => parseAgentRetrievalCliArgs(["--phase", "baseline", "--base", "/tmp/b", "--out", "/tmp/o", "--bogus"])).toThrow(/unknown flag/u);
    expect(() => parseAgentRetrievalCliArgs(["--phase"])).toThrow(/requires a value/u);
    expect(() => parseAgentRetrievalCliArgs(["--phase", "baseline", "--phase", "targets", "--base", "/tmp/b", "--out", "/tmp/o"])).toThrow(/only once/u);
    expect(() => parseAgentRetrievalCliArgs(["--phase", "baseline", "--base", "/tmp/b", "--out", "/tmp/o", "--help=1"])).toThrow(/does not take a value/u);
  });

  test("invalid CLI invocations return exit code 2 with usage", async () => {
    const cases = [
      ["--phase", "nope", "--base", tempBase, "--out", join(workspaceRoot, "o1")],
      ["--phase", "targets", "--base", tempBase],
      ["--phase", "targets", "--out", join(workspaceRoot, "o2")],
      ["--phase", "targets", "--base", tempBase, "--out", join(workspaceRoot, "o3"), "--wat"],
    ];
    for (const argv of cases) {
      const err: string[] = [];
      const code = await runAgentRetrievalCli(argv, {
        cwd: REPO_ROOT,
        stdout: () => {},
        stderr: (line) => err.push(line),
      });
      expect(code).toBe(2);
      expect(err.join("\n")).toContain("agent-retrieval:");
    }
    const helpLines: string[] = [];
    const helpCode = await runAgentRetrievalCli(["--help"], {
      cwd: REPO_ROOT,
      stdout: (line) => helpLines.push(line),
      stderr: () => {},
    });
    expect(helpCode).toBe(0);
    expect(helpLines.join("\n")).toContain("--phase <phase>");
  });

  test("rejects identical base/candidate resolution on post-baseline phases but allows baseline", async () => {
    expect(resolvePhaseRoots("baseline", REPO_ROOT, REPO_ROOT).identicalResolution).toBe(true);
    expect(() => resolvePhaseRoots("targets", REPO_ROOT, REPO_ROOT)).toThrow(
      AgentRetrievalResolutionError,
    );
    expect(() => resolvePhaseRoots("ranking", tempBase, tempBase)).toThrow(/identical base\/candidate/u);

    const err: string[] = [];
    const code = await runAgentRetrievalCli(
      ["--phase", "targets", "--base", REPO_ROOT, "--out", join(workspaceRoot, "identical-out")],
      {
        cwd: REPO_ROOT,
        candidateRoot: REPO_ROOT,
        stdout: () => {},
        stderr: (line) => err.push(line),
      },
    );
    expect(code).toBe(2);
    expect(err.join("\n")).toContain("identical base/candidate module resolution");
  });

  test("records base and candidate tree/package digests distinctly", async () => {
    const baseDigest = computeTreeDigest(tempBase);
    const candidateDigest = computeTreeDigest(REPO_ROOT);
    expect(baseDigest.packageDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(baseDigest.treeDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(baseDigest.packageDigest).toBe(candidateDigest.packageDigest);
    expect(baseDigest.treeDigest).not.toBe(candidateDigest.treeDigest);
    const report = await runPhase("qualification");
    expect(report.base.root).toBe(tempBase);
    expect(report.candidate.root).toBe(REPO_ROOT);
    expect(report.base.treeDigest).toBe(baseDigest.treeDigest);
    expect(report.candidate.treeDigest).toBe(candidateDigest.treeDigest);
    expect(report.digests.baseTree).toBe(report.base.treeDigest);
    expect(report.digests.candidateTree).toBe(report.candidate.treeDigest);
    expect(report.digests.basePackage).toBe(report.base.packageDigest);
    expect(report.digests.candidatePackage).toBe(report.candidate.packageDigest);
    expect(report.digests.identicalResolution).toBe(false);
    expect(report.digests.treesIdentical).toBe(false);
  });
});

describe("oracle discrimination controls", () => {
  test("all adversarial and positive oracle controls discriminate", () => {
    const results = runOracleDiscriminationControls();
    expect(results).toHaveLength(ORACLE_CONTROL_IDS.length);
    expect(allOracleControlsSatisfied(results)).toBe(true);
    const adversarial = results.filter((entry) => entry.adversarial);
    expect(adversarial.length).toBeGreaterThanOrEqual(2);
    expect(adversarial.every((entry) => entry.satisfied)).toBe(true);
    expect(adversarial.some((entry) => entry.grade.passed === false)).toBe(true);
    const ids = results.map((entry) => entry.id);
    expect(ids).toContain("always_empty_reader");
    expect(ids).toContain("always_refuse_reader");
    expect(ids).toContain("stale_value_reader");
    expect(ids).toContain("scope_leak_reader");
    expect(ids).toContain("no_repair_credit");
  });
});

describe("phase baseline", () => {
  test("runs controls, 5 arms at 1024/4096, route probe, external check and abstention; exit 0 when measurementPass", async () => {
    const report = await runPhase("baseline", { routeProbe: true, viaCli: true });
    expect(report.schema).toBe(AGENT_RETRIEVAL_REPORT_SCHEMA);
    expect(report.phase).toBe("baseline");
    expect(report.driver.phase).toBe("baseline");
    expect(report.measurementPass).toBe(true);
    expect(report.productPass).toBe(false);
    expect(report.verdict.measurement).toBe("pass");
    expect(report.verdict.product).toBe("fail");
    expect(existsSync(report.reportPath)).toBe(true);
    expect(existsSync(report.summaryPath)).toBe(true);
    expect(readFileSync(report.summaryPath, "utf8")).toContain("Agent retrieval report — baseline");
    expect(readdirSync(report.outDir).filter((name) => name.includes(".tmp-"))).toEqual([]);

    const data = report.data as Record<string, any>;
    expect(data.oracle.total).toBe(ORACLE_CONTROL_IDS.length);
    expect(data.oracle.allSatisfied).toBe(true);
    expect(data.oracle.adversarialSatisfied).toBe(data.oracle.adversarialTotal);
    const table = data.arms.table as Array<Record<string, any>>;
    expect(table).toHaveLength(10);
    for (const arm of ["no_memory", "raw_fts_log", "bm25_docs", "fixed_hybrid", "cortex_ordinary"]) {
      for (const budget of [1024, 4096]) {
        const row = table.find((entry) => entry.arm === arm && entry.budget === budget);
        expect(row?.enrolled).toBe(48);
        expect(row?.broken).toBe(0);
      }
    }
    const noMemory = table.find((entry) => entry.arm === "no_memory" && entry.budget === 1024);
    expect(noMemory?.passed).toBe(0);
    const ordinary = data.arms.reports.cortex_ordinary["4096"];
    expect(ordinary.rows).toHaveLength(48);
    expect(data.arms.enrollment.expectedTotal).toBe(480);
    expect(data.arms.ordinary.productSource).toBe("base");

    expect(data.routeParity.candidate.measurementValid).toBe(true);
    expect(data.routeParity.candidate.contentFree).toBe(true);
    expect(Array.isArray(data.routeParity.candidate.diagnostics)).toBe(true);
    expect(data.routeParity.candidate.raw.schema).toBe("cortex/route-parity-probe@1");
    expect(data.external.protocolIntegrity.pass).toBe(true);
    expect(data.external.suites).toHaveLength(3);
    expect(data.abstention.default.correctAbstentionRate).toBeGreaterThan(0);
    expect(data.abstention.calibrated.correctAbstentionRate).toBeGreaterThan(0);
    expect(data.abstention.recommendedThreshold).toBeGreaterThan(0);
    expect(data.abstention.floors.calibrated.pass).toBe(true);
  }, 60_000);
});

describe("phase targets", () => {
  test("runs candidate and base route probes plus generic authoring, coverage and impact checks", async () => {
    const report = await runPhase("targets", { routeProbe: true });
    expect(report.phase).toBe("targets");
    expect(report.measurementPass).toBe(true);
    expect(report.productPass).toBe(true);
    const data = report.data as Record<string, any>;
    expect(data.routeParity.candidate.measurementValid).toBe(true);
    expect(data.routeParity.base.measurementValid).toBe(true);
    expect(data.routeParity.comparison.baseAvailable).toBe(true);
    expect(data.routeParity.comparison.candidateDiagnosticCodes).toBeDefined();
    expect(data.coreChecks.candidate.coreLoaded).toBe(true);
    for (const group of ["authoring", "coverage", "impact"] as const) {
      expect(data.coreChecks.candidate[group].pass).toBe(true);
      expect(data.coreChecks.candidate[group].cases.length).toBeGreaterThanOrEqual(3);
      expect(data.coreChecks.base[group].pass).toBe(true);
    }
    expect(data.coreChecks.comparison.baseAvailable).toBe(true);
    expect(data.coreChecks.comparison.regressions).toEqual([]);
    expect(report.digests.baseTree).not.toBe(report.digests.candidateTree);
  }, 60_000);
});

describe("phase handoff", () => {
  test("runs real Pi/Hermes continuity protocol in both directions and provider observations", async () => {
    const report = await runPhase("handoff");
    expect(report.phase).toBe("handoff");
    expect(report.measurementPass).toBe(true);
    const data = report.data as Record<string, any>;
    expect(data.continuity.pass).toBe(true);
    expect(data.continuity.directions).toHaveLength(2);
    expect(data.continuity.directions.map((entry: any) => entry.direction).sort()).toEqual([
      "hermes_to_pi",
      "pi_to_hermes",
    ]);
    for (const direction of data.continuity.directions) {
      expect(direction.pass).toBe(true);
      for (const id of [
        "append_ok",
        "idempotent_append",
        "resume_shows_change_once",
        "resume_read_only_no_cursor",
        "repeat_resume_deduped",
        "ack_requires_delivery",
        "explicit_ack_advances_once",
        "repeat_ack_single_effect",
        "changed_task_append",
        "changed_task_visible_after_ack",
      ]) {
        expect(direction.checks.find((item: any) => item.id === id)?.pass, id).toBe(true);
      }
    }
    expect(data.handoffReadiness.bothDirectionsPass).toBe(true);
    expect(data.handoffReadiness.singleAckEffect).toBe(true);
    expect(data.handoffReadiness.changedTaskVisible).toBe(true);
    expect(["observed", "unmeasured", "failed"]).toContain(data.providers.pi.status);
    expect(["observed", "unmeasured", "failed"]).toContain(data.providers.hermes.status);
    expect(data.providers.actualAgent.status).toBe("unmeasured");
    expect(report.checks.some((entry) => entry.status === "unmeasured")).toBe(true);
  }, 60_000);
});

describe("phase ranking", () => {
  test("runs dev arms, stage-loss analysis, abstention diagnostics and paired bootstrap vs B0", async () => {
    const report = await runPhase("ranking");
    expect(report.phase).toBe("ranking");
    expect(report.measurementPass).toBe(true);
    // The distractor-scaled repository track wires the real governed Cortex
    // arm against B0 ordinary on the same core, so the primary endpoint passes
    // even when the dev snapshot is tiny.
    expect(report.productPass).toBe(true);
    const data = report.data as Record<string, any>;
    const table = data.arms.table as Array<Record<string, any>>;
    expect(table).toHaveLength(10);
    for (const arm of ["no_memory", "raw_fts_log", "bm25_docs", "fixed_hybrid", "cortex_ordinary"]) {
      for (const budget of [1024, 4096]) {
        expect(table.find((entry) => entry.arm === arm && entry.budget === budget)?.enrolled).toBe(48);
      }
    }
    for (const budget of ["1024", "4096"]) {
      const paired = data.pairedVsB0[budget];
      expect(paired).not.toBeNull();
      expect(paired.n).toBe(24);
      expect(paired.nTasks).toBe(48);
      expect(paired.nClusters).toBe(24);
      expect(paired.stratifiedByFamily).toBe(true);
      expect(paired.seed).toBe(42);
      expect(paired.resamples).toBeGreaterThanOrEqual(2000);
      const loss = data.stageLoss.primary[budget];
      expect(loss.totalFailed).toBeGreaterThanOrEqual(0);
      expect(loss.buckets).toBeDefined();
      expect(loss.perFamily).toBeDefined();
    }
    expect(data.stageLoss.byArm.cortex_ordinary["4096"].buckets).toBeDefined();
    expect(data.strongestControl.arm).toBeTruthy();
    expect(data.abstention.testN).toBe(96);
    expect(data.abstention.default).toBeDefined();
    expect(data.abstention.calibrated).toBeDefined();
    expect(data.primaryAgentRepoScale.arms).toHaveLength(6);
    expect(data.primaryAgentRepoScale.measurementPass).toBe(true);
    expect(data.primaryAgentRepoScale.productPass).toBe(true);
    expect(report.checks.find((entry) => entry.id === "primary.4096_improved_over_b0")?.status).toBe("pass");
  }, 120_000);
});

describe("phase paths", () => {
  test("runs graph quality, code-graph projection/rebuild and equal-budget graph on/off comparison", async () => {
    const report = await runPhase("paths");
    expect(report.phase).toBe("paths");
    expect(report.measurementPass).toBe(true);
    expect(report.productPass).toBe(true);
    const data = report.data as Record<string, any>;
    expect(data.graphQuality.allHardInvariantsPass).toBe(true);
    expect(data.graphQuality.hardInvariants).toBeDefined();
    expect(data.codeGraph.pass).toBe(true);
    expect(data.codeGraph.stableReplay).toBe(true);
    expect(data.codeGraph.editRebuilt).toBe(true);
    expect(data.codeGraph.deletionEmpty).toBe(true);
    expect(data.rebuild.pass).toBe(true);
    expect(data.rebuild.replayStable).toBe(true);
    expect(data.rebuild.deletionApplied).toBe(true);
    for (const budget of ["1024", "4096"]) {
      const row = data.graphComparison.perBudget[budget];
      expect(row.graphOn.enrolled).toBe(48);
      expect(row.graphOff.enrolled).toBe(48);
      expect(row.equalBudget).toBe(true);
      expect(row.delta).toBeGreaterThanOrEqual(0);
    }
    expect(data.graphComparison.ablationFlags.paths).toBe(false);
  }, 60_000);
});

describe("phase efficiency", () => {
  test("runs cold/warm paired latency, memory, token and cost accounting with missing_rates => costUsd null", async () => {
    const report = await runPhase("efficiency");
    expect(report.phase).toBe("efficiency");
    expect(report.measurementPass).toBe(true);
    const data = report.data as Record<string, any>;
    expect(data.rateCard).toBeNull();
    expect(data.candidate.peakRssBytes).toBeGreaterThan(0);
    expect(data.base).not.toBeNull();
    for (const budget of ["1024", "4096"]) {
      const cand = data.candidate.byBudget[budget];
      const base = data.base.byBudget[budget];
      expect(cand.enrolledTasks).toBe(48);
      expect(cand.coldSamples).toBe(48);
      expect(cand.warmSamples).toBe(48);
      expect(cand.warmupExcluded).toBe(240);
      expect(cand.serializedTasks).toBe(48);
      expect(cand.tasksAttempted).toBe(96);
      expect(cand.meter.costStatus).toBe("missing_rates");
      expect(cand.meter.costUsd).toBeNull();
      expect(cand.meter.costPerTaskUsd).toBeNull();
      expect(cand.meter.rates).toBeNull();
      expect(cand.meter.missingRateFields.length).toBeGreaterThan(0);
      expect(cand.meter.serializedContext.tasks).toBe(48);
      expect(cand.meter.serializedContext.injected.tokens).toBeGreaterThan(0);
      expect(base.meter.costStatus).toBe("missing_rates");
      expect(base.meter.costUsd).toBeNull();
      expect(Number.isFinite(cand.coldP95Ms)).toBe(true);
      expect(Number.isFinite(cand.warmP95Ms)).toBe(true);
      expect(data.pairedLatency[budget].candidate.coldP95Ms).toBe(cand.coldP95Ms);
      expect(data.pairedLatency[budget].coldRatio).toBeGreaterThan(0);
    }
    expect(report.checks.find((entry) => entry.id === "efficiency.missing_rates_null_cost")?.status).toBe("pass");
    expect(report.checks.find((entry) => entry.id === "efficiency.trials_complete")?.status).toBe("pass");
  }, 60_000);
});

describe("phase qualification", () => {
  test("verifies protocol integrity, available vs unmeasured tracks and zero fixture-as-canonical promotion", async () => {
    const report = await runPhase("qualification");
    expect(report.phase).toBe("qualification");
    expect(report.measurementPass).toBe(true);
    expect(report.productPass).toBe(true);
    const data = report.data as Record<string, any>;
    expect(data.protocol.pass).toBe(true);
    expect(data.protocol.described.supportedSuites).toEqual([
      "beir_nfcorpus_full",
      "beir_scifact_full",
      "longmemeval_s_full",
    ]);
    expect(data.dryRun.status).toBe("planned");
    expect(data.dryRun.unsupportedSuites).toEqual([]);
    expect(data.dryRun.steps.find((entry: any) => entry.suiteId === "beir_nfcorpus_full")).toMatchObject({
      adapter: "beir",
      cacheEntry: "nfcorpus",
      supported: true,
    });
    expect(data.dryRun.suites.find((entry: any) => entry.suiteId === "beir_nfcorpus_full")).toMatchObject({
      adapter: "beir",
      cacheEntry: "nfcorpus",
    });
    expect(data.fixture.report.canonicalEligible).toBe(false);
    expect(data.fixture.manifest.canonicalEligible).toBe(false);
    expect(data.fixture.manifest.flags.fixture).toBe(true);
    expect(data.fixture.promoted).toBe(false);
    expect(data.fixture.report.suites.map((entry: any) => entry.suiteId).sort()).toEqual([
      "fixture.beir_nfcorpus_full",
      "fixture.beir_scifact_full",
    ]);
    expect(data.fixture.report.suites.every((entry: any) => entry.origin === "cortex_authored")).toBe(true);
    expect(data.armRuntimeIdentity.status).toBe("unmeasured");
    expect(data.armRuntimeIdentity.unmeasured).toBe(true);
    const tracks = data.tracks as Array<Record<string, any>>;
    expect(tracks.length).toBeGreaterThanOrEqual(6);
    expect(tracks.some((track) => track.status === "available")).toBe(true);
    expect(tracks.some((track) => track.status === "unmeasured")).toBe(true);
    expect(tracks.every((track) => track.status === "available" || track.status === "unmeasured")).toBe(true);
    expect(tracks.find((track) => track.id === "tier_ladder_standard")?.status).toBe("available");
    expect(tracks.find((track) => track.id === "actual_agent_hosts")?.status).toBe("unmeasured");
  }, 60_000);

  test("wires the replay kit manifest, verifier invalid controls and Spec 24 §2 row readiness", async () => {
    const report = await runPhase("qualification");
    expect(report.measurementPass).toBe(true);
    expect(report.productPass).toBe(true);
    const data = report.data as Record<string, any>;

    const replayKit = data.replayKit;
    expect(replayKit.digestMatches).toBe(true);
    expect(replayKit.manifestSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(replayKit.recomputedDigest).toBe(replayKit.manifestSha256);
    expect(replayKit.manifest.manifestSha256).toBe(replayKit.manifestSha256);
    expect(replayKit.layersSeparated).toBe(true);
    expect(replayKit.independentBlank).toBe(true);
    expect(replayKit.protocolReady).toBe(true);
    expect(replayKit.publicLeaks).toEqual({ manifest: [], markdown: [] });
    expect(replayKit.scorecardMarkdownSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(replayKit.manifest.scorecard.rows).toHaveLength(18);
    expect(replayKit.manifest.scorecard.rows.every((row: any) => row.status === "unmeasured")).toBe(true);

    const controls = data.verifierControls;
    expect(controls.schema).toBe("cortex/qualification-verifier-controls@1");
    expect(controls.ok).toBe(true);
    expect(controls.validBundleAccepted).toBe(true);
    expect(controls.allInvalidRejected).toBe(true);
    expect(controls.allRequiredControlsCovered).toBe(true);
    expect(controls.controlsRejectedWithExpectedCode).toBe(true);
    expect(controls.publicLeaks).toEqual([]);
    expect(controls.validBundle.ok).toBe(true);
    expect(controls.validBundle.qualified).toBe(true);
    expect(controls.validBundle.canonicalEligible).toBe(true);
    expect(controls.validBundle.errors).toBe(0);
    for (const id of [
      "missing_receipt",
      "altered_file_hash",
      "mock_receipt_claimed_canonical",
      "degraded_fallback_marked_healthy",
      "mixed_commit_digest",
      "mixed_model_provider",
      "duplicate_query_id",
      "missing_query_id",
      "split_hash_mismatch",
      "stale_split_hash",
      "secret_leak",
      "private_path_leak",
    ]) {
      const control = controls.controls.find((entry: any) => entry.id === id);
      expect(control).toBeDefined();
      expect(control.rejected).toBe(true);
      expect(control.ok).toBe(false);
      expect(control.exitCode).toBe(1);
      expect(control.allowedClaims).toEqual([]);
      expect(control.observedReasonCodes).toContain(control.expectedReasonCode);
    }

    const readiness = data.scorecardReadiness;
    expect(readiness.ok).toBe(true);
    expect(readiness.allSpec24RowsEnumerated).toBe(true);
    expect(readiness.explicitMissingPrerequisitesNamed).toBe(true);
    expect(readiness.publicLeaks).toEqual([]);
    expect(readiness.rows).toHaveLength(18);
    expect(readiness.rows.map((row: any) => row.id)).toEqual(
      replayKit.manifest.scorecard.rows.map((row: any) => row.id),
    );
    expect(
      readiness.rows.every(
        (row: any) =>
          row.status === "available_local" ||
          row.status === "unmeasured_missing_prerequisite",
      ),
    ).toBe(true);
    expect(readiness.rows.every((row: any) => row.disposition === row.status)).toBe(true);
    expect(readiness.counts.availableLocal).toBeGreaterThan(0);
    expect(readiness.counts.unmeasuredMissingPrerequisite).toBeGreaterThan(0);
    expect(
      readiness.counts.availableLocal + readiness.counts.unmeasuredMissingPrerequisite,
    ).toBe(18);
    const unmeasuredRows = readiness.rows.filter(
      (row: any) => row.status === "unmeasured_missing_prerequisite",
    );
    expect(
      unmeasuredRows.every(
        (row: any) =>
          row.missingPrerequisites.length > 0 &&
          row.missingPrerequisiteLabels.length === row.missingPrerequisites.length,
      ),
    ).toBe(true);
    const availableRows = readiness.rows.filter(
      (row: any) => row.status === "available_local",
    );
    expect(availableRows.every((row: any) => row.missingPrerequisites.length === 0)).toBe(true);
    expect(data.missingPrerequisites.map((entry: any) => entry.id)).toEqual(
      expect.arrayContaining([
        "live_model_roles",
        "beir_nfcorpus_frozen_dataset",
        "longmemeval_s_full_dataset",
        "human_participant_and_at_studies",
        "outside_clean_machine_replication",
      ]),
    );
    const missingText = readiness.rows
      .flatMap((row: any) => row.missingPrerequisiteLabels)
      .concat(readiness.missingPrerequisites.map((entry: any) => entry.label))
      .join(" | ");
    expect(missingText).toContain("live model roles");
    expect(missingText).toContain("NFCorpus full dataset");
    expect(missingText).toContain("LongMemEval-S full dataset");
    expect(missingText).toContain("human participant");
    expect(missingText).toContain("assistive-technology");
    expect(missingText).toContain("outside clean-machine replication");
    expect(
      readiness.rows.find((row: any) => row.id === "beyond_document_ranking")
        ?.missingPrerequisites,
    ).toContain("beir_nfcorpus_frozen_dataset");
    expect(
      readiness.rows.find((row: any) => row.id === "beyond_session_memory")
        ?.missingPrerequisites,
    ).toContain("longmemeval_s_full_dataset");
    expect(
      readiness.rows.find((row: any) => row.id === "beyond_primary_agent_endpoint")
        ?.missingPrerequisites,
    ).toEqual(
      expect.arrayContaining([
        "live_model_roles",
        "human_participant_and_at_studies",
        "outside_clean_machine_replication",
      ]),
    );
    expect(data.frozenCandidate.protocolReady).toBe(true);
    expect(data.frozenCandidate.artifactsReady).toBe(true);
    for (const artifact of [
      "replay-kit-manifest.json",
      "scorecard.md",
      "qualification-readiness.json",
      "verifier-controls.json",
    ]) {
      expect(existsSync(join(report.outDir, artifact))).toBe(true);
    }
    expect(
      report.checks.filter((entry) =>
        entry.id.startsWith("qualification."),
      ).every((entry) => entry.status === "pass"),
    ).toBe(true);
  }, 60_000);
});
