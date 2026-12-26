import { describe, expect, test } from "bun:test";

import {
  P82_BUILD_IDENTITY_SCHEMA,
  reconcileFiveReferenceDigests,
  verifyDeterministicPatchReplay,
  type BuildIdentityAudit,
  type ReferenceDigestEntry,
} from "../src/p82-build-identity.ts";

const REFS = ["B0", "B1", "S72", "S0", "CANDIDATE"] as const;

const EXPECTED_TREES: Record<string, string> = {
  B0: "1111111111111111111111111111111111111111",
  B1: "2222222222222222222222222222222222222222",
  S72: "3333333333333333333333333333333333333333",
  S0: "4444444444444444444444444444444444444444",
  CANDIDATE: "5555555555555555555555555555555555555555",
};

function entry(
  ref: (typeof REFS)[number],
  overrides: Partial<ReferenceDigestEntry> = {},
): ReferenceDigestEntry {
  const expectedRoot = `/refs/${ref}`;
  return {
    ref,
    commit: `commit-${ref}`,
    tree: EXPECTED_TREES[ref] ?? "",
    originIsolated: true,
    resolvedEntryPath: `${expectedRoot}/src/index.ts`,
    expectedRoot,
    ...overrides,
  };
}

function fiveCleanEntries(): ReferenceDigestEntry[] {
  return REFS.map((ref) => entry(ref));
}

describe("reconcileFiveReferenceDigests", () => {
  test("reconciles all five clean references", () => {
    const audit: BuildIdentityAudit = reconcileFiveReferenceDigests(
      fiveCleanEntries(),
      EXPECTED_TREES,
    );

    expect(audit.schema).toBe(P82_BUILD_IDENTITY_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.reconciledCount).toBe(5);
    expect(audit.crossRootLeakDetected).toBe(false);
    expect(audit.digestMismatchDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("is independent of entry order", () => {
    const audit = reconcileFiveReferenceDigests(
      fiveCleanEntries().reverse(),
      EXPECTED_TREES,
    );

    expect(audit.valid).toBe(true);
    expect(audit.reconciledCount).toBe(5);
    expect(audit.reasons).toEqual([]);
  });

  test("requires every one of the five reference ids", () => {
    for (const missing of REFS) {
      const entries = fiveCleanEntries().filter((item) => item.ref !== missing);
      const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);

      expect(audit.valid).toBe(false);
      expect(audit.reconciledCount).toBe(4);
      expect(audit.crossRootLeakDetected).toBe(false);
      expect(audit.digestMismatchDetected).toBe(false);
      expect(audit.reasons.some((reason) => reason.includes(missing))).toBe(
        true,
      );
    }
  });

  test("rejects empty entries", () => {
    const audit = reconcileFiveReferenceDigests([], EXPECTED_TREES);

    expect(audit.valid).toBe(false);
    expect(audit.reconciledCount).toBe(0);
    expect(audit.reasons).toHaveLength(5);
  });

  test("rejects duplicate reference entries", () => {
    const entries = [...fiveCleanEntries(), entry("B0")];
    const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);

    expect(audit.valid).toBe(false);
    expect(audit.reconciledCount).toBe(4);
    expect(audit.reasons.some((reason) => reason.includes("duplicate"))).toBe(
      true,
    );
  });

  test("detects a one-byte tree digest mismatch", () => {
    const expected = EXPECTED_TREES.CANDIDATE ?? "";
    const changed =
      (expected[0] === "5" ? "6" : "5") + expected.slice(1);
    const entries = fiveCleanEntries().map((item) =>
      item.ref === "CANDIDATE" ? { ...item, tree: changed } : item,
    );

    const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);

    expect(audit.valid).toBe(false);
    expect(audit.reconciledCount).toBe(4);
    expect(audit.digestMismatchDetected).toBe(true);
    expect(audit.crossRootLeakDetected).toBe(false);
    expect(audit.reasons.some((reason) => reason.includes("CANDIDATE"))).toBe(
      true,
    );
  });

  test("detects a missing expected tree for a reference", () => {
    const expectedTrees = { ...EXPECTED_TREES };
    delete expectedTrees.S72;
    const audit = reconcileFiveReferenceDigests(
      fiveCleanEntries(),
      expectedTrees,
    );

    expect(audit.valid).toBe(false);
    expect(audit.reconciledCount).toBe(4);
    expect(audit.digestMismatchDetected).toBe(true);
    expect(audit.reasons.some((reason) => reason.includes("S72"))).toBe(true);
  });

  test("detects a non-isolated origin as a cross-root leak", () => {
    const entries = fiveCleanEntries().map((item) =>
      item.ref === "S0" ? { ...item, originIsolated: false } : item,
    );

    const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);

    expect(audit.valid).toBe(false);
    expect(audit.reconciledCount).toBe(4);
    expect(audit.crossRootLeakDetected).toBe(true);
    expect(audit.digestMismatchDetected).toBe(false);
    expect(audit.reasons.some((reason) => reason.includes("origin-isolated"))).toBe(
      true,
    );
  });

  test("detects an entry path resolved outside its expected root", () => {
    const entries = fiveCleanEntries().map((item) =>
      item.ref === "CANDIDATE"
        ? {
            ...item,
            expectedRoot: "/refs/CANDIDATE",
            resolvedEntryPath: "/refs/S0/packages/core/src/index.ts",
          }
        : item,
    );

    const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);

    expect(audit.valid).toBe(false);
    expect(audit.reconciledCount).toBe(4);
    expect(audit.crossRootLeakDetected).toBe(true);
    expect(audit.digestMismatchDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("flags both a cross-root leak and a digest mismatch together", () => {
    const entries = fiveCleanEntries().map((item) =>
      item.ref === "B1"
        ? {
            ...item,
            originIsolated: false,
            resolvedEntryPath: "/refs/B0/src/index.ts",
            tree: "ffffffffffffffffffffffffffffffffffffffff",
          }
        : item,
    );

    const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);

    expect(audit.valid).toBe(false);
    expect(audit.reconciledCount).toBe(4);
    expect(audit.crossRootLeakDetected).toBe(true);
    expect(audit.digestMismatchDetected).toBe(true);
  });

  test("rejects unexpected reference ids", () => {
    const extra = {
      ...entry("CANDIDATE"),
      ref: "EXTRA" as unknown as ReferenceDigestEntry["ref"],
    };
    const audit = reconcileFiveReferenceDigests(
      [...fiveCleanEntries(), extra],
      EXPECTED_TREES,
    );

    expect(audit.valid).toBe(false);
    expect(audit.reasons.some((reason) => reason.includes("unexpected"))).toBe(
      true,
    );
  });
});

describe("verifyDeterministicPatchReplay", () => {
  const baseTree = EXPECTED_TREES.S0 ?? "";
  const targetTree = EXPECTED_TREES.CANDIDATE ?? "";

  test("accepts a clean deterministic replay onto the target tree", () => {
    const replay = verifyDeterministicPatchReplay({
      baseTree,
      replayTreeRun1: targetTree,
      replayTreeRun2: targetTree,
      expectedTargetTree: targetTree,
    });

    expect(replay.deterministic).toBe(true);
    expect(replay.matchesTarget).toBe(true);
    expect(replay.reasons).toEqual([]);
  });

  test("detects non-deterministic replay trees", () => {
    const replay = verifyDeterministicPatchReplay({
      baseTree,
      replayTreeRun1: targetTree,
      replayTreeRun2: EXPECTED_TREES.S72 ?? "",
      expectedTargetTree: targetTree,
    });

    expect(replay.deterministic).toBe(false);
    expect(replay.matchesTarget).toBe(false);
    expect(replay.reasons.length).toBeGreaterThan(0);
  });

  test("reports a deterministic replay that misses the expected target tree", () => {
    const otherTree = EXPECTED_TREES.S72 ?? "";
    const replay = verifyDeterministicPatchReplay({
      baseTree,
      replayTreeRun1: otherTree,
      replayTreeRun2: otherTree,
      expectedTargetTree: targetTree,
    });

    expect(replay.deterministic).toBe(true);
    expect(replay.matchesTarget).toBe(false);
    expect(replay.reasons.length).toBeGreaterThan(0);
  });

  test("treats an empty first replay tree as non-deterministic", () => {
    const replay = verifyDeterministicPatchReplay({
      baseTree,
      replayTreeRun1: "",
      replayTreeRun2: "",
      expectedTargetTree: targetTree,
    });

    expect(replay.deterministic).toBe(false);
    expect(replay.matchesTarget).toBe(false);
    expect(replay.reasons.length).toBeGreaterThan(0);
  });

  test("detects a one-byte difference between replay runs", () => {
    const changed =
      (targetTree[0] === "5" ? "6" : "5") + targetTree.slice(1);
    const replay = verifyDeterministicPatchReplay({
      baseTree,
      replayTreeRun1: targetTree,
      replayTreeRun2: changed,
      expectedTargetTree: targetTree,
    });

    expect(replay.deterministic).toBe(false);
    expect(replay.matchesTarget).toBe(false);
    expect(replay.reasons.length).toBeGreaterThan(0);
  });
});
