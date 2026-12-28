import { createHash } from "node:crypto";

export const P81_OUTCOME_CONSENT_SCHEMA = 'cortex/p81-outcome-consent@1' as const;

export interface OutcomeCollectionPolicy {
  allowedScopeIds: readonly string[];
  consentGranted: boolean;
  consentRevoked?: boolean;
}

export interface MinimalOutcomeRecord {
  eventKey: string;
  scopeId: string;
  procedureId: string;
  version: number;
  outcome: "success" | "failure" | "harm";
  transcriptRetained: false;
  recordedAtMs: number;
}

export interface OutcomeConsentDecision {
  schema: typeof P81_OUTCOME_CONSENT_SCHEMA;
  allowed: boolean;
  record: MinimalOutcomeRecord | null;
  transcriptRetained: false;
  reason:
    | "recorded_minimal_consented"
    | "consent_refused"
    | "consent_revoked"
    | "scope_not_allowed";
}

export interface ProcedureOutcomeSourceVersion {
  sourceId: string;
  revisionHash?: string;
}

export interface RecordMinimalConsentedOutcomeInput {
  policy: OutcomeCollectionPolicy;
  scopeId: string;
  procedureId: string;
  version: number;
  outcome: "success" | "failure" | "harm";
  rawTranscript?: string;
  nowMs?: number;
  /** Optional additive source bindings used for withdrawal-triggered retirement. */
  sourceId?: string;
  sourceUri?: string;
  sourceIds?: readonly string[];
  supportSourceIds?: readonly string[];
  sourceVersions?: readonly ProcedureOutcomeSourceVersion[];
}

export function recordMinimalConsentedOutcome(
  input: RecordMinimalConsentedOutcomeInput,
): OutcomeConsentDecision {
  const denied = (
    reason: "consent_revoked" | "consent_refused" | "scope_not_allowed",
  ): OutcomeConsentDecision => ({
    schema: P81_OUTCOME_CONSENT_SCHEMA,
    allowed: false,
    record: null,
    transcriptRetained: false,
    reason,
  });

  // Revocation takes precedence over refusal, and both take precedence over
  // scope checks. A revoked policy can never collect even if still granted.
  if (input.policy.consentRevoked === true) {
    return denied("consent_revoked");
  }
  if (!input.policy.consentGranted) {
    return denied("consent_refused");
  }
  if (!input.policy.allowedScopeIds.includes(input.scopeId)) {
    return denied("scope_not_allowed");
  }

  const recordedAtMs = input.nowMs ?? Date.now();

  // `rawTranscript` is intentionally never referenced beyond this signature:
  // the transcript is discarded before any key or record is constructed.
  const eventKey = createHash("sha256")
    .update(
      JSON.stringify({
        scopeId: input.scopeId,
        procedureId: input.procedureId,
        version: input.version,
        outcome: input.outcome,
        recordedAtMs,
      }),
    )
    .digest("hex");

  const record: MinimalOutcomeRecord = {
    eventKey,
    scopeId: input.scopeId,
    procedureId: input.procedureId,
    version: input.version,
    outcome: input.outcome,
    transcriptRetained: false,
    recordedAtMs,
  };

  return {
    schema: P81_OUTCOME_CONSENT_SCHEMA,
    allowed: true,
    record,
    transcriptRetained: false,
    reason: "recorded_minimal_consented",
  };
}
