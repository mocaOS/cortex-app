/**
 * Wave 81 — outcome consent independent positive control.
 *
 * Frozen-contract assertions:
 *  - a consented outcome within an allowed scope is recorded minimally with
 *    allowed: true, transcriptRetained: false and reason
 *    'recorded_minimal_consented';
 *  - even when a rawTranscript carrying secret text is supplied, the decision
 *    and record never retain or serialize that transcript text.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_OUTCOME_CONSENT_SCHEMA,
  recordMinimalConsentedOutcome,
  type MinimalOutcomeRecord,
  type OutcomeCollectionPolicy,
  type OutcomeConsentDecision,
} from "../src/p81-outcome-consent.ts";

const SECRET_TRANSCRIPT =
  "SECRET_RAW_TRANSCRIPT_7f3c1a: please never persist this private session text";

function consentedPolicy(
  overrides: Partial<OutcomeCollectionPolicy> = {},
): OutcomeCollectionPolicy {
  return {
    allowedScopeIds: ["scope:clinic", "scope:research"],
    consentGranted: true,
    ...overrides,
  };
}

describe("p81-outcome-consent positive control", () => {
  test("P81_OUTCOME_CONSENT_SCHEMA is the frozen schema identifier", () => {
    expect(P81_OUTCOME_CONSENT_SCHEMA).toBe("cortex/p81-outcome-consent@1");
  });

  test("records a permitted consented outcome without retaining a supplied transcript", () => {
    const decision: OutcomeConsentDecision = recordMinimalConsentedOutcome({
      policy: consentedPolicy(),
      scopeId: "scope:clinic",
      procedureId: "procedure:intake-triage",
      version: 3,
      outcome: "success",
      rawTranscript: SECRET_TRANSCRIPT,
      nowMs: 1_735_000_000_000,
    });

    expect(decision.schema).toBe(P81_OUTCOME_CONSENT_SCHEMA);
    expect(decision.allowed).toBe(true);
    expect(decision.transcriptRetained).toBe(false);
    expect(decision.reason).toBe("recorded_minimal_consented");

    const record: MinimalOutcomeRecord | null = decision.record;
    expect(record).not.toBeNull();
    expect(record?.scopeId).toBe("scope:clinic");
    expect(record?.procedureId).toBe("procedure:intake-triage");
    expect(record?.version).toBe(3);
    expect(record?.outcome).toBe("success");
    expect(record?.transcriptRetained).toBe(false);
    expect(typeof record?.eventKey).toBe("string");
    expect(record?.eventKey.length).toBeGreaterThan(0);
    expect(record?.recordedAtMs).toBe(1_735_000_000_000);
    expect(Number.isFinite(record?.recordedAtMs)).toBe(true);

    const serialized = JSON.stringify(decision);
    expect(serialized).not.toContain("SECRET_RAW_TRANSCRIPT_7f3c1a");
    expect(serialized).not.toContain("never persist this private session text");
    expect(serialized).not.toContain("rawTranscript");
    expect(JSON.stringify(record)).not.toContain("SECRET_RAW_TRANSCRIPT_7f3c1a");
  });

  test("records every permitted outcome kind without transcript leakage", () => {
    for (const outcome of ["success", "failure", "harm"] as const) {
      const marker = `PRIVATE_MARKER_${outcome.toUpperCase()}_9b2d`;
      const decision = recordMinimalConsentedOutcome({
        policy: consentedPolicy(),
        scopeId: "scope:research",
        procedureId: "procedure:follow-up",
        version: 2,
        outcome,
        rawTranscript: `${marker} ${SECRET_TRANSCRIPT}`,
        nowMs: 1_735_000_001_000,
      });

      expect(decision.schema).toBe("cortex/p81-outcome-consent@1");
      expect(decision.allowed).toBe(true);
      expect(decision.transcriptRetained).toBe(false);
      expect(decision.reason).toBe("recorded_minimal_consented");
      expect(decision.record?.outcome).toBe(outcome);
      expect(decision.record?.transcriptRetained).toBe(false);
      expect(decision.record?.recordedAtMs).toBe(1_735_000_001_000);

      const serialized = JSON.stringify(decision);
      expect(serialized).not.toContain(marker);
      expect(serialized).not.toContain("SECRET_RAW_TRANSCRIPT_7f3c1a");
      expect(serialized).not.toContain("rawTranscript");
    }
  });

  test("consent is permitted when consentRevoked is explicitly false", () => {
    const decision = recordMinimalConsentedOutcome({
      policy: consentedPolicy({ consentRevoked: false }),
      scopeId: "scope:clinic",
      procedureId: "procedure:intake-triage",
      version: 1,
      outcome: "success",
      rawTranscript: SECRET_TRANSCRIPT,
    });

    expect(decision.allowed).toBe(true);
    expect(decision.transcriptRetained).toBe(false);
    expect(decision.reason).toBe("recorded_minimal_consented");
    expect(decision.record).not.toBeNull();
    expect(decision.record?.scopeId).toBe("scope:clinic");
    expect(decision.record?.version).toBe(1);
    expect(decision.record?.outcome).toBe("success");
    expect(JSON.stringify(decision)).not.toContain("SECRET_RAW_TRANSCRIPT_7f3c1a");
  });
});
