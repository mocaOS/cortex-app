/**
 * P82 retrieval transfer scorecard negative controls.
 *
 * Independent consumer suite: imports only the frozen scorecard-audit symbols
 * and proves that private tuning signals, post-fix data called unseen,
 * unverified licenses, and non-engine-backed qualified tracks are rejected
 * (`auditClean: false`, `integrityViolationDetected: true`). An otherwise
 * clean scorecard is included as the baseline control.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_TRANSFER_SCORECARD_SCHEMA,
  auditRetrievalTransferScorecard,
  type TrackQualificationEntry,
  type TransferScorecardAudit,
} from "../src/p82-transfer-scorecard-audit.ts";

function makeTrack(
  overrides: Partial<TrackQualificationEntry> = {},
): TrackQualificationEntry {
  return {
    trackId: "track-ranking-transfer",
    status: "qualified",
    licenseVerified: true,
    engineBacked: true,
    privateTuningSignalDetected: false,
    postFixCalledUnseen: false,
    ...overrides,
  };
}

function expectRejected(audit: TransferScorecardAudit): void {
  expect(audit.schema).toBe(P82_TRANSFER_SCORECARD_SCHEMA);
  expect(audit.auditClean).toBe(false);
  expect(audit.integrityViolationDetected).toBe(true);
  expect(audit.qualifiedTracks).toBeInstanceOf(Array);
  expect(audit.openTracks).toBeInstanceOf(Array);
  expect(audit.rejectedTracks).toBeInstanceOf(Array);
  expect(audit.reasons.length).toBeGreaterThan(0);
  expect(
    audit.reasons.every(
      (reason) => typeof reason === "string" && reason.length > 0,
    ),
  ).toBe(true);
}

describe("p82 retrieval transfer scorecard negative controls", () => {
  test("baseline control: an otherwise-clean qualified scorecard is audited clean", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({ trackId: "ranking-transfer" }),
    ]);

    expect(audit.schema).toBe(P82_TRANSFER_SCORECARD_SCHEMA);
    expect(audit.auditClean).toBe(true);
    expect(audit.integrityViolationDetected).toBe(false);
    expect(audit.qualifiedTracks).toEqual(["ranking-transfer"]);
    expect(audit.openTracks).toEqual([]);
    expect(audit.rejectedTracks).toEqual([]);
    expect(audit.reasons).toEqual([]);
  });

  test("rejects a private tuning signal on a qualified track", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({
        trackId: "ranking-private-tuning",
        status: "qualified",
        privateTuningSignalDetected: true,
      }),
    ]);

    expectRejected(audit);
  });

  test("rejects a private tuning signal on an open track", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({
        trackId: "graph-open-private-tuning",
        status: "open_unmet",
        engineBacked: false,
        privateTuningSignalDetected: true,
      }),
    ]);

    expectRejected(audit);
  });

  test("rejects post-fix data called unseen on a qualified track", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({
        trackId: "ranking-postfix-called-unseen",
        status: "qualified",
        postFixCalledUnseen: true,
      }),
    ]);

    expectRejected(audit);
  });

  test("rejects post-fix data called unseen on a rejected track", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({
        trackId: "sufficiency-postfix-called-unseen",
        status: "rejected_negative",
        engineBacked: false,
        postFixCalledUnseen: true,
      }),
    ]);

    expectRejected(audit);
  });

  test("rejects an unverified license on a qualified track", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({
        trackId: "ranking-license-unverified",
        status: "qualified",
        licenseVerified: false,
      }),
    ]);

    expectRejected(audit);
  });

  test("rejects a non-engine-backed qualified track", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({
        trackId: "ranking-not-engine-backed",
        status: "qualified",
        engineBacked: false,
      }),
    ]);

    expectRejected(audit);
  });

  test("one violating track rejects an otherwise clean multi-track scorecard", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({ trackId: "ranking-clean", status: "qualified" }),
      makeTrack({
        trackId: "graph-private-tuning",
        status: "qualified",
        privateTuningSignalDetected: true,
      }),
      makeTrack({
        trackId: "sufficiency-clean",
        status: "open_unmet",
        engineBacked: false,
      }),
    ]);

    expectRejected(audit);
    expect(audit.qualifiedTracks).toEqual([
      "ranking-clean",
      "graph-private-tuning",
    ]);
    expect(audit.openTracks).toEqual(["sufficiency-clean"]);
  });

  test("rejects a track carrying all integrity violations at once", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({
        trackId: "ranking-all-violations",
        status: "qualified",
        licenseVerified: false,
        engineBacked: false,
        privateTuningSignalDetected: true,
        postFixCalledUnseen: true,
      }),
    ]);

    expectRejected(audit);
  });

  test("baseline control: non-engine-backed open and rejected tracks stay clean", () => {
    const audit = auditRetrievalTransferScorecard([
      makeTrack({ trackId: "ranking-clean", status: "qualified" }),
      makeTrack({
        trackId: "graph-open-unmet",
        status: "open_unmet",
        engineBacked: false,
      }),
      makeTrack({
        trackId: "sufficiency-rejected",
        status: "rejected_negative",
        engineBacked: false,
      }),
    ]);

    expect(audit.schema).toBe(P82_TRANSFER_SCORECARD_SCHEMA);
    expect(audit.auditClean).toBe(true);
    expect(audit.integrityViolationDetected).toBe(false);
    expect(audit.qualifiedTracks).toEqual(["ranking-clean"]);
    expect(audit.openTracks).toEqual(["graph-open-unmet"]);
    expect(audit.rejectedTracks).toEqual(["sufficiency-rejected"]);
    expect(audit.reasons).toEqual([]);
  });
});
