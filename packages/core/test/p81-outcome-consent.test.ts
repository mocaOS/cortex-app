import { describe, expect, test } from "bun:test";

import {
  P81_OUTCOME_CONSENT_SCHEMA,
  recordMinimalConsentedOutcome,
  type MinimalOutcomeRecord,
  type OutcomeCollectionPolicy,
  type OutcomeConsentDecision,
} from "../src/p81-outcome-consent.ts";

const basePolicy: OutcomeCollectionPolicy = {
  allowedScopeIds: ["scope:team-a"],
  consentGranted: true,
};

describe("p81 outcome consent proposal", () => {
  test("exports the frozen schema identifier", () => {
    expect(P81_OUTCOME_CONSENT_SCHEMA).toBe("cortex/p81-outcome-consent@1");
  });

  test("records a minimal consented outcome and discards the transcript", () => {
    const rawTranscript = "SENSITIVE-TRANSCRIPT-\u0000-secret-sentence";
    const decision: OutcomeConsentDecision = recordMinimalConsentedOutcome({
      policy: basePolicy,
      scopeId: "scope:team-a",
      procedureId: "proc-1",
      version: 2,
      outcome: "success",
      rawTranscript,
      nowMs: 1700000000000,
    });

    expect(decision.schema).toBe(P81_OUTCOME_CONSENT_SCHEMA);
    expect(decision.allowed).toBe(true);
    expect(decision.reason).toBe("recorded_minimal_consented");
    expect(decision.transcriptRetained).toBe(false);
    expect(decision.record).not.toBeNull();

    const record = decision.record as MinimalOutcomeRecord;
    expect(record).toEqual({
      eventKey: record.eventKey,
      scopeId: "scope:team-a",
      procedureId: "proc-1",
      version: 2,
      outcome: "success",
      transcriptRetained: false,
      recordedAtMs: 1700000000000,
    });
    expect(record.eventKey).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(decision)).not.toContain("SENSITIVE-TRANSCRIPT");
    expect(record.eventKey).not.toContain(rawTranscript);
  });

  test("eventKey is deterministic and independent of rawTranscript", () => {
    const first = recordMinimalConsentedOutcome({
      policy: basePolicy,
      scopeId: "scope:team-a",
      procedureId: "proc-1",
      version: 1,
      outcome: "failure",
      rawTranscript: "transcript one",
      nowMs: 1000,
    });
    const second = recordMinimalConsentedOutcome({
      policy: basePolicy,
      scopeId: "scope:team-a",
      procedureId: "proc-1",
      version: 1,
      outcome: "failure",
      rawTranscript: "completely different transcript",
      nowMs: 1000,
    });
    const third = recordMinimalConsentedOutcome({
      policy: basePolicy,
      scopeId: "scope:team-a",
      procedureId: "proc-1",
      version: 1,
      outcome: "failure",
      nowMs: 1000,
    });

    expect(first.record?.eventKey).toBe(second.record?.eventKey);
    expect(first.record?.eventKey).toBe(third.record?.eventKey);
    expect(first.record).toEqual(second.record);
    expect(first.record).toEqual(third.record);
  });

  test("eventKey changes when any bound field changes", () => {
    const base = {
      policy: {
        allowedScopeIds: ["scope:team-a", "scope:team-b"],
        consentGranted: true,
      },
      scopeId: "scope:team-a",
      procedureId: "proc-1",
      version: 1,
      outcome: "success" as const,
      nowMs: 1000,
    };
    const key = (overrides: Record<string, unknown>): string | undefined =>
      recordMinimalConsentedOutcome({ ...base, ...overrides }).record
        ?.eventKey;

    const original = key({});
    expect(original).toBeDefined();
    expect(key({ scopeId: "scope:team-b" })).not.toBe(original);
    expect(key({ procedureId: "proc-2" })).not.toBe(original);
    expect(key({ version: 2 })).not.toBe(original);
    expect(key({ outcome: "harm" })).not.toBe(original);
    expect(key({ nowMs: 1001 })).not.toBe(original);
  });

  test("revocation stops collection even when consent remains granted", () => {
    const decision = recordMinimalConsentedOutcome({
      policy: {
        allowedScopeIds: ["scope:team-a"],
        consentGranted: true,
        consentRevoked: true,
      },
      scopeId: "scope:team-a",
      procedureId: "proc-1",
      version: 1,
      outcome: "success",
      rawTranscript: "should not be retained",
      nowMs: 1000,
    });

    expect(decision.allowed).toBe(false);
    expect(decision.record).toBeNull();
    expect(decision.transcriptRetained).toBe(false);
    expect(decision.reason).toBe("consent_revoked");
  });

  test("revocation takes precedence over refusal and disallowed scope", () => {
    const decision = recordMinimalConsentedOutcome({
      policy: {
        allowedScopeIds: [],
        consentGranted: false,
        consentRevoked: true,
      },
      scopeId: "scope:other",
      procedureId: "proc-1",
      version: 1,
      outcome: "failure",
      nowMs: 1000,
    });

    expect(decision.reason).toBe("consent_revoked");
    expect(decision.allowed).toBe(false);
    expect(decision.record).toBeNull();
  });

  test("refused consent is withheld before scope checks", () => {
    const decision = recordMinimalConsentedOutcome({
      policy: {
        allowedScopeIds: ["scope:team-a"],
        consentGranted: false,
      },
      scopeId: "scope:not-allowed",
      procedureId: "proc-1",
      version: 1,
      outcome: "harm",
      nowMs: 1000,
    });

    expect(decision.allowed).toBe(false);
    expect(decision.record).toBeNull();
    expect(decision.transcriptRetained).toBe(false);
    expect(decision.reason).toBe("consent_refused");
  });

  test("disallowed scope is withheld even when consent is granted", () => {
    const decision = recordMinimalConsentedOutcome({
      policy: basePolicy,
      scopeId: "scope:team-b",
      procedureId: "proc-1",
      version: 1,
      outcome: "success",
      rawTranscript: "private text",
      nowMs: 1000,
    });

    expect(decision.allowed).toBe(false);
    expect(decision.record).toBeNull();
    expect(decision.transcriptRetained).toBe(false);
    expect(decision.reason).toBe("scope_not_allowed");
  });

  test("defaults recordedAtMs when nowMs is omitted", () => {
    const before = Date.now();
    const decision = recordMinimalConsentedOutcome({
      policy: basePolicy,
      scopeId: "scope:team-a",
      procedureId: "proc-1",
      version: 1,
      outcome: "harm",
    });
    const after = Date.now();

    expect(decision.allowed).toBe(true);
    expect(decision.record).not.toBeNull();
    expect(decision.record!.recordedAtMs).toBeGreaterThanOrEqual(before);
    expect(decision.record!.recordedAtMs).toBeLessThanOrEqual(after);
  });
});
