/**
 * P82 qualification bundle positive and negative controls.
 * Pure in-memory records; zero network/environment/writes.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_QUALIFICATION_BUNDLE_SCHEMA,
  evaluateQualificationBundle,
  type QualificationBundleInput,
} from "../src/p82-qualification-bundle.ts";
import {
  P82_AGENT_UTILITY_SCHEMA,
  P82_BUILD_IDENTITY_SCHEMA,
  P82_DISTRIBUTION_AUDIT_SCHEMA,
  P82_INTEGRATION_SAFETY_SCHEMA,
  P82_NUMERIC_CLAIMS_SCHEMA,
  P82_RESILIENCE_AUDIT_SCHEMA,
  P82_SURFACE_PARITY_SCHEMA,
  P82_TRANSFER_SCORECARD_SCHEMA,
  evaluateQualificationBundle as evaluateFromIndex,
} from "../src/index.ts";

const REFS = ["B0", "B1", "S72", "S0", "CANDIDATE"] as const;

const EXPECTED_TREES: Readonly<Record<string, string>> = {
  B0: "1111111111111111111111111111111111111111",
  B1: "2222222222222222222222222222222222222222",
  S72: "3333333333333333333333333333333333333333",
  S0: "4444444444444444444444444444444444444444",
  CANDIDATE: "5555555555555555555555555555555555555555",
};

const BASE_ROOT = "/tmp/opencode/p82-qualification-bundle/refs";

function cleanInput(): QualificationBundleInput {
  return {
    references: {
      entries: REFS.map((ref) => ({
        ref,
        commit: ref.toLowerCase().padEnd(40, "a").slice(0, 40),
        tree: EXPECTED_TREES[ref] ?? "",
        originIsolated: true,
        resolvedEntryPath: `${BASE_ROOT}/${ref.toLowerCase()}/packages/core/src/index.ts`,
        expectedRoot: `${BASE_ROOT}/${ref.toLowerCase()}`,
      })),
      expectedTrees: EXPECTED_TREES,
    },
    patchReplay: {
      baseTree: "base-tree-digest",
      replayTreeRun1: "target-tree-digest",
      replayTreeRun2: "target-tree-digest",
      expectedTargetTree: "target-tree-digest",
    },
    numericClaim: {
      rows: [
        { id: "q1", splitHash: "split-a", baselineValue: 0.5, candidateValue: 0.6 },
        { id: "q2", splitHash: "split-a", baselineValue: 0.6, candidateValue: 0.7 },
        { id: "q3", splitHash: "split-a", baselineValue: 0.7, candidateValue: 0.8 },
      ],
      claimedBaselineMean: 0.6,
      claimedCandidateMean: 0.7,
      claimedDelta: 0.1,
      forbiddenSplitHashes: ["split-forbidden"],
    },
    receipts: [
      {
        taskId: "task-1",
        attemptNumber: 1,
        firstActionPassed: true,
        unrelatedFilesMutated: 0,
        staleHandoffUsed: false,
        oracleLeakageDetected: false,
        citedVerbatimCurrentQuotes: true,
      },
      {
        taskId: "task-2",
        attemptNumber: 1,
        firstActionPassed: true,
        unrelatedFilesMutated: 0,
        staleHandoffUsed: false,
        oracleLeakageDetected: false,
        citedVerbatimCurrentQuotes: true,
      },
    ],
    surfaceProbes: [
      {
        surface: "cli",
        realHostExecuted: true,
        simulatedMock: false,
        quotePreserved: true,
        verifiedAtPresent: true,
        silentFallbackDetected: false,
        compactWithinBudget: true,
      },
    ],
    tracks: [
      {
        trackId: "ranking-engine",
        status: "qualified",
        licenseVerified: true,
        engineBacked: true,
        privateTuningSignalDetected: false,
        postFixCalledUnseen: false,
      },
      {
        trackId: "sufficiency-strict-external",
        status: "open_unmet",
        licenseVerified: true,
        engineBacked: true,
        privateTuningSignalDetected: false,
        postFixCalledUnseen: false,
      },
      {
        trackId: "ranking-scifact-floor",
        status: "open_unmet",
        licenseVerified: true,
        engineBacked: true,
        privateTuningSignalDetected: false,
        postFixCalledUnseen: false,
      },
      {
        trackId: "agent-external-llm-confirmation",
        status: "open_unmet",
        licenseVerified: true,
        engineBacked: true,
        privateTuningSignalDetected: false,
        postFixCalledUnseen: false,
      },
      {
        trackId: "graph-negative-experiment",
        status: "rejected_negative",
        licenseVerified: true,
        engineBacked: false,
        privateTuningSignalDetected: false,
        postFixCalledUnseen: false,
      },
    ],
    resilience: {
      runP95Ms: [100, 105, 102, 104, 101],
      coldStartHonest: true,
      readTotalChangesDelta: 0,
      staleHitsUnderChurn: 0,
      restoreParityRate: 1,
      omittedFailuresCount: 0,
      unreportedMaintenanceDetected: false,
    },
    distribution: {
      coreLicense: "Apache-2.0",
      noticesPresent: true,
      implicitDownloadDetected: false,
      mountedReviewEnVerified: true,
      mountedReviewDeVerified: true,
      refusalZeroMutationVerified: true,
      rendererSnapshotOnlyClaim: false,
    },
    checkoutDrift: {
      expectedBaseTree: "base-tree-digest",
      observedLiveTree: "base-tree-digest",
      touchedPaths: ["evals/reproduce/src/p82-qualification-bundle.ts"],
      unrelatedUserPaths: ["apps/inspector/src/user-work.ts"],
      forbiddenPaths: ["packages/core/src/index.ts"],
    },
  };
}

describe("P82 qualification bundle", () => {
  test("schema constant is frozen and exported through the entrypoint", () => {
    expect(P82_QUALIFICATION_BUNDLE_SCHEMA).toBe(
      "cortex/p82-qualification-bundle@1",
    );
    expect(evaluateFromIndex).toBe(evaluateQualificationBundle);
  });

  test("clean bundle with open confirmation tracks keeps canonical promotion ineligible", () => {
    const report = evaluateQualificationBundle(cleanInput());

    expect(report.schema).toBe(P82_QUALIFICATION_BUNDLE_SCHEMA);
    expect(report.integrityPassed).toBe(true);
    expect(report.qualifiedTracks).toEqual(["ranking-engine"]);
    expect(report.openTracks).toEqual([
      "sufficiency-strict-external",
      "ranking-scifact-floor",
      "agent-external-llm-confirmation",
    ]);
    expect(report.rejectedTracks).toEqual(["graph-negative-experiment"]);
    expect(report.canonicalPromotionEligible).toBe(false);
    expect(report.issues).toEqual([]);

    expect(report.audits.buildIdentity.schema).toBe(P82_BUILD_IDENTITY_SCHEMA);
    expect(report.audits.buildIdentity.valid).toBe(true);
    expect(report.audits.patchReplay).toEqual({
      deterministic: true,
      matchesTarget: true,
      reasons: [],
    });
    expect(report.audits.numericClaims.schema).toBe(P82_NUMERIC_CLAIMS_SCHEMA);
    expect(report.audits.numericClaims.valid).toBe(true);
    expect(report.audits.agentUtility.schema).toBe(P82_AGENT_UTILITY_SCHEMA);
    expect(report.audits.agentUtility.valid).toBe(true);
    expect(report.audits.surfaceParity.schema).toBe(P82_SURFACE_PARITY_SCHEMA);
    expect(report.audits.surfaceParity.valid).toBe(true);
    expect(report.audits.transferScorecard.schema).toBe(
      P82_TRANSFER_SCORECARD_SCHEMA,
    );
    expect(report.audits.transferScorecard.auditClean).toBe(true);
    expect(report.audits.resilience.schema).toBe(P82_RESILIENCE_AUDIT_SCHEMA);
    expect(report.audits.resilience.valid).toBe(true);
    expect(report.audits.distribution.schema).toBe(
      P82_DISTRIBUTION_AUDIT_SCHEMA,
    );
    expect(report.audits.distribution.valid).toBe(true);
    expect(report.audits.checkoutDrift.schema).toBe(
      P82_INTEGRATION_SAFETY_SCHEMA,
    );
    expect(report.audits.checkoutDrift.safeToWrite).toBe(true);
  });

  test("clean bundle with zero open tracks becomes canonical-promotion eligible", () => {
    const input = cleanInput();
    input.tracks = input.tracks.filter((track) => track.status !== "open_unmet");

    const report = evaluateQualificationBundle(input);
    expect(report.integrityPassed).toBe(true);
    expect(report.openTracks).toEqual([]);
    expect(report.qualifiedTracks).toEqual(["ranking-engine"]);
    expect(report.rejectedTracks).toEqual(["graph-negative-experiment"]);
    expect(report.canonicalPromotionEligible).toBe(true);
    expect(report.issues).toEqual([]);
  });

  test("each audit failure flips integrity and blocks canonical eligibility", () => {
    const cases: Array<{
      name: string;
      issuePrefix: string;
      mutate: (input: QualificationBundleInput) => void;
    }> = [
      {
        name: "build identity digest mismatch",
        issuePrefix: "build_identity:",
        mutate: (input) => {
          input.references.entries[0]!.tree = "f".repeat(40);
        },
      },
      {
        name: "non-deterministic patch replay",
        issuePrefix: "patch_replay:",
        mutate: (input) => {
          input.patchReplay.replayTreeRun2 = "other-tree-digest";
        },
      },
      {
        name: "numeric claim summary drift",
        issuePrefix: "numeric_claims:",
        mutate: (input) => {
          input.numericClaim.claimedDelta = 0.5;
        },
      },
      {
        name: "repair counted as first-action success",
        issuePrefix: "agent_utility:",
        mutate: (input) => {
          input.receipts[0]!.attemptNumber = 2;
        },
      },
      {
        name: "surface simulated mock",
        issuePrefix: "surface_parity:",
        mutate: (input) => {
          input.surfaceProbes[0]!.simulatedMock = true;
        },
      },
      {
        name: "transfer scorecard private tuning",
        issuePrefix: "transfer_scorecard:",
        mutate: (input) => {
          input.tracks[0]!.privateTuningSignalDetected = true;
        },
      },
      {
        name: "resilience stale hits under churn",
        issuePrefix: "resilience:",
        mutate: (input) => {
          input.resilience.staleHitsUnderChurn = 1;
        },
      },
      {
        name: "distribution notices missing",
        issuePrefix: "distribution:",
        mutate: (input) => {
          input.distribution.noticesPresent = false;
        },
      },
      {
        name: "checkout drift detected",
        issuePrefix: "checkout_drift:",
        mutate: (input) => {
          input.checkoutDrift.observedLiveTree = "drifted-tree-digest";
        },
      },
    ];

    for (const { name, issuePrefix, mutate } of cases) {
      const input = cleanInput();
      input.tracks = input.tracks.filter(
        (track) => track.status !== "open_unmet",
      );
      mutate(input);

      const report = evaluateQualificationBundle(input);
      expect(report.integrityPassed, name).toBe(false);
      expect(report.canonicalPromotionEligible, name).toBe(false);
      expect(
        report.issues.some((issue) => issue.startsWith(issuePrefix)),
        name,
      ).toBe(true);
    }
  });

  test("rejected negative tracks stay excluded from qualified and open lists", () => {
    const input = cleanInput();
    input.tracks = input.tracks.filter((track) => track.status !== "open_unmet");

    const report = evaluateQualificationBundle(input);
    expect(report.rejectedTracks).toEqual(["graph-negative-experiment"]);
    expect(report.qualifiedTracks).not.toContain("graph-negative-experiment");
    expect(report.openTracks).not.toContain("graph-negative-experiment");
    expect(report.canonicalPromotionEligible).toBe(true);
  });
});
