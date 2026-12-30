/**
 * Wave 113 Lane 4 (p113-28) — independent negative Bun test for the
 * belief-conflict seam extraction.
 *
 * The seam owns: (a) the strict supersede boundary `newValidAt > targetStart`
 * (`targetStart = target.validAt ?? target.recordedAt`), (b) `supersede`
 * requiring at least one differing active belief under the exact claim key,
 * (c) half-open valid-time overlap for `add` where overlapping differing
 * values contest while adjacent `[T1,T2)` / `[T2,+Inf)` windows do not,
 * and (d) strict internality: `belief-conflict-seam` is never re-exported
 * from packages/core/src/index.ts.
 *
 * No module mocking and no ts-nocheck pragma: every behavior assertion drives
 * the real CortexEngine with a deterministic clock and signed principals.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  CortexEngine,
  CortexError,
  generateKeypair,
  type BeliefInput,
  type BeliefRecord,
  type PrincipalKeypair,
} from "../src/index.ts";
import * as publicSurface from "../src/index.ts";

const T1 = Date.UTC(2026, 0, 5, 9, 0, 0);
const T2 = Date.UTC(2026, 1, 2, 9, 0, 0);
const T3 = Date.UTC(2026, 2, 2, 9, 0, 0);

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) {
    try {
      engines.pop()?.close();
    } catch {
      /* already closed */
    }
  }
});

interface Fixture {
  engine: CortexEngine;
  scopeId: string;
  alice: PrincipalKeypair;
  evidenceId: string;
  setClock: (at: number) => void;
}

async function setup(scopeName: string, initialClock = T1): Promise<Fixture> {
  let clock = initialClock;
  const engine = new CortexEngine({ dbPath: ":memory:", now: () => clock });
  engines.push(engine);
  const alice = generateKeypair(`human:${scopeName}`, "human");
  engine.registerPrincipal(alice);
  const scope = engine.createScope({ name: scopeName, kind: "private" }, alice);
  const evidence = await engine.recordEvidence(
    {
      scopeId: scope.id,
      content: `Evidence fixture for ${scopeName}.`,
      sourceUri: `https://example.invalid/${scopeName}`,
    },
    alice,
  );
  return {
    engine,
    scopeId: scope.id,
    alice,
    evidenceId: evidence.id,
    setClock: (at: number) => {
      clock = at;
    },
  };
}

async function writeBelief(
  fixture: Fixture,
  input: Omit<BeliefInput, "scopeId" | "kind" | "derivedFrom">,
): Promise<BeliefRecord> {
  return fixture.engine.assertBelief(
    {
      scopeId: fixture.scopeId,
      kind: "fact",
      derivedFrom: [fixture.evidenceId],
      ...input,
    },
    fixture.alice,
  );
}

async function expectCortexError(promise: Promise<unknown>): Promise<CortexError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CortexError);
    return error as CortexError;
  }
  throw new Error("expected promise to reject with CortexError");
}

describe("p113-28 belief conflict seam negative controls", () => {
  test("supersede with validAt <= targetStart throws supersede.not_later and preserves the target", async () => {
    const f = await setup("p113-28-supersede-not-later", T2);
    const target = await writeBelief(f, {
      claimKey: "release.day",
      content: "Release is Friday.",
      validAt: T1,
    });
    expect(target.validAt).toBe(T1);
    expect(target.recordedAt).toBe(T2);

    const equalError = await expectCortexError(
      writeBelief(f, {
        claimKey: "release.day",
        operation: "supersede",
        content: "Release is Monday.",
        validAt: T1,
      }),
    );
    expect(equalError.code).toBe("supersede.not_later");

    const earlierError = await expectCortexError(
      writeBelief(f, {
        claimKey: "release.day",
        operation: "supersede",
        content: "Release is Monday.",
        validAt: T1 - 1,
      }),
    );
    expect(earlierError.code).toBe("supersede.not_later");

    // Failed supersedes must not insert a replacement or touch the target.
    expect(f.engine.listBeliefs(f.scopeId, true).map((belief) => belief.id)).toEqual([
      target.id,
    ]);
    expect(f.engine.getBelief(target.id)?.standing).toBe(target.standing);
    expect(f.engine.getBelief(target.id)?.invalidAt).toBeUndefined();

    // Matched recovery: strictly later than targetStart (validAt T1) succeeds
    // even though it is still earlier than the target's recordedAt T2.
    const replacement = await writeBelief(f, {
      claimKey: "release.day",
      operation: "supersede",
      content: "Release is Monday.",
      validAt: T1 + 1,
    });
    expect(replacement.id).not.toBe(target.id);
    expect(replacement.supersedesBeliefId).toBe(target.id);
    const old = f.engine.getBelief(target.id);
    expect(old?.standing).toBe("superseded");
    expect(old?.invalidAt).toBe(T1 + 1);
    expect(old?.supersededBy).toBe(replacement.id);

    // targetStart falls back to recordedAt when the target has no validAt.
    const fallbackTarget = await writeBelief(f, {
      claimKey: "release.day.fallback",
      content: "Fallback release is Friday.",
    });
    expect(fallbackTarget.validAt).toBeUndefined();
    expect(fallbackTarget.recordedAt).toBe(T2);
    const fallbackError = await expectCortexError(
      writeBelief(f, {
        claimKey: "release.day.fallback",
        operation: "supersede",
        content: "Fallback release is Monday.",
        validAt: T2,
      }),
    );
    expect(fallbackError.code).toBe("supersede.not_later");
    expect(f.engine.getBelief(fallbackTarget.id)?.standing).toBe(fallbackTarget.standing);
  });

  test("supersede with no differing active belief throws supersede.no_target", async () => {
    const f = await setup("p113-28-supersede-no-target", T1);

    const emptyError = await expectCortexError(
      writeBelief(f, {
        claimKey: "empty.claim",
        operation: "supersede",
        content: "Nothing exists to replace.",
        validAt: T2,
      }),
    );
    expect(emptyError.code).toBe("supersede.no_target");
    expect(f.engine.listBeliefs(f.scopeId, true)).toHaveLength(0);

    const target = await writeBelief(f, {
      claimKey: "policy.retention",
      content: "Retention is 30 days.",
      validAt: T1,
    });

    const sameContentError = await expectCortexError(
      writeBelief(f, {
        claimKey: "policy.retention",
        operation: "supersede",
        content: "Retention is 30 days.",
        validAt: T2,
      }),
    );
    expect(sameContentError.code).toBe("supersede.no_target");

    const sameNormalizedError = await expectCortexError(
      writeBelief(f, {
        claimKey: "policy.retention",
        operation: "supersede",
        content: "  retention is 30 days.  ",
        validAt: T2,
      }),
    );
    expect(sameNormalizedError.code).toBe("supersede.no_target");

    // Failed no_target supersedes leave the sole active belief untouched.
    expect(f.engine.listBeliefs(f.scopeId, true).map((belief) => belief.id)).toEqual([
      target.id,
    ]);
    expect(f.engine.getBelief(target.id)?.standing).toBe(target.standing);
    expect(f.engine.getBelief(target.id)?.invalidAt).toBeUndefined();

    // Matched recovery: a differing active belief is a valid supersede target.
    const replacement = await writeBelief(f, {
      claimKey: "policy.retention",
      operation: "supersede",
      content: "Retention is 45 days.",
      validAt: T2,
    });
    expect(replacement.id).not.toBe(target.id);
    expect(replacement.supersedesBeliefId).toBe(target.id);
    expect(f.engine.getBelief(target.id)?.standing).toBe("superseded");
    expect(f.engine.getBelief(target.id)?.supersededBy).toBe(replacement.id);
  });

  test("overlapping add with differing content MUST contest both beliefs", async () => {
    const f = await setup("p113-28-add-overlap", T2);

    const first = await writeBelief(f, {
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      validAt: T1,
      invalidAt: T3,
    });
    const overlapping = await writeBelief(f, {
      claimKey: "acme#headcount",
      content: "Acme has 57 employees.",
      validAt: T2,
    });
    expect(f.engine.getBelief(first.id)?.standing).toBe("contested");
    expect(f.engine.getBelief(overlapping.id)?.standing).toBe("contested");

    // A one-millisecond overlap at the end boundary still overlaps and contests.
    const edgeFirst = await writeBelief(f, {
      claimKey: "acme#edge-count",
      content: "Gate has 12 cabinets.",
      validAt: T1,
      invalidAt: T2,
    });
    const edgeOverlap = await writeBelief(f, {
      claimKey: "acme#edge-count",
      content: "Gate has 13 cabinets.",
      validAt: T1,
      invalidAt: T2 - 1,
    });
    expect(f.engine.getBelief(edgeFirst.id)?.standing).toBe("contested");
    expect(f.engine.getBelief(edgeOverlap.id)?.standing).toBe("contested");
    expect(f.engine.verifyAuditChain().ok).toBe(true);
  });

  test("adjacent [T1,T2) and [T2,+Inf) add windows MUST NOT contest in either order", async () => {
    const forward = await setup("p113-28-add-adjacent-forward", T2);
    const oldValue = await writeBelief(forward, {
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      validAt: T1,
      invalidAt: T2,
    });
    const newValue = await writeBelief(forward, {
      claimKey: "acme#headcount",
      content: "Acme has 57 employees.",
      validAt: T2,
    });
    expect(forward.engine.getBelief(oldValue.id)?.standing).not.toBe("contested");
    expect(forward.engine.getBelief(newValue.id)?.standing).not.toBe("contested");
    expect(forward.engine.verifyAuditChain().ok).toBe(true);

    // Reverse insertion order: [T2,+Inf) first, then the adjacent [T1,T2).
    const reverse = await setup("p113-28-add-adjacent-reverse", T2);
    const futureValue = await writeBelief(reverse, {
      claimKey: "acme#headcount",
      content: "Acme has 57 employees.",
      validAt: T2,
    });
    const pastValue = await writeBelief(reverse, {
      claimKey: "acme#headcount",
      content: "Acme has 42 employees.",
      validAt: T1,
      invalidAt: T2,
    });
    expect(reverse.engine.getBelief(futureValue.id)?.standing).not.toBe("contested");
    expect(reverse.engine.getBelief(pastValue.id)?.standing).not.toBe("contested");
    expect(reverse.engine.verifyAuditChain().ok).toBe(true);
  });

  test("belief-conflict-seam is not exported from index.ts", () => {
    const seamRuntimeExports = [
      // Contract p113-04 names.
      "isBeliefIdempotencyLookupEligible",
      "selectIdempotentBeliefTarget",
      "appendIdempotentTargetToGroup",
      "partitionBeliefConflicts",
      "selectSupersedeTarget",
      "validateSupersedeNotLater",
      "resolveBeliefConflictAction",
      // Proposal p113-12 alternative names, kept as defensive guards.
      "findIdempotentBeliefTarget",
      "filterConflictingBeliefs",
      "validateSupersedeTarget",
    ] as const;
    const publicKeys = new Set(Object.keys(publicSurface));
    expect(publicKeys.has("CortexEngine")).toBe(true);
    for (const name of seamRuntimeExports) {
      expect(publicKeys.has(name)).toBe(false);
    }

    const indexSource = readFileSync(
      new URL("../src/index.ts", import.meta.url),
      "utf8",
    );
    expect(indexSource).toContain('export * from "./engine.ts";');
    expect(indexSource.includes("belief-conflict-seam")).toBe(false);
    expect(indexSource.includes("./internal/")).toBe(false);
  });
});
