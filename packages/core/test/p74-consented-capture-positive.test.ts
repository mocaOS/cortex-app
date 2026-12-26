/**
 * Independent positive controls for Wave 74 p74-consented-capture.
 *
 * Consumes only the frozen contract symbols from
 * ../src/p74-consented-capture.ts. Proves that an authorized turn promotes
 * exactly once, that replaying the same idempotencyKey returns the retained
 * evidence id without a second evidence write, and that two distinct owners
 * in one scope are counted independently.
 */

import { describe, expect, test } from "bun:test";

import {
  P74_CONSENTED_CAPTURE_SCHEMA,
  createConsentedCaptureLedger,
  type ConsentedCaptureOutcome,
  type ConsentedCaptureRequest,
} from "../src/p74-consented-capture.ts";

function authorizedRequest(
  overrides: Partial<ConsentedCaptureRequest> = {},
): ConsentedCaptureRequest {
  return {
    scopeId: "scope:positive-capture",
    sessionId: "session:positive-1",
    turnIndex: 0,
    content: "Consented observation: the deployment uses blue-green rollouts.",
    sourceUri: "session://session:positive-1/turn/0",
    ownerPrincipalId: "owner:alice",
    agentPrincipalId: "agent:capture",
    idempotencyKey: "capture:scope:positive-capture:session:positive-1:0",
    consentGranted: true,
    consentRevokedAt: null,
    ...overrides,
  };
}

describe("p74-consented-capture positive control", () => {
  test("authorized turn promotes once and identical idempotencyKey replay reuses evidenceId without another recordEvidenceFn call", () => {
    const ledger = createConsentedCaptureLedger();
    const request = authorizedRequest();

    const recordInputs: Array<{
      scopeId: string;
      content: string;
      sourceUri: string;
      idempotencyKey: string;
    }> = [];

    const recordEvidenceFn = (input: {
      scopeId: string;
      content: string;
      sourceUri: string;
      idempotencyKey: string;
    }): { evidenceId: string; inserted: boolean } => {
      recordInputs.push(input);
      return { evidenceId: "evidence:capture:turn-0", inserted: true };
    };

    const first = ledger.promote(request, recordEvidenceFn);
    const firstOutcome: ConsentedCaptureOutcome = first;

    expect(firstOutcome.schema).toBe(P74_CONSENTED_CAPTURE_SCHEMA);
    expect(firstOutcome.accepted).toBe(true);
    expect(firstOutcome.inserted).toBe(true);
    expect(firstOutcome.reason).toBe("promoted");
    expect(firstOutcome.evidenceId).toBe("evidence:capture:turn-0");
    expect(recordInputs).toHaveLength(1);
    expect(recordInputs[0]).toEqual({
      scopeId: request.scopeId,
      content: request.content,
      sourceUri: request.sourceUri,
      idempotencyKey: request.idempotencyKey,
    });

    const replay = ledger.promote(
      authorizedRequest(),
      recordEvidenceFn,
    );

    expect(replay.schema).toBe(P74_CONSENTED_CAPTURE_SCHEMA);
    expect(replay.inserted).toBe(false);
    expect(replay.reason).toBe("replayed_existing");
    expect(replay.evidenceId).toBe(firstOutcome.evidenceId);
    expect(replay.evidenceId).toBe("evidence:capture:turn-0");
    expect(recordInputs).toHaveLength(1);
  });

  test("two distinct owners promoting authorized turns reach distinctOwnerCount 2 and promotedCount 2", () => {
    const ledger = createConsentedCaptureLedger();
    const scopeId = "scope:positive-capture:two-owners";
    const createdEvidenceIds = new Map<string, string>();

    const recordEvidenceFn = (input: {
      scopeId: string;
      content: string;
      sourceUri: string;
      idempotencyKey: string;
    }): { evidenceId: string; inserted: boolean } => {
      const existing = createdEvidenceIds.get(input.idempotencyKey);
      if (existing) {
        return { evidenceId: existing, inserted: false };
      }
      const evidenceId = `evidence:${createdEvidenceIds.size + 1}`;
      createdEvidenceIds.set(input.idempotencyKey, evidenceId);
      return { evidenceId, inserted: true };
    };

    const alice = authorizedRequest({
      scopeId,
      sessionId: "session:alice-1",
      turnIndex: 1,
      content: "Alice consented observation about rollout cadence.",
      sourceUri: "session://session:alice-1/turn/1",
      ownerPrincipalId: "owner:alice",
      idempotencyKey: "capture:two-owners:alice:1",
    });
    const bob = authorizedRequest({
      scopeId,
      sessionId: "session:bob-1",
      turnIndex: 1,
      content: "Bob consented observation about rollout cadence.",
      sourceUri: "session://session:bob-1/turn/1",
      ownerPrincipalId: "owner:bob",
      idempotencyKey: "capture:two-owners:bob:1",
    });

    const first = ledger.promote(alice, recordEvidenceFn);
    expect(first.accepted).toBe(true);
    expect(first.inserted).toBe(true);
    expect(first.reason).toBe("promoted");
    expect(first.distinctOwnerCount).toBe(1);
    expect(ledger.promotedCount(scopeId)).toBe(1);

    const second = ledger.promote(bob, recordEvidenceFn);
    expect(second.accepted).toBe(true);
    expect(second.inserted).toBe(true);
    expect(second.reason).toBe("promoted");
    expect(second.distinctOwnerCount).toBe(2);
    expect(ledger.promotedCount(scopeId)).toBe(2);

    expect(first.evidenceId).toBeTruthy();
    expect(second.evidenceId).toBeTruthy();
    expect(second.evidenceId).not.toBe(first.evidenceId);
    expect(createdEvidenceIds.size).toBe(2);
  });
});
