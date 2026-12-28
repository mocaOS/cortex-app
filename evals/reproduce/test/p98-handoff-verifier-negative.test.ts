/** Independent p98 negative controls: stale review digests, blocked reviews,
 * failed gates/rollback/tombstones, unmeasured tracks must block promotion. */

import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { verifyFinalQualificationHandoff } from "../src/p98-handoff-verifier.ts";

const FROZEN = "4d0b19afb1f6addd6461e3656b42f471fe53e1633da3036bf52b964a88baffac";
const STALE = join(tmpdir(), "p98-stale-review-digest");
type HandoffInput = Parameters<typeof verifyFinalQualificationHandoff>[0];
const clean = (): HandoffInput => ({
  frozenDigest: FROZEN,
  methodsReview: { digest: FROZEN, verdict: "pass" },
  integrityReview: { digest: FROZEN, verdict: "pass" },
  rollbackVerified: true,
  tombstonePreservedAfterRollback: true,
  gatesAllPassed: true,
  unmeasuredTracks: [],
});

describe("p98 handoff verifier negative controls", () => {
  test("clean handoff on exact frozen digest authorizes promotion", () => {
    const result = verifyFinalQualificationHandoff(clean());
    expect(result.ok).toBe(true);
    expect(result.canonicalPromotionEligible).toBe(true);
    expect(result.errors).toEqual([]);
  });
  test("stale review digest on either review blocks integration", () => {
    for (const field of ["methodsReview", "integrityReview"] as const) {
      const input = clean();
      input[field] = { digest: STALE, verdict: "pass" };
      const result = verifyFinalQualificationHandoff(input);
      expect(result.ok).toBe(false);
      expect(result.canonicalPromotionEligible).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });
  test("blocked review, failed gate, rollback or tombstone check blocks", () => {
    const mutations: Array<(input: HandoffInput) => void> = [
      (input) => { input.methodsReview.verdict = "blocked"; },
      (input) => { input.integrityReview.verdict = "blocked"; },
      (input) => { input.rollbackVerified = false; },
      (input) => { input.tombstonePreservedAfterRollback = false; },
      (input) => { input.gatesAllPassed = false; },
    ];
    for (const mutate of mutations) {
      const input = clean();
      mutate(input);
      const result = verifyFinalQualificationHandoff(input);
      expect(result.ok).toBe(false);
      expect(result.canonicalPromotionEligible).toBe(false);
      expect(result.errors.length).toBeGreaterThan(0);
    }
  });
  test("unmeasured track keeps canonical promotion ineligible", () => {
    const result = verifyFinalQualificationHandoff({
      ...clean(),
      unmeasuredTracks: ["resource-stress"],
    });
    expect(result.canonicalPromotionEligible).toBe(false);
    expect(Array.isArray(result.errors)).toBe(true);
  });
});
