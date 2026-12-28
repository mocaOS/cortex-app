import { describe, expect, test } from "bun:test";

import { nextFollowUpStep } from "../src/answer-planner.ts";

type State = Parameters<typeof nextFollowUpStep>[0];

function base(overrides: Partial<State> = {}): State {
  return {
    query: "Who approves refrigerated parcels at Green?",
    missing: ["approval_authority"],
    seenSupportIds: new Set(["ev-1"]),
    prevSupportDigest: null,
    currentSupportDigest: "digest-1",
    followUpsUsed: 0,
    deadlineMs: 1_000,
    nowMs: 100,
    aborted: false,
    ...overrides,
  };
}

describe("nextFollowUpStep positive", () => {
  test("two-source question plans targeted follow-ups and stops once covered", () => {
    const first = nextFollowUpStep(base({ missing: ["approval_authority", "effective_date"] }));
    expect(first.stop).toBeNull();
    expect(first.step?.missingFact).toBe("approval_authority");
    expect(first.step?.query.length).toBeGreaterThan(0);

    const second = nextFollowUpStep(
      base({ missing: ["effective_date"], prevSupportDigest: "digest-1", currentSupportDigest: "digest-2", followUpsUsed: 1 }),
    );
    expect(second.stop).toBeNull();
    expect(second.step?.missingFact).toBe("effective_date");

    const covered = nextFollowUpStep(base({ missing: [], currentSupportDigest: "digest-2", followUpsUsed: 2 }));
    expect(covered.stop).toBe("covered");
    expect(covered.step).toBeNull();
  });

  test("repeated support halts before a second follow-up", () => {
    const repeated = nextFollowUpStep(base({ missing: ["effective_date"], prevSupportDigest: "same", currentSupportDigest: "same", followUpsUsed: 1 }));
    expect(repeated.stop).toBe("repeated_support");
    expect(repeated.step).toBeNull();
  });

  test("aborted, expired deadline, and exhausted follow-ups stop without a step", () => {
    const aborted = nextFollowUpStep(base({ aborted: true }));
    expect(aborted.stop).toBe("cancelled");
    expect(aborted.step).toBeNull();
    expect(nextFollowUpStep(base({ nowMs: 1_000 })).stop).toBe("deadline");
    expect(nextFollowUpStep(base({ followUpsUsed: 2 })).stop).toBe("no_gain");
  });

  test("custom maxFollowUps bounds planning", () => {
    const capped = nextFollowUpStep(base({ followUpsUsed: 1, maxFollowUps: 1 }));
    expect(capped.stop).toBe("no_gain");
    expect(capped.step).toBeNull();
    expect(nextFollowUpStep(base({ followUpsUsed: 1, maxFollowUps: 2 })).step?.missingFact).toBe("approval_authority");
  });
});
