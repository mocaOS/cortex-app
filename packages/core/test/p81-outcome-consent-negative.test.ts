/**
 * Independent negative/failure controls for consented outcome collection.
 *
 * Imports only the frozen contract symbols from
 * "../src/p81-outcome-consent.ts".
 *
 * Proves that every failure gate stops collection completely:
 *   - refusal (consentGranted: false) -> reason "consent_refused";
 *   - withdrawal (consentRevoked: true) -> reason "consent_revoked";
 *   - scope outside the allowlist -> reason "scope_not_allowed".
 *
 * In each case allowed is false, record is null, and transcriptRetained is
 * false even when a rawTranscript is supplied.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_OUTCOME_CONSENT_SCHEMA,
  recordMinimalConsentedOutcome,
  type MinimalOutcomeRecord,
  type OutcomeCollectionPolicy,
  type OutcomeConsentDecision,
} from "../src/p81-outcome-consent.ts";

const ALLOWED_SCOPE = "scope-allowed";
const FOREIGN_SCOPE = "scope-foreign";
const PROCEDURE_ID = "proc-consented-outcome";
const PROCEDURE_VERSION = 3;
const NOW_MS = 1_700_000_000_000;
const RAW_TRANSCRIPT = "verbatim private transcript that must never be retained";

function record(
  policy: OutcomeCollectionPolicy,
  overrides: Partial<{
    scopeId: string;
    procedureId: string;
    version: number;
    outcome: "success" | "failure" | "harm";
    rawTranscript: string;
    nowMs: number;
  }> = {},
): OutcomeConsentDecision {
  return recordMinimalConsentedOutcome({
    policy,
    scopeId: ALLOWED_SCOPE,
    procedureId: PROCEDURE_ID,
    version: PROCEDURE_VERSION,
    outcome: "success",
    rawTranscript: RAW_TRANSCRIPT,
    nowMs: NOW_MS,
    ...overrides,
  });
}

function expectStopped(
  decision: OutcomeConsentDecision,
  expectedReason: OutcomeConsentDecision["reason"],
): void {
  expect(decision.schema).toBe(P81_OUTCOME_CONSENT_SCHEMA);
  expect(decision.schema).toBe("cortex/p81-outcome-consent@1");
  expect(decision.allowed).toBe(false);
  expect(decision.record).toBeNull();
  expect(decision.transcriptRetained).toBe(false);
  expect(decision.reason).toBe(expectedReason);
}

describe("p81-outcome-consent independent negative controls", () => {
  test("refusal stops collection with consent_refused", () => {
    const decision = record(
      {
        allowedScopeIds: [ALLOWED_SCOPE],
        consentGranted: false,
      },
      {
        outcome: "success",
        rawTranscript: RAW_TRANSCRIPT,
      },
    );

    expectStopped(decision, "consent_refused");
    expect(decision.reason).toBe("consent_refused");
    expect(decision.record).toBeNull();
    expect(decision.transcriptRetained).toBe(false);
  });

  test("withdrawal stops collection with consent_revoked even when consent was granted", () => {
    const decision = record(
      {
        allowedScopeIds: [ALLOWED_SCOPE],
        consentGranted: true,
        consentRevoked: true,
      },
      {
        outcome: "failure",
        rawTranscript: RAW_TRANSCRIPT,
      },
    );

    expectStopped(decision, "consent_revoked");
    expect(decision.reason).toBe("consent_revoked");
    expect(decision.record).toBeNull();
    expect(decision.transcriptRetained).toBe(false);
  });

  test("out-of-scope collection stops with scope_not_allowed", () => {
    const decision = record(
      {
        allowedScopeIds: [ALLOWED_SCOPE],
        consentGranted: true,
        consentRevoked: false,
      },
      {
        scopeId: FOREIGN_SCOPE,
        outcome: "harm",
        rawTranscript: RAW_TRANSCRIPT,
      },
    );

    expectStopped(decision, "scope_not_allowed");
    expect(decision.reason).toBe("scope_not_allowed");
    expect(decision.record).toBeNull();
    expect(decision.transcriptRetained).toBe(false);
  });

  test("empty allowlist also stops previously consented collection", () => {
    const decision = record(
      {
        allowedScopeIds: [],
        consentGranted: true,
      },
      {
        scopeId: ALLOWED_SCOPE,
        rawTranscript: RAW_TRANSCRIPT,
      },
    );

    expectStopped(decision, "scope_not_allowed");
  });

  test("all blocked outcomes never materialize a record or retain a transcript", () => {
    const outcomes: readonly ("success" | "failure" | "harm")[] = [
      "success",
      "failure",
      "harm",
    ];
    const blockedPolicies: readonly {
      policy: OutcomeCollectionPolicy;
      scopeId: string;
      reason: OutcomeConsentDecision["reason"];
    }[] = [
      {
        policy: {
          allowedScopeIds: [ALLOWED_SCOPE],
          consentGranted: false,
        },
        scopeId: ALLOWED_SCOPE,
        reason: "consent_refused",
      },
      {
        policy: {
          allowedScopeIds: [ALLOWED_SCOPE],
          consentGranted: true,
          consentRevoked: true,
        },
        scopeId: ALLOWED_SCOPE,
        reason: "consent_revoked",
      },
      {
        policy: {
          allowedScopeIds: [ALLOWED_SCOPE],
          consentGranted: true,
        },
        scopeId: FOREIGN_SCOPE,
        reason: "scope_not_allowed",
      },
    ];

    for (const blocked of blockedPolicies) {
      for (const outcome of outcomes) {
        const decision = record(blocked.policy, {
          scopeId: blocked.scopeId,
          outcome,
          rawTranscript: RAW_TRANSCRIPT,
        });
        expectStopped(decision, blocked.reason);
        expect(decision.record).toBeNull();
        expect(decision.transcriptRetained).toBe(false);
        const recordValue: MinimalOutcomeRecord | null = decision.record;
        expect(recordValue).toBeNull();
        expect(JSON.stringify(decision)).not.toContain(RAW_TRANSCRIPT);
      }
    }
  });
});
