/**
 * Independent negative/failure controls for p77-withdrawal-cascade.
 *
 * Consumes only the frozen contract from
 * "../src/p77-withdrawal-cascade.ts". These cases prove that a retried revoked
 * import is blocked, a revoked revision hash invalidates every section that
 * relies exclusively on that revision even when its sourceId remains active,
 * and all cache keys belonging to revoked sources are invalidated.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_WITHDRAWAL_CASCADE_SCHEMA,
  propagateSourceWithdrawalAtCommit,
  type DerivedSectionDependency,
  type WithdrawalCascadeResult,
} from "../src/p77-withdrawal-cascade.ts";

const SCOPE_ID = "scope:withdrawal-negative";

function makeSection(
  sectionId: string,
  supportGroups: readonly (readonly { sourceId: string; revisionHash: string }[])[],
): DerivedSectionDependency {
  return { sectionId, scopeId: SCOPE_ID, supportGroups };
}

function exclusiveSection(
  sectionId: string,
  sourceId: string,
  revisionHash: string,
): DerivedSectionDependency {
  return makeSection(sectionId, [[{ sourceId, revisionHash }]]);
}

function expectWellFormed(result: WithdrawalCascadeResult): void {
  expect(result.schema).toBe(P77_WITHDRAWAL_CASCADE_SCHEMA);
  expect(Array.isArray(result.invalidatedSectionIds)).toBe(true);
  expect(Array.isArray(result.retainedSectionIds)).toBe(true);
  expect(Array.isArray(result.invalidatedCacheKeys)).toBe(true);
  expect(typeof result.revokedRetryBlocked).toBe("boolean");
}

describe("p77-withdrawal-cascade negative controls", () => {
  test("retrying a revoked import sets revokedRetryBlocked: true", () => {
    const baseline = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["source:revoked"],
      sections: [],
      attemptedRetrySourceIds: ["source:live"],
    });
    expectWellFormed(baseline);
    expect(baseline.revokedRetryBlocked).toBe(false);

    const retried = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["source:revoked"],
      sections: [],
      attemptedRetrySourceIds: ["source:revoked"],
    });
    expectWellFormed(retried);
    expect(retried.revokedRetryBlocked).toBe(true);

    const mixedRetry = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["source:revoked"],
      sections: [],
      attemptedRetrySourceIds: ["source:live", "source:revoked"],
    });
    expectWellFormed(mixedRetry);
    expect(mixedRetry.revokedRetryBlocked).toBe(true);
  });

  test("revoking a revision hash invalidates all sections relying exclusively on that revision without globally revoking the source", () => {
    const revokedRevision = "sha256:revoked-revision";

    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: [],
      revokedRevisionHashes: [revokedRevision],
      sections: [
        exclusiveSection("section:revoked-a", "source:shared", revokedRevision),
        exclusiveSection("section:revoked-b", "source:other", revokedRevision),
        exclusiveSection(
          "section:retained-active-revision",
          "source:shared",
          "sha256:active-revision",
        ),
      ],
    });

    expectWellFormed(result);
    expect([...result.invalidatedSectionIds].sort()).toEqual([
      "section:revoked-a",
      "section:revoked-b",
    ]);
    expect(result.retainedSectionIds).toEqual([
      "section:retained-active-revision",
    ]);
    expect(result.invalidatedSectionIds).not.toContain(
      "section:retained-active-revision",
    );
  });

  test("all cache keys for revoked sources are invalidated while live-source keys survive", () => {
    const cacheKeysBySource: Readonly<Record<string, readonly string[]>> = {
      "source:revoked-a": ["cache:a:1", "cache:a:2"],
      "source:revoked-b": ["cache:b:1"],
      "source:live": ["cache:live:1"],
    };

    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["source:revoked-a", "source:revoked-b"],
      sections: [],
      cacheKeysBySource,
    });

    expectWellFormed(result);
    expect([...result.invalidatedCacheKeys].sort()).toEqual([
      "cache:a:1",
      "cache:a:2",
      "cache:b:1",
    ]);
    expect(result.invalidatedCacheKeys).not.toContain("cache:live:1");
  });
});
