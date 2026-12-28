/**
 * Spec 27 §90 — enqueue and coalesce durable work intent.
 *
 * Work orders for one `(scopeId, kind, target)` share a deterministic,
 * scope-bound id prefix keyed by the canonical `(scopeId, kind, target)`
 * digest. The revision suffix versions successor orders (`_r<revision>`).
 * The prefix range is served by `work_orders`' primary-key index, so the
 * lookup stays bounded without a new table or unindexed JSON scan.
 *
 * Enqueueing runs in one WriteGateway transaction: coalesce the single open
 * pending snapshot to the newer revision while keeping its id stable, skip
 * identical or older revisions, and create a distinct successor when the
 * target is in flight under a claimed order. Coalescing is audited in the
 * same transaction.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { CortexError } from "./types.ts";
import type { PrincipalKeypair, WorkOrder, WorkOrderStatus } from "./types.ts";

const INTENT_ID_PREFIX = "wo_intent_";
const KEY_HEX_LENGTH = 24;

interface IntentRow {
  id: string;
  status: WorkOrderStatus;
  operation_json: string;
  created_at: number;
}

interface RankedRow {
  row: IntentRow;
  revision: number;
}

function intentIdPrefix(scopeId: string, kind: string, target: string): string {
  const key = canonicalize({ v: 1, scopeId, kind, target });
  return `${INTENT_ID_PREFIX}${sha256Hex(key).slice(0, KEY_HEX_LENGTH)}_`;
}

function versionedIntentId(prefix: string, revision: number): string {
  return `${prefix}r${revision}`;
}

function revisionOf(row: IntentRow): number {
  try {
    const parsed = JSON.parse(row.operation_json) as unknown;
    if (parsed !== null && typeof parsed === "object" && "revision" in parsed) {
      const revision = (parsed as { revision?: unknown }).revision;
      if (typeof revision === "number" && Number.isFinite(revision)) return revision;
    }
  } catch {
    // Fall through to the deterministic id suffix.
  }
  const match = /r(\d+)$/.exec(row.id);
  if (!match) return -1;
  const suffix = match[1];
  if (!suffix) return -1;
  const parsed = Number.parseInt(suffix, 10);
  return Number.isFinite(parsed) ? parsed : -1;
}

function requireSignerAndScope(
  engine: CortexEngine,
  scopeId: string,
  signer: PrincipalKeypair,
): void {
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
  if (!engine.getScope(scopeId)) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`);
  }
}

function requireOrder(engine: CortexEngine, workOrderId: string): WorkOrder {
  const order = engine.getWorkOrder(workOrderId);
  if (!order) {
    throw new CortexError("work_order.not_found", `work order ${workOrderId} not found`);
  }
  return order;
}

export function enqueueWorkIntent(
  engine: CortexEngine,
  scopeId: string,
  kind: string,
  target: string,
  revision: number,
  signer: PrincipalKeypair,
): WorkOrder {
  if (!kind) throw new CortexError("work_order.invalid", "kind is required");
  if (typeof target !== "string" || target.length === 0) {
    throw new CortexError("work_order.invalid", "target is required");
  }
  if (!Number.isSafeInteger(revision) || revision < 0) {
    throw new CortexError("work_order.invalid", "revision must be a non-negative integer");
  }
  requireSignerAndScope(engine, scopeId, signer);

  const prefix = intentIdPrefix(scopeId, kind, target);
  return engine.writeGateway.transaction(() => {
    const rows = engine.writeGateway.all<IntentRow>(
      `SELECT id, status, operation_json, created_at
       FROM work_orders
       WHERE id >= ? AND id < ? AND scope_id = ? AND kind = ?
       ORDER BY created_at ASC, id ASC`,
      [prefix, `${prefix}\uffff`, scopeId, kind],
    );

    let highest: RankedRow | undefined;
    let pending: RankedRow | undefined;
    for (const row of rows) {
      const ranked: RankedRow = { row, revision: revisionOf(row) };
      if (!highest || ranked.revision > highest.revision) highest = ranked;
      if (row.status === "open" && (!pending || ranked.revision > pending.revision)) {
        pending = ranked;
      }
    }

    if (highest && highest.revision >= revision) {
      // Identical or older revision: no write, preserve any pending successor.
      return requireOrder(engine, highest.row.id);
    }

    const operation: Record<string, unknown> = { target, revision };
    if (pending) {
      const now = engine.writeGateway.now();
      const updated = engine.writeGateway.run(
        `UPDATE work_orders
         SET operation_json = ?, input_revision = ?, updated_at = ?
         WHERE id = ? AND status = 'open'`,
        [JSON.stringify(operation), String(revision), now, pending.row.id],
      );
      if (updated.changes !== 1) {
        throw new CortexError("work_order.already_claimed", "pending work order is no longer open", {
          workOrderId: pending.row.id,
        });
      }
      engine.writeGateway.appendAudit(signer, {
        scopeId,
        entryType: "work_order.create",
        targetId: pending.row.id,
        payloadHash: sha256Hex(canonicalize(operation)),
        metadata: {
          kind,
          coalesced: true,
          previousRevision: pending.revision,
          revision,
        },
        createdAt: now,
      });
      return requireOrder(engine, pending.row.id);
    }

    return engine.createWorkOrder(
      {
        scopeId,
        kind,
        operation,
        workOrderId: versionedIntentId(prefix, revision),
        inputRevision: String(revision),
      },
      signer,
    );
  });
}
