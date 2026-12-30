import { describe, expect, test } from "bun:test";
import {
  beliefRecallAdmitted,
  evidenceRecallAdmitted,
  isBeliefRecordLive,
  isBeliefStandingLive,
  isEvidenceRecordAlive,
  isEvidenceRecordLive,
  isEvidenceStatusAlive,
  isEvidenceStatusVisible,
  isExpiredAt,
  neighborEvidenceTemporalOk,
  standingMeetsMinimum,
  temporalBeliefEligibleAt,
  temporalBeliefHydratedOk,
  temporalBeliefOk,
  temporalEvidenceEligibleAt,
  temporalEvidenceHydratedOk,
  temporalEvidenceOk,
} from "../src/internal/visibility-seam.ts";

describe("w109 lane 2 visibility seam", () => {
  test("status, liveness and standing predicates preserve policy", () => {
    expect(isEvidenceStatusVisible("active")).toBe(true);
    expect(isEvidenceStatusVisible("archived")).toBe(false);
    expect(isEvidenceStatusVisible("retracted")).toBe(false);
    expect(isEvidenceStatusAlive("active")).toBe(true);
    expect(isEvidenceStatusAlive("archived")).toBe(true);
    expect(isEvidenceStatusAlive("retracted")).toBe(false);
    expect(isBeliefStandingLive("accepted")).toBe(true);
    expect(isBeliefStandingLive("retracted")).toBe(false);
    expect(isBeliefStandingLive("superseded")).toBe(false);
    expect(isExpiredAt(null)).toBe(false);
    expect(isExpiredAt(undefined)).toBe(false);
    expect(isExpiredAt(0)).toBe(true);
    expect(isEvidenceRecordLive("active", null)).toBe(true);
    expect(isEvidenceRecordLive("active", 5)).toBe(false);
    expect(isEvidenceRecordAlive("archived", null)).toBe(true);
    expect(isBeliefRecordLive("proposed", null)).toBe(true);
    expect(isBeliefRecordLive("retracted", null)).toBe(false);
    expect(standingMeetsMinimum("accepted", undefined)).toBe(true);
    expect(standingMeetsMinimum("accepted", "proposed")).toBe(true);
    expect(standingMeetsMinimum("proposed", "accepted")).toBe(false);
    expect(standingMeetsMinimum("contested", "corroborated")).toBe(true);
  });

  test("recall admission preserves archived, history and superseded window rules", async () => {
    const { evidenceRecallAdmitted: evidence, beliefRecallAdmitted: belief } = await import(
      "../src/internal/visibility-seam.ts"
    );
    expect(evidence("archived", null, true)).toBe(false);
    expect(evidence("retracted", null, true)).toBe(true);
    expect(evidence("active", 7, false)).toBe(false);
    expect(evidence("active", 7, true)).toBe(true);
    expect(belief("retracted", null, true, false)).toBe(true);
    expect(belief("retracted", null, false, false)).toBe(false);
    expect(belief("superseded", null, false, true)).toBe(true);
    expect(belief("superseded", 3, false, true)).toBe(true);
    expect(belief("superseded", null, false, false)).toBe(false);
    expect(belief("accepted", 3, false, true)).toBe(false);
    expect(evidenceRecallAdmitted).toBe(evidence);
    expect(beliefRecallAdmitted).toBe(belief);
  });

  test("bi-temporal windows preserve engine and snapshot expiry policies", () => {
    const row = { recorded_at: 10, expired_at: null, valid_at: 10 };
    expect(temporalEvidenceOk(row, 10, undefined)).toBe(true);
    expect(temporalEvidenceOk(row, 9, undefined)).toBe(false);
    expect(temporalEvidenceOk({ ...row, expired_at: 20 }, 10, 20)).toBe(false);
    expect(temporalEvidenceOk({ ...row, expired_at: 20 }, 10, 19)).toBe(true);
    expect(
      temporalBeliefOk(
        { recorded_at: 10, expired_at: null, valid_at: 10, invalid_at: 15 },
        15,
        undefined,
      ),
    ).toBe(false);
    // source-filter snapshot eligibility: expired hides only when no clock.
    expect(
      temporalEvidenceEligibleAt(
        { recordedAt: 10, validAt: 10, expiredAt: 20 },
        undefined,
        undefined,
      ),
    ).toBe(false);
    expect(
      temporalEvidenceEligibleAt(
        { recordedAt: 10, validAt: 10, expiredAt: 20 },
        15,
        undefined,
      ),
    ).toBe(true);
    expect(
      temporalBeliefEligibleAt(
        { recordedAt: 10, validAt: 10, invalidAt: 12 },
        12,
        10,
      ),
    ).toBe(false);
    // p70 hydration coercion and finite-recorded guard.
    expect(
      temporalEvidenceHydratedOk(
        { recorded_at: "10", expired_at: null, valid_at: null },
        9,
        undefined,
      ),
    ).toBe(false);
    expect(
      temporalBeliefHydratedOk(
        { recorded_at: 10, expired_at: undefined, valid_at: null, invalid_at: "5" },
        5,
        undefined,
      ),
    ).toBe(false);
    expect(
      neighborEvidenceTemporalOk({
        recordedAt: 10,
        validAt: null,
        expiredAt: 20,
        status: "active",
      }),
    ).toBe(false);
    expect(
      neighborEvidenceTemporalOk(
        { recordedAt: 10, validAt: null, expiredAt: 20, status: "active" },
        { asOfRecorded: 15 },
      ),
    ).toBe(true);
    expect(
      neighborEvidenceTemporalOk({
        recordedAt: 10,
        validAt: 10,
        expiredAt: null,
        status: "archived",
      }),
    ).toBe(false);
  });
});
