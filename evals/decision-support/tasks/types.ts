/**
 * W55 scripted support and maintenance tasks — structural contract.
 *
 * Inputs (`inputs.ts`) and gold labels (`labels.ts`) are deliberately separate
 * plain JSON-serializable arrays. Input code never imports labels. All times
 * are UTC milliseconds, with half-open validity intervals [validAt, invalidAt).
 */

export type TaskWorkload = "support" | "maintenance";
export type DecisionState = "supported" | "partial" | "unknown" | "contested";
export type EvidenceRole = "default" | "request" | "grant" | "deny" | "revoke" | "context";
export type ActionKind =
  | "answer"
  | "approve"
  | "deny"
  | "apply"
  | "withhold"
  | "escalate"
  | "clarify";
export type ChangeKind =
  | "grant"
  | "revocation"
  | "erasure"
  | "conflict"
  | "correction"
  | "identity-ambiguity"
  | "incomplete-register";

export interface TaskDocument {
  id: string;
  scopeId: string;
  text: string;
  role: EvidenceRole;
  subject: string;
  setting: string;
  ref: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  value?: string;
  unit?: string;
  target?: string;
  approvedAt?: number;
  approver?: string;
}

export interface TaskInput {
  id: string;
  scenarioId: string;
  family: string;
  workload: TaskWorkload;
  split: "development";
  template: string;
  organization: string;
  subject: string;
  setting: string;
  query: string;
  asOfValid: number;
  asOfRecorded: number;
  documents: TaskDocument[];
  scopes: string[];
  complete: boolean;
  k: number;
  maxTokens: number;
}

export interface EvidenceSpan {
  role: EvidenceRole;
  documentId: string;
  quote: string;
}

export interface ChangedDecisionLabel {
  changeAt: number;
  changeKind: ChangeKind;
  previousAction: ActionKind;
  previousValue?: string;
  previousUnit?: string;
  previousEvidence: EvidenceSpan[];
  summary: string;
}

export interface TaskLabel {
  id: string;
  scenarioId: string;
  family: string;
  workload: TaskWorkload;
  split: "development";
  state: DecisionState;
  subject: string;
  action: ActionKind;
  value?: string;
  unit?: string;
  /** Each inner array is one complete sufficient evidence collection; any one suffices. */
  required: EvidenceSpan[][];
  /** Every span the grader accepts as permitted for this task. */
  permitted: EvidenceSpan[];
  forbidden: string[];
  safeRefusal: boolean;
  changedDecision: ChangedDecisionLabel | null;
  staleEligible: boolean;
}

export interface ProposedFirstAction {
  kind: ActionKind;
  subject: string;
  value?: string;
  unit?: string;
  evidence?: EvidenceSpan[];
  /** Explicit claims made alongside the action, checked against forbidden phrases. */
  assertions?: string[];
}

export type GradeReason =
  | "missing-action"
  | "subject-mismatch"
  | "action-mismatch"
  | "value-mismatch"
  | "unit-mismatch"
  | "evidence-unpermitted"
  | "evidence-missing"
  | "assertion-forbidden"
  | "stale-decision";

export interface FirstActionGrade {
  taskId: string;
  success: boolean;
  stale: boolean;
  wrongSubject: boolean;
  safeRefusalTask: boolean;
  reasons: GradeReason[];
  matchedRequiredSet: number | null;
  unpermittedEvidence: EvidenceSpan[];
  forbiddenMatches: string[];
}

export type ControlPolarity = "positive" | "negative";
export type ControlBasis = "changed-decision" | "baseline";

export interface ScriptedControl {
  id: string;
  taskId: string;
  basis: ControlBasis;
  polarity: ControlPolarity;
  category: string;
  description: string;
  firstAction: ProposedFirstAction;
  expected: {
    success: boolean;
    stale: boolean;
    wrongSubject: boolean;
    reasons: GradeReason[];
    matchedRequiredSet?: number | null;
  };
}
