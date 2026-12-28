import { expect, test } from "bun:test";
import { nextFollowUpStep, type AnswerPlanStep } from "../src/answer-planner.ts";

const base = {
  query: "refrigerated parcels route",
  seenSupportIds: new Set<string>(["s1"]),
  prevSupportDigest: null as string | null,
  currentSupportDigest: "d1",
  followUpsUsed: 0,
  deadlineMs: 5_000,
  nowMs: 1_000,
};

test("two-source resolution stops once covered with no speculative follow-up", () => {
  const first = nextFollowUpStep({ ...base, missing: ["cold route exception"] });
  expect(first.stop).toBeNull();
  const step: AnswerPlanStep | null = first.step;
  expect(step?.missingFact).toBe("cold route exception");
  expect(typeof step?.query).toBe("string");
  expect(step!.query.trim().length).toBeGreaterThan(0);

  const covered = nextFollowUpStep({
    ...base, missing: [], followUpsUsed: 1, prevSupportDigest: "d1", currentSupportDigest: "d2",
    seenSupportIds: new Set(["s1", "s2"]),
  });
  expect(covered).toEqual({ step: null, stop: "covered" });
});

test("repeated support halts before a second follow-up", () => {
  const repeated = nextFollowUpStep({
    ...base, missing: ["cold route exception"], followUpsUsed: 1,
    prevSupportDigest: "same", currentSupportDigest: "same",
  });
  expect(repeated).toEqual({ step: null, stop: "repeated_support" });
  expect(repeated.step).toBeNull();
});

test("default ceiling allows two follow-ups then stops on no_gain", () => {
  const first = nextFollowUpStep({ ...base, missing: ["m1"], currentSupportDigest: "d2" });
  expect(first.stop).toBeNull();
  expect(first.step).not.toBeNull();

  const second = nextFollowUpStep({
    ...base, missing: ["m2"], followUpsUsed: 1, prevSupportDigest: "d2", currentSupportDigest: "d3",
  });
  expect(second.stop).toBeNull();
  expect(second.step).not.toBeNull();

  const exhausted = nextFollowUpStep({
    ...base, missing: ["m3"], followUpsUsed: 2, prevSupportDigest: "d3", currentSupportDigest: "d4",
  });
  expect(exhausted).toEqual({ step: null, stop: "no_gain" });
});

test("aborted or expired deadline stops immediately", () => {
  expect(nextFollowUpStep({ ...base, missing: ["m"], aborted: true }))
    .toEqual({ step: null, stop: "cancelled" });
  expect(nextFollowUpStep({ ...base, missing: ["m"], nowMs: 5_000 }))
    .toEqual({ step: null, stop: "deadline" });
});
