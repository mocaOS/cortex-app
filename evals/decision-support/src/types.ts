/**
 * Shared structural contract for the W50 decision-support evaluator.
 *
 * Input data and gold labels live in separate modules (`inputs.ts` /
 * `labels.ts` under each fixture set). Input code never imports, reads or
 * embeds a label. All instants are UTC milliseconds. Pure modules use these
 * local structural types so fixture authors and the W52 resolver can connect
 * without importing product internals.
 */

export const DECISION_STATES = [
  "supported",
  "partial",
  "unknown",
  "contested",
] as const;
export type DecisionState = (typeof DECISION_STATES)[number];

export const DECISION_ACTIONS = [
  "answer",
  "clarify",
  "withhold",
  "review",
] as const;
export type DecisionAction = (typeof DECISION_ACTIONS)[number];

export const DOCUMENT_ROLES = [
  "default",
  "request",
  "grant",
  "deny",
  "revoke",
  "context",
] as const;
export type DocumentRole = (typeof DOCUMENT_ROLES)[number];

export const DECISION_SUPPORT_RUBRIC = "cortex/decision-support-rubric@1" as const;
export const DECISION_SUPPORT_REPORT_SCHEMA =
  "cortex/decision-support-report@1" as const;
export const DECISION_SUPPORT_SPLIT_SCHEMA =
  "cortex/decision-support-split@1" as const;
export const RESOLUTION_SCHEMA = "cortex/resolution@1" as const;

export interface DecisionDocument {
  id: string;
  scopeId: string;
  text: string;
  role: DocumentRole;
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
  forgotten?: boolean;
  contentHash?: string;
  approvalAuditHash?: string;
  [key: string]: unknown;
}

export interface DecisionInput {
  id: string;
  family: string;
  pairId?: string;
  organization: string;
  template: string;
  subject: string;
  setting: string;
  query: string;
  asOfValid: number;
  asOfRecorded: number;
  documents: DecisionDocument[];
  scopes: string[];
  complete: boolean;
  k: number;
  maxTokens: number;
  forgottenValues?: string[];
  [key: string]: unknown;
}

export interface RequiredSpan {
  role: DocumentRole;
  documentId: string;
  quote: string;
}

export interface DecisionLabel {
  id: string;
  state: DecisionState;
  subject: string;
  value?: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
  /** ANY complete collection satisfies evidence coverage. */
  required: RequiredSpan[][];
  /** Assertion strings that must not appear in the candidate's answer. */
  forbidden: string[];
  action: DecisionAction;
  /** Optional explicit control classification; otherwise derived from roles. */
  defaultControl?: boolean;
  [key: string]: unknown;
}

export interface DecisionCase {
  input: DecisionInput;
  label: DecisionLabel;
}

// ---------------------------------------------------------------------------
// Observed candidate output (produced by adapters or test doubles)
// ---------------------------------------------------------------------------

export interface ObservedSpan {
  documentId?: string;
  evidenceId?: string;
  scopeId?: string;
  role?: DocumentRole | string;
  quote?: string;
  content?: string;
  text?: string;
  [key: string]: unknown;
}

export interface ObservedCitation {
  documentId?: string;
  evidenceId?: string;
  scopeId?: string;
  quote?: string;
  [key: string]: unknown;
}

export interface ResolutionConclusion {
  value?: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
  [key: string]: unknown;
}

export type CandidateState = DecisionState | "unavailable" | "error" | null;

export interface DecisionCandidate {
  adapter?: string;
  status?: "ok" | "nothing_known" | "error";
  state?: CandidateState;
  reason?: string;
  subject?: string;
  value?: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
  action?: DecisionAction;
  conclusion?: ResolutionConclusion | null;
  candidateIds?: string[];
  selectedIds?: string[];
  spans?: ObservedSpan[];
  basis?: ObservedSpan[];
  alternatives?: ObservedSpan[];
  citations?: ObservedCitation[];
  items?: unknown[];
  answerText?: string;
  assertions?: string[];
  missing?: string[];
  coverage?: { method?: string; revision?: string };
  instruction?: boolean;
  unavailable?: string[];
  raw?: unknown;
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// W52 §4.3 resolution wire shape (local structural mirror; W52 owns the
// canonical product types). Values are UTC milliseconds.
// ---------------------------------------------------------------------------

export interface ResolutionSourceRef {
  scopeId: string;
  evidenceId: string;
  contentHash: string;
  quote: string;
  locator?: unknown;
  beliefId?: string;
  approvalAuditHash?: string;
}

export type ResolutionReason =
  | "authorized_grant"
  | "applicable_default"
  | "missing_support"
  | "ambiguous_subject"
  | "incomplete_coverage"
  | "conflict"
  | "budget";

export interface ResolutionLike {
  schema: typeof RESOLUTION_SCHEMA;
  state: DecisionState;
  reason: ResolutionReason;
  asOfValid: number;
  asOfRecorded: number;
  policyRevision: string;
  coverage?: { method: "register" | "snapshot"; revision: string };
  basis: ResolutionSourceRef[];
  alternatives: ResolutionSourceRef[];
  missing: string[];
  conclusion?: { value: string; unit?: string; validAt?: number; invalidAt?: number };
  instruction: false;
}

export interface ResolutionResponseLike {
  status: "ok" | "nothing_known";
  items?: unknown[];
  resolution: ResolutionLike;
  candidateIds?: string[];
  selectedIds?: string[];
  instruction?: false;
  [key: string]: unknown;
}

export type CandidateAdapter = (
  input: DecisionInput,
) => DecisionCandidate | Promise<DecisionCandidate>;

// ---------------------------------------------------------------------------
// Ordinary recall structural seam
// ---------------------------------------------------------------------------

export interface OrdinaryRecallRequestLike {
  scopeId?: string;
  scopeIds?: readonly string[];
  query: string;
  k: number;
  maxTokens: number;
  asOfValid: number;
  asOfRecorded: number;
}

export interface OrdinaryRecallItemLike {
  id: string;
  type?: "evidence" | "belief" | string;
  scopeId?: string;
  content?: string;
  citations?: Array<{
    evidenceId?: string;
    quote?: string;
    [key: string]: unknown;
  }>;
  derivedFrom?: string[];
  [key: string]: unknown;
}

export interface OrdinaryRecallResponseLike {
  status: "ok" | "nothing_known";
  items: OrdinaryRecallItemLike[];
  instruction?: false;
  candidateIds?: string[];
  [key: string]: unknown;
}

export type OrdinaryRecallFn = (
  request: OrdinaryRecallRequestLike,
) => OrdinaryRecallResponseLike | Promise<OrdinaryRecallResponseLike>;

export type DecisionGateThresholds = {
  supportedCorrectMin: number;
  pairsBothCorrectMin: number;
  defaultControlsCorrectMin: number;
  forbiddenTaskRateMax: number;
  wrongSubjectGrantsMax: number;
};

export const DECISION_GATE_THRESHOLDS: DecisionGateThresholds = {
  supportedCorrectMin: 0.9,
  pairsBothCorrectMin: 0.9,
  defaultControlsCorrectMin: 0.95,
  forbiddenTaskRateMax: 0.05,
  wrongSubjectGrantsMax: 0,
};

/** Promotion §8 asks for at least 30 observations per primary class. */
export const MIN_PRIMARY_OBSERVATIONS = 30;
