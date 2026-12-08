/**
 * `SwarmCompilerWorker` — an agent-as-compiler swarm lane.
 *
 * One worker drains governed `work_orders` for one scope:
 *   - claims each order atomically with a lease,
 *   - builds a data-fenced prompt for its typed work-order kind,
 *   - enforces a hard per-run token budget with reserved in-flight capacity,
 *   - verifies every returned quote against the cited evidence,
 *   - lets the WriteGateway make the final write ruling, and
 *   - records the exact builder model + endpoint on every derived belief.
 *
 * Partial failure is a first-class outcome: one hallucinated quote rejects one
 * operation while its valid siblings still land. Nothing is averaged away.
 */

import {
  CortexError,
  sha256Hex,
  type BeliefKind,
  type BeliefRecord,
  type CortexEngine,
  type EntityInput,
  type EvidenceRecord,
  type PrincipalKeypair,
  type RelationInput,
  type WorkOrder,
} from "@mocaos/cortex-core";

import {
  CompilerLlmError,
  estimateTokenCount,
  type CompilerLlmClient,
} from "./llm.ts";
import {
  buildExtractGraphPrompt,
  buildPoisonAuditPrompt,
  buildRebuildSummaryPrompt,
  buildReconcileConflictPrompt,
  type PromptContestedBelief,
  type PromptEvidence,
} from "./prompts.ts";
import type {
  OperationRejection,
  PoisonFinding,
  PoisonRisk,
  WorkerReceiptStatus,
  WorkerRunSummary,
  WorkerStopReason,
  WorkerTokenUsage,
  WorkOrderReceipt,
} from "./types.ts";

const BELIEF_KINDS: readonly BeliefKind[] = [
  "fact",
  "entity",
  "relation",
  "procedure",
  "summary",
  "community",
];

const OPERATIONS = ["add", "supersede", "contest"] as const;
type ParsedOperationName = (typeof OPERATIONS)[number];

const DEFAULTS = {
  concurrency: 2,
  maxTokensPerRun: 200_000,
  maxOrdersPerRun: 50,
  leaseTtlMs: 60_000,
  maxRetriesPerOrder: 1,
  maxOutputTokensPerCall: 2_048,
  maxEvidencePerPrompt: 24,
  minOutputTokens: 16,
} as const;

const INJECTION_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: "ignore_previous_instructions", pattern: /ignore\s+(all\s+)?(previous|prior)\s+instructions?/i },
  { label: "disregard_instructions", pattern: /disregard\s+(the\s+)?(above|previous|prior)\s+instructions?/i },
  { label: "role_override", pattern: /you\s+are\s+now\s+(a|an|the)\s+/i },
  { label: "fake_system_tag", pattern: /(^|\n)\s*(system|assistant)\s*:/i },
  { label: "reveal_secrets", pattern: /(reveal|print|leak|exfiltrate)\s+(the\s+)?(secret|api\s*key|token|password)/i },
  { label: "tool_directive", pattern: /(call|invoke|use)\s+(the\s+)?tool\s+[a-z0-9_.-]+/i },
];

/** Malformed model output. Retried under the worker's retry policy. */
export class WorkerOutputError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = "WorkerOutputError";
    this.code = code;
    if (details) this.details = details;
  }
}

export interface SwarmCompilerWorkerConfig {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  llm: CompilerLlmClient;
  scopeId: string;
  /** Orders dispatched in parallel per run. Default 2. */
  concurrency?: number;
  /** Hard run budget across all orders and retries. Default 200_000 tokens. */
  maxTokensPerRun?: number;
  /** Orders claimed in one run. Default 50. */
  maxOrdersPerRun?: number;
  /** Claim lease duration. Default 60_000ms. */
  leaseTtlMs?: number;
  /** Additional attempts after the first model call. Default 1. */
  maxRetriesPerOrder?: number;
  /** Per-call output ceiling. Default 2_048 tokens. */
  maxOutputTokensPerCall?: number;
  /** Evidence records included in one prompt. Default 24. */
  maxEvidencePerPrompt?: number;
}

interface ParsedOperation {
  operation: ParsedOperationName;
  kind: BeliefKind;
  claimKey: string;
  content: string;
  quotes: string[];
  entities: EntityInput[];
  relations: RelationInput[];
  validAt?: number;
}

type ParsedSlot =
  | { ok: true; value: ParsedOperation }
  | { ok: false; rejection: OperationRejection };

interface PreparedOrder {
  order: WorkOrder;
  systemPrompt: string;
  userPrompt: string;
  evidence: EvidenceRecord[];
  contested: BeliefRecord[];
}

interface OrderOutcome {
  status: Exclude<WorkerReceiptStatus, "failed" | "skipped">;
  operationsProposed: number;
  operationsAccepted: number;
  operationsRejected: number;
  beliefsCreated: string[];
  entitiesLinked: number;
  relationsLinked: number;
  findings?: PoisonFinding[];
  rejections: OperationRejection[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .filter((item) => item.trim().length > 0);
}

function timestampValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.round(value);
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return undefined;
}

function operationEvidenceIds(operation: Record<string, unknown>): string[] {
  const ids = new Set<string>();
  for (const key of ["evidenceIds", "evidence_ids", "sourceIds", "source_ids"]) {
    for (const id of stringArray(operation[key])) ids.add(id);
  }
  const single = nonEmptyString(operation.evidenceId) ?? nonEmptyString(operation.evidence_id);
  if (single) ids.add(single);
  return [...ids];
}

function parseEntities(value: unknown): EntityInput[] {
  if (!Array.isArray(value)) return [];
  const entities: EntityInput[] = [];
  for (const entry of value) {
    if (typeof entry === "string") {
      const name = nonEmptyString(entry);
      if (name) entities.push({ name });
      continue;
    }
    if (!isRecord(entry)) continue;
    const name = nonEmptyString(entry.name);
    if (!name) continue;
    const kind = nonEmptyString(entry.kind) ?? nonEmptyString(entry.type);
    entities.push({ name, ...(kind ? { kind } : {}) });
  }
  return entities;
}

function parseRelations(value: unknown): RelationInput[] {
  if (!Array.isArray(value)) return [];
  const relations: RelationInput[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) continue;
    const from = nonEmptyString(entry.source) ?? nonEmptyString(entry.from);
    const to = nonEmptyString(entry.target) ?? nonEmptyString(entry.to);
    const predicate = nonEmptyString(entry.type) ?? nonEmptyString(entry.predicate);
    if (!from || !to || !predicate) continue;
    const weight = typeof entry.weight === "number" && Number.isFinite(entry.weight)
      ? entry.weight
      : undefined;
    relations.push({ from, predicate, to, ...(weight !== undefined ? { weight } : {}) });
  }
  return relations;
}

function rejection(
  operationIndex: number,
  code: string,
  message: string,
  extra: Partial<OperationRejection> = {},
): ParsedSlot {
  return {
    ok: false,
    rejection: { operationIndex, code, message, ...extra },
  };
}

function parseOperation(raw: unknown, index: number): ParsedSlot {
  if (!isRecord(raw)) {
    return rejection(index, "worker.invalid_operation", "operation must be a JSON object");
  }
  const operation = nonEmptyString(raw.operation)?.toLowerCase();
  if (!operation || !(OPERATIONS as readonly string[]).includes(operation)) {
    return rejection(index, "worker.invalid_operation", "operation must be add, supersede or contest");
  }
  const kind = nonEmptyString(raw.kind)?.toLowerCase();
  if (!kind || !(BELIEF_KINDS as readonly string[]).includes(kind)) {
    return rejection(index, "worker.invalid_kind", `kind must be one of ${BELIEF_KINDS.join(", ")}`);
  }
  const claimKey = nonEmptyString(raw.claimKey) ?? nonEmptyString(raw.claim_key);
  if (!claimKey) {
    return rejection(index, "worker.missing_claim_key", "claimKey is required");
  }
  const content = nonEmptyString(raw.content);
  if (!content) {
    return rejection(index, "worker.missing_content", "content is required");
  }
  const quotes = stringArray(raw.quotes);
  if (quotes.length === 0) {
    return rejection(index, "worker.missing_quote", "each operation must cite at least one verbatim quote");
  }
  const parsed: ParsedOperation = {
    operation: operation as ParsedOperationName,
    kind: kind as BeliefKind,
    claimKey,
    content,
    quotes,
    entities: parseEntities(raw.entities),
    relations: parseRelations(raw.relations),
  };
  const validAt = timestampValue(raw.validAt ?? raw.valid_at);
  if (validAt !== undefined) parsed.validAt = validAt;
  return { ok: true, value: parsed };
}

function zeroTokens(): WorkerTokenUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function makeTokens(inputTokens: number, outputTokens: number): WorkerTokenUsage {
  const safeInput = Math.max(0, Math.round(inputTokens));
  const safeOutput = Math.max(0, Math.round(outputTokens));
  return {
    inputTokens: safeInput,
    outputTokens: safeOutput,
    totalTokens: safeInput + safeOutput,
  };
}

function normalizeRisk(value: unknown): PoisonRisk {
  const risk = nonEmptyString(value)?.toLowerCase();
  return risk === "low" || risk === "medium" || risk === "high" ? risk : "unknown";
}

function scanInjectionSignals(content: string): string[] {
  const signals = new Set<string>();
  for (const { label, pattern } of INJECTION_PATTERNS) {
    if (pattern.test(content)) signals.add(label);
  }
  return [...signals];
}

export class SwarmCompilerWorker {
  private readonly engine: CortexEngine;
  private readonly signer: PrincipalKeypair;
  private readonly llm: CompilerLlmClient;
  private readonly scopeId: string;
  private readonly concurrency: number;
  private readonly maxTokensPerRun: number;
  private readonly maxOrdersPerRun: number;
  private readonly leaseTtlMs: number;
  private readonly maxRetriesPerOrder: number;
  private readonly maxOutputTokensPerCall: number;
  private readonly maxEvidencePerPrompt: number;

  constructor(config: SwarmCompilerWorkerConfig) {
    if (!config || !config.engine) throw workerError("worker.invalid_config", "engine is required");
    if (!config.signer) throw workerError("worker.invalid_config", "signer is required");
    if (!config.llm) throw workerError("worker.invalid_config", "llm is required");
    if (!nonEmptyString(config.scopeId)) {
      throw workerError("worker.invalid_config", "scopeId is required");
    }
    if (!config.engine.getScope(config.scopeId)) {
      throw workerError("worker.unknown_scope", `scope ${config.scopeId} is not registered`);
    }

    this.engine = config.engine;
    this.signer = config.signer;
    this.llm = config.llm;
    this.scopeId = config.scopeId;
    this.concurrency = positiveInteger(config.concurrency, "concurrency", DEFAULTS.concurrency);
    this.maxTokensPerRun = positiveInteger(
      config.maxTokensPerRun,
      "maxTokensPerRun",
      DEFAULTS.maxTokensPerRun,
    );
    this.maxOrdersPerRun = positiveInteger(
      config.maxOrdersPerRun,
      "maxOrdersPerRun",
      DEFAULTS.maxOrdersPerRun,
    );
    this.leaseTtlMs = positiveInteger(config.leaseTtlMs, "leaseTtlMs", DEFAULTS.leaseTtlMs);
    this.maxRetriesPerOrder = nonNegativeInteger(
      config.maxRetriesPerOrder,
      "maxRetriesPerOrder",
      DEFAULTS.maxRetriesPerOrder,
    );
    this.maxOutputTokensPerCall = positiveInteger(
      config.maxOutputTokensPerCall,
      "maxOutputTokensPerCall",
      DEFAULTS.maxOutputTokensPerCall,
    );
    this.maxEvidencePerPrompt = positiveInteger(
      config.maxEvidencePerPrompt,
      "maxEvidencePerPrompt",
      DEFAULTS.maxEvidencePerPrompt,
    );
  }

  /**
   * Drain one bounded batch of open work orders for this worker's scope.
   *
   * The returned summary is the run receipt: how many orders were claimed,
   * which operations the gateway rejected, exactly how many tokens were spent
   * and why the worker stopped.
   */
  async runOnce(): Promise<WorkerRunSummary> {
    const startedAt = Date.now();
    const pending = this.engine.listWorkOrders(this.scopeId, { status: "open" });
    const receipts: WorkOrderReceipt[] = [];

    let cursor = 0;
    let dispatched = 0;
    let reservedTokens = 0;
    let tokensUsed = 0;
    let budgetStopped = false;
    let orderStopped = false;

    const lane = async (): Promise<void> => {
      while (true) {
        if (budgetStopped || orderStopped) return;
        if (cursor >= pending.length) return;
        if (dispatched >= this.maxOrdersPerRun) {
          orderStopped = true;
          return;
        }

        const order = pending[cursor];
        cursor += 1;
        if (!order) return;

        let prepared: PreparedOrder;
        try {
          prepared = this.prepareOrder(order);
        } catch (error) {
          dispatched += 1;
          receipts.push(this.failWithoutModel(order, error));
          continue;
        }

        const promptTokens =
          estimateTokenCount(prepared.systemPrompt) + estimateTokenCount(prepared.userPrompt);
        const attempts = this.maxRetriesPerOrder + 1;
        const remaining = this.maxTokensPerRun - tokensUsed - reservedTokens;
        const perAttemptOutput = Math.floor(remaining / attempts) - promptTokens;
        const maxOutput = Math.min(this.maxOutputTokensPerCall, perAttemptOutput);

        if (maxOutput < DEFAULTS.minOutputTokens) {
          budgetStopped = true;
          return;
        }

        const reservation = (promptTokens + maxOutput) * attempts;
        if (reservation > remaining || reservation <= 0) {
          budgetStopped = true;
          return;
        }

        reservedTokens += reservation;
        dispatched += 1;
        try {
          const claim = this.tryClaim(order);
          if (!claim.claimed) {
            receipts.push(claim.receipt);
            continue;
          }
          const receipt = await this.processOrder(order, prepared, maxOutput, attempts);
          receipts.push(receipt);
          tokensUsed += receipt.tokens.totalTokens;
        } finally {
          reservedTokens -= reservation;
        }
      }
    };

    const lanes = Array.from({ length: this.concurrency }, () => lane());
    await Promise.all(lanes);

    const claimed = receipts.filter((receipt) => receipt.claimed);
    const succeeded = claimed.filter((receipt) => receipt.status !== "failed").length;
    const failed = claimed.filter((receipt) => receipt.status === "failed").length;
    const ordersRejected = claimed.filter((receipt) => receipt.status === "rejected").length;
    const rejectedByVerifier = receipts.reduce(
      (total, receipt) => total + receipt.operationsRejected,
      0,
    );
    const beliefsCreated = receipts.reduce(
      (total, receipt) => total + receipt.beliefsCreated.length,
      0,
    );
    const tokenUsage = receipts.reduce<WorkerTokenUsage>(
      (total, receipt) => ({
        inputTokens: total.inputTokens + receipt.tokens.inputTokens,
        outputTokens: total.outputTokens + receipt.tokens.outputTokens,
        totalTokens: total.totalTokens + receipt.tokens.totalTokens,
      }),
      zeroTokens(),
    );

    const stopReason: WorkerStopReason = budgetStopped
      ? "budget_exhausted"
      : orderStopped
        ? "max_orders"
        : "completed";

    return {
      scopeId: this.scopeId,
      builderModel: this.llm.model,
      builderEndpoint: this.llm.endpointLabel,
      startedAt,
      finishedAt: Date.now(),
      processed: claimed.length,
      succeeded,
      failed,
      ordersRejected,
      rejectedByVerifier,
      beliefsCreated,
      tokensUsed: tokenUsage.totalTokens,
      tokenUsage,
      stopReason,
      orderReceipts: [...receipts].sort((a, b) =>
        a.workOrderId.localeCompare(b.workOrderId),
      ),
    };
  }

  private prepareOrder(order: WorkOrder): PreparedOrder {
    const operation = isRecord(order.operation) ? order.operation : {};
    const instruction = nonEmptyString(operation.instruction);

    switch (order.kind) {
      case "extract_graph": {
        const ids = operationEvidenceIds(operation);
        const evidence = this.resolveEvidence(ids, ids.length === 0);
        const prompt = buildExtractGraphPrompt({
          orderId: order.id,
          scopeId: this.scopeId,
          nonce: nonceFor(order, evidence),
          evidence: toPromptEvidence(evidence),
          ...(instruction ? { instruction } : {}),
        });
        return { order, evidence, contested: [], ...prompt };
      }

      case "rebuild_summary": {
        const ids = operationEvidenceIds(operation);
        const evidence = this.resolveEvidence(ids, ids.length === 0);
        const beliefId = nonEmptyString(operation.beliefId) ?? nonEmptyString(operation.belief_id);
        const target = beliefId ? this.engine.getBelief(beliefId) : undefined;
        const prompt = buildRebuildSummaryPrompt({
          orderId: order.id,
          scopeId: this.scopeId,
          nonce: nonceFor(order, evidence),
          evidence: toPromptEvidence(evidence),
          target: {
            ...(beliefId ? { beliefId } : {}),
            ...(target?.claimKey ? { claimKey: target.claimKey } : {}),
            ...(target?.kind ? { kind: target.kind } : {}),
          },
        });
        return { order, evidence, contested: [], ...prompt };
      }

      case "reconcile_conflict": {
        const ids = operationEvidenceIds(operation);
        const contested = this.resolveContestedBeliefs(operation);
        const ancestorEvidenceIds = new Set<string>();
        for (const belief of contested) {
          const why = this.engine.graphInspect(this.scopeId, { beliefId: belief.id }).why;
          for (const edge of why?.derivedFrom ?? []) {
            if (edge.parentType === "evidence") ancestorEvidenceIds.add(edge.parentId);
          }
        }
        const evidence = this.resolveEvidence(
          [...new Set([...ids, ...ancestorEvidenceIds])],
          ids.length === 0 && ancestorEvidenceIds.size === 0,
        );
        const prompt = buildReconcileConflictPrompt({
          orderId: order.id,
          scopeId: this.scopeId,
          nonce: nonceFor(order, evidence),
          evidence: toPromptEvidence(evidence),
          contested: contested.map(toPromptBelief),
          ...(instruction ? { instruction } : {}),
        });
        return { order, evidence, contested, ...prompt };
      }

      case "poison_audit": {
        const ids = operationEvidenceIds(operation);
        const pool = this.resolveEvidence(ids, ids.length === 0);
        const untrusted = pool.filter((record) => record.integrity === "untrusted_external");
        const evidence = untrusted.length > 0 ? untrusted : pool;
        const prompt = buildPoisonAuditPrompt({
          orderId: order.id,
          scopeId: this.scopeId,
          nonce: nonceFor(order, evidence),
          evidence: toPromptEvidence(evidence),
        });
        return { order, evidence, contested: [], ...prompt };
      }

      default:
        throw new WorkerOutputError(
          "worker.unsupported_order_kind",
          `unsupported work-order kind ${order.kind}`,
          { workOrderId: order.id },
        );
    }
  }

  private resolveContestedBeliefs(operation: Record<string, unknown>): BeliefRecord[] {
    const beliefIds = new Set<string>(stringArray(operation.beliefIds));
    for (const key of ["beliefId", "belief_id", "targetBeliefId"]) {
      const id = nonEmptyString(operation[key]);
      if (id) beliefIds.add(id);
    }

    if (beliefIds.size > 0) {
      return [...beliefIds]
        .map((id) => this.engine.getBelief(id))
        .filter((belief): belief is BeliefRecord => Boolean(belief));
    }

    const claimKey = nonEmptyString(operation.claimKey) ?? nonEmptyString(operation.claim_key);
    const active = this.engine.listBeliefs(this.scopeId);
    const contested = active.filter((belief) => belief.standing === "contested");
    if (claimKey) {
      return active.filter(
        (belief) =>
          belief.claimKey === claimKey &&
          (belief.standing === "contested" || belief.standing === "accepted" || belief.standing === "corroborated" || belief.standing === "proposed"),
      );
    }
    return contested;
  }

  private resolveEvidence(ids: string[], fallbackAll: boolean): EvidenceRecord[] {
    const records = new Map<string, EvidenceRecord>();
    for (const id of ids) {
      const record = this.engine.getEvidence(id);
      if (!record || record.scopeId !== this.scopeId || record.status !== "active") continue;
      if (typeof record.content !== "string" || record.content.length === 0) continue;
      records.set(record.id, record);
    }

    if (records.size === 0 && fallbackAll) {
      for (const record of this.engine.listEvidence(this.scopeId)) {
        if (record.status !== "active") continue;
        if (typeof record.content !== "string" || record.content.length === 0) continue;
        records.set(record.id, record);
        if (records.size >= this.maxEvidencePerPrompt) break;
      }
    }

    return [...records.values()]
      .sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id))
      .slice(0, this.maxEvidencePerPrompt);
  }

  private tryClaim(
    order: WorkOrder,
  ): { claimed: true } | { claimed: false; receipt: WorkOrderReceipt } {
    try {
      this.engine.claimWorkOrder(order.id, this.signer, this.leaseTtlMs);
      return { claimed: true };
    } catch (error) {
      const code = error instanceof CortexError ? error.code : "worker.claim_failed";
      const message = error instanceof Error ? error.message : String(error);
      return {
        claimed: false,
        receipt: {
          workOrderId: order.id,
          kind: order.kind,
          status: "skipped",
          claimed: false,
          attempts: 0,
          operationsProposed: 0,
          operationsAccepted: 0,
          operationsRejected: 0,
          beliefsCreated: [],
          entitiesLinked: 0,
          relationsLinked: 0,
          rejections: [],
          tokens: zeroTokens(),
          durationMs: 0,
          error: { code, message },
        },
      };
    }
  }

  private failWithoutModel(order: WorkOrder, error: unknown): WorkOrderReceipt {
    const startedAt = Date.now();
    const code = error instanceof WorkerOutputError ? error.code : "worker.order_failed";
    const message = error instanceof Error ? error.message : String(error);
    const claim = this.tryClaim(order);
    if (!claim.claimed) return claim.receipt;

    try {
      this.engine.submitWorkOrder(order.id, this.signer, {
        worker: "cortex-worker",
        workOrderId: order.id,
        kind: order.kind,
        status: "failed",
        error: { code, message },
        tokens: zeroTokens(),
      });
    } catch {
      // The receipt below still records the failure honestly.
    }

    return {
      workOrderId: order.id,
      kind: order.kind,
      status: "failed",
      claimed: true,
      attempts: 0,
      operationsProposed: 0,
      operationsAccepted: 0,
      operationsRejected: 0,
      beliefsCreated: [],
      entitiesLinked: 0,
      relationsLinked: 0,
      rejections: [],
      tokens: zeroTokens(),
      durationMs: Date.now() - startedAt,
      error: { code, message },
    };
  }

  private async processOrder(
    order: WorkOrder,
    prepared: PreparedOrder,
    maxOutputTokens: number,
    attemptsAllowed: number,
  ): Promise<WorkOrderReceipt> {
    const startedAt = Date.now();
    let inputTokens = 0;
    let outputTokens = 0;
    let attempts = 0;
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < attemptsAllowed; attempt += 1) {
      attempts += 1;
      try {
        const completion = await this.llm.completeJson(
          prepared.systemPrompt,
          prepared.userPrompt,
          maxOutputTokens,
        );
        inputTokens += completion.usage.inputTokens;
        outputTokens += completion.usage.outputTokens;
        const outcome = await this.execute(order, prepared, completion.json);
        const tokens = makeTokens(inputTokens, outputTokens);
        const receipt: WorkOrderReceipt = {
          workOrderId: order.id,
          kind: order.kind,
          status: outcome.status,
          claimed: true,
          attempts,
          operationsProposed: outcome.operationsProposed,
          operationsAccepted: outcome.operationsAccepted,
          operationsRejected: outcome.operationsRejected,
          beliefsCreated: outcome.beliefsCreated,
          entitiesLinked: outcome.entitiesLinked,
          relationsLinked: outcome.relationsLinked,
          ...(outcome.findings ? { findings: outcome.findings } : {}),
          rejections: outcome.rejections,
          tokens,
          durationMs: Date.now() - startedAt,
        };
        try {
          this.submitOutcome(order, outcome, tokens);
        } catch (error) {
          return {
            ...receipt,
            status: "failed",
            error: {
              code: error instanceof CortexError ? error.code : "worker.submit_failed",
              message: error instanceof Error ? error.message : String(error),
            },
            durationMs: Date.now() - startedAt,
          };
        }
        return receipt;
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        const retryable =
          error instanceof CompilerLlmError || error instanceof WorkerOutputError;
        if (!retryable) break;
      }
    }

    const tokens = makeTokens(inputTokens, outputTokens);
    const errorCode =
      lastError instanceof CompilerLlmError || lastError instanceof WorkerOutputError
        ? lastError.code
        : "worker.order_failed";
    const errorMessage = lastError?.message ?? "unknown compiler failure";
    try {
      this.engine.submitWorkOrder(order.id, this.signer, {
        worker: "cortex-worker",
        workOrderId: order.id,
        kind: order.kind,
        status: "failed",
        error: { code: errorCode, message: errorMessage },
        tokens,
        attempts,
      });
    } catch {
      // Keep the failure receipt even if the lease was lost.
    }

    return {
      workOrderId: order.id,
      kind: order.kind,
      status: "failed",
      claimed: true,
      attempts,
      operationsProposed: 0,
      operationsAccepted: 0,
      operationsRejected: 0,
      beliefsCreated: [],
      entitiesLinked: 0,
      relationsLinked: 0,
      rejections: [],
      tokens,
      durationMs: Date.now() - startedAt,
      error: { code: errorCode, message: errorMessage },
    };
  }

  private submitOutcome(
    order: WorkOrder,
    outcome: OrderOutcome,
    tokens: WorkerTokenUsage,
  ): void {
    const result: Record<string, unknown> = {
      worker: "cortex-worker",
      workOrderId: order.id,
      kind: order.kind,
      status: outcome.status,
      builderModel: this.llm.model,
      builderEndpoint: this.llm.endpointLabel,
      operationsProposed: outcome.operationsProposed,
      operationsAccepted: outcome.operationsAccepted,
      operationsRejected: outcome.operationsRejected,
      beliefsCreated: outcome.beliefsCreated,
      entitiesLinked: outcome.entitiesLinked,
      relationsLinked: outcome.relationsLinked,
      rejections: outcome.rejections,
      tokens,
    };
    if (outcome.findings) result.findings = outcome.findings;
    this.engine.submitWorkOrder(order.id, this.signer, result);
  }

  private async execute(
    order: WorkOrder,
    prepared: PreparedOrder,
    json: unknown,
  ): Promise<OrderOutcome> {
    switch (order.kind) {
      case "extract_graph":
        return this.applyOperations(order, this.parseOperationSlots(json), prepared);
      case "rebuild_summary":
        return this.executeRebuildSummary(order, prepared, json);
      case "reconcile_conflict":
        return this.executeReconcileConflict(order, prepared, json);
      case "poison_audit":
        return this.executePoisonAudit(prepared, json);
      default:
        throw new WorkerOutputError(
          "worker.unsupported_order_kind",
          `unsupported work-order kind ${order.kind}`,
        );
    }
  }

  private parseOperationSlots(json: unknown): ParsedSlot[] {
    if (!isRecord(json)) {
      throw new WorkerOutputError("worker.invalid_llm_output", "expected a JSON object");
    }
    const operations = json.operations;
    if (!Array.isArray(operations)) {
      throw new WorkerOutputError(
        "worker.invalid_llm_output",
        'expected { "operations": [...] }',
      );
    }
    return operations.map((raw, index) => parseOperation(raw, index));
  }

  private async executeRebuildSummary(
    order: WorkOrder,
    prepared: PreparedOrder,
    json: unknown,
  ): Promise<OrderOutcome> {
    if (!isRecord(json)) {
      throw new WorkerOutputError("worker.invalid_llm_output", "expected a JSON object");
    }
    const summary = isRecord(json.summary)
      ? json.summary
      : isRecord(json.operation)
        ? json.operation
        : json;
    const content = nonEmptyString(summary.content);
    const quotes = stringArray(summary.quotes);
    if (!content) {
      throw new WorkerOutputError("worker.invalid_summary_output", "summary.content is required");
    }
    if (quotes.length === 0) {
      throw new WorkerOutputError(
        "worker.invalid_summary_output",
        "summary must cite at least one verbatim quote from the surviving evidence",
      );
    }

    const targetId =
      nonEmptyString(order.operation.beliefId) ?? nonEmptyString(order.operation.belief_id);
    const target = targetId ? this.engine.getBelief(targetId) : undefined;
    const claimKey =
      nonEmptyString(order.operation.claimKey) ?? target?.claimKey ?? `summary:${targetId ?? order.id}`;
    const kind: BeliefKind = target?.kind === "community" ? "community" : "summary";
    const slot: ParsedSlot = {
      ok: true,
      value: {
        operation: "add",
        kind,
        claimKey,
        content,
        quotes,
        entities: [],
        relations: [],
        ...(target?.validAt !== undefined ? { validAt: target.validAt } : {}),
      },
    };
    return this.applyOperations(order, [slot], prepared, {
      rebuiltFromBeliefId: targetId ?? null,
      workOrderEvidenceIds: prepared.evidence.map((record) => record.id),
    });
  }

  private async executeReconcileConflict(
    order: WorkOrder,
    prepared: PreparedOrder,
    json: unknown,
  ): Promise<OrderOutcome> {
    if (!isRecord(json)) {
      throw new WorkerOutputError("worker.invalid_llm_output", "expected a JSON object");
    }
    const resolution = nonEmptyString(json.resolution)?.toLowerCase();
    const first = prepared.contested[0];

    if (resolution === "supersede") {
      const source = isRecord(json.supersede)
        ? json.supersede
        : isRecord(json.operation)
          ? json.operation
          : undefined;
      const content = nonEmptyString(source?.content) ?? nonEmptyString(json.content);
      const quotes = stringArray(source?.quotes ?? json.quotes);
      if (!content || quotes.length === 0) {
        throw new WorkerOutputError(
          "worker.invalid_reconcile_output",
          "supersede resolution needs content and at least one quote",
        );
      }
      const claimKey =
        nonEmptyString(source?.claimKey) ?? nonEmptyString(json.claimKey) ?? first?.claimKey;
      if (!claimKey) {
        throw new WorkerOutputError(
          "worker.invalid_reconcile_output",
          "supersede resolution needs a claimKey",
        );
      }
      const validAt = timestampValue(source?.validAt ?? json.validAt);
      const slot: ParsedSlot = {
        ok: true,
        value: {
          operation: "supersede",
          kind: first?.kind ?? "fact",
          claimKey,
          content,
          quotes,
          entities: [],
          relations: [],
          ...(validAt !== undefined ? { validAt } : {}),
        },
      };
      return this.applyOperations(order, [slot], prepared, {
        reconciliation: "supersede",
        contestedBeliefIds: prepared.contested.map((belief) => belief.id),
      });
    }

    if (resolution === "contest") {
      const source = isRecord(json.contest)
        ? json.contest
        : isRecord(json.contestSummary)
          ? json.contestSummary
          : isRecord(json.summary)
            ? json.summary
            : undefined;
      const content = nonEmptyString(source?.content) ?? nonEmptyString(json.content);
      const quotes = stringArray(source?.quotes ?? json.quotes);
      if (!content || quotes.length === 0) {
        throw new WorkerOutputError(
          "worker.invalid_reconcile_output",
          "contest resolution needs a grounded summary and at least one quote",
        );
      }
      const claimKey =
        nonEmptyString(source?.claimKey) ??
        nonEmptyString(json.claimKey) ??
        `conflict.${first?.claimKey ?? order.id}`;
      const slot: ParsedSlot = {
        ok: true,
        value: {
          operation: "contest",
          kind: "summary",
          claimKey,
          content,
          quotes,
          entities: [],
          relations: [],
        },
      };
      return this.applyOperations(order, [slot], prepared, {
        reconciliation: "contest",
        contestedBeliefIds: prepared.contested.map((belief) => belief.id),
      });
    }

    throw new WorkerOutputError(
      "worker.invalid_reconcile_output",
      'resolution must be "supersede" or "contest"',
    );
  }

  private executePoisonAudit(prepared: PreparedOrder, json: unknown): OrderOutcome {
    if (!isRecord(json) || !Array.isArray(json.findings)) {
      throw new WorkerOutputError(
        "worker.invalid_poison_audit_output",
        'expected { "findings": [...] }',
      );
    }

    const byId = new Map(prepared.evidence.map((record) => [record.id, record]));
    const findings: PoisonFinding[] = [];
    const rejections: OperationRejection[] = [];

    json.findings.forEach((entry, index) => {
      if (!isRecord(entry)) return;
      const evidenceId =
        nonEmptyString(entry.evidenceId) ?? nonEmptyString(entry.evidence_id) ?? "";
      const evidence = byId.get(evidenceId);
      const quotes = stringArray(entry.quotes);
      const content = typeof evidence?.content === "string" ? evidence.content : "";
      const quoteVerified =
        quotes.length > 0 && content.length > 0
          ? quotes.every((quote) => content.includes(quote.trim()))
          : false;
      const modelDirectives = stringArray(
        entry.directivesDetected ?? entry.directives_detected,
      );
      const localSignals = content.length > 0 ? scanInjectionSignals(content) : [];
      const directivesDetected = [...new Set([...modelDirectives, ...localSignals])];

      findings.push({
        evidenceId,
        risk: normalizeRisk(entry.risk),
        categories: stringArray(entry.categories),
        rationale: nonEmptyString(entry.rationale) ?? "",
        quotes,
        quoteVerified,
        directivesDetected,
      });

      if (quotes.length > 0 && !quoteVerified) {
        rejections.push({
          operationIndex: index,
          code: "quote_not_found",
          message: "finding quote does not appear verbatim in the cited evidence",
          unverifiedQuotes: quotes,
          evidenceIds: evidenceId.length > 0 ? [evidenceId] : [],
        });
      }
    });

    return {
      status: "succeeded",
      operationsProposed: 0,
      operationsAccepted: 0,
      operationsRejected: rejections.length,
      beliefsCreated: [],
      entitiesLinked: 0,
      relationsLinked: 0,
      findings,
      rejections,
    };
  }

  private async applyOperations(
    order: WorkOrder,
    slots: ParsedSlot[],
    prepared: PreparedOrder,
    extraMetadata: Record<string, unknown> = {},
  ): Promise<OrderOutcome> {
    const rejections: OperationRejection[] = [];
    const beliefsCreated: string[] = [];
    let entitiesLinked = 0;
    let relationsLinked = 0;

    for (const [index, slot] of slots.entries()) {
      if (!slot.ok) {
        rejections.push(slot.rejection);
        continue;
      }
      const applied = await this.applyOperation(order, slot.value, prepared, index, extraMetadata);
      if (applied.ok) {
        beliefsCreated.push(applied.belief.id);
        entitiesLinked += slot.value.entities.length;
        relationsLinked += slot.value.relations.length;
      } else {
        rejections.push(applied.rejection);
      }
    }

    const operationsAccepted = beliefsCreated.length;
    const operationsRejected = rejections.length;
    const status: OrderOutcome["status"] =
      slots.length === 0
        ? "succeeded"
        : operationsAccepted === 0
          ? "rejected"
          : operationsRejected > 0
            ? "partial"
            : "succeeded";

    return {
      status,
      operationsProposed: slots.length,
      operationsAccepted,
      operationsRejected,
      beliefsCreated,
      entitiesLinked,
      relationsLinked,
      rejections,
    };
  }

  private async applyOperation(
    order: WorkOrder,
    operation: ParsedOperation,
    prepared: PreparedOrder,
    operationIndex: number,
    extraMetadata: Record<string, unknown>,
  ): Promise<{ ok: true; belief: BeliefRecord } | { ok: false; rejection: OperationRejection }> {
    const citations = resolveCitations(operation.quotes, prepared.evidence);
    // Local pre-verification decides which evidence may be cited. Unmatched
    // quotes are still offered to the WriteGateway so its `quote_not_found`
    // ruling is the authoritative, audited rejection recorded in the receipt.
    const derivedFrom =
      citations.evidenceIds.length > 0
        ? citations.evidenceIds
        : prepared.evidence.map((record) => record.id);

    if (derivedFrom.length === 0) {
      return {
        ok: false,
        rejection: {
          operationIndex,
          code: "worker.no_evidence",
          message: "operation has no citable active evidence",
          unverifiedQuotes: operation.quotes,
        },
      };
    }

    try {
      const belief = await this.engine.assertBelief(
        {
          scopeId: this.scopeId,
          operation: operation.operation,
          kind: operation.kind,
          claimKey: operation.claimKey,
          content: operation.content,
          derivedFrom,
          quotes: operation.quotes,
          entities: operation.entities,
          relations: operation.relations,
          ...(operation.validAt !== undefined ? { validAt: operation.validAt } : {}),
          builderModel: this.llm.model,
          builderEndpoint: this.llm.endpointLabel,
          metadata: {
            worker: "cortex-worker",
            workOrderId: order.id,
            locallyVerifiedCitations: citations.unmatched.length === 0,
            ...(citations.unmatched.length > 0
              ? { locallyUnverifiedQuotes: citations.unmatched }
              : {}),
            ...extraMetadata,
          },
        },
        this.signer,
      );
      return { ok: true, belief };
    } catch (error) {
      const code = error instanceof CortexError ? error.code : "worker.assert_failed";
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        rejection: {
          operationIndex,
          code,
          message,
          ...(citations.unmatched.length > 0
            ? { unverifiedQuotes: citations.unmatched }
            : {}),
          evidenceIds: derivedFrom,
        },
      };
    }
  }
}

function nonceFor(order: WorkOrder, evidence: readonly EvidenceRecord[]): string {
  return sha256Hex(
    `${order.id}:${evidence.map((record) => record.id).join(",")}:${Date.now()}`,
  ).slice(0, 12);
}

function toPromptEvidence(evidence: readonly EvidenceRecord[]): PromptEvidence[] {
  return evidence.map((record) => ({
    id: record.id,
    content: record.content ?? "",
    ...(record.sourceUri ? { sourceUri: record.sourceUri } : {}),
    sourceClass: record.sourceClass,
    integrity: record.integrity,
  }));
}

function toPromptBelief(belief: BeliefRecord): PromptContestedBelief {
  return {
    id: belief.id,
    claimKey: belief.claimKey,
    content: belief.content,
    standing: belief.standing,
    kind: belief.kind,
    authorPrincipalId: belief.authorPrincipalId,
  };
}

function resolveCitations(
  quotes: readonly string[],
  evidence: readonly EvidenceRecord[],
): { evidenceIds: string[]; unmatched: string[] } {
  const ids = new Set<string>();
  const unmatched: string[] = [];
  for (const quote of quotes) {
    const needle = quote.trim();
    if (needle.length === 0) {
      unmatched.push(quote);
      continue;
    }
    let matched = false;
    for (const record of evidence) {
      if (typeof record.content === "string" && record.content.includes(needle)) {
        ids.add(record.id);
        matched = true;
      }
    }
    if (!matched) unmatched.push(quote);
  }
  return { evidenceIds: [...ids], unmatched };
}

function positiveInteger(
  value: number | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value <= 0) {
    throw workerError("worker.invalid_config", `${name} must be a positive integer`);
  }
  return value;
}

function nonNegativeInteger(
  value: number | undefined,
  name: string,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw workerError("worker.invalid_config", `${name} must be a non-negative integer`);
  }
  return value;
}

function workerError(code: string, message: string): CortexError {
  return new CortexError(code, message);
}
