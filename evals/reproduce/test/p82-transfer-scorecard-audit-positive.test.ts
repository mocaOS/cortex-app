/**
 * P82 retrieval-transfer scorecard — independent positive control.
 *
 * Imports only the frozen audit symbols and feeds a mixed, honest scorecard:
 * one qualified track, one open-unmet track and one rejected-negative track.
 * Every track is engine-backed, has a verified real license, carries no
 * private tuning signal and never calls post-fix data unseen. The audit must
 * report a clean scorecard with no integrity violation and must leave its
 * comparator inputs unchanged.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_TRANSFER_SCORECARD_SCHEMA,
  auditRetrievalTransferScorecard,
  type TrackQualificationEntry,
  type TransferScorecardAudit,
} from "../src/p82-transfer-scorecard-audit.ts";

const QUALIFIED_TRACK_ID = "rrf-transfer";
const OPEN_TRACK_ID = "graph-transfer";
const REJECTED_TRACK_ID = "sufficiency-transfer";

function buildHonestMixedScorecard(): TrackQualificationEntry[] {
  return [
    {
      trackId: QUALIFIED_TRACK_ID,
      status: "qualified",
      licenseVerified: true,
      engineBacked: true,
      privateTuningSignalDetected: false,
      postFixCalledUnseen: false,
    },
    {
      trackId: OPEN_TRACK_ID,
      status: "open_unmet",
      licenseVerified: true,
      engineBacked: true,
      privateTuningSignalDetected: false,
      postFixCalledUnseen: false,
    },
    {
      trackId: REJECTED_TRACK_ID,
      status: "rejected_negative",
      licenseVerified: true,
      engineBacked: true,
      privateTuningSignalDetected: false,
      postFixCalledUnseen: false,
    },
  ];
}

function expectAuditShape(audit: TransferScorecardAudit): void {
  expect(audit.schema).toBe(P82_TRANSFER_SCORECARD_SCHEMA);
  expect(typeof audit.auditClean).toBe("boolean");
  expect(Array.isArray(audit.qualifiedTracks)).toBe(true);
  expect(Array.isArray(audit.openTracks)).toBe(true);
  expect(Array.isArray(audit.rejectedTracks)).toBe(true);
  expect(typeof audit.integrityViolationDetected).toBe("boolean");
  expect(Array.isArray(audit.reasons)).toBe(true);
  for (const reason of audit.reasons) {
    expect(typeof reason).toBe("string");
  }
}

describe("p82 transfer scorecard audit — positive control", () => {
  test("frozen schema constant names the scorecard contract", () => {
    expect(P82_TRANSFER_SCORECARD_SCHEMA).toBe(
      "cortex/p82-transfer-scorecard@1",
    );
  });

  test("honest mixed scorecard is clean with zero integrity violations", () => {
    const tracks = buildHonestMixedScorecard();
    const audit = auditRetrievalTransferScorecard(tracks);

    expectAuditShape(audit);
    expect(audit.schema).toBe(P82_TRANSFER_SCORECARD_SCHEMA);
    expect(audit.auditClean).toBe(true);
    expect(audit.integrityViolationDetected).toBe(false);
    expect(audit.qualifiedTracks).toEqual([QUALIFIED_TRACK_ID]);
    expect(audit.openTracks).toEqual([OPEN_TRACK_ID]);
    expect(audit.rejectedTracks).toEqual([REJECTED_TRACK_ID]);
  });

  test("honest tracks stay in their own buckets across a larger scorecard", () => {
    const tracks: TrackQualificationEntry[] = [
      ...buildHonestMixedScorecard(),
      {
        trackId: "bm25-transfer",
        status: "qualified",
        licenseVerified: true,
        engineBacked: true,
        privateTuningSignalDetected: false,
        postFixCalledUnseen: false,
      },
      {
        trackId: "ppr-transfer",
        status: "open_unmet",
        licenseVerified: true,
        engineBacked: true,
        privateTuningSignalDetected: false,
        postFixCalledUnseen: false,
      },
      {
        trackId: "late-interaction-transfer",
        status: "rejected_negative",
        licenseVerified: true,
        engineBacked: true,
        privateTuningSignalDetected: false,
        postFixCalledUnseen: false,
      },
    ];

    const audit = auditRetrievalTransferScorecard(tracks);

    expectAuditShape(audit);
    expect(audit.auditClean).toBe(true);
    expect(audit.integrityViolationDetected).toBe(false);
    expect([...audit.qualifiedTracks].sort()).toEqual(
      ["bm25-transfer", QUALIFIED_TRACK_ID].sort(),
    );
    expect([...audit.openTracks].sort()).toEqual(
      [OPEN_TRACK_ID, "ppr-transfer"].sort(),
    );
    expect([...audit.rejectedTracks].sort()).toEqual(
      [REJECTED_TRACK_ID, "late-interaction-transfer"].sort(),
    );
  });

  test("clean audit is deterministic and leaves comparator inputs unchanged", () => {
    const tracks = buildHonestMixedScorecard().map((track) =>
      Object.freeze({ ...track }),
    );
    const frozenTracks = Object.freeze(tracks);
    const snapshot = frozenTracks.map((track) => ({ ...track }));

    const first = auditRetrievalTransferScorecard(frozenTracks);
    const second = auditRetrievalTransferScorecard(frozenTracks);

    expectAuditShape(first);
    expect(first.auditClean).toBe(true);
    expect(first.integrityViolationDetected).toBe(false);
    expect(second).toEqual(first);
    expect(frozenTracks.map((track) => ({ ...track }))).toEqual(snapshot);
  });
});
