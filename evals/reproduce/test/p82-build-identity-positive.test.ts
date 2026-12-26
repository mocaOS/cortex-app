/**
 * Wave 82 — build identity independent positive control.
 *
 * Imports only the frozen consumer symbols from ../src/p82-build-identity.ts:
 * - reconciles five isolated reference digests (B0, B1, S72, S0, CANDIDATE)
 *   against their expected trees with no cross-root leak and no digest
 *   mismatch;
 * - verifies a clean deterministic patch replay from the reconciled S0 base
 *   tree to the reconciled CANDIDATE target tree.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_BUILD_IDENTITY_SCHEMA,
  reconcileFiveReferenceDigests,
  verifyDeterministicPatchReplay,
  type BuildIdentityAudit,
  type ReferenceDigestEntry,
} from "../src/p82-build-identity.ts";

const FIXTURE_ROOT = "/tmp/opencode/p82-build-identity-positive";

const REFERENCE_REFS = [
  "B0",
  "B1",
  "S72",
  "S0",
  "CANDIDATE",
] as const;
type ReferenceRef = (typeof REFERENCE_REFS)[number];

const TREES: Readonly<Record<ReferenceRef, string>> = {
  B0: "b0".repeat(20),
  B1: "b1".repeat(20),
  S72: "72".repeat(20),
  S0: "50".repeat(20),
  CANDIDATE: "c0".repeat(20),
};

const COMMITS: Readonly<Record<ReferenceRef, string>> = {
  B0: "0b".repeat(20),
  B1: "1b".repeat(20),
  S72: "27".repeat(20),
  S0: "05".repeat(20),
  CANDIDATE: "c1".repeat(20),
};

function buildReferenceEntries(): ReferenceDigestEntry[] {
  return REFERENCE_REFS.map((ref) => {
    const expectedRoot = `${FIXTURE_ROOT}/${ref}`;
    return {
      ref,
      commit: COMMITS[ref],
      tree: TREES[ref],
      originIsolated: true,
      resolvedEntryPath: `${expectedRoot}/packages/core/src/index.ts`,
      expectedRoot,
    };
  });
}

function buildExpectedTrees(): Record<string, string> {
  const expectedTrees: Record<string, string> = {};
  for (const ref of REFERENCE_REFS) {
    expectedTrees[ref] = TREES[ref];
  }
  return expectedTrees;
}

function expectStringReasons(reasons: readonly string[]): void {
  expect(Array.isArray(reasons)).toBe(true);
  expect(reasons.every((reason) => typeof reason === "string")).toBe(true);
}

describe("p82 build identity positive control", () => {
  test("reconciles all five isolated reference digests with no leak or mismatch", () => {
    const entries = buildReferenceEntries();
    const expectedTrees = buildExpectedTrees();

    expect(P82_BUILD_IDENTITY_SCHEMA).toBe("cortex/p82-build-identity@1");
    expect(entries).toHaveLength(5);
    expect(entries.map((entry) => entry.ref)).toEqual([...REFERENCE_REFS]);
    expect(new Set(entries.map((entry) => entry.expectedRoot)).size).toBe(5);
    expect(new Set(entries.map((entry) => entry.resolvedEntryPath)).size).toBe(5);
    expect(new Set(entries.map((entry) => entry.tree)).size).toBe(5);

    for (const entry of entries) {
      expect(entry.originIsolated).toBe(true);
      expect(entry.tree).toBe(expectedTrees[entry.ref] ?? "");
      expect(entry.resolvedEntryPath.startsWith(`${entry.expectedRoot}/`)).toBe(
        true,
      );
    }

    const audit: BuildIdentityAudit = reconcileFiveReferenceDigests(
      entries,
      expectedTrees,
    );

    expect(audit.schema).toBe(P82_BUILD_IDENTITY_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.reconciledCount).toBe(5);
    expect(audit.crossRootLeakDetected).toBe(false);
    expect(audit.digestMismatchDetected).toBe(false);
    expectStringReasons(audit.reasons);
  });

  test("replays the S0 to CANDIDATE patch deterministically onto the expected target tree", () => {
    expect(TREES.S0).not.toBe(TREES.CANDIDATE);

    const replay = verifyDeterministicPatchReplay({
      baseTree: TREES.S0,
      replayTreeRun1: TREES.CANDIDATE,
      replayTreeRun2: TREES.CANDIDATE,
      expectedTargetTree: TREES.CANDIDATE,
    });

    expect(replay.deterministic).toBe(true);
    expect(replay.matchesTarget).toBe(true);
    expectStringReasons(replay.reasons);

    const repeated = verifyDeterministicPatchReplay({
      baseTree: TREES.S0,
      replayTreeRun1: TREES.CANDIDATE,
      replayTreeRun2: TREES.CANDIDATE,
      expectedTargetTree: TREES.CANDIDATE,
    });

    expect(repeated).toEqual(replay);
  });

  test("connects reconciled S0 and CANDIDATE digests to a clean deterministic replay", () => {
    const entries = buildReferenceEntries();
    const audit = reconcileFiveReferenceDigests(entries, buildExpectedTrees());

    const s0 = entries.find((entry) => entry.ref === "S0");
    const candidate = entries.find((entry) => entry.ref === "CANDIDATE");
    expect(s0).toBeDefined();
    expect(candidate).toBeDefined();
    expect(s0?.tree).not.toBe(candidate?.tree);

    const replay = verifyDeterministicPatchReplay({
      baseTree: s0?.tree ?? "",
      replayTreeRun1: candidate?.tree ?? "",
      replayTreeRun2: candidate?.tree ?? "",
      expectedTargetTree: candidate?.tree ?? "",
    });

    expect(audit.valid).toBe(true);
    expect(audit.reconciledCount).toBe(5);
    expect(audit.crossRootLeakDetected).toBe(false);
    expect(audit.digestMismatchDetected).toBe(false);
    expect(replay.deterministic).toBe(true);
    expect(replay.matchesTarget).toBe(true);
    expectStringReasons(replay.reasons);
  });
});
