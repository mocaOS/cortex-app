/**
 * P82 retrieval transfer scorecard audit controls.
 * Pure in-memory records; zero network/environment/writes.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_TRANSFER_SCORECARD_SCHEMA,
  auditRetrievalTransferScorecard,
  type TrackQualificationEntry,
} from "../src/p82-transfer-scorecard-audit.ts";

function track(
  overrides: Partial<TrackQualificationEntry> = {},
): TrackQualificationEntry {
  return {
    trackId: "track-ranking",
    status: "qualified",
    licenseVerified: true,
    engineBacked: true,
    privateTuningSignalDetected: false,
    postFixCalledUnseen: false,
    ...overrides,
  };
}

describe("P82 transfer scorecard audit", () => {
  test("exports the schema and produces a clean categorized audit", () => {
    const audit = auditRetrievalTransferScorecard([
      track({ trackId: "ranking" }),
      track({
        trackId: "graph",
        status: "open_unmet",
        engineBacked: false,
      }),
      track({
        trackId: "sufficiency",
        status: "rejected_negative",
        engineBacked: false,
      }),
    ]);

    expect(audit.schema).toBe(P82_TRANSFER_SCORECARD_SCHEMA);
    expect(audit.auditClean).toBe(true);
    expect(audit.integrityViolationDetected).toBe(false);
    expect(audit.qualifiedTracks).toEqual(["ranking"]);
    expect(audit.openTracks).toEqual(["graph"]);
    expect(audit.rejectedTracks).toEqual(["sufficiency"]);
    expect(audit.reasons).toEqual([]);
  });

  test("treats an empty scorecard as not clean", () => {
    const audit = auditRetrievalTransferScorecard([]);
    expect(audit.auditClean).toBe(false);
    expect(audit.integrityViolationDetected).toBe(false);
    expect(audit.qualifiedTracks).toEqual([]);
    expect(audit.openTracks).toEqual([]);
    expect(audit.rejectedTracks).toEqual([]);
  });

  test("detects each integrity violation", () => {
    const cases: Array<[Partial<TrackQualificationEntry>, string]> = [
      [{ privateTuningSignalDetected: true }, "private_tuning_signal:track-ranking"],
      [{ postFixCalledUnseen: true }, "post_fix_called_unseen:track-ranking"],
      [{ licenseVerified: false }, "license_unverified:track-ranking"],
      [
        { status: "qualified", engineBacked: false },
        "qualified_not_engine_backed:track-ranking",
      ],
    ];

    for (const [overrides, expectedReason] of cases) {
      const audit = auditRetrievalTransferScorecard([track(overrides)]);
      expect(audit.auditClean).toBe(false);
      expect(audit.integrityViolationDetected).toBe(true);
      expect(audit.reasons).toContain(expectedReason);
    }
  });

  test("integrity violations remain violations on open and rejected tracks", () => {
    const audit = auditRetrievalTransferScorecard([
      track({
        trackId: "open-private",
        status: "open_unmet",
        privateTuningSignalDetected: true,
      }),
      track({
        trackId: "rejected-unlicensed",
        status: "rejected_negative",
        licenseVerified: false,
      }),
    ]);

    expect(audit.auditClean).toBe(false);
    expect(audit.integrityViolationDetected).toBe(true);
    expect(audit.openTracks).toEqual(["open-private"]);
    expect(audit.rejectedTracks).toEqual(["rejected-unlicensed"]);
    expect(audit.reasons).toEqual([
      "private_tuning_signal:open-private",
      "license_unverified:rejected-unlicensed",
    ]);
  });

  test("non-engine-backed open and rejected tracks are not violations", () => {
    const audit = auditRetrievalTransferScorecard([
      track({
        trackId: "open-unmet",
        status: "open_unmet",
        engineBacked: false,
      }),
      track({
        trackId: "rejected-negative",
        status: "rejected_negative",
        engineBacked: false,
      }),
    ]);

    expect(audit.auditClean).toBe(true);
    expect(audit.integrityViolationDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });
});
