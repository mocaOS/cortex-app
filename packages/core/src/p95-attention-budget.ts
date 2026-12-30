/**
 * Attention budget: scoped discretionary notice deduplication and dismissal.
 * Keyed by (scopeId, taskKey, claimKey, revision). Max one discretionary notice
 * per (scopeId, taskKey, revision); new revision resets state; duplicate polls
 * are ignored; mandatory safety blocks are always allowed and never muted.
 * Pure in-memory helper with plain JSON snapshots (no clock/storage/transport).
 */
export const P95_ATTENTION_BUDGET_SCHEMA = "cortex/p95-attention-budget@1" as const;
export type AttentionNoticeKind = "discretionary" | "mandatory_safety";
export type AttentionNoticeRequestKind = AttentionNoticeKind | "mandatory";
export type AttentionNoticeRevision = string | number;
export interface AttentionNoticeKey {
  scopeId: string;
  taskKey: string;
  claimKey: string;
  revision: AttentionNoticeRevision;
}
export interface AttentionNoticeRequest extends AttentionNoticeKey {
  kind?: AttentionNoticeRequestKind;
  mandatory?: boolean;
}
export type AttentionNoticeReason =
  | "shown" | "duplicate" | "dismissed" | "task_revision_limit" | "mandatory_safety";
export interface AttentionNoticeDecision {
  schema: typeof P95_ATTENTION_BUDGET_SCHEMA;
  allowed: boolean;
  shown: boolean;
  duplicate: boolean;
  kind: AttentionNoticeKind;
  discretionary: boolean;
  reason: AttentionNoticeReason;
  key: string;
}
/** Plain JSON state; arrays are sorted for deterministic snapshots. */
export interface AttentionBudgetSnapshot {
  schema: typeof P95_ATTENTION_BUDGET_SCHEMA;
  version: 1;
  shown: AttentionNoticeKey[];
  dismissed: AttentionNoticeKey[];
}
const MAX_FIELD_LENGTH = 1024;
function requireField(value: unknown, name: string): AttentionNoticeRevision {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`Invalid attention key field: ${name}`);
    return value;
  }
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_FIELD_LENGTH || value.trim() !== value) {
    throw new TypeError(`Invalid attention key field: ${name}`);
  }
  return value;
}
function normalizeKey(key: AttentionNoticeKey): AttentionNoticeKey {
  return {
    scopeId: requireField(key.scopeId, "scopeId") as string,
    taskKey: requireField(key.taskKey, "taskKey") as string,
    claimKey: requireField(key.claimKey, "claimKey") as string,
    revision: requireField(key.revision, "revision"),
  };
}
function parseKind(request: AttentionNoticeRequest): AttentionNoticeKind {
  const value = request.kind;
  if (request.mandatory === true) {
    if (value === undefined || value === "discretionary" || value === "mandatory_safety" || value === "mandatory") {
      return "mandatory_safety";
    }
    throw new TypeError(`Unknown attention notice kind: ${String(value)}`);
  }
  if (value === undefined || value === "discretionary") return "discretionary";
  if (value === "mandatory_safety" || value === "mandatory") return "mandatory_safety";
  throw new TypeError(`Unknown attention notice kind: ${String(value)}`);
}
function noticeKey(key: AttentionNoticeKey): string {
  return JSON.stringify([key.scopeId, key.taskKey, key.claimKey, key.revision]);
}
function taskRevisionKey(key: AttentionNoticeKey): string {
  return JSON.stringify([key.scopeId, key.taskKey, key.revision]);
}
export class AttentionBudgetTracker {
  private readonly shown = new Map<string, AttentionNoticeKey>();
  private readonly dismissed = new Map<string, AttentionNoticeKey>();
  constructor(initial?: AttentionBudgetSnapshot) {
    if (initial !== undefined) this.loadSnapshot(initial);
  }
  static fromSnapshot(snapshot: AttentionBudgetSnapshot): AttentionBudgetTracker {
    return new AttentionBudgetTracker(snapshot);
  }
  /** Mandatory safety always passes, bypasses dismissal, and spends no budget. */
  evaluate(request: AttentionNoticeRequest): AttentionNoticeDecision {
    const kind = parseKind(request);
    const key = normalizeKey(request);
    const id = noticeKey(key);
    const base = {
      schema: P95_ATTENTION_BUDGET_SCHEMA,
      kind,
      discretionary: kind === "discretionary",
      key: id,
    };
    if (kind === "mandatory_safety") {
      return { ...base, allowed: true, shown: true, duplicate: false, reason: "mandatory_safety" };
    }
    if (this.dismissed.has(id)) return { ...base, allowed: false, shown: false, duplicate: false, reason: "dismissed" };
    if (this.shown.has(id)) return { ...base, allowed: false, shown: false, duplicate: true, reason: "duplicate" };
    if (this.hasShownForTaskRevision(key)) {
      return { ...base, allowed: false, shown: false, duplicate: false, reason: "task_revision_limit" };
    }
    this.shown.set(id, key);
    return { ...base, allowed: true, shown: true, duplicate: false, reason: "shown" };
  }
  /** Request a notice (alias for evaluate, returning `shown` explicitly). */
  requestNotice(request: AttentionNoticeRequest): AttentionNoticeDecision {
    return this.evaluate(request);
  }
  /** Record a dismissal for the exact scoped key; returns false if already set. */
  dismiss(key: AttentionNoticeKey): boolean {
    const normalized = normalizeKey(key);
    const id = noticeKey(normalized);
    if (this.dismissed.has(id)) return false;
    this.dismissed.set(id, normalized);
    return true;
  }
  dismissNotice(key: AttentionNoticeKey): boolean {
    return this.dismiss(key);
  }
  isDismissed(key: AttentionNoticeKey): boolean {
    return this.dismissed.has(noticeKey(normalizeKey(key)));
  }
  snapshot(): AttentionBudgetSnapshot {
    return {
      schema: P95_ATTENTION_BUDGET_SCHEMA,
      version: 1,
      shown: this.sortedKeys(this.shown),
      dismissed: this.sortedKeys(this.dismissed),
    };
  }
  private hasShownForTaskRevision(key: AttentionNoticeKey): boolean {
    const wanted = taskRevisionKey(key);
    for (const seen of this.shown.values()) if (taskRevisionKey(seen) === wanted) return true;
    return false;
  }
  private sortedKeys(entries: Map<string, AttentionNoticeKey>): AttentionNoticeKey[] {
    return [...entries.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, key]) => ({ ...key }));
  }
  private loadSnapshot(snapshot: AttentionBudgetSnapshot): void {
    if (
      snapshot === null ||
      typeof snapshot !== "object" ||
      snapshot.schema !== P95_ATTENTION_BUDGET_SCHEMA ||
      snapshot.version !== 1 ||
      !Array.isArray(snapshot.shown) ||
      !Array.isArray(snapshot.dismissed)
    ) {
      throw new TypeError("Invalid attention budget snapshot");
    }
    for (const entry of snapshot.shown) {
      const key = normalizeKey(entry);
      this.shown.set(noticeKey(key), key);
    }
    for (const entry of snapshot.dismissed) {
      const key = normalizeKey(entry);
      this.dismissed.set(noticeKey(key), key);
    }
  }
}
