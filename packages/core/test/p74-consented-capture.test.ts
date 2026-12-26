import { describe, expect, test } from "bun:test";

import {
  P74_CONSENTED_CAPTURE_SCHEMA,
  createConsentedCaptureLedger,
  type ConsentedCaptureRequest,
} from "../src/p74-consented-capture.ts";

function makeReq(overrides: Partial<ConsentedCaptureRequest> = {}): ConsentedCaptureRequest {
  return {
    scopeId: "scope:capture",
    sessionId: "session:1",
    turnIndex: 1,
    content: "decided to move the launch to Tuesday",
    sourceUri: "session://1/turn/1",
    ownerPrincipalId: "owner:alice",
    agentPrincipalId: "agent:one",
    idempotencyKey: "key:1",
    consentGranted: true,
    consentRevokedAt: null,
    ...overrides,
  };
}

describe("p74 consented capture ledger", () => {
  test("promotes authorized content and records replay identity", () => {
    const ledger = createConsentedCaptureLedger();
    const calls: Array<{ scopeId: string; content: string; sourceUri: string; idempotencyKey: string }> = [];

    const first = ledger.promote(makeReq(), (input) => {
      calls.push(input);
      return { evidenceId: "ev:1", inserted: true };
    });

    expect(first).toEqual({
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: true,
      inserted: true,
      evidenceId: "ev:1",
      reason: "promoted",
      distinctOwnerCount: 1,
    });
    expect(calls).toHaveLength(1);
    expect(ledger.promotedCount("scope:capture")).toBe(1);

    const replay = ledger.promote(makeReq(), (input) => {
      calls.push(input);
      return { evidenceId: "ev:unexpected", inserted: true };
    });

    expect(replay).toEqual({
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: true,
      inserted: false,
      evidenceId: "ev:1",
      reason: "replayed_existing",
      distinctOwnerCount: 1,
    });
    expect(calls).toHaveLength(1);
    expect(ledger.promotedCount("scope:capture")).toBe(1);
  });

  test("rejects empty content before calling evidence writer", () => {
    const ledger = createConsentedCaptureLedger();
    let calls = 0;
    for (const content of ["", "   \n\t"]) {
      const outcome = ledger.promote(makeReq({ content }), () => {
        calls += 1;
        return { evidenceId: "ev:never", inserted: true };
      });
      expect(outcome).toEqual({
        schema: P74_CONSENTED_CAPTURE_SCHEMA,
        accepted: false,
        inserted: false,
        evidenceId: null,
        reason: "empty_content",
        distinctOwnerCount: 0,
      });
    }
    expect(calls).toBe(0);
    expect(ledger.promotedCount("scope:capture")).toBe(0);
  });

  test("rejects revoked scopes and revoked requests without writing", () => {
    const ledger = createConsentedCaptureLedger();
    let calls = 0;
    const record = () => {
      calls += 1;
      return { evidenceId: "ev:never", inserted: true };
    };

    const requestedRevoked = ledger.promote(makeReq({ consentRevokedAt: 123 }), record);
    expect(requestedRevoked).toEqual({
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: false,
      inserted: false,
      evidenceId: null,
      reason: "consent_revoked",
      distinctOwnerCount: 0,
    });

    expect(ledger.isConsentActive("scope:capture")).toBe(false);
    ledger.revokeScopeConsent("scope:capture", 500);
    expect(ledger.isConsentActive("scope:capture")).toBe(false);

    const revokedScope = ledger.promote(makeReq(), record);
    expect(revokedScope).toEqual({
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: false,
      inserted: false,
      evidenceId: null,
      reason: "consent_revoked",
      distinctOwnerCount: 0,
    });
    expect(calls).toBe(0);
    expect(ledger.isConsentActive("scope:other")).toBe(true);
  });

  test("rejects missing consent without writing", () => {
    const ledger = createConsentedCaptureLedger();
    let calls = 0;
    const outcome = ledger.promote(makeReq({ consentGranted: false }), () => {
      calls += 1;
      return { evidenceId: "ev:never", inserted: true };
    });
    expect(outcome).toEqual({
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: false,
      inserted: false,
      evidenceId: null,
      reason: "consent_missing",
      distinctOwnerCount: 0,
    });
    expect(calls).toBe(0);
  });

  test("counts distinct owners per scope and never inflates across agents", () => {
    const ledger = createConsentedCaptureLedger();

    const a1 = ledger.promote(
      makeReq({
        idempotencyKey: "key:1",
        ownerPrincipalId: "owner:alice",
        agentPrincipalId: "agent:one",
      }),
      () => ({ evidenceId: "ev:1", inserted: true }),
    );
    expect(a1.distinctOwnerCount).toBe(1);

    const a2 = ledger.promote(
      makeReq({
        idempotencyKey: "key:2",
        ownerPrincipalId: "owner:alice",
        agentPrincipalId: "agent:two",
      }),
      () => ({ evidenceId: "ev:2", inserted: true }),
    );
    expect(a2.distinctOwnerCount).toBe(1);

    const b1 = ledger.promote(
      makeReq({
        idempotencyKey: "key:3",
        ownerPrincipalId: "owner:bob",
        agentPrincipalId: "agent:one",
      }),
      () => ({ evidenceId: "ev:3", inserted: true }),
    );
    expect(b1.distinctOwnerCount).toBe(2);

    const otherScope = ledger.promote(
      makeReq({
        scopeId: "scope:other",
        idempotencyKey: "key:1",
        ownerPrincipalId: "owner:carol",
      }),
      () => ({ evidenceId: "ev:4", inserted: true }),
    );
    expect(otherScope.distinctOwnerCount).toBe(1);
    expect(ledger.promotedCount("scope:capture")).toBe(3);
    expect(ledger.promotedCount("scope:other")).toBe(1);
  });

  test("enforces strict consent, finite request revocation, blank key fallback and owner fallback", () => {
    const ledger = createConsentedCaptureLedger();
    let calls = 0;
    const record = (input: { idempotencyKey: string }) => {
      calls += 1;
      return { evidenceId: `ev:${calls}:${input.idempotencyKey.slice(0, 4)}`, inserted: true };
    };

    expect(ledger.promote(makeReq({ consentGranted: 1 as unknown as boolean }), record).reason).toBe(
      "consent_missing",
    );
    expect(ledger.promote(makeReq({ consentGranted: "true" as unknown as boolean, content: "" }), record).reason).toBe(
      "consent_missing",
    );

    const blankKeyReq = makeReq({
      idempotencyKey: "   ",
      ownerPrincipalId: "  ",
      agentPrincipalId: "agent:fallback",
    });
    const first = ledger.promote(blankKeyReq, record);
    expect(first.accepted).toBe(true);
    expect(first.distinctOwnerCount).toBe(1);
    const replay = ledger.promote({ ...blankKeyReq, idempotencyKey: " " }, record);
    expect(replay.reason).toBe("replayed_existing");
    expect(replay.evidenceId).toBe(first.evidenceId);
    expect(calls).toBe(1);

    const zeroRevoked = ledger.promote(
      makeReq({ scopeId: "scope:revoked-zero", consentRevokedAt: 0 }),
      record,
    );
    expect(zeroRevoked.reason).toBe("consent_revoked");
    expect(ledger.isConsentActive("scope:revoked-zero")).toBe(false);
    const afterRequestRevoke = ledger.promote(
      makeReq({ scopeId: "scope:revoked-zero", consentRevokedAt: null }),
      record,
    );
    expect(afterRequestRevoke.reason).toBe("consent_revoked");
  });

  test("defers inserted flag to the governed writer for a fresh key", () => {
    const ledger = createConsentedCaptureLedger();
    const outcome = ledger.promote(makeReq({ idempotencyKey: "key:existing" }), () => ({
      evidenceId: "ev:existing",
      inserted: false,
    }));
    expect(outcome).toEqual({
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: true,
      inserted: false,
      evidenceId: "ev:existing",
      reason: "replayed_existing",
      distinctOwnerCount: 1,
    });

    const replay = ledger.promote(makeReq({ idempotencyKey: "key:existing" }), () => ({
      evidenceId: "ev:duplicate",
      inserted: true,
    }));
    expect(replay.evidenceId).toBe("ev:existing");
    expect(replay.inserted).toBe(false);
    expect(replay.reason).toBe("replayed_existing");
  });
});
