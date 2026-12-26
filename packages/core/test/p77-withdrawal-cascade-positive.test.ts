/**
 * Wave 77 — Withdrawal cascade independent positive control.
 *
 * Frozen-contract assertions:
 *  - revoking source A invalidates every section supported only by A;
 *  - a section with an independent active support group B survives in
 *    retainedSectionIds even though another support group names A;
 *  - cache keys bound to A are cleared while cache keys bound to active B
 *    survive;
 *  - retrying through active B is not blocked, and no-op withdrawals retain
 *    every section without clearing cache keys.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_WITHDRAWAL_CASCADE_SCHEMA,
  propagateSourceWithdrawalAtCommit,
  type DerivedSectionDependency,
  type WithdrawalCascadeResult,
} from "../src/p77-withdrawal-cascade.ts";

const SCOPE_ID = "scope:p77-withdrawal-positive";
const SOURCE_A = "source:handbook-a";
const SOURCE_B = "source:policy-register-b";

const REVISION_A = "revision:handbook-a:1";
const REVISION_B = "revision:policy-register-b:1";

const CACHE_KEYS_BY_SOURCE: Readonly<Record<string, readonly string[]>> = {
  [SOURCE_A]: ["cache:a:section-1", "cache:a:section-2"],
  [SOURCE_B]: ["cache:b:section-1"],
};

interface SupportMember {
  sourceId: string;
  revisionHash: string;
}

function supportMember(sourceId: string, revisionHash: string): SupportMember {
  return { sourceId, revisionHash };
}

function derivedSection(
  sectionId: string,
  supportGroups: readonly (readonly SupportMember[])[],
): DerivedSectionDependency {
  return { sectionId, scopeId: SCOPE_ID, supportGroups };
}

function buildSections(): DerivedSectionDependency[] {
  return [
    derivedSection("section:a-only-1", [
      [supportMember(SOURCE_A, REVISION_A)],
    ]),
    derivedSection("section:a-only-2", [
      [supportMember(SOURCE_A, REVISION_A)],
    ]),
    // Two independent support groups: A alone and B alone.
    derivedSection("section:a-plus-b-independent", [
      [supportMember(SOURCE_A, REVISION_A)],
      [supportMember(SOURCE_B, REVISION_B)],
    ]),
    derivedSection("section:b-only", [
      [supportMember(SOURCE_B, REVISION_B)],
    ]),
  ];
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

function withdrawSourceA(
  overrides: Partial<Parameters<typeof propagateSourceWithdrawalAtCommit>[0]> = {},
): WithdrawalCascadeResult {
  return propagateSourceWithdrawalAtCommit({
    revokedSourceIds: [SOURCE_A],
    sections: buildSections(),
    cacheKeysBySource: CACHE_KEYS_BY_SOURCE,
    ...overrides,
  });
}

describe("p77-withdrawal-cascade positive control", () => {
  test("revoking source A invalidates every section supported only by A", () => {
    const result = withdrawSourceA();

    expect(result.schema).toBe(P77_WITHDRAWAL_CASCADE_SCHEMA);
    expect(sorted(result.invalidatedSectionIds)).toEqual([
      "section:a-only-1",
      "section:a-only-2",
    ]);
    expect(result.invalidatedSectionIds).not.toContain(
      "section:a-plus-b-independent",
    );
    expect(result.invalidatedSectionIds).not.toContain("section:b-only");
    expect(result.revokedRetryBlocked).toBe(false);
  });

  test("an independent active support group B preserves its section", () => {
    const result = withdrawSourceA();

    expect(sorted(result.retainedSectionIds)).toEqual([
      "section:a-plus-b-independent",
      "section:b-only",
    ]);
    expect(result.retainedSectionIds).toContain("section:a-plus-b-independent");
    expect(result.retainedSectionIds).not.toContain("section:a-only-1");
    expect(result.retainedSectionIds).not.toContain("section:a-only-2");

    for (const sectionId of result.invalidatedSectionIds) {
      expect(result.retainedSectionIds).not.toContain(sectionId);
    }
  });

  test("cache keys of revoked source A are cleared while active B keys survive", () => {
    const result = withdrawSourceA();

    expect(sorted(result.invalidatedCacheKeys)).toEqual([
      "cache:a:section-1",
      "cache:a:section-2",
    ]);
    expect(result.invalidatedCacheKeys).not.toContain("cache:b:section-1");
  });

  test("attempting a retry through active source B is not blocked", () => {
    const withoutRetry = withdrawSourceA();
    const withActiveRetry = withdrawSourceA({
      attemptedRetrySourceIds: [SOURCE_B],
    });

    expect(withoutRetry.revokedRetryBlocked).toBe(false);
    expect(withActiveRetry.revokedRetryBlocked).toBe(false);
    expect(sorted(withActiveRetry.retainedSectionIds)).toEqual(
      sorted(withoutRetry.retainedSectionIds),
    );
    expect(sorted(withActiveRetry.invalidatedSectionIds)).toEqual(
      sorted(withoutRetry.invalidatedSectionIds),
    );
  });

  test("an empty revocation set retains every section and clears no cache keys", () => {
    const result = withdrawSourceA({ revokedSourceIds: [] });

    expect(sorted(result.retainedSectionIds)).toEqual([
      "section:a-only-1",
      "section:a-only-2",
      "section:a-plus-b-independent",
      "section:b-only",
    ]);
    expect(result.invalidatedSectionIds).toEqual([]);
    expect(result.invalidatedCacheKeys).toEqual([]);
    expect(result.revokedRetryBlocked).toBe(false);
  });
});
