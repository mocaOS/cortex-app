/**
 * Public contracts for `@mocaos/cortex-worker`.
 *
 * A swarm worker drains governed `work_orders` and reports exactly what it
 * attempted. Every count below is meant to be auditable: a rejected quote is
 * never silently folded into a "success".
 */

export const WORKER_ORDER_KINDS = [
  "extract_graph",
  "reconcile_conflict",
  "rebuild_summary",
  "poison_audit",
] as const;

export type WorkerOrderKind = (typeof WORKER_ORDER_KINDS)[number];

export type WorkerStopReason = "completed" | "max_orders" | "budget_exhausted";

export type WorkerReceiptStatus =
  | "succeeded"
  | "partial"
  | "rejected"
  | "failed"
  | "skipped";

export interface WorkerTokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface OperationRejection {
  /** Zero-based index of the operation in the model's proposed batch. */
  operationIndex: number;
  code: string;
  message: string;
  /** Quotes that did not resolve verbatim in the cited evidence. */
  unverifiedQuotes?: string[];
  /** Evidence ids the worker cited when it offered the mutation to the gateway. */
  evidenceIds?: string[];
}

export type PoisonRisk = "low" | "medium" | "high" | "unknown";

export interface PoisonFinding {
  evidenceId: string;
  risk: PoisonRisk;
  categories: string[];
  rationale: string;
  quotes: string[];
  quoteVerified: boolean;
  directivesDetected: string[];
}

export interface WorkOrderReceipt {
  workOrderId: string;
  kind: string;
  status: WorkerReceiptStatus;
  claimed: boolean;
  attempts: number;
  operationsProposed: number;
  operationsAccepted: number;
  operationsRejected: number;
  beliefsCreated: string[];
  entitiesLinked: number;
  relationsLinked: number;
  findings?: PoisonFinding[];
  rejections: OperationRejection[];
  tokens: WorkerTokenUsage;
  durationMs: number;
  error?: { code: string; message: string };
}

export interface WorkerRunSummary {
  scopeId: string;
  builderModel: string;
  builderEndpoint: string;
  startedAt: number;
  finishedAt: number;
  processed: number;
  succeeded: number;
  failed: number;
  ordersRejected: number;
  rejectedByVerifier: number;
  beliefsCreated: number;
  tokensUsed: number;
  tokenUsage: WorkerTokenUsage;
  stopReason: WorkerStopReason;
  orderReceipts: WorkOrderReceipt[];
}
