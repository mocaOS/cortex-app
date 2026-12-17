import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  HARD_NON_DUPLICATE_PAIRS,
  TRUE_DUPLICATE_PAIRS,
} from "../src/gold-sets.ts";
import {
  PROMPT_SURVIVAL_BUDGETS,
  WINDOW_STRESS_TOTAL_ENTITIES,
  renderReport,
  runGraphQualityBenchmark,
  type GraphQualityReport,
} from "../src/runner.ts";

let report: GraphQualityReport;

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

beforeAll(async () => {
  report = await runGraphQualityBenchmark();
});

describe("knowledge graph quality benchmark — gold sets", () => {
  test("both classes have at least 30 frozen pairs with unique ids", () => {
    expect(TRUE_DUPLICATE_PAIRS.length).toBeGreaterThanOrEqual(30);
    expect(HARD_NON_DUPLICATE_PAIRS.length).toBeGreaterThanOrEqual(30);
    const ids = [
      ...TRUE_DUPLICATE_PAIRS.map((pair) => pair.id),
      ...HARD_NON_DUPLICATE_PAIRS.map((pair) => pair.id),
    ];
    expect(new Set(ids).size).toBe(ids.length);
    expect(report.tasks.entityResolution.goldSet.trueDuplicates).toBe(
      TRUE_DUPLICATE_PAIRS.length,
    );
    expect(report.tasks.entityResolution.goldSet.hardNonDuplicates).toBe(
      HARD_NON_DUPLICATE_PAIRS.length,
    );
  });

  test("true-duplicate categories cover typos, legal suffixes, aliases, diacritics, homoglyphs and identity properties", () => {
    const categories = new Set(TRUE_DUPLICATE_PAIRS.map((pair) => pair.category));
    for (const category of [
      "typo",
      "legal_suffix",
      "acronym_alias",
      "diacritics",
      "homoglyph",
      "identity_property",
    ]) {
      expect(categories.has(category as never)).toBe(true);
    }
    const nonDuplicateCategories = new Set(
      HARD_NON_DUPLICATE_PAIRS.map((pair) => pair.category),
    );
    for (const category of [
      "lexical_near_miss",
      "short_code",
      "kind_collision",
      "scope_variant",
      "numbered_variant",
    ]) {
      expect(nonDuplicateCategories.has(category as never)).toBe(true);
    }
  });
});

describe("knowledge graph quality benchmark — entity resolution", () => {
  test("falseMergeRate <= 0.05 and false merges are enumerated, not hidden", () => {
    const entity = report.tasks.entityResolution;
    expect(entity.falseMergeRate).toBeLessThanOrEqual(0.05);
    expect(entity.falseMergesCount).toBe(entity.falseMerges.length);
    expect(entity.falseMerges.length).toBeLessThanOrEqual(
      Math.floor(HARD_NON_DUPLICATE_PAIRS.length * 0.05),
    );
    expect(entity.mergePrecision).toBeGreaterThanOrEqual(0.9);
    expect(entity.mergePrecision).toBeLessThanOrEqual(1);
    expect(entity.mergeRecall).toBeGreaterThan(0);
    expect(entity.mergeRecall).toBeLessThanOrEqual(1);
    expect(entity.ambiguousEscalationRate).toBeGreaterThanOrEqual(0);
    expect(entity.ambiguousEscalationRate).toBeLessThanOrEqual(1);
  });

  test("window-overflow stress quantifies the 5,000-entity newest-first blindspot", () => {
    const stress = report.tasks.entityResolution.windowStress;
    expect(stress.totalEntities).toBe(WINDOW_STRESS_TOTAL_ENTITIES);
    expect(stress.totalEntities).toBe(5_200);
    expect(stress.windowSize).toBe(5_000);
    expect(stress.windowExcludedEntities).toBe(200);
    expect(stress.pairsTotal).toBe(200);
    expect(stress.fullScopeMergedPairs).toBe(200);
    expect(stress.windowedMergedPairs).toBe(0);
    expect(stress.windowBlindspotMissedPairs).toBe(200);
    expect(stress.fullScopeRecall).toBe(1);
    expect(stress.windowedRecall).toBe(0);
    expect(stress.recallDrop).toBeCloseTo(1, 6);
  });

  test("live GraphEnrichmentWorker.entityResolutionPhase() cross-window probe executes cleanly and accounts for all 200 pairs", () => {
    const probe = report.tasks.entityResolution.liveWorkerWindowProbe;
    expect(probe.totalEntities).toBe(5_200);
    expect(probe.windowSize).toBe(5_000);
    expect(probe.windowExcludedEntities).toBe(200);
    expect(probe.pairsTotal).toBe(200);
    expect(probe.liveWorkerMergedPairs).toBeGreaterThanOrEqual(0);
    expect(probe.liveWorkerMissedPairs).toBeGreaterThanOrEqual(0);
    expect(probe.liveWorkerMergedPairs).toBeLessThanOrEqual(200);
    expect(probe.liveWorkerMissedPairs).toBeLessThanOrEqual(200);
    expect(probe.liveWorkerMergedPairs + probe.liveWorkerMissedPairs).toBe(200);
    expect(probe.falseMerges).toBe(0);
    expect(probe.liveWorkerElapsedMs).toBeGreaterThanOrEqual(0);
    expect(probe.liveWorkerElapsedMs).toBeLessThan(10_000);
  });
});

describe("knowledge graph quality benchmark — relation grounding", () => {
  test("untrusted_external docs never launder into a trusted bridge (I11)", () => {
    const grounding = report.tasks.relationGrounding;
    expect(grounding.untrustedBridgeLeakCount).toBe(0);
    expect(grounding.documents.untrusted).toBeGreaterThan(0);
    expect(grounding.relations.multiDocument).toBeGreaterThan(0);
    expect(grounding.relations.sameDocument).toBeGreaterThan(0);
    expect(grounding.linksTotal).toBeGreaterThan(0);
    expect(grounding.trustedLinkCount).toBeGreaterThan(0);
    expect(grounding.untrustedLinkCount).toBeGreaterThan(0);
    expect(grounding.groundedLinkYield).toBeGreaterThan(0);
    expect(grounding.trustedGroundedLinkYield).toBeGreaterThan(0);
    expect(grounding.subjectObjectSentenceVerificationRate).toBeGreaterThanOrEqual(0.9);
    expect(grounding.subjectObjectSentenceVerificationRate).toBeLessThanOrEqual(1);
    expect(grounding.trustedQueryLinkCount).toBe(grounding.trustedLinkCount);
  });
});

describe("knowledge graph quality benchmark — community purity", () => {
  test("communities stay domain-pure and forget scrubs every reference", () => {
    const purity = report.tasks.communityPurity;
    expect(purity.postForgetLeakCount).toBe(0);
    expect(
      purity.postForgetLeakBreakdown.communityEvidenceReferences +
        purity.postForgetLeakBreakdown.storedSummaryReferences +
        purity.postForgetLeakBreakdown.activeSummaryBeliefDerivationReferences +
        purity.postForgetLeakBreakdown.activeSummaryBeliefProseReferences,
    ).toBe(0);
    expect(purity.forgottenEvidenceWasCommunityMemberBeforeForget).toBe(true);
    expect(purity.forgottenEvidenceReferencedBeforeForget).toBe(true);
    expect(purity.communitiesBeforeForget).toBeGreaterThanOrEqual(4);
    expect(purity.communityBeliefsRetractedByForget).toBeGreaterThanOrEqual(1);
    expect(purity.storedSummariesScrubbedByForget).toBeGreaterThanOrEqual(1);
    expect(purity.weightedTopicPurity).toBeGreaterThanOrEqual(0.9);
    expect(purity.weightedTopicPurity).toBeLessThanOrEqual(1);
    expect(purity.crossDomainBleedRate).toBeCloseTo(1 - purity.weightedTopicPurity, 10);
    expect(purity.declaredDomainBleedRate).toBe(0);
  });
});

describe("knowledge graph quality benchmark — prompt survival", () => {
  test("packRecallItems beats 400-char head truncation on long-doc fact survival at every budget", () => {
    const survival = report.tasks.promptSurvival;
    expect(survival.factsTotal).toBeGreaterThanOrEqual(12);
    expect(survival.longDocumentChars).toBe(4_000);
    expect(survival.headTruncationChars).toBe(400);
    expect(survival.headTruncationFactSurvivalRate).toBe(0);
    expect(survival.budgets.map((row) => row.maxTokens)).toEqual([
      ...PROMPT_SURVIVAL_BUDGETS,
    ]);
    for (const row of survival.budgets) {
      expect(row.factsTotal).toBe(survival.factsTotal);
      expect(row.factSurvivalRate).toBeGreaterThan(row.headTruncationFactSurvivalRate);
      expect(row.factSurvivalRate).toBeGreaterThanOrEqual(0);
      expect(row.factSurvivalRate).toBeLessThanOrEqual(1);
    }
    const largest = survival.budgets[survival.budgets.length - 1];
    expect(largest).toBeDefined();
    expect(largest?.factSurvivalRate ?? 0).toBeGreaterThanOrEqual(0.9);
  });
});

describe("knowledge graph quality benchmark — hard invariants and CLI", () => {
  test("all hard invariants pass and the text report renders every metric", () => {
    expect(report.hardInvariants).toEqual({
      untrustedBridgeLeakCountZero: true,
      postForgetLeakCountZero: true,
      falseMergeRateWithinFivePercent: true,
      promptSurvivalBeatsHeadTruncation: true,
    });
    expect(report.allHardInvariantsPass).toBe(true);
    const rendered = renderReport(report);
    expect(rendered).toContain("untrustedBridgeLeakCount=0");
    expect(rendered).toContain("postForgetLeakCount=0");
    expect(rendered).toContain("live worker probe (GraphEnrichmentWorker.entityResolutionPhase)");
    expect(rendered).toContain("head-truncation baseline");
    expect(rendered).toContain("verdict: all hard invariants pass");
  });

  test(
    "the CLI emits valid JSON and exits 0 inside the time budget",
    () => {
      const startedAt = performance.now();
      const proc = spawnSync(
        "bun",
        ["run", "evals/graph-quality/src/runner.ts", "--json"],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          timeout: 20_000,
        },
      );
      const elapsedMs = performance.now() - startedAt;
      expect(proc.error).toBeUndefined();
      expect(proc.status).toBe(0);
      expect(elapsedMs).toBeLessThan(10_000);
      const parsed = JSON.parse(proc.stdout) as {
        benchmark?: string;
        allHardInvariantsPass?: boolean;
      };
      expect(parsed.benchmark).toBe("cortex/graph-quality@1");
      expect(parsed.allHardInvariantsPass).toBe(true);
    },
    30_000,
  );
});
