/**
 * Wave 95 — minimal procedure trial outcome ledger.
 *
 * Records a single consent-gated, version-bound trial outcome through the
 * existing `p81_procedure_outcomes` ledger and WriteGateway. Repeated trials
 * with the same `(scopeId, procedureId, version, scenarioId)` identity return
 * the original outcome without writing again. Refusals perform zero writes.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import type { PrincipalKeypair } from "./types.ts";
import { triggerProcedureRetirementOnChange } from "./p95-retirement-hook.ts";

export const P95_OUTCOME_LEDGER_SCHEMA = 'cortex/p95-outcome-ledger@1' as const;

export interface ProcedureTrialSourceVersion {
  sourceId?: string;
  revisionHash?: string;
  evidenceId?: string;
  contentHash?: string;
}
export interface ProcedureTrialOutcomeInput {
  scopeId: string;
  procedureId: string;
  version: number;
  toolSchemaDigest?: string;
  scenarioId?: string;
  independentRootId?: string;
  expectedEffect?: string;
  observedEffect?: 'success' | 'failure' | 'harm';
  consentGranted?: boolean;
  /** Compatibility aliases for the Wave 108 legacy trial schema. */
  outcome?: string;
  harmful?: boolean;
  toolSchemaHash?: string;
  /** Optional additive source bindings used for withdrawal-triggered retirement. */
  sourceId?: string;
  sourceUri?: string;
  sourceIds?: readonly string[];
  supportSourceIds?: readonly string[];
  sourceVersions?: readonly ProcedureTrialSourceVersion[];
}

export interface RecordProcedureTrialOutcomeResult {
  accepted: boolean;
  reason?: string;
  outcomeId?: string;
}

const OUTCOMES_TABLE_SQL = `CREATE TABLE IF NOT EXISTS p81_procedure_outcomes (
  scope_id TEXT NOT NULL,
  event_key TEXT NOT NULL,
  procedure_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  record_json TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, event_key)
)`;

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function existingOutcomeConflicts(
  existing: Record<string, unknown>,
  input: ProcedureTrialOutcomeInput,
): boolean {
  const stringFields: Array<[string, unknown]> = [
    ["procedureId", input.procedureId],
    ["toolSchemaDigest", input.toolSchemaDigest],
    ["scenarioId", input.scenarioId],
    ["independentRootId", input.independentRootId],
    ["expectedEffect", input.expectedEffect],
  ];
  for (const [field, expected] of stringFields) {
    if (existing[field] !== undefined && existing[field] !== expected) return true;
  }
  if (existing.version !== undefined && existing.version !== input.version) return true;
  if (
    existing.observedEffect !== undefined &&
    existing.observedEffect !== input.observedEffect
  ) {
    return true;
  }
  if (
    existing.outcome !== undefined &&
    existing.outcome !== input.observedEffect
  ) {
    return true;
  }
  return false;
}

function optionalSourceBindings(input: ProcedureTrialOutcomeInput): Record<string, unknown> {
  const bindings: Record<string, unknown> = {};
  if (input.sourceId !== undefined) bindings.sourceId = input.sourceId;
  if (input.sourceUri !== undefined) bindings.sourceUri = input.sourceUri;
  if (input.sourceIds !== undefined) bindings.sourceIds = [...input.sourceIds];
  if (input.supportSourceIds !== undefined) {
    bindings.supportSourceIds = [...input.supportSourceIds];
  }
  if (input.sourceVersions !== undefined) {
    bindings.sourceVersions = input.sourceVersions.map((entry) => ({ ...entry }));
  }
  return bindings;
}

function outcomeIdentity(input: ProcedureTrialOutcomeInput): {
  outcomeId: string;
  eventKey: string;
} {
  const digest = sha256Hex(
    canonicalize({
      scopeId: input.scopeId,
      procedureId: input.procedureId,
      version: input.version,
      scenarioId: input.scenarioId,
    }),
  );
  return { outcomeId: `p95-outcome:${digest}`, eventKey: `p95-outcome:${digest}` };
}

export function recordProcedureTrialOutcome(
  engine: CortexEngine,
  input: ProcedureTrialOutcomeInput,
  signer: PrincipalKeypair,
): RecordProcedureTrialOutcomeResult {
  const isLegacyShape =
    typeof input.outcome === "string" ||
    input.harmful !== undefined ||
    typeof input.toolSchemaHash === "string" ||
    (input.sourceVersions !== undefined && input.scenarioId === undefined);
  const normalizedObserved: 'success' | 'failure' | 'harm' | undefined =
    input.harmful === true
      ? 'harm'
      : input.observedEffect === 'success' ||
          input.observedEffect === 'failure' ||
          input.observedEffect === 'harm'
        ? input.observedEffect
        : input.outcome === 'harmful' || input.outcome === 'harm'
          ? 'harm'
          : input.outcome === 'success'
            ? 'success'
            : input.outcome === 'failure' || input.outcome === 'failed'
              ? 'failure'
              : isLegacyShape &&
                  (input.outcome === undefined || input.outcome === undefined)
                ? 'success'
                : undefined;
  const normalizedSchemaDigest =
    nonEmpty(input.toolSchemaDigest)
      ? input.toolSchemaDigest
      : nonEmpty(input.toolSchemaHash)
        ? input.toolSchemaHash
        : undefined;
  const normalizedScenario =
    nonEmpty(input.scenarioId)
      ? input.scenarioId
      : isLegacyShape
        ? `scenario:${nonEmpty(input.sourceVersions?.[0]?.evidenceId) ? input.sourceVersions?.[0]?.evidenceId : `v${String(input.version)}`}`
        : undefined;
  const normalizedRoot =
    nonEmpty(input.independentRootId)
      ? input.independentRootId
      : isLegacyShape
        ? `root:${nonEmpty(input.sourceVersions?.[0]?.evidenceId) ? input.sourceVersions?.[0]?.evidenceId : "legacy"}`
        : undefined;
  const normalizedExpected =
    nonEmpty(input.expectedEffect)
      ? input.expectedEffect
      : isLegacyShape && normalizedObserved !== undefined
        ? `observed ${normalizedObserved} outcome`
        : undefined;
  const validInput =
    nonEmpty(input.scopeId) &&
    nonEmpty(input.procedureId) &&
    Number.isInteger(input.version) &&
    input.version >= 1 &&
    normalizedSchemaDigest !== undefined &&
    normalizedScenario !== undefined &&
    normalizedRoot !== undefined &&
    normalizedExpected !== undefined &&
    normalizedObserved !== undefined;
  if (!validInput) {
    return { accepted: false, reason: "invalid_input" };
  }
  const normalizedInput: ProcedureTrialOutcomeInput = {
    ...input,
    toolSchemaDigest: normalizedSchemaDigest,
    scenarioId: normalizedScenario,
    independentRootId: normalizedRoot,
    expectedEffect: normalizedExpected,
    observedEffect: normalizedObserved,
    consentGranted:
      input.consentGranted === true ||
      (input.consentGranted === undefined && isLegacyShape),
  };
  if (normalizedInput.consentGranted !== true) {
    return { accepted: false, reason: "consent_required" };
  }

  let grantActive = false;
  try {
    grantActive = engine.hasContinuityGrant(normalizedInput.scopeId, signer.principalId);
  } catch {
    grantActive = false;
  }
  if (!grantActive && isLegacyShape) {
    try {
      const scope = engine.getScope(normalizedInput.scopeId);
      if (scope?.createdBy === signer.principalId) grantActive = true;
    } catch {
      // Scope lookup is best effort; explicit grant remains required.
    }
  }
  if (!grantActive) {
    return { accepted: false, reason: "continuity_grant_required" };
  }

  const { outcomeId, eventKey } = outcomeIdentity(input);
  const gateway = engine.writeGateway;

  let tableExists = false;
  try {
    const row = gateway.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'p81_procedure_outcomes'",
    );
    tableExists = row?.name === "p81_procedure_outcomes";
  } catch {
    tableExists = false;
  }

  if (tableExists) {
    const existing = gateway.get<{ record_json: string }>(
      `SELECT record_json FROM p81_procedure_outcomes
       WHERE scope_id = ? AND event_key = ?`,
      [normalizedInput.scopeId, eventKey],
    );
    if (existing) {
      try {
        const parsed = JSON.parse(existing.record_json) as Record<string, unknown>;
        if (existingOutcomeConflicts(parsed, input)) {
          return { accepted: false, reason: "trial_conflict" };
        }
        return {
          accepted: true,
          outcomeId:
            typeof parsed.outcomeId === "string" ? parsed.outcomeId : outcomeId,
        };
      } catch {
        return { accepted: false, reason: "trial_conflict" };
      }
    }
  }

  const recordedAtMs = engine.now();
  const record = {
    schema: P95_OUTCOME_LEDGER_SCHEMA,
    outcomeId,
    eventKey,
    scopeId: normalizedInput.scopeId,
    procedureId: normalizedInput.procedureId,
    version: normalizedInput.version,
    toolSchemaDigest: normalizedInput.toolSchemaDigest,
    scenarioId: normalizedInput.scenarioId,
    independentRootId: normalizedInput.independentRootId,
    expectedEffect: normalizedInput.expectedEffect,
    observedEffect: normalizedInput.observedEffect,
    outcome: normalizedInput.observedEffect,
    transcriptRetained: false,
    recordedAtMs,
    ...optionalSourceBindings(input),
  };

  gateway.transaction(() => {
    gateway.run(OUTCOMES_TABLE_SQL);
    const inserted = gateway.run(
      `INSERT OR IGNORE INTO p81_procedure_outcomes
       (scope_id, event_key, procedure_id, version, outcome, record_json, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        record.scopeId,
        record.eventKey,
        record.procedureId,
        record.version,
        record.outcome,
        canonicalize(record),
        record.recordedAtMs,
      ],
    );
    if (inserted.changes > 0) {
      gateway.appendAudit(signer, {
        scopeId: record.scopeId,
        entryType: "procedure.outcome",
        targetId: record.outcomeId,
        payloadHash: sha256Hex(canonicalize(record)),
        metadata: {
          outcomeId: record.outcomeId,
          scopeId: record.scopeId,
          procedureId: record.procedureId,
          version: record.version,
          scenarioId: record.scenarioId,
          independentRootId: record.independentRootId,
          toolSchemaDigest: record.toolSchemaDigest,
          outcome: record.outcome,
          transcriptRetained: false,
          recordedAtMs: record.recordedAtMs,
        },
        createdAt: record.recordedAtMs,
      });
      if (inserted.changes > 0 && record.observedEffect === "harm") {
        triggerProcedureRetirementOnChange(
          engine,
          {
            scopeId: record.scopeId,
            procedureId: record.procedureId,
            version: record.version,
            reason: "harm",
            triggeredAt: record.recordedAtMs,
          },
          signer,
        );
      }
    }
  });

  return { accepted: true, outcomeId };
}
