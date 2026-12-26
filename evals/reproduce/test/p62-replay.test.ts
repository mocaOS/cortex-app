import { describe, expect, test } from "bun:test";

import {
  DEFAULT_SCORECARD_LIMITATIONS,
  PublicLeakError,
  REPLAY_KIT_SCHEMA,
  REPRODUCTION_SUBMISSION_SCHEMA,
  REPRODUCTION_SUBMISSION_TEMPLATE_PATH,
  SCORECARD_SCHEMA,
  SPEC24_ROW_DEFINITIONS,
  SPEC24_ROW_IDS,
  buildReplayKitManifest,
  computeReplayKitDigest,
  createBlankScorecard,
  createScorecardRow,
  findPublicLeaks,
  getSpec24RowDefinition,
  renderPublicSafeScorecardMarkdown,
  scanForPublicLeaks,
  validateScorecard,
  type PublicLeakKind,
  type PublicScorecard,
  type ReplayKitManifest,
  type ScorecardRow,
  type Spec24RowId,
} from "../src/p62-replay-kit.ts";
import { wilsonCi95 } from "../../credibility/src/stats.ts";

const COMMIT = "a".repeat(40);
const DIGESTS = {
  beir_scifact_full: "1".repeat(64),
  beir_nfcorpus_frozen: "2".repeat(64),
  longmemeval_s_full: "3".repeat(64),
  frozen_agent_tasks: "4".repeat(64),
} as const;

function fullManifest(): ReplayKitManifest {
  return buildReplayKitManifest({
    cortexVersion: "2.2.0",
    gitCommit: COMMIT,
    generatedAt: "2026-12-24T12:00:00.000Z",
    expectedDatasetDigests: DIGESTS,
  });
}

function fixed(n: number): string {
  if (Number.isInteger(n)) return String(n);
  const rounded = Number(n.toFixed(6));
  return String(rounded === 0 ? 0 : rounded);
}

function replaceRow(
  scorecard: PublicScorecard,
  id: Spec24RowId,
  overrides: Partial<ScorecardRow>,
): PublicScorecard {
  return {
    ...scorecard,
    rows: scorecard.rows.map((row) =>
      row.id === id ? createScorecardRow(id, overrides) : row,
    ),
  };
}

describe("Spec 24 clean-install replay kit manifest", () => {
  test("covers all 11 ladder rows, 6 beyond-the-ladder rows and the integrity gate", () => {
    const manifest = fullManifest();

    expect(manifest.schema).toBe(REPLAY_KIT_SCHEMA);
    expect(manifest.gitCommit).toBe(COMMIT);
    expect(manifest.cortexVersion).toBe("2.2.0");
    expect(manifest.generatedAt).toBe("2026-12-24T12:00:00.000Z");
    expect(SPEC24_ROW_IDS).toHaveLength(18);
    expect(SPEC24_ROW_DEFINITIONS).toHaveLength(18);

    const rows = manifest.scorecard.rows;
    expect(rows.map((row) => row.id)).toEqual([...SPEC24_ROW_IDS]);
    const ladder = rows.filter((row) => row.section === "standard_ladder");
    const beyond = rows.filter((row) => row.section === "beyond_ladder");
    const integrity = rows.filter((row) => row.section === "integrity_gate");
    expect(ladder).toHaveLength(11);
    expect(beyond).toHaveLength(6);
    expect(integrity).toHaveLength(1);

    expect(ladder.map((row) => row.title)).toEqual([
      "A · CPU, zero keys · all seven /100",
      "B · dedicated reranker · all seven /100",
      "C · dense + reranker · all seven /100",
      "D · enriched graph · all seven /100",
      "D · five-core /100",
      "D · hidden bridges, all sources in first five",
      "D · four-hop subset, same metric",
      "D · cross-language nDCG@10",
      "D · multi-hop/synthesis block /100",
      "D · end-to-end query p95, all routes",
      "D · enrichment model calls",
    ]);
    expect(beyond.map((row) => row.title)).toEqual([
      "Default recall",
      "Document ranking",
      "Session memory",
      "Graph generalization",
      "Primary agent endpoint",
      "Routine performance",
    ]);
    expect(integrity[0]?.title).toBe("Integrity gate, every stage");

    const expectedLadder = [
      ["ladder_a_cpu_zero_keys_all_seven", "67.59", "≥74 and +5 points over B0", "78"],
      ["ladder_b_dedicated_reranker_all_seven", "69.97", "≥76 and +4 points over B0", "81"],
      ["ladder_c_dense_reranker_all_seven", "80.54", "≥85 and +3 points over B0", "89"],
      ["ladder_d_enriched_graph_all_seven", "88.63", "≥92 and +3 points over B0", "94"],
      ["ladder_d_five_core", "93.29", "≥94 and no decline from B0", "96"],
      ["ladder_d_hidden_bridges", "19/40", "≥30/40", "34/40"],
      ["ladder_d_four_hop", "5/16", "≥11/16", "13/16"],
      ["ladder_d_cross_language_ndcg10", ".926", "≥.950, no worse than C", ".975"],
      ["ladder_d_multihop_synthesis", "82.62", "≥88 and positive paired gain over candidate C", "91"],
      ["ladder_d_query_p95", "10.50 s", "≤4 s and ≥50% lower than B0", "≤2 s"],
      ["ladder_d_enrichment_calls", "1,691", "≤1,100 and ≥25% fewer than B0", "≤850"],
    ] as const;
    for (const [id, historical, floor, stretch] of expectedLadder) {
      const row = rows.find((candidate) => candidate.id === id);
      expect(row).toBeDefined();
      expect(row?.historical).toBe(historical);
      expect(row?.requirement).toBe(floor);
      expect(row?.stretch).toBe(stretch);
    }

    const beyondById = new Map(beyond.map((row) => [row.id, row]));
    expect(beyondById.get("beyond_default_recall")?.requirement).toContain(
      "≥9/10 direct controls",
    );
    expect(beyondById.get("beyond_default_recall")?.requirement).toContain(
      "≥6/10 conflicts",
    );
    expect(beyondById.get("beyond_default_recall")?.requirement).toContain(
      "≥8/10 temporal controls",
    );
    expect(beyondById.get("beyond_default_recall")?.requirement).toContain(
      "≥57/63",
    );
    expect(beyondById.get("beyond_default_recall")?.requirement).toContain(
      "≤1/13",
    );
    expect(beyondById.get("beyond_default_recall")?.requirement).toContain(
      "≤1/19 hard negatives",
    );
    expect(beyondById.get("beyond_default_recall")?.requirement).toContain(
      "touched product defaults",
    );
    expect(beyondById.get("beyond_document_ranking")?.requirement).toContain(
      "5,183 abstracts, 300 queries",
    );
    expect(beyondById.get("beyond_document_ranking")?.requirement).toContain(
      "+.05 over B0",
    );
    expect(beyondById.get("beyond_document_ranking")?.requirement).toContain(
      "≥−.01",
    );
    expect(beyondById.get("beyond_session_memory")?.requirement).toContain(
      "470 answerable cases",
    );
    expect(beyondById.get("beyond_session_memory")?.requirement).toContain(
      "30 _abs cases",
    );
    expect(beyondById.get("beyond_graph_generalization")?.requirement).toContain(
      "≥15 percentage points",
    );
    expect(beyondById.get("beyond_graph_generalization")?.requirement).toContain(
      "DEFINES/IMPORTS precision ≥.98",
    );
    expect(beyondById.get("beyond_graph_generalization")?.requirement).toContain(
      "resolved CALLS ≥.95",
    );
    expect(beyondById.get("beyond_primary_agent_endpoint")?.requirement).toContain(
      "+10 pp",
    );
    expect(beyondById.get("beyond_primary_agent_endpoint")?.requirement).toContain(
      "4,096 serialized context tokens",
    );
    expect(beyondById.get("beyond_primary_agent_endpoint")?.requirement).toContain(
      "1,024 tokens",
    );
    expect(beyondById.get("beyond_routine_performance")?.requirement).toContain(
      "≥200 paired requests",
    );
    expect(beyondById.get("beyond_routine_performance")?.requirement).toContain(
      "≤500 ms",
    );
    expect(beyondById.get("beyond_routine_performance")?.requirement).toContain(
      "≤1.10× B0",
    );

    const integrityRequirement = integrity[0]?.requirement ?? "";
    for (const phrase of [
      "scope leaks",
      "deleted content",
      "unsupported grants",
      "wrong-subject grants",
      "stale actionable recommendations after committed correction",
      "broken audit chains",
      "invalid decisive citations",
      "refusal on an answerable question is a miss",
      "re-run positive controls after each withdrawal",
      "no pass by averaging a failure away",
    ]) {
      expect(integrityRequirement).toContain(phrase);
    }

    for (const row of rows) {
      expect(row.status).toBe("unmeasured");
      expect(row.numerator).toBeNull();
      expect(row.denominator).toBeNull();
      expect(row.value).toBeNull();
      expect(row.ci95).toBeNull();
      expect(row.confidence).toBeNull();
      expect(row.artifact).toBeNull();
      expect(row.reason).toBeNull();
      expect(row.commandIds?.length ?? 0).toBeGreaterThan(0);
    }

    const commandIds = new Set(manifest.commands.map((command) => command.id));
    const rowIds = new Set<string>(SPEC24_ROW_IDS);
    for (const row of rows) {
      for (const commandId of row.commandIds ?? []) {
        expect(commandIds.has(commandId)).toBe(true);
      }
    }
    for (const command of manifest.commands) {
      for (const rowId of command.rowIds) {
        expect(rowIds.has(rowId)).toBe(true);
      }
    }
  });

  test("separates local repeatability, live qualification and independent reproduction", () => {
    const manifest = fullManifest();
    const { layers, commands, prerequisites, datasets } = manifest;

    expect(manifest.separation.localIsNotIndependent).toBe(true);
    expect(manifest.separation.localRepeatability).toContain(
      "disposable clean home, built tarballs and zero-key offline CPU gates",
    );
    expect(manifest.separation.liveQualification).toContain(
      "pinned model roles, expected dataset digests",
    );
    expect(manifest.separation.independentReproduction).toContain(
      "never pre-filled or simulated",
    );

    const localIds = layers.onMachineLocalRepeatability.commandIds;
    const liveIds = layers.liveModelExternalQualification.commandIds;
    const independentIds = layers.independentExternalReproduction.commandIds;
    expect(
      [...localIds, ...liveIds, ...independentIds].sort(),
    ).toEqual(commands.map((command) => command.id).sort());

    const prereqIds = [
      ...layers.onMachineLocalRepeatability.prerequisiteIds,
      ...layers.liveModelExternalQualification.prerequisiteIds,
      ...layers.independentExternalReproduction.prerequisiteIds,
    ];
    expect(prereqIds.sort()).toEqual(
      prerequisites.map((prerequisite) => prerequisite.id).sort(),
    );

    for (const id of [
      "local_setup_clean_home",
      "local_typecheck",
      "local_reproduce_tests",
      "local_cold_offline_rehearsal",
      "local_repro_smoke_profile",
      "local_tier_ladder_mock",
      "local_abstention_expanded",
      "local_graph_quality",
      "local_decision_support_dev",
      "local_pack_and_smoke_tarballs",
      "local_quickstart_require",
      "local_ts_suite",
      "local_py_suite",
    ]) {
      expect(localIds).toContain(id);
    }
    for (const id of [
      "live_preflight_reproduce",
      "live_external_dry_run",
      "live_tier_ladder_standard",
      "live_external_scifact_longmemeval",
      "live_external_transfer_nfcorpus",
      "live_agent_baseline",
      "live_agent_qualification",
      "live_agent_paths",
      "live_routine_cost",
      "live_scale_small",
      "live_repro_reproduce_profile",
    ]) {
      expect(liveIds).toContain(id);
    }
    for (const id of [
      "independent_copy_template",
      "independent_preflight",
      "independent_reproduce",
      "independent_verify_manifest",
      "independent_verify_submission",
    ]) {
      expect(independentIds).toContain(id);
    }

    for (const command of commands) {
      expect(Number.isInteger(command.timeoutSec)).toBe(true);
      expect(command.timeoutSec).toBeGreaterThan(0);
      expect(command.command).toContain(`timeout -k 10 ${command.timeoutSec}`);
      expect(command.argv.length).toBeGreaterThan(0);
      if (command.argv.includes("bun")) {
        expect(command.command).toContain("bun --no-env-file");
      }
      if (command.layer === "on_machine_local_repeatability") {
        expect(command.requiresKeys).toBe(false);
        expect(command.network).toBe("none");
        expect(command.command).not.toContain("/home/");
        if (command.argv.includes("bun")) {
          expect(command.command).toContain("env -i");
          expect(command.command).toContain('HOME="$R/home"');
          expect(command.command).toContain('TMPDIR="$R/tmp"');
          expect(command.command).toContain("NO_COLOR=1");
        }
      }
    }

    const packCommand = commands.find(
      (command) => command.id === "local_pack_and_smoke_tarballs",
    );
    expect(packCommand?.command).toContain("scripts/release/pack-and-smoke.ts");
    expect(packCommand?.description).toContain("tarballs");
    const quickstart = commands.find(
      (command) => command.id === "local_quickstart_require",
    );
    expect(quickstart?.command).toContain("--require");
    const ladder = commands.find(
      (command) => command.id === "live_tier_ladder_standard",
    );
    expect(ladder?.command).toContain("--scale standard --tiers a,b,c,d");
    expect(ladder?.command).toContain('--cache-dir "$CACHE" --cache-off');
    expect(ladder?.requiresKeys).toBe(true);
    expect(ladder?.modelRoles).toContain("reranker");
    const external = commands.find(
      (command) => command.id === "live_external_scifact_longmemeval",
    );
    expect(external?.command).toContain("--suites beir_scifact_full,longmemeval_s_full");
    expect(external?.command).toContain(
      `--expect-digest beir_scifact_full=${DIGESTS.beir_scifact_full}`,
    );
    expect(external?.command).toContain(
      `--expect-digest longmemeval_s_full=${DIGESTS.longmemeval_s_full}`,
    );
    expect(external?.command).toContain('--out "$OUT/external"');
    const qualification = commands.find(
      (command) => command.id === "live_agent_qualification",
    );
    expect(qualification?.command).toContain("--phase qualification");
    const verifySubmission = commands.find(
      (command) => command.id === "independent_verify_submission",
    );
    expect(verifySubmission?.command).toContain(
      "evals/reproduce/verify-submission.ts",
    );

    // Live prerequisites name canonical env roles only, never values.
    const modelPrereq = prerequisites.find(
      (prerequisite) => prerequisite.id === "live_model_roles",
    );
    for (const envName of [
      "CORTEX_LLM_BASE_URL",
      "CORTEX_EMBEDDING_BASE_URL",
      "CORTEX_RERANK_BASE_URL",
      "CORTEX_INGEST_BASE_URL",
      "CORTEX_EMBEDDING_MODEL",
      "CORTEX_EMBEDDING_DIM",
      "CORTEX_RERANK_MODEL",
      "CORTEX_INGEST_MODEL",
      "CORTEX_BENCH_BASE_URL",
      "CORTEX_BENCH_API_KEY",
    ]) {
      expect(modelPrereq?.envVars).toContain(envName);
    }
    const cachePrereq = prerequisites.find(
      (prerequisite) => prerequisite.id === "live_dataset_cache",
    );
    expect(cachePrereq?.envVars).toEqual(["CORTEX_BENCH_CACHE_DIR"]);
    expect(prerequisites.every((prerequisite) => prerequisite.checked === false)).toBe(true);

    // Expected dataset digests and counts.
    const byDataset = new Map(datasets.map((dataset) => [dataset.id, dataset]));
    expect([...byDataset.keys()].sort()).toEqual(
      [
        "beir_nfcorpus_frozen",
        "beir_scifact_full",
        "default_recall_expanded_64_96",
        "frozen_agent_tasks",
        "longmemeval_s_full",
      ].sort(),
    );
    const abstention = byDataset.get("default_recall_expanded_64_96");
    expect(abstention?.expectedContentSha256).toBe(
      "956ff4519590beb55f53daa8f075604dff8215cd424f75c78e3df7f16c3bbf88",
    );
    expect(abstention?.expectedSplitHash).toBe(
      "940cfdf20cdfe0958c921be1f129fba37a01e89268f89ae444558c7767cb5411",
    );
    expect(abstention?.expectedCounts.devQueries).toBe(64);
    expect(abstention?.expectedCounts.testQueries).toBe(96);

    const scifact = byDataset.get("beir_scifact_full");
    expect(scifact?.expectedCounts).toMatchObject({ documents: 5183, queries: 300 });
    expect(scifact?.expectedArchiveMd5).toBe("5f7d1de60b170fc8027bb7898e2efca1");
    expect(scifact?.expectedContentSha256).toBe(DIGESTS.beir_scifact_full);
    expect(scifact?.status).toBe("pinned");
    expect(scifact?.digestSource).toBe("options");

    const nfcorpus = byDataset.get("beir_nfcorpus_frozen");
    expect(nfcorpus?.expectedCounts).toMatchObject({ documents: 3633, queries: 323 });
    expect(nfcorpus?.expectedArchiveMd5).toBe("a89dba18a62ef92f7d323ec890a0d38d");
    expect(nfcorpus?.expectedContentSha256).toBe(DIGESTS.beir_nfcorpus_frozen);

    const longMem = byDataset.get("longmemeval_s_full");
    expect(longMem?.expectedCounts).toMatchObject({
      totalQuestions: 500,
      answerable: 470,
      abstention: 30,
    });
    expect(longMem?.expectedContentSha256).toBe(DIGESTS.longmemeval_s_full);

    const tasks = byDataset.get("frozen_agent_tasks");
    expect(tasks?.expectedCounts).toMatchObject({
      developmentTasks: 48,
      unseenPilotTasksMinimum: 72,
      decisionPairsMinimum: 80,
      edgeCasesMinimum: 80,
      taskFamilies: 6,
    });
    expect(tasks?.expectedContentSha256).toBe(DIGESTS.frozen_agent_tasks);

    // Unpinned external digests stay explicit and never silently default.
    const unpinned = buildReplayKitManifest({ gitCommit: COMMIT });
    const unpinnedScifact = unpinned.datasets.find(
      (dataset) => dataset.id === "beir_scifact_full",
    );
    expect(unpinnedScifact?.expectedContentSha256).toBeNull();
    expect(unpinnedScifact?.status).toBe("requires_pin");
    expect(unpinnedScifact?.digestSource).toBe("requires_pin");
    const unpinnedExternal = unpinned.commands.find(
      (command) => command.id === "live_external_scifact_longmemeval",
    );
    expect(unpinnedExternal?.command).toContain(
      "beir_scifact_full=<64-hex-sha256>",
    );
    expect(unpinnedExternal?.command).toContain(
      "longmemeval_s_full=<64-hex-sha256>",
    );
  });

  test("is deterministic, digested and leak-free", () => {
    const first = fullManifest();
    const second = fullManifest();
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(computeReplayKitDigest(first)).toBe(first.manifestSha256);
    expect(first.manifestSha256).toBe(
      "e1a6992bf4fe578c72819d162b885529887a9dfcb04f71897ec0fbd21c83e582",
    );
    expect(findPublicLeaks(JSON.stringify(first))).toEqual([]);
    expect(scanForPublicLeaks(JSON.stringify(first))).toEqual([]);

    expect(first.ladderGate).toMatchObject({
      sameCandidateAllFloors: true,
      tierOrdering: "A < B < C < D on all-seven",
      maxSuiteDeclineAbsoluteVsB0: 0.01,
      noWeakeningC: true,
      graphCompleteRequired: true,
      separateCounts: ["skipped", "enriched", "failed"],
    });
    expect(first.ladderGate.positiveLowerPairedBounds).toEqual([
      "A all-seven delta versus B0",
      "D all-seven delta versus B0",
    ]);
    expect(first.ladderGate.zeroFailures).toEqual([
      "failed chunks",
      "dropped verified quotes",
      "provider errors",
      "silent fallbacks",
    ]);
    expect(first.ladderGate.skipRuleAudit).toContain(
      "bypassed hard document is a failure",
    );
    expect(first.ladderGate.efficiencyRule).toContain(
      "larger prompt that raises total ingestion cost cannot earn an efficiency win",
    );
    expect(first.promotionRules.join(" ")).toContain("same tested bytes");
    expect(first.promotionRules.join(" ")).toContain(
      "Never trade scope, attribution, recall coverage or fresh evidence",
    );
    expect(first.statistics).toEqual({
      bootstrapSeed: 42,
      bootstrapResamples: 2000,
      pairedClusterUnit: "independent repository/scenario",
      stratifiedBy: "task family",
      repeatStochasticArmsMinimum: 3,
      timeouts: "misses",
      missingRequiredIds: "incomplete",
      preserveFailedAttempts: true,
    });

    expect(() =>
      buildReplayKitManifest({
        expectedDatasetDigests: { beir_scifact_full: "abc" },
      }),
    ).toThrow(/64 lowercase hex/);
    expect(() =>
      buildReplayKitManifest({
        expectedDatasetDigests: {
          default_recall_expanded_64_96: "f".repeat(64),
        },
      }),
    ).toThrow(/bundled and cannot be overridden/);
    expect(() =>
      buildReplayKitManifest({
        expectedDatasetDigests: {
          unknown_dataset: "a".repeat(64),
        } as Record<string, string>,
      }),
    ).toThrow(/unknown expected dataset id/);
    expect(() =>
      buildReplayKitManifest({ gitCommit: "not-a-commit" }),
    ).toThrow(/gitCommit/);
  });
});

describe("Independent external reproduction template", () => {
  test("stays blank and unmeasured with every checklist item unchecked", () => {
    const manifest = buildReplayKitManifest({ gitCommit: COMMIT });
    const layer = manifest.layers.independentExternalReproduction;

    expect(layer.id).toBe("independent_external_reproduction");
    expect(layer.status).toBe("unmeasured");
    expect(layer.submitted).toBe(false);
    expect(layer.independent).toBe(false);
    expect(layer.verified).toBe(false);
    expect(layer.submissionSchema).toBe(REPRODUCTION_SUBMISSION_SCHEMA);
    expect(layer.templatePath).toBe(REPRODUCTION_SUBMISSION_TEMPLATE_PATH);

    const blank = layer.blankSubmission;
    expect(blank.schema).toBe("cortex/reproduction-submission@1");
    expect(blank.submitter).toEqual({
      name: "",
      affiliation: "",
      contact: "",
      independent: false,
    });
    expect(blank.gitCommit).toBe("");
    expect(blank.cortexVersion).toBe("");
    expect(blank.profile).toBe("");
    expect(blank.command).toBe("");
    expect(blank.manifestPath).toBe("");
    expect(blank.manifestSha256).toBe("");
    expect(blank.hardware).toEqual({
      os: "",
      arch: "",
      cpuCount: null,
      cpuModel: "",
      totalMemoryMb: null,
      disk: "",
      gpu: "",
    });
    expect(blank.runtime).toEqual({
      runtime: "",
      wallSeconds: null,
      executedAt: "",
      liveModels: null,
    });
    expect(blank.discrepancies).toEqual([]);
    expect(blank.discrepancyAccounting).toEqual({
      reviewed: null,
      matchingSuites: null,
      divergentSuites: null,
      failedSuites: null,
    });
    expect(blank.failureLog).toBe("");
    expect(blank.notes).toBe("");

    // Every leaf except the structural schema is empty/null/false.
    const leaves: unknown[] = [];
    const collect = (value: unknown, key: string): void => {
      if (value !== null && typeof value === "object") {
        for (const [childKey, child] of Object.entries(value)) {
          collect(child, childKey);
        }
        return;
      }
      if (key !== "schema") leaves.push(value);
    };
    collect(blank, "");
    expect(
      leaves.every(
        (leaf) => leaf === "" || leaf === null || leaf === false,
      ),
    ).toBe(true);

    expect(layer.verificationChecklist.length).toBeGreaterThanOrEqual(10);
    const checklistIds = new Set<string>();
    for (const item of layer.verificationChecklist) {
      expect(item.checked).toBe(false);
      expect(item.required).toBe(true);
      expect(item.description.length).toBeGreaterThan(0);
      expect(checklistIds.has(item.id)).toBe(false);
      checklistIds.add(item.id);
    }
    expect(checklistIds.has("verifier_ok_true")).toBe(true);
    expect(checklistIds.has("blank_template_untouched")).toBe(true);
    expect(checklistIds.has("all_suites_accounted")).toBe(true);
    expect(checklistIds.has("public_safe_zero_leaks")).toBe(true);

    expect(layer.scorecard).toEqual(manifest.scorecard);
    expect(layer.scorecard.rows).toHaveLength(18);
    for (const row of layer.scorecard.rows) {
      expect(row.status).toBe("unmeasured");
      expect(row.numerator).toBeNull();
      expect(row.denominator).toBeNull();
      expect(row.value).toBeNull();
      expect(row.ci95).toBeNull();
      expect(row.confidence).toBeNull();
      expect(row.artifact).toBeNull();
      expect(row.reason).toBeNull();
    }
    const independentState = manifest.scorecard.independentReproduction;
    expect(independentState?.status).toBe("unmeasured");
    expect(independentState?.submitted).toBe(false);
    expect(independentState?.independent).toBe(false);
    expect(independentState?.verified).toBe(false);
    expect(independentState?.verifierOk).toBeNull();
    expect(independentState?.submitter).toBeNull();
    expect(independentState?.affiliation).toBeNull();
    expect(independentState?.manifestSha256).toBeNull();
    expect(independentState?.checklist.every((item) => !item.checked)).toBe(
      true,
    );
    expect(manifest.scorecard.allowedClaim).toBeNull();
    expect(layer.boundaries.join(" ")).toContain("Never pre-fill");
  });

  test("blank scorecard renders every row unmeasured with zero leaks", () => {
    const manifest = buildReplayKitManifest({ gitCommit: COMMIT });
    const markdown = renderPublicSafeScorecardMarkdown(manifest.scorecard);
    expect(markdown).toContain("# Cortex Agent Retrieval Scorecard");
    expect(markdown).toContain("- `pass`: 0");
    expect(markdown).toContain("- `fail`: 0");
    expect(markdown).toContain("- `unmeasured`: 18");
    expect(markdown).toContain("## Standard ladder");
    expect(markdown).toContain("## Beyond the ladder");
    expect(markdown).toContain("## Integrity gate");
    expect(markdown).toContain("## Independent external reproduction");
    expect(markdown).toContain("- Status: `unmeasured`");
    expect(markdown).toContain("- Submitted: no");
    expect(markdown).toContain("- Independent: not yet declared");
    expect(markdown).toContain("- Verifier ok: not run");
    expect(markdown).toContain("- [ ]");
    expect(markdown).not.toContain("| `pass` |");
    expect(markdown).not.toContain("| `fail` |");
    expect(findPublicLeaks(markdown)).toEqual([]);
    expect(scanForPublicLeaks(markdown)).toEqual([]);
    expect(renderPublicSafeScorecardMarkdown(manifest.scorecard)).toBe(markdown);
  });
});

describe("Public leak scanner", () => {
  test("catches private paths, IPs, tokens, keys, private URLs and forbidden markers", () => {
    const cases: Array<{ text: string; kind: PublicLeakKind }> = [
      { text: "/home/alice/repo/run.json", kind: "private_path" },
      { text: "/Users/alice/work", kind: "private_path" },
      { text: "10.20.30.40", kind: "ipv4" },
      { text: "203.0.113.7", kind: "ipv4" },
      { text: "http://192.168.1.10:3000/api", kind: "private_url" },
      { text: "http://127.0.0.1:8080", kind: "private_url" },
      { text: "http://cortex-db.internal:9000/x", kind: "private_url" },
      { text: "https://build-box.local/x", kind: "private_url" },
      { text: "https://localhost:3000", kind: "private_url" },
      { text: "http://[::1]:3000/a", kind: "private_url" },
      { text: "fe80::1", kind: "ipv6" },
      { text: "Bearer abcdefgh12345", kind: "bearer_token" },
      { text: "Authorization: Bearer live_secret_token_12345", kind: "bearer_token" },
      { text: "sk-abcdef123456", kind: "api_key" },
      { text: "ctx_abcdef123456", kind: "api_key" },
      { text: "CORTEX_BENCH_API_KEY=abcdef123456", kind: "api_key" },
      { text: "Wave 62", kind: "forbidden_marker" },
      { text: "W62", kind: "forbidden_marker" },
      { text: "p62-replay", kind: "forbidden_marker" },
      { text: "bind62", kind: "forbidden_marker" },
      { text: "w56-62-agent-retrieval", kind: "forbidden_marker" },
      { text: "TODO", kind: "forbidden_marker" },
    ];

    for (const entry of cases) {
      const leaks = findPublicLeaks(entry.text);
      expect(leaks.map((leak) => leak.kind)).toContain(entry.kind);
      expect(() => scanForPublicLeaks(entry.text)).toThrow(PublicLeakError);
      try {
        scanForPublicLeaks(entry.text);
      } catch (error) {
        expect(error).toBeInstanceOf(PublicLeakError);
        const leakError = error as PublicLeakError;
        expect(leakError.leaks.map((leak) => leak.kind)).toContain(entry.kind);
        expect(leakError.message).toContain(entry.kind);
      }
    }

    expect(findPublicLeaks("https://github.com/allenai/scifact")).toEqual([]);
    expect(
      findPublicLeaks(
        "https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned",
      ),
    ).toEqual([]);
    expect(
      findPublicLeaks(
        "Wilson 95% CI [0.59806, 0.858129]; seed 42, 2,000 resamples; a".repeat(1),
      ),
    ).toEqual([]);
    expect(findPublicLeaks("cortex/replay-kit@1")).toEqual([]);
    expect(findPublicLeaks("a".repeat(64))).toEqual([]);
    expect(scanForPublicLeaks("clean text")).toEqual([]);
  });

  test("renderer throws when a scorecard field carries a leak", () => {
    const manifest = buildReplayKitManifest({ gitCommit: COMMIT });
    const titles = ["/home/ubuntu/repo", "http://10.0.0.8:9000", "Wave 62", "Bearer abcdefgh12345", "sk-abcdef123456", "p62-replay"];
    for (const title of titles) {
      expect(() =>
        renderPublicSafeScorecardMarkdown({ ...manifest.scorecard, title }),
      ).toThrow(PublicLeakError);
    }

    const leakedArtifact = replaceRow(manifest.scorecard, "ladder_d_hidden_bridges", {
      status: "pass",
      numerator: 30,
      denominator: 40,
      confidence: { kind: "wilson" },
      artifact: "/home/ubuntu/ladder.json",
      reason: "all sources in first five",
    });
    expect(() => renderPublicSafeScorecardMarkdown(leakedArtifact)).toThrow(
      PublicLeakError,
    );

    const leakedReason = replaceRow(manifest.scorecard, "ladder_d_hidden_bridges", {
      status: "unmeasured",
      reason: "http://cortex-db.internal:9000/ladder",
    });
    expect(() => renderPublicSafeScorecardMarkdown(leakedReason)).toThrow(
      PublicLeakError,
    );

    const leakedIndependent: PublicScorecard = {
      ...manifest.scorecard,
      independentReproduction: {
        ...manifest.scorecard.independentReproduction!,
        status: "pass",
        submitted: true,
        independent: true,
        verified: true,
        verifierOk: true,
        submitter: "Wave 62 external lab",
      },
    };
    expect(() =>
      renderPublicSafeScorecardMarkdown(leakedIndependent),
    ).toThrow(PublicLeakError);
  });
});

describe("Public-safe scorecard renderer", () => {
  test("renders numerators, denominators, Wilson/bootstrap 95% CIs, badges and limitations deterministically", () => {
    const manifest = fullManifest();
    let scorecard = manifest.scorecard;
    scorecard = replaceRow(scorecard, "ladder_d_hidden_bridges", {
      status: "pass",
      numerator: 30,
      denominator: 40,
      baselineValue: 19,
      delta: 11,
      confidence: { kind: "wilson" },
      artifact: "evals/tier-ladder/results/ladder.json#hidden_bridges",
      reason: "all sources in first five on the same candidate",
      limitations: ["single candidate receipt"],
    });
    scorecard = replaceRow(scorecard, "ladder_d_four_hop", {
      status: "fail",
      numerator: 10,
      denominator: 16,
      confidence: { kind: "wilson" },
      artifact: "evals/tier-ladder/results/ladder.json#four_hop",
      reason: "below the ≥11/16 floor",
    });
    scorecard = replaceRow(scorecard, "ladder_d_enriched_graph_all_seven", {
      status: "pass",
      value: 93.2,
      baselineValue: 88.63,
      delta: 4.57,
      confidence: {
        kind: "bootstrap",
        seed: 42,
        resamples: 2000,
        paired: true,
        values: [91, 92, 93, 94, 95],
      },
      artifact: "evals/tier-ladder/results/ladder.json#tier_d",
      reason: "paired lower bound positive",
    });
    scorecard = replaceRow(scorecard, "ladder_d_query_p95", {
      status: "pass",
      value: 3.1,
      baselineValue: 10.5,
      delta: -7.4,
      confidence: {
        kind: "bootstrap",
        seed: 42,
        resamples: 2000,
        ci95: [2.9, 3.5],
        paired: false,
      },
      artifact: "evals/tier-ladder/results/ladder.json#p95",
      reason: "≤4 s and ≥50% lower than B0",
    });
    scorecard = replaceRow(scorecard, "integrity_gate", {
      status: "pass",
      numerator: 0,
      denominator: 42,
      confidence: { kind: "wilson" },
      artifact: "receipt.json#integrity",
      reason: "zero violations; positive controls re-run after withdrawal",
    });

    validateScorecard(scorecard);
    const markdown = renderPublicSafeScorecardMarkdown(scorecard);
    expect(renderPublicSafeScorecardMarkdown(scorecard)).toBe(markdown);

    // Row order in input does not change output.
    const reversed: PublicScorecard = {
      ...scorecard,
      rows: [...scorecard.rows].reverse(),
    };
    expect(renderPublicSafeScorecardMarkdown(reversed)).toBe(markdown);

    expect(markdown).toContain(`- Git commit: ${COMMIT}`);
    expect(markdown).toContain("- Cortex version: 2.2.0");
    expect(markdown).toContain("- Generated at: 2026-12-24T12:00:00.000Z");
    expect(markdown).toContain("- `pass`: 4");
    expect(markdown).toContain("- `fail`: 1");
    expect(markdown).toContain("- `unmeasured`: 13");
    expect(markdown).toContain("## Evidence layers");
    expect(markdown).toContain("## Standard ladder");
    expect(markdown).toContain("## Beyond the ladder");
    expect(markdown).toContain("## Integrity gate");
    expect(markdown).toContain("## Limitations");

    const [hiddenLo, hiddenHi] = wilsonCi95(30, 40);
    const hiddenLine = markdown
      .split("\n")
      .find((line) => line.includes("D · hidden bridges"));
    expect(hiddenLine).toBeDefined();
    expect(hiddenLine).toContain("`pass`");
    expect(hiddenLine).toContain("| 30 | 40 | 30/40 |");
    expect(hiddenLine).toContain(
      `Wilson 95% CI [${fixed(hiddenLo)}, ${fixed(hiddenHi)}]`,
    );
    expect(hiddenLine).toContain("B0 19; Δ +11");

    const [fourLo, fourHi] = wilsonCi95(10, 16);
    const fourHopLine = markdown
      .split("\n")
      .find((line) => line.includes("D · four-hop subset"));
    expect(fourHopLine).toBeDefined();
    expect(fourHopLine).toContain("`fail`");
    expect(fourHopLine).toContain("| 10 | 16 | 10/16 |");
    expect(fourHopLine).toContain(
      `Wilson 95% CI [${fixed(fourLo)}, ${fixed(fourHi)}] (low sample n<30)`,
    );

    const enrichedLine = markdown
      .split("\n")
      .find((line) => line.includes("D · enriched graph"));
    expect(enrichedLine).toBeDefined();
    expect(enrichedLine).toContain("`pass`");
    expect(enrichedLine).toContain("93.2 /100");
    expect(enrichedLine).toContain("bootstrap 95% CI [");
    expect(enrichedLine).toContain("seed 42, 2,000 resamples, paired, lower bound");
    expect(enrichedLine).toContain("B0 88.63; Δ +4.57");

    const p95Line = markdown
      .split("\n")
      .find((line) => line.includes("D · end-to-end query p95"));
    expect(p95Line).toBeDefined();
    expect(p95Line).toContain("3.1 s");
    expect(p95Line).toContain(
      "bootstrap 95% CI [2.9, 3.5] (seed 42, 2,000 resamples)",
    );
    expect(p95Line).toContain("B0 10.5; Δ -7.4");

    const integrityLine = markdown
      .split("\n")
      .find((line) => line.includes("Integrity gate, every stage"));
    expect(integrityLine).toBeDefined();
    expect(integrityLine).toContain("`pass`");
    expect(integrityLine).toContain("| 0 | 42 | 0/42 |");
    expect(integrityLine).toContain("Wilson 95% CI [");

    const unmeasuredLine = markdown
      .split("\n")
      .find((line) => line.includes("Default recall"));
    expect(unmeasuredLine).toBeDefined();
    expect(unmeasuredLine).toContain("`unmeasured`");
    expect(unmeasuredLine).toContain("no sealed receipt");

    expect(markdown).toContain("## Limitations");
    for (const limitation of DEFAULT_SCORECARD_LIMITATIONS) {
      expect(markdown).toContain(limitation);
    }
    expect(markdown).toContain("### Row-specific limitations");
    expect(markdown).toContain("- `ladder_d_hidden_bridges`: single candidate receipt");
    expect(markdown).toContain("## Independent external reproduction");
    expect(markdown).toContain("- Status: `unmeasured`");
    expect(markdown).toContain("## Allowed claim");

    expect(findPublicLeaks(markdown)).toEqual([]);
    expect(scanForPublicLeaks(markdown)).toEqual([]);
  });

  test("renders an accepted independent submission state without inventing fields", () => {
    const manifest = fullManifest();
    const scorecard: PublicScorecard = {
      ...manifest.scorecard,
      independentReproduction: {
        ...manifest.scorecard.independentReproduction!,
        status: "pass",
        submitted: true,
        independent: true,
        verified: true,
        verifierOk: true,
        submitter: "External Lab",
        affiliation: "Outside Team",
        manifestSha256: COMMIT,
      },
    };
    const markdown = renderPublicSafeScorecardMarkdown(scorecard);
    expect(markdown).toContain("- Status: `pass`");
    expect(markdown).toContain("- Submitted: yes");
    expect(markdown).toContain("- Independent: declared");
    expect(markdown).toContain("- Verifier ok: true");
    expect(markdown).toContain("- Submitter: External Lab");
    expect(markdown).toContain("- Affiliation: Outside Team");
    expect(findPublicLeaks(markdown)).toEqual([]);
  });

  test("rejects missing rows and inconsistent measured/unmeasured fields", () => {
    const manifest = buildReplayKitManifest({ gitCommit: COMMIT });

    const missing: PublicScorecard = {
      ...manifest.scorecard,
      rows: manifest.scorecard.rows.filter(
        (row) => row.id !== "beyond_default_recall",
      ),
    };
    expect(() => validateScorecard(missing)).toThrow(/missing Spec 24/);
    expect(() => renderPublicSafeScorecardMarkdown(missing)).toThrow(
      /missing Spec 24/,
    );

    const duplicate: PublicScorecard = {
      ...manifest.scorecard,
      rows: [...manifest.scorecard.rows, manifest.scorecard.rows[0]!],
    };
    expect(() => renderPublicSafeScorecardMarkdown(duplicate)).toThrow(
      /duplicate scorecard row id/,
    );

    const missingCi = replaceRow(manifest.scorecard, "ladder_d_hidden_bridges", {
      status: "pass",
      value: 30,
      artifact: "receipt.json",
      reason: "measured without uncertainty",
    });
    expect(() => renderPublicSafeScorecardMarkdown(missingCi)).toThrow(
      /Wilson or bootstrap 95% confidence interval/,
    );

    const missingEvidence = replaceRow(
      manifest.scorecard,
      "ladder_d_hidden_bridges",
      {
        status: "pass",
        numerator: 30,
        denominator: 40,
        confidence: { kind: "wilson" },
      },
    );
    expect(() => renderPublicSafeScorecardMarkdown(missingEvidence)).toThrow(
      /require an artifact or reason/,
    );

    const unmeasuredWithNumber = replaceRow(
      manifest.scorecard,
      "ladder_d_hidden_bridges",
      {
        status: "unmeasured",
        numerator: 30,
        denominator: 40,
      },
    );
    expect(() => renderPublicSafeScorecardMarkdown(unmeasuredWithNumber)).toThrow(
      /unmeasured rows must not carry numbers/,
    );

    const badSeed = replaceRow(manifest.scorecard, "ladder_d_enriched_graph_all_seven", {
      status: "pass",
      value: 93.2,
      confidence: { kind: "bootstrap", seed: 7, resamples: 2000, ci95: [91, 95] },
      artifact: "receipt.json",
      reason: "wrong seed",
    });
    expect(() => renderPublicSafeScorecardMarkdown(badSeed)).toThrow(
      /bootstrap seed must be 42/,
    );

    const lowResamples = replaceRow(
      manifest.scorecard,
      "ladder_d_enriched_graph_all_seven",
      {
        status: "pass",
        value: 93.2,
        confidence: {
          kind: "bootstrap",
          seed: 42,
          resamples: 100,
          ci95: [91, 95],
        },
        artifact: "receipt.json",
        reason: "too few resamples",
      },
    );
    expect(() => renderPublicSafeScorecardMarkdown(lowResamples)).toThrow(
      /bootstrap resamples must be an integer >= 2000/,
    );

    const badCounts = replaceRow(manifest.scorecard, "ladder_d_hidden_bridges", {
      status: "pass",
      numerator: 41,
      denominator: 40,
      confidence: { kind: "wilson" },
      artifact: "receipt.json",
      reason: "numerator exceeds denominator",
    });
    expect(() => renderPublicSafeScorecardMarkdown(badCounts)).toThrow(
      /0 <= numerator <= denominator/,
    );
  });
});

describe("Spec 24 row definitions", () => {
  test("definitions expose immutable metadata for every required row", () => {
    expect([...SPEC24_ROW_IDS] as readonly string[]).toEqual(
      SPEC24_ROW_DEFINITIONS.map((row) => row.id),
    );
    for (const id of SPEC24_ROW_IDS) {
      const def = getSpec24RowDefinition(id);
      expect(def.id).toBe(id);
      expect(def.title.length).toBeGreaterThan(0);
      expect(def.requirement.length).toBeGreaterThan(0);
      expect(def.expectedDenominator).not.toBeNull();
    }
    const blank = createBlankScorecard({ gitCommit: COMMIT });
    expect(blank.schema).toBe(SCORECARD_SCHEMA);
    expect(blank.rows).toHaveLength(18);
    expect(blank.rows.every((row) => row.status === "unmeasured")).toBe(true);
  });
});
