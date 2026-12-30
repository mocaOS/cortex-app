/**
 * Spec 28 §3.A — explicit authorized retry of a terminal failed work order.
 *
 * A retry never rewrites the failed parent. It creates one deterministic,
 * idempotent successor in the same scope and of the same kind, carrying the
 * parent's operation (including its target) plus `operation.retryOf`, and the
 * same `inputRevision`. The successor starts fresh recovery state (generation
 * 0, attempt 0, open, no lease) while the existing exhaustion limits and
 * 1 s / 4 s retry backoff stay attached to the original transition owners.
 *
 * Authorization is narrow: the signer must be a registered principal whose
 * public key matches the registry and whose principal id is the original
 * creator. Only a terminal `failed` order can be retried; `open`, live
 * `claimed`, `done`, `cancelled` and unknown orders are rejected without a
 * write. Repeating the call for the same parent returns the same successor.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import {
  decideRetryEligibility,
  isRetrySuccessorMatch,
  retrySuccessorOperation,
} from "./internal/work-transition-seam.ts";
import { CortexError } from "./types.ts";
import type { PrincipalKeypair, WorkOrder } from "./types.ts";

const RETRY_ID_PREFIX = "wo_retry_";
const KEY_HEX_LENGTH = 24;

function retrySuccessorId(parentId: string): string {
  const key = canonicalize({ v: 1, retryOf: parentId });
  return `${RETRY_ID_PREFIX}${sha256Hex(key).slice(0, KEY_HEX_LENGTH)}`;
}

function requireRegisteredSigner(engine: CortexEngine, signer: PrincipalKeypair): void {
  const stored = engine.getPrincipal(signer.principalId);
  if (!stored) {
    throw new CortexError(
      "principal.not_registered",
      `principal ${signer.principalId} must be registered before writing`,
    );
  }
  if (stored.publicKeyPem !== signer.publicKeyPem) {
    throw new CortexError("principal.key_mismatch", "signer public key does not match registry");
  }
}

function requireOrder(engine: CortexEngine, workOrderId: string): WorkOrder {
  const order = engine.getWorkOrder(workOrderId);
  if (!order) {
    throw new CortexError("work_order.not_found", `work order ${workOrderId} not found`);
  }
  return order;
}

function successorMatches(
  existing: WorkOrder,
  parent: WorkOrder,
  operation: Record<string, unknown>,
  creator: string,
): boolean {
  return isRetrySuccessorMatch({
    existing: {
      scopeId: existing.scopeId,
      kind: existing.kind,
      createdBy: existing.createdBy,
      ...(existing.inputRevision !== undefined
        ? { inputRevision: existing.inputRevision }
        : {}),
      operationCanonical: canonicalize(existing.operation),
      retryOf: existing.operation.retryOf,
    },
    parent: {
      id: parent.id,
      scopeId: parent.scopeId,
      kind: parent.kind,
      ...(parent.inputRevision !== undefined
        ? { inputRevision: parent.inputRevision }
        : {}),
    },
    operationCanonical: canonicalize(operation),
    creator,
  });
}

export function retryWorkOrder(
  engine: CortexEngine,
  workOrderId: string,
  signer: PrincipalKeypair,
): WorkOrder {
  if (!signer || typeof signer.principalId !== "string" || typeof signer.publicKeyPem !== "string") {
    throw new CortexError(
      "principal.not_registered",
      "signer must be a registered principal",
    );
  }
  requireRegisteredSigner(engine, signer);
  if (typeof workOrderId !== "string" || workOrderId.length === 0) {
    throw new CortexError("work_order.not_found", `work order ${String(workOrderId)} not found`);
  }
  requireOrder(engine, workOrderId);

  return engine.writeGateway.transaction(() => {
    const parent = requireOrder(engine, workOrderId);
    const eligibility = decideRetryEligibility({
      parentStatus: parent.status,
      parentCreatedBy: parent.createdBy,
      signerId: signer.principalId,
    });
    if (!eligibility.eligible && eligibility.code === "work_order.not_creator") {
      throw new CortexError(
        "work_order.not_creator",
        "only the original creator may retry a work order",
        { workOrderId, createdBy: parent.createdBy, signer: signer.principalId },
      );
    }
    if (!eligibility.eligible && eligibility.code === "work_order.not_failed") {
      throw new CortexError(
        "work_order.not_failed",
        `work order ${workOrderId} is not terminal failed`,
        { workOrderId, status: parent.status },
      );
    }

    const operation = retrySuccessorOperation(parent.operation, parent.id);
    const successorId = retrySuccessorId(parent.id);

    const existing = engine.getWorkOrder(successorId);
    if (existing) {
      if (!successorMatches(existing, parent, operation, signer.principalId)) {
        throw new CortexError(
          "work_order.effect_conflict",
          `retry successor ${successorId} already exists with a different payload`,
          { workOrderId, retryOf: parent.id, successorId },
        );
      }
      return existing;
    }

    const input: {
      scopeId: string;
      kind: string;
      operation: Record<string, unknown>;
      workOrderId: string;
      inputRevision?: string;
    } = {
      scopeId: parent.scopeId,
      kind: parent.kind,
      operation,
      workOrderId: successorId,
    };
    if (parent.inputRevision !== undefined) {
      input.inputRevision = parent.inputRevision;
    }

    try {
      return engine.createWorkOrder(input, signer);
    } catch (error) {
      const raced = engine.getWorkOrder(successorId);
      if (raced && successorMatches(raced, parent, operation, signer.principalId)) {
        return raced;
      }
      throw error;
    }
  });
}
