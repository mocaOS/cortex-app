import { describe, expect, test } from "bun:test";

import {
  P77_WITHDRAWAL_CASCADE_SCHEMA,
  propagateSourceWithdrawalAtCommit,
  type DerivedSectionDependency,
} from "../src/p77-withdrawal-cascade.ts";

const SCOPE = "scope:team:demo";

function section(
  sectionId: string,
  supportGroups: DerivedSectionDependency["supportGroups"],
  overrides: Partial<DerivedSectionDependency> = {},
): DerivedSectionDependency {
  return { sectionId, scopeId: SCOPE, supportGroups, ...overrides };
}

describe("propagateSourceWithdrawalAtCommit", () => {
  test("invalidates sections whose every support group touches a revoked source", () => {
    const sections = [
      section("sec-1", [
        [{ sourceId: "src-a", revisionHash: "rev-a1" }],
        [{ sourceId: "src-a", revisionHash: "rev-a2" }, { sourceId: "src-b", revisionHash: "rev-b1" }],
      ]),
    ];

    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-a"],
      sections,
    });

    expect(result.schema).toBe(P77_WITHDRAWAL_CASCADE_SCHEMA);
    expect(result.invalidatedSectionIds).toEqual(["sec-1"]);
    expect(result.retainedSectionIds).toEqual([]);
    expect(result.invalidatedCacheKeys).toEqual([]);
    expect(result.revokedRetryBlocked).toBe(false);
  });

  test("retains a section with an independent live support group", () => {
    const sections = [
      section("sec-independent", [
        [{ sourceId: "src-a", revisionHash: "rev-a1" }],
        [{ sourceId: "src-b", revisionHash: "rev-b1" }],
      ]),
      section("sec-dependent", [
        [{ sourceId: "src-a", revisionHash: "rev-a1" }],
      ]),
    ];

    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-a"],
      sections,
    });

    expect(result.retainedSectionIds).toEqual(["sec-independent"]);
    expect(result.invalidatedSectionIds).toEqual(["sec-dependent"]);
  });

  test("treats empty support groups and empty group lists as not retained", () => {
    const sections = [
      section("sec-empty-group", [[]]),
      section("sec-no-groups", []),
      section("sec-live-after-empty", [
        [],
        [{ sourceId: "src-b", revisionHash: "rev-b1" }],
      ]),
    ];

    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-a"],
      sections,
    });

    expect(result.invalidatedSectionIds).toEqual(["sec-empty-group", "sec-no-groups"]);
    expect(result.retainedSectionIds).toEqual(["sec-live-after-empty"]);
  });

  test("invalidates by revoked revision hash even when the source is not revoked", () => {
    const sections = [
      section("sec-stale-rev", [
        [{ sourceId: "src-a", revisionHash: "rev-a1" }],
      ]),
      section("sec-current-rev", [
        [{ sourceId: "src-a", revisionHash: "rev-a2" }],
      ]),
    ];

    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: [],
      revokedRevisionHashes: ["rev-a1"],
      sections,
    });

    expect(result.invalidatedSectionIds).toEqual(["sec-stale-rev"]);
    expect(result.retainedSectionIds).toEqual(["sec-current-rev"]);
  });

  test("invalidates a section when any dependency in a group is revoked", () => {
    const sections = [
      section("sec-mixed", [
        [
          { sourceId: "src-ok", revisionHash: "rev-ok" },
          { sourceId: "src-a", revisionHash: "rev-a1" },
        ],
        [{ sourceId: "src-c", revisionHash: "rev-c1" }],
      ]),
    ];

    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-a"],
      revokedRevisionHashes: ["rev-c1"],
      sections,
    });

    expect(result.invalidatedSectionIds).toEqual(["sec-mixed"]);
    expect(result.retainedSectionIds).toEqual([]);
  });

  test("collects deduplicated sorted cache keys for revoked sources only", () => {
    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-b", "src-a"],
      sections: [],
      cacheKeysBySource: {
        "src-a": ["cache:z", "cache:a", "cache:z"],
        "src-b": ["cache:m", "cache:a"],
        "src-c": ["cache:unrelated"],
      },
    });

    expect(result.invalidatedCacheKeys).toEqual([
      "cache:a",
      "cache:m",
      "cache:z",
    ]);
  });

  test("tolerates missing cache map and missing revoked revision list", () => {
    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-a"],
      sections: [section("sec-1", [[{ sourceId: "src-a", revisionHash: "rev-a1" }]])],
    });

    expect(result.invalidatedSectionIds).toEqual(["sec-1"]);
    expect(result.invalidatedCacheKeys).toEqual([]);
    expect(result.revokedRetryBlocked).toBe(false);
  });

  test("blocks retry when an attempted retry source is revoked", () => {
    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-a"],
      sections: [],
      attemptedRetrySourceIds: ["src-other", "src-a"],
    });

    expect(result.revokedRetryBlocked).toBe(true);
  });

  test("does not block retry when retries target only non-revoked sources", () => {
    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-a"],
      sections: [],
      attemptedRetrySourceIds: ["src-other"],
    });

    expect(result.revokedRetryBlocked).toBe(false);
  });

  test("produces deterministic sorted section lists", () => {
    const result = propagateSourceWithdrawalAtCommit({
      revokedSourceIds: ["src-a"],
      sections: [
        section("sec-z", [[{ sourceId: "src-a", revisionHash: "rev-a1" }]]),
        section("sec-b", [[{ sourceId: "src-ok", revisionHash: "rev-ok" }]]),
        section("sec-a", [[{ sourceId: "src-a", revisionHash: "rev-a1" }]]),
      ],
    });

    expect(result.invalidatedSectionIds).toEqual(["sec-a", "sec-z"]);
    expect(result.retainedSectionIds).toEqual(["sec-b"]);
  });
});
