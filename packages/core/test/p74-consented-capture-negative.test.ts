/**
 * Independent negative controls for p74-consented-capture.
 *
 * Consumes only the frozen contract symbols and proves denied capture, scoped
 * consent revocation, repeated-agent owner collapse and blank-content
 * rejection without invoking the governed evidence writer.
 */

import { describe, expect, test } from "bun:test";

import {
  P74_CONSENTED_CAPTURE_SCHEMA,
  createConsentedCaptureLedger,
  type ConsentedCaptureLedger,
  type ConsentedCaptureOutcome,
  type ConsentedCaptureRequest,
} from "../src/p74-consented-capture.ts";

type RecordInput = {
  scopeId: string;
  content: string;
  sourceUri: string;
  idempotencyKey: string;
};

function makeRequest(
  overrides: Partial<ConsentedCaptureRequest> = {},
): ConsentedCaptureRequest {
  return {
    scopeId: "scope:negative",
    sessionId: "session:negative",
    turnIndex: 1,
    content: "captured decision text",
    sourceUri: "session://negative/1",
    ownerPrincipalId: "owner:primary",
    agentPrincipalId: "agent:one",
    idempotencyKey: "key:negative:1",
    consentGranted: true,
    consentRevokedAt: null,
    ...overrides,
  };
}

describe("p74-consented-capture negative controls", () => {
  test("consentGranted false rejects with consent_missing and never writes", () => {
    const ledger: ConsentedCaptureLedger = createConsentedCaptureLedger();
    const calls: RecordInput[] = [];
    const outcome: ConsentedCaptureOutcome = ledger.promote(
      makeRequest({
        consentGranted: false,
        idempotencyKey: "key:no-consent",
      }),
      (input) => {
        calls.push(input);
        return { evidenceId: "ev:unexpected", inserted: true };
      },
    );

    expect(outcome).toEqual({
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: false,
      inserted: false,
      evidenceId: null,
      reason: "consent_missing",
      distinctOwnerCount: 0,
    });
    expect(outcome.accepted).toBe(false);
    expect(outcome.reason).toBe("consent_missing");
    expect(calls).toHaveLength(0);
    expect(ledger.promotedCount("scope:negative")).toBe(0);
  });

  test("revokeScopeConsent blocks later promotion even when consentGranted is true", () => {
    const ledger: ConsentedCaptureLedger = createConsentedCaptureLedger();
    const calls: RecordInput[] = [];
    const scopeId = "scope:revoked";

    ledger.revokeScopeConsent(scopeId, 1_000);
    expect(ledger.isConsentActive(scopeId)).toBe(false);

    const outcome = ledger.promote(
      makeRequest({
        scopeId,
        consentGranted: true,
        consentRevokedAt: null,
        idempotencyKey: "key:after-revocation",
      }),
      (input) => {
        calls.push(input);
        return { evidenceId: "ev:unexpected", inserted: true };
      },
    );

    expect(outcome).toEqual({
      schema: P74_CONSENTED_CAPTURE_SCHEMA,
      accepted: false,
      inserted: false,
      evidenceId: null,
      reason: "consent_revoked",
      distinctOwnerCount: 0,
    });
    expect(outcome.accepted).toBe(false);
    expect(outcome.reason).toBe("consent_revoked");
    expect(calls).toHaveLength(0);
    expect(ledger.promotedCount(scopeId)).toBe(0);
  });

  test("five distinct agent principals for one owner keep distinctOwnerCount at one", () => {
    const ledger: ConsentedCaptureLedger = createConsentedCaptureLedger();
    const calls: RecordInput[] = [];
    const agentIds = [
      "agent:alpha",
      "agent:beta",
      "agent:gamma",
      "agent:delta",
      "agent:epsilon",
    ];

    expect(new Set(agentIds).size).toBe(5);

    const outcomes: ConsentedCaptureOutcome[] = agentIds.map(
      (agentPrincipalId, index) =>
        ledger.promote(
          makeRequest({
            ownerPrincipalId: "owner:one",
            agentPrincipalId,
            idempotencyKey: `key:owner-one:${index}`,
            turnIndex: index + 1,
            sourceUri: `session://negative/${index + 1}`,
          }),
          (input) => {
            calls.push(input);
            return { evidenceId: `ev:${index + 1}`, inserted: true };
          },
        ),
    );

    expect(outcomes).toHaveLength(5);
    for (const [index, outcome] of outcomes.entries()) {
      expect(outcome.schema).toBe(P74_CONSENTED_CAPTURE_SCHEMA);
      expect(outcome.accepted).toBe(true);
      expect(outcome.inserted).toBe(true);
      expect(outcome.evidenceId).toBe(`ev:${index + 1}`);
      expect(outcome.reason).toBe("promoted");
      expect(outcome.distinctOwnerCount).toBe(1);
    }
    expect(new Set(calls.map((call) => call.idempotencyKey)).size).toBe(5);
    expect(calls).toHaveLength(5);
  });

  test("empty and whitespace-only content fails with empty_content", () => {
    const ledger: ConsentedCaptureLedger = createConsentedCaptureLedger();
    const calls: RecordInput[] = [];
    const blankContents = ["", "   ", "\t\n  \r\n"];

    for (const [index, content] of blankContents.entries()) {
      const outcome = ledger.promote(
        makeRequest({
          content,
          consentGranted: true,
          idempotencyKey: `key:blank:${index}`,
        }),
        (input) => {
          calls.push(input);
          return { evidenceId: "ev:unexpected", inserted: true };
        },
      );

      expect(outcome).toEqual({
        schema: P74_CONSENTED_CAPTURE_SCHEMA,
        accepted: false,
        inserted: false,
        evidenceId: null,
        reason: "empty_content",
        distinctOwnerCount: 0,
      });
      expect(outcome.accepted).toBe(false);
      expect(outcome.reason).toBe("empty_content");
    }

    expect(calls).toHaveLength(0);
    expect(ledger.promotedCount("scope:negative")).toBe(0);
  });
});
