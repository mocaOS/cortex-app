export const P81_RETIREMENT_SCHEMA = 'cortex/p81-procedure-retirement@1' as const;

export type RetirementTriggerKind =
  | 'source_drift'
  | 'contested'
  | 'source_removed'
  | 'harm'
  | 'precondition_changed';

export interface ProcedureLifecycleState {
  procedureId: string;
  scopeId: string;
  status: 'active' | 'retired' | 'withheld';
  supportSourceIds: readonly string[];
}

export interface RetirementTriggerEvent {
  eventId: string;
  procedureId?: string;
  /** Additive Wave 108 scope binding; omitted legacy events stay unscoped. */
  scopeId?: string;
  /** Additive Wave 108 version binding; omitted legacy events stay procedure-wide. */
  version?: number;
  sourceId?: string;
  kind: RetirementTriggerKind;
  recordedAtMs: number;
  reviewedReactivationEvidenceId?: string | null;
}

export interface RetirementTransitionResult {
  schema: typeof P81_RETIREMENT_SCHEMA;
  retiredProcedureIds: string[];
  retainedSiblingIds: string[];
  requiresReviewedReactivation: boolean;
}

export interface RestartPersistenceCheck {
  schema: typeof P81_RETIREMENT_SCHEMA;
  procedureId: string;
  activeAfterRestart: boolean;
  staleResurrectionBlocked: boolean;
  reason: string;
}

export function applyProcedureRetirementTriggers(
  procedures: readonly ProcedureLifecycleState[],
  triggers: readonly RetirementTriggerEvent[],
): RetirementTransitionResult {
  const retiredProcedureIds: string[] = [];
  const retainedSiblingIds: string[] = [];

  for (const procedure of procedures) {
    const triggered = triggers.some(
      (trigger) =>
        trigger.procedureId === procedure.procedureId ||
        (trigger.sourceId !== undefined &&
          procedure.supportSourceIds.includes(trigger.sourceId)),
    );

    if (triggered) {
      if (!retiredProcedureIds.includes(procedure.procedureId)) {
        retiredProcedureIds.push(procedure.procedureId);
      }
    } else if (
      procedure.status === 'active' &&
      !retainedSiblingIds.includes(procedure.procedureId)
    ) {
      retainedSiblingIds.push(procedure.procedureId);
    }
  }

  return {
    schema: P81_RETIREMENT_SCHEMA,
    retiredProcedureIds,
    retainedSiblingIds,
    requiresReviewedReactivation: retiredProcedureIds.length > 0,
  };
}

function hasReviewedReactivationEvidence(event: RetirementTriggerEvent): boolean {
  return (
    typeof event.reviewedReactivationEvidenceId === 'string' &&
    event.reviewedReactivationEvidenceId.trim().length > 0
  );
}

export function verifyPostRestartRetirementPersistence(
  persistedEvents: readonly RetirementTriggerEvent[],
  procedureId: string,
  version?: number,
): RestartPersistenceCheck {
  const ordered = persistedEvents
    .filter((event) => event.procedureId === procedureId)
    .filter(
      (event) =>
        version === undefined ||
        event.version === undefined ||
        !Number.isInteger(event.version) ||
        event.version === version,
    )
    .slice()
    .sort((a, b) => {
      if (a.recordedAtMs !== b.recordedAtMs) {
        return a.recordedAtMs - b.recordedAtMs;
      }
      if (a.eventId < b.eventId) return -1;
      if (a.eventId > b.eventId) return 1;
      return 0;
    });

  let retired = false;
  let reactivated = false;

  for (const event of ordered) {
    if (hasReviewedReactivationEvidence(event)) {
      if (retired) {
        reactivated = true;
      }
    } else {
      retired = true;
      reactivated = false;
    }
  }

  if (!retired) {
    return {
      schema: P81_RETIREMENT_SCHEMA,
      procedureId,
      activeAfterRestart: true,
      staleResurrectionBlocked: false,
      reason: 'no_retirement_trigger_observed',
    };
  }

  if (reactivated) {
    return {
      schema: P81_RETIREMENT_SCHEMA,
      procedureId,
      activeAfterRestart: true,
      staleResurrectionBlocked: false,
      reason: 'reactivated_after_review',
    };
  }

  return {
    schema: P81_RETIREMENT_SCHEMA,
    procedureId,
    activeAfterRestart: false,
    staleResurrectionBlocked: true,
    reason: 'retired_awaiting_reviewed_reactivation',
  };
}
