/**
 * Independent negative/failure controls for the p82 build-identity contract.
 *
 * Consumer-only: imports the frozen symbols from ../src/p82-build-identity.ts.
 * The clean fixture carries the five references with distinct 40-hex git tree
 * digests and entry paths nested under each reference's own expected root.
 * Perturbations then show:
 *   1. changing one byte in any reference tree digest triggers
 *      digestMismatchDetected: true and valid: false;
 *   2. resolving one reference module inside another reference root, or
 *      marking its origin non-isolated, triggers crossRootLeakDetected: true
 *      and valid: false.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_BUILD_IDENTITY_SCHEMA,
  reconcileFiveReferenceDigests,
  type BuildIdentityAudit,
  type ReferenceDigestEntry,
} from "../src/p82-build-identity.ts";

const REFS: readonly ReferenceDigestEntry["ref"][] = [
  "B0",
  "B1",
  "S72",
  "S0",
  "CANDIDATE",
];

const EXPECTED_TREES: Readonly<Record<string, string>> = {
  B0: "1111111111111111111111111111111111111111",
  B1: "2222222222222222222222222222222222222222",
  S72: "3333333333333333333333333333333333333333",
  S0: "4444444444444444444444444444444444444444",
  CANDIDATE: "5555555555555555555555555555555555555555",
};

const COMMITS: Readonly<Record<string, string>> = {
  B0: "a".repeat(40),
  B1: "b".repeat(40),
  S72: "c".repeat(40),
  S0: "d".repeat(40),
  CANDIDATE: "e".repeat(40),
};

const FIXTURE_BASE = "/tmp/opencode/p82-build-identity-negative/refs";

function expectedRootFor(ref: ReferenceDigestEntry["ref"]): string {
  return `${FIXTURE_BASE}/${ref.toLowerCase()}`;
}

function cleanEntries(): ReferenceDigestEntry[] {
  return REFS.map((ref) => ({
    ref,
    commit: COMMITS[ref] ?? "",
    tree: EXPECTED_TREES[ref] ?? "",
    originIsolated: true,
    resolvedEntryPath: `${expectedRootFor(ref)}/packages/core/src/index.ts`,
    expectedRoot: expectedRootFor(ref),
  }));
}

function entryFor(
  entries: readonly ReferenceDigestEntry[],
  ref: ReferenceDigestEntry["ref"],
): ReferenceDigestEntry {
  const found = entries.find((entry) => entry.ref === ref);
  if (found === undefined) {
    throw new Error(`fixture missing reference ${ref}`);
  }
  return found;
}

function expectAuditShape(audit: BuildIdentityAudit): void {
  expect(audit.schema).toBe(P82_BUILD_IDENTITY_SCHEMA);
  expect(Array.isArray(audit.reasons)).toBe(true);
  for (const reason of audit.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.length).toBeGreaterThan(0);
  }
}

describe("p82 build-identity negative controls", () => {
  test("schema constant is the frozen contract value", () => {
    expect(P82_BUILD_IDENTITY_SCHEMA).toBe("cortex/p82-build-identity@1");
  });

  test("clean five-reference fixture reconciles without defects", () => {
    const audit = reconcileFiveReferenceDigests(
      cleanEntries(),
      EXPECTED_TREES,
    );
    expectAuditShape(audit);
    expect(audit.valid).toBe(true);
    expect(audit.reconciledCount).toBe(5);
    expect(audit.digestMismatchDetected).toBe(false);
    expect(audit.crossRootLeakDetected).toBe(false);
  });

  test("one changed byte in any reference tree digest is detected", () => {
    for (const ref of REFS) {
      const entries = cleanEntries();
      const entry = entryFor(entries, ref);
      const expected = EXPECTED_TREES[ref] ?? "";
      const first = expected[0] ?? "0";
      const replacement = first === "f"
        ? "e"
        : String.fromCharCode(first.charCodeAt(0) + 1);
      const mutated = `${replacement}${expected.slice(1)}`;
      expect(mutated).not.toBe(expected);
      expect(mutated.slice(1)).toBe(expected.slice(1));
      entry.tree = mutated;

      const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);
      expectAuditShape(audit);
      expect(audit.digestMismatchDetected).toBe(true);
      expect(audit.valid).toBe(false);
      expect(audit.crossRootLeakDetected).toBe(false);
      expect(audit.reasons.length).toBeGreaterThan(0);
    }
  });

  test("one cross-root module import path is detected", () => {
    const entries = cleanEntries();
    const b0 = entryFor(entries, "B0");
    const candidate = entryFor(entries, "CANDIDATE");
    // Candidate resolves its packed module inside B0's root.
    candidate.resolvedEntryPath = b0.resolvedEntryPath;

    const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);
    expectAuditShape(audit);
    expect(audit.crossRootLeakDetected).toBe(true);
    expect(audit.valid).toBe(false);
    expect(audit.digestMismatchDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("one non-isolated reference origin is detected as a cross-root leak", () => {
    const entries = cleanEntries();
    entryFor(entries, "B1").originIsolated = false;

    const audit = reconcileFiveReferenceDigests(entries, EXPECTED_TREES);
    expectAuditShape(audit);
    expect(audit.crossRootLeakDetected).toBe(true);
    expect(audit.valid).toBe(false);
    expect(audit.digestMismatchDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });
});
