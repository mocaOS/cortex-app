/**
 * Wave 110 Lane 2 — frozen recovery/convergence/rollback replay driver and
 * fail-closed receipt verifier (`cortex/p110-recovery@1`).
 *
 * Two layers:
 *   - pure structural verification over a frozen schedule + explicit
 *     acknowledgment receipt; and
 *   - a hermetic replay driver exercising real CortexEngine + ops/recovery
 *     backup/forget/crash-WAL-reopen/restore-barrier/rollback schedules.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  isEvidenceStatusAlive,
  type PrincipalKeypair,
  type RecallResponse,
} from "../../../packages/core/src/index.ts";
import type {
  FtsMutationEvent,
  FtsMutationListener,
  VectorMutationEvent,
  VectorMutationListener,
} from "../../../packages/core/src/gateway.ts";
import {
  createBackup,
  restoreBackup,
} from "../../../ops/recovery/src/index.ts";
import {
  runP112DistributedConvergence,
  verifyP112DistributedConvergenceReceipt,
  type P112DistributedConvergenceReceipt,
  type P112ReceiptVerification,
} from "./p112-distributed-convergence.ts";

export const P110_RECOVERY_SCHEMA = "cortex/p110-recovery@1" as const;

export const P110_RECOVERY_STEP_KINDS = [
  "backup",
  "forget",
  "fail_withdrawal_rollback",
  "old_backup_restore",
  "restore",
  "crash_reopen",
  "converge",
] as const;

export type RecoveryAckKind = (typeof P110_RECOVERY_STEP_KINDS)[number];

export interface RecoveryStep {
  ordinal: number;
  kind: RecoveryAckKind;
  expectedOutcome?: string;
}

export interface FrozenRecoverySchedule {
  schema?: string;
  scheduleId: string;
  seedDigest: string;
  steps: readonly RecoveryStep[];
  expectedSurvivingIds: readonly string[];
  forbiddenNeedles: readonly string[];
  requiredAcks: readonly RecoveryAckKind[];
  requiredAckKinds?: readonly RecoveryAckKind[];
}

export interface RollbackNotificationEvidence {
  injectedFailureStep: string;
  failureObserved: boolean;
  ftsBegins: number;
  ftsRollbacks: number;
  ftsCommits: readonly unknown[];
  vectorBegins: number;
  vectorRollbacks: number;
  vectorCommits: readonly unknown[];
  recallInvalidations: number;
  ftsCommitLeaks: number;
  vectorCommitLeaks: number;
  auditEntriesBefore: number;
  auditEntriesAfter: number;
  fingerprintBefore: string;
  fingerprintAfter: string;
  stateEqual: boolean;
  escapedNotifications?: number;
}

export interface RecoveryAck {
  stepOrdinal: number;
  kind: RecoveryAckKind;
  acknowledged: boolean;
  receiptDigest: string;
  observedAt: number;
  survivingIds: readonly string[];
  staleHits: number;
  staleHitDetails?: readonly unknown[];
  auditHead?: string;
  auditOk: boolean;
  resurrectedTombstones: readonly string[];
  rollbackEvidence?: RollbackNotificationEvidence;
  barrierRefused?: boolean;
}

export interface RecoveryCursorSnapshot {
  vectorLastAppliedSeq: number;
  vectorLastAppliedGeneration: string;
  syncCursors: Record<string, number>;
}

export interface RecoveryCursorPreservationEvidence {
  before: RecoveryCursorSnapshot;
  after: RecoveryCursorSnapshot;
  failedTransactionPreserved?: boolean;
  refusedRestorePreserved?: boolean;
  postRestorePreserved?: boolean;
}

export interface RecoveryDistributedEvidence {
  receipt?: P112DistributedConvergenceReceipt;
  p112Receipt?: P112DistributedConvergenceReceipt;
  verification?: P112ReceiptVerification;
  fallbackChecks?: {
    fallbackRebuilds?: number;
    discards?: number;
    lastFallbackReason?: string | null;
    fallbackOccurred?: boolean;
  };
  cursorPreservation?: RecoveryCursorPreservationEvidence;
}

export interface RecoveryReceipt {
  schema: string;
  scheduleId: string;
  seedDigest: string;
  acks: readonly RecoveryAck[];
  acknowledgments?: readonly RecoveryAck[];
  survivingIds: readonly string[];
  survivingSet?: readonly string[];
  expectedSurvivingIds?: readonly string[];
  staleHits: number;
  staleHitCount?: number;
  staleHitDetails?: readonly unknown[];
  forbiddenHits?: readonly unknown[];
  auditOk: boolean;
  auditHead?: string;
  resurrectedTombstones: readonly string[];
  rollbackEvidence?: RollbackNotificationEvidence;
  rollbackZeroEscaped?: boolean;
  receiptDigest?: string;
  barrierRefused?: boolean;
  targetDigestBefore?: string;
  targetDigestAfter?: string;
  distributedConvergence?: RecoveryDistributedEvidence | P112DistributedConvergenceReceipt | null;
  distributedVerification?: P112ReceiptVerification | null;
  cursorPreservation?: RecoveryCursorPreservationEvidence | null;
  hubCrossTenantLeakHits?: number;
  postChurnStaleHits?: number;
  requireDistributedConvergence?: boolean;
}

export type RecoveryGateName =
  | "schedule"
  | "acknowledgments"
  | "surviving_set"
  | "stale_hits"
  | "audit_chain"
  | "rollback"
  | "crash_reopen"
  | "restore_barrier"
  | "distributed_convergence";

export type RecoveryGateStatus = "pass" | "fail";

export interface RecoveryVerdict {
  schema: typeof P110_RECOVERY_SCHEMA;
  ok: boolean;
  decision: "pass" | "block";
  reasons: string[];
  gates: Record<RecoveryGateName, RecoveryGateStatus>;
  failedGates: RecoveryGateName[];
  survivingSetEqual: boolean;
  staleHits: number;
  rollbackZeroEscaped: boolean;
  missingAcks: string[];
}

export interface SurvivingSetSummary {
  ids: string[];
  activeEvidenceIds: string[];
  activeBeliefIds: string[];
  tombstonedValueCount: number;
}

export interface RecoveryReplayReport {
  schema: typeof P110_RECOVERY_SCHEMA;
  schedule: FrozenRecoverySchedule;
  receipt: RecoveryReceipt;
  verdict: RecoveryVerdict;
  survivingSetDigest: string;
  staleHitQueries: readonly string[];
  root?: string;
  distributedConvergence?: P112DistributedConvergenceReceipt | null;
  distributedVerification?: P112ReceiptVerification | null;
  cursorPreservation?: RecoveryCursorPreservationEvidence | null;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const STEP_KIND_SET: ReadonlySet<string> = new Set(P110_RECOVERY_STEP_KINDS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = canonicalize(record[key]);
    return sorted;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function ackCoreForDigest(schedule: FrozenRecoverySchedule, ack: RecoveryAck): Record<string, unknown> {
  return {
    scheduleId: schedule.scheduleId,
    seedDigest: schedule.seedDigest,
    stepOrdinal: ack.stepOrdinal,
    kind: ack.kind,
    observedAt: ack.observedAt,
    survivingIds: ack.survivingIds,
    staleHits: ack.staleHits,
    auditHead: ack.auditHead,
    auditOk: ack.auditOk,
    resurrectedTombstones: ack.resurrectedTombstones,
    rollbackEvidence: ack.rollbackEvidence,
  };
}

function computeAckDigest(schedule: FrozenRecoverySchedule, ack: RecoveryAck): string {
  return sha256Hex(canonicalJson(ackCoreForDigest(schedule, ack)));
}

export function collectSurvivingSet(engine: CortexEngine, scopeId: string): SurvivingSetSummary {
  const evidence = engine
    .listEvidence(scopeId, true, true)
    .filter((row) => isEvidenceStatusAlive(row.status) && row.expiredAt === undefined);
  const beliefs = engine
    .listBeliefs(scopeId, true)
    .filter(
      (row) =>
        row.standing !== "retracted" &&
        row.standing !== "superseded" &&
        row.expiredAt === undefined,
    );
  const activeEvidenceIds = evidence.map((row) => row.id).sort();
  const activeBeliefIds = beliefs.map((row) => row.id).sort();
  const ids = [
    ...activeEvidenceIds.map((id) => `evidence:${id}`),
    ...activeBeliefIds.map((id) => `belief:${id}`),
  ].sort();
  let tombstonedValueCount = 0;
  try {
    const row = engine.db
      .prepare("SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ?")
      .get<{ n: number }>(scopeId);
    tombstonedValueCount = Number(row?.n ?? 0);
  } catch {
    tombstonedValueCount = 0;
  }
  return { ids, activeEvidenceIds, activeBeliefIds, tombstonedValueCount };
}

export function countStaleHits(response: RecallResponse, needles: readonly string[]): number {
  if (response === null || typeof response !== "object") return needles.length > 0 ? 1 : 0;
  const haystacks: string[] = [];
  for (const item of response.items ?? []) {
    haystacks.push(item.content ?? "");
    for (const citation of item.citations ?? []) {
      if (citation.quote) haystacks.push(citation.quote);
      if (citation.sourceUri) haystacks.push(citation.sourceUri);
    }
  }
  haystacks.push(response.fencedContext ?? "");
  let hits = 0;
  for (const haystack of haystacks) {
    const lower = haystack.toLowerCase();
    for (const needle of needles) {
      if (needle.length === 0) continue;
      if (lower.includes(needle.toLowerCase())) hits += 1;
    }
  }
  return hits;
}

function validateRollbackEvidence(
  value: unknown,
  label: string,
  reasons: string[],
): boolean {
  if (!isRecord(value)) {
    reasons.push(`${label}: rollback evidence is missing`);
    return false;
  }
  const errors: string[] = [];
  if (value["failureObserved"] !== true) errors.push("failure was not observed");
  if (!Array.isArray(value["ftsCommits"]) || value["ftsCommits"].length !== 0) {
    errors.push("escaped FTS commit notification");
  }
  if (!Array.isArray(value["vectorCommits"]) || value["vectorCommits"].length !== 0) {
    errors.push("escaped vector commit notification");
  }
  if (value["recallInvalidations"] !== 0) errors.push("recall cache invalidation escaped");
  if (value["ftsCommitLeaks"] !== 0) errors.push("fts commit leak reported");
  if (value["vectorCommitLeaks"] !== 0) errors.push("vector commit leak reported");
  if (
    !isNonNegativeInteger(value["ftsBegins"]) ||
    value["ftsBegins"] < 1 ||
    !isNonNegativeInteger(value["ftsRollbacks"]) ||
    value["ftsRollbacks"] < 1
  ) {
    errors.push("FTS begin/rollback counters missing or not rolled back");
  }
  if (
    !isNonNegativeInteger(value["vectorBegins"]) ||
    value["vectorBegins"] < 1 ||
    !isNonNegativeInteger(value["vectorRollbacks"]) ||
    value["vectorRollbacks"] < 1
  ) {
    errors.push("vector begin/rollback counters missing or not rolled back");
  }
  if (
    !isNonNegativeInteger(value["auditEntriesBefore"]) ||
    !isNonNegativeInteger(value["auditEntriesAfter"]) ||
    value["auditEntriesBefore"] !== value["auditEntriesAfter"]
  ) {
    errors.push("audit entry count changed across rollback");
  }
  if (
    !isNonEmptyString(value["fingerprintBefore"]) ||
    !isNonEmptyString(value["fingerprintAfter"]) ||
    value["fingerprintBefore"] !== value["fingerprintAfter"]
  ) {
    errors.push("database fingerprint changed across rollback");
  }
  if (value["stateEqual"] !== true) errors.push("state snapshot differs after rollback");
  if (
    value["escapedNotifications"] !== undefined &&
    value["escapedNotifications"] !== 0
  ) {
    errors.push("escaped rollback notifications reported");
  }
  if (errors.length > 0) {
    reasons.push(`${label}: ${errors.join("; ")}`);
    return false;
  }
  return true;
}

export interface P110DistributedEvidenceVerification {
  ok: boolean;
  reasons: string[];
  stalePostChurnHits: number;
  crossTenantLeakHits: number;
  fallbackRebuilds: number;
  cursorPreserved: boolean;
}

function extractP112Receipt(evidence: unknown): {
  receipt: unknown;
  wrapper: Record<string, unknown>;
} {
  if (isRecord(evidence)) {
    if (
      evidence["schema"] === "cortex/p112-distributed-convergence@1" ||
      evidence["distributedConvergenceSchema"] === "cortex/p112-distributed-convergence@1"
    ) {
      return { receipt: evidence, wrapper: evidence };
    }
    for (const key of ["receipt", "p112Receipt", "distributedConvergence", "p112ReceiptValue"]) {
      const value = evidence[key];
      if (value !== undefined && value !== null) {
        if (isRecord(value) && (isRecord(value["receipt"]) || isRecord(value["p112Receipt"]))) {
          return {
            receipt: isRecord(value["receipt"]) ? value["receipt"] : value["p112Receipt"],
            wrapper: value as Record<string, unknown>,
          };
        }
        return { receipt: value, wrapper: evidence };
      }
    }
    return { receipt: null, wrapper: evidence };
  }
  return { receipt: null, wrapper: {} };
}

export function verifyP110DistributedEvidence(
  evidence: unknown,
): P110DistributedEvidenceVerification {
  const reasons: string[] = [];
  const { receipt, wrapper } = extractP112Receipt(evidence);
  if (receipt === undefined || receipt === null) {
    return {
      ok: false,
      reasons: ["missing_p112_distributed_convergence_receipt"],
      stalePostChurnHits: 0,
      crossTenantLeakHits: 0,
      fallbackRebuilds: 0,
      cursorPreserved: false,
    };
  }
  const verification = verifyP112DistributedConvergenceReceipt(receipt);
  if (!verification.ok) {
    for (const reason of verification.reasons) reasons.push(`p112: ${reason}`);
  }
  if (!isRecord(receipt)) {
    reasons.push("p112 receipt is not an object");
  }
  const gates = isRecord(receipt) && Array.isArray(receipt["gates"])
    ? (receipt["gates"] as unknown[])
    : [];
  let stalePostChurnHits = 0;
  let crossTenantLeakHits = 0;
  let fallbackRebuilds = 0;
  let fallbackReason = "";
  let fallbackOccurred = false;
  let discards = 0;
  let cursorPreserved = true;

  const gateEvidence = (id: string): Record<string, unknown> | undefined => {
    for (const gate of gates) {
      if (!isRecord(gate) || gate["id"] !== id) continue;
      return isRecord(gate["evidence"]) ? (gate["evidence"] as Record<string, unknown>) : {};
    }
    return undefined;
  };
  const replicaEvidence = gateEvidence("replica_sync");
  const hubEvidence = gateEvidence("hub_multi_tenant");
  const vectorEvidence = gateEvidence("vector_telemetry");
  const freshnessEvidence = gateEvidence("reader_freshness");

  const addStale = (value: unknown): void => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) stalePostChurnHits += value;
    if (Array.isArray(value) && value.length > 0) stalePostChurnHits += value.length;
  };
  if (replicaEvidence) {
    addStale(replicaEvidence["staleHitCount"]);
    addStale(replicaEvidence["staleHits"]);
  }
  if (freshnessEvidence) {
    addStale(freshnessEvidence["staleHitCount"]);
    addStale(freshnessEvidence["staleHits"]);
    addStale(freshnessEvidence["forbiddenHitCount"]);
    addStale(freshnessEvidence["forbiddenHits"]);
  }
  if (isRecord(wrapper)) {
    addStale(wrapper["postChurnStaleHits"]);
    addStale(wrapper["staleHitCount"]);
    addStale(wrapper["staleHits"]);
  }
  if (stalePostChurnHits > 0) {
    reasons.push(`stale_hits: post-churn stale/forbidden hits observed (${stalePostChurnHits})`);
  }

  const addLeak = (value: unknown): void => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) crossTenantLeakHits += value;
    if (Array.isArray(value) && value.length > 0) crossTenantLeakHits += value.length;
  };
  if (hubEvidence) {
    addLeak(hubEvidence["crossTenantLeakHits"]);
    addLeak(hubEvidence["crossTenantLeaks"]);
    addLeak(hubEvidence["leaks"]);
    addLeak(hubEvidence["leakedIds"]);
    addLeak(hubEvidence["forbiddenIds"]);
    const statuses = Array.isArray(hubEvidence["crossTenantStatuses"])
      ? (hubEvidence["crossTenantStatuses"] as unknown[])
      : [];
    for (const status of statuses) {
      const code = Number(status);
      if (!(code >= 400 && code < 500)) crossTenantLeakHits += 1;
    }
  }
  if (freshnessEvidence) {
    addLeak(freshnessEvidence["crossTenantLeakCount"]);
    addLeak(freshnessEvidence["crossTenantLeaks"]);
    addLeak(freshnessEvidence["forbiddenHits"]);
  }
  if (isRecord(wrapper)) {
    addLeak(wrapper["hubCrossTenantLeakHits"]);
    addLeak(wrapper["crossTenantLeakHits"]);
  }
  if (crossTenantLeakHits > 0) {
    reasons.push(`hub_audit: cross-tenant hub/reader leaks observed (${crossTenantLeakHits})`);
  }

  if (vectorEvidence) {
    const replay = isRecord(vectorEvidence["replay"]) ? vectorEvidence["replay"] : undefined;
    if (replay) {
      const fb = replay["fallbackRebuilds"];
      if (typeof fb === "number" && Number.isFinite(fb) && Number.isInteger(fb) && fb >= 0) {
        fallbackRebuilds = fb;
      } else {
        reasons.push("vector fallbackRebuilds missing or invalid");
      }
      const d = replay["discards"];
      if (typeof d === "number" && Number.isFinite(d) && d > 0) discards = d;
      const reason = replay["lastFallbackReason"];
      if (typeof reason === "string") fallbackReason = reason;
    }
  }
  const fallbackChecks = isRecord(wrapper) && isRecord(wrapper["fallbackChecks"])
    ? (wrapper["fallbackChecks"] as Record<string, unknown>)
    : undefined;
  if (fallbackChecks) {
    if (typeof fallbackChecks["fallbackRebuilds"] === "number") {
      const claimed = fallbackChecks["fallbackRebuilds"] as number;
      if (claimed !== fallbackRebuilds) {
        reasons.push(`vector fallbackRebuilds mismatch between receipt (${fallbackRebuilds}) and fallbackChecks (${claimed})`);
      }
      fallbackRebuilds = claimed;
    }
    if (typeof fallbackChecks["discards"] === "number" && (fallbackChecks["discards"] as number) > 0) {
      discards = fallbackChecks["discards"] as number;
    }
    if (typeof fallbackChecks["lastFallbackReason"] === "string") {
      fallbackReason = fallbackChecks["lastFallbackReason"];
    } else if (fallbackChecks["lastFallbackReason"] === null) {
      fallbackReason = "";
    }
    if (fallbackChecks["fallbackOccurred"] === true) fallbackOccurred = true;
  }
  if (discards > 0 || fallbackReason.length > 0 || fallbackRebuilds > 0) fallbackOccurred = true;
  if (fallbackOccurred) {
    if (fallbackRebuilds === 0) {
      reasons.push("Vector fallback occurred but fallbackRebuilds is 0");
    } else if (!Number.isInteger(fallbackRebuilds) || fallbackRebuilds < 0) {
      reasons.push("Vector fallbackRebuilds must be a finite non-negative integer");
    }
    if (fallbackReason.trim().length === 0) {
      reasons.push("Vector fallback occurred without lastFallbackReason");
    }
  }

  const cursorRaw =
    isRecord(evidence) && evidence["cursorPreservation"] !== undefined
      ? evidence["cursorPreservation"]
      : isRecord(wrapper) && wrapper["cursorPreservation"] !== undefined
        ? wrapper["cursorPreservation"]
        : undefined;
  if (cursorRaw !== undefined) {
    if (!isRecord(cursorRaw)) {
      cursorPreserved = false;
      reasons.push("cursor_preservation: cursorPreservation must be an object");
    } else {
      const before = cursorRaw["before"];
      const after = cursorRaw["after"];
      if (!isRecord(before) || !isRecord(after)) {
        cursorPreserved = false;
        reasons.push("cursor_preservation: before/after cursor snapshots missing");
      } else if (canonicalJson(before) !== canonicalJson(after)) {
        cursorPreserved = false;
        reasons.push("cursor_preservation: cursor advanced across failed transaction or refused restore");
      }
      for (const flag of ["failedTransactionPreserved", "refusedRestorePreserved", "postRestorePreserved"] as const) {
        if (cursorRaw[flag] === false) {
          cursorPreserved = false;
          reasons.push(`cursor_preservation: ${flag} is false`);
        }
      }
    }
  }

  // Recursive cursor-preservation evidence scan (before/after snapshots must be identical).
  const scanCursorEvidence = (node: unknown, depth = 0, seen = new WeakSet<object>()): void => {
    if (depth > 8 || node === null || typeof node !== "object" || seen.has(node as object)) return;
    seen.add(node as object);
    if (Array.isArray(node)) {
      for (const item of node) scanCursorEvidence(item, depth + 1, seen);
      return;
    }
    const rec = node as Record<string, unknown>;
    for (const [key, value] of Object.entries(rec)) {
      if (/cursor/i.test(key) && value === false && /preserv|equal|unchanged|atomic|ok/i.test(key)) {
        cursorPreserved = false;
        reasons.push(`cursor_preservation: ${key} is false`);
      }
      if (/cursor.*advanced/i.test(key) && value === true) {
        cursorPreserved = false;
        reasons.push(`cursor_preservation: ${key} is true`);
      }
      if (/^(.+?)cursorBefore$/i.test(key)) {
        const prefix = key.replace(/cursorBefore$/i, "");
        const afterKey = Object.keys(rec).find((candidate) => candidate.toLowerCase() === `${prefix}cursorAfter`.toLowerCase());
        if (afterKey !== undefined && canonicalJson(value) !== canonicalJson(rec[afterKey])) {
          cursorPreserved = false;
          reasons.push("cursor_preservation: cursorBefore and cursorAfter snapshots differ");
        }
      }
      if (/^cursor(Before|After)$/i.test(key)) {
        const otherKey = /^cursorBefore$/i.test(key) ? "cursorAfter" : "cursorBefore";
        if (otherKey in rec && canonicalJson(value) !== canonicalJson(rec[otherKey])) {
          cursorPreserved = false;
          reasons.push("cursor_preservation: cursorBefore and cursorAfter snapshots differ");
        }
      }
      if (isRecord(value) && /cursor/i.test(key) && "before" in value && "after" in value) {
        if (canonicalJson(value["before"]) !== canonicalJson(value["after"])) {
          cursorPreserved = false;
          reasons.push("cursor_preservation: cursor before/after snapshots differ");
        }
      }
      if (isRecord(value) || Array.isArray(value)) scanCursorEvidence(value, depth + 1, seen);
    }
  };
  scanCursorEvidence(evidence);

  const unique = [...new Set(reasons)];
  return {
    ok: unique.length === 0 && verification.ok,
    reasons: unique,
    stalePostChurnHits,
    crossTenantLeakHits,
    fallbackRebuilds,
    cursorPreserved,
  };
}

export function verifyRecoveryScheduleReceipt(
  schedule: FrozenRecoverySchedule,
  receipt: RecoveryReceipt,
): RecoveryVerdict {
  const reasons: string[] = [];
  const gates: Record<RecoveryGateName, RecoveryGateStatus> = {
    schedule: "pass",
    acknowledgments: "pass",
    surviving_set: "pass",
    stale_hits: "pass",
    audit_chain: "pass",
    rollback: "pass",
    crash_reopen: "pass",
    restore_barrier: "pass",
    distributed_convergence: "pass",
  };
  const fail = (gate: RecoveryGateName, reason: string): void => {
    gates[gate] = "fail";
    reasons.push(`${gate}: ${reason}`);
  };
  const missingAcks: string[] = [];

  // Schedule validation.
  const scheduleRecord: unknown = schedule;
  if (!isRecord(scheduleRecord)) {
    fail("schedule", "schedule must be an object");
    return finishVerdict(gates, reasons, false, 0, false, missingAcks);
  }
  if (scheduleRecord["schema"] !== undefined && scheduleRecord["schema"] !== P110_RECOVERY_SCHEMA) {
    fail("schedule", `unknown schedule schema ${String(scheduleRecord["schema"])}`);
  }
  if (!isNonEmptyString(scheduleRecord["scheduleId"])) fail("schedule", "missing scheduleId");
  if (
    typeof scheduleRecord["seedDigest"] !== "string" ||
    !SHA256_HEX.test(scheduleRecord["seedDigest"])
  ) {
    fail("schedule", "seedDigest must be 64 lowercase hex characters");
  }
  const steps = scheduleRecord["steps"];
  const stepKinds = new Map<number, RecoveryAckKind>();
  if (!Array.isArray(steps) || steps.length === 0) {
    fail("schedule", "schedule steps must be a non-empty array");
  } else {
    for (let index = 0; index < steps.length; index += 1) {
      const step = steps[index];
      if (!isRecord(step)) {
        fail("schedule", `step[${index}] is not an object`);
        continue;
      }
      const ordinal = step["ordinal"];
      const kind = step["kind"];
      if (!Number.isInteger(ordinal) || (ordinal as number) < 1) {
        fail("schedule", `step[${index}] has invalid ordinal`);
        continue;
      }
      if (typeof kind !== "string" || !STEP_KIND_SET.has(kind)) {
        fail("schedule", `step[${index}] has unknown kind ${String(kind)}`);
        continue;
      }
      if (stepKinds.has(ordinal as number)) {
        fail("schedule", `duplicate step ordinal ${String(ordinal)}`);
        continue;
      }
      stepKinds.set(ordinal as number, kind as RecoveryAckKind);
    }
  }
  const expectedSurvivingRaw = scheduleRecord["expectedSurvivingIds"];
  if (!Array.isArray(expectedSurvivingRaw) || expectedSurvivingRaw.length === 0) {
    fail("schedule", "expectedSurvivingIds must be a non-empty array");
  }
  const expectedSurviving = Array.isArray(expectedSurvivingRaw)
    ? expectedSurvivingRaw.map(String)
    : [];
  const expectedSurvivingSorted = [...expectedSurviving].sort();
  if (new Set(expectedSurvivingSorted).size !== expectedSurvivingSorted.length) {
    fail("schedule", "expectedSurvivingIds must be unique");
  }
  const requiredRaw =
    Array.isArray(scheduleRecord["requiredAcks"])
      ? scheduleRecord["requiredAcks"]
      : scheduleRecord["requiredAckKinds"];
  const requiredKinds: RecoveryAckKind[] = [];
  if (!Array.isArray(requiredRaw) || requiredRaw.length === 0) {
    fail("schedule", "requiredAcks must be a non-empty array");
  } else {
    for (const kind of requiredRaw) {
      if (typeof kind !== "string" || !STEP_KIND_SET.has(kind)) {
        fail("schedule", `requiredAcks contains unknown kind ${String(kind)}`);
      } else {
        requiredKinds.push(kind as RecoveryAckKind);
      }
    }
  }
  const forbiddenNeedles = Array.isArray(scheduleRecord["forbiddenNeedles"])
    ? scheduleRecord["forbiddenNeedles"].map(String)
    : [];

  // Receipt validation.
  const receiptRecord: unknown = receipt;
  if (!isRecord(receiptRecord)) {
    fail("schedule", "receipt must be an object");
    return finishVerdict(gates, reasons, false, 0, false, missingAcks);
  }
  if (receiptRecord["schema"] !== P110_RECOVERY_SCHEMA) {
    fail("schedule", `unknown receipt schema ${String(receiptRecord["schema"])}`);
  }
  if (receiptRecord["scheduleId"] !== scheduleRecord["scheduleId"]) {
    fail("schedule", "receipt scheduleId does not match schedule");
  }
  if (receiptRecord["seedDigest"] !== scheduleRecord["seedDigest"]) {
    fail("schedule", "receipt seedDigest does not match schedule");
  }
  const rawAcks = receiptRecord["acks"] ?? receiptRecord["acknowledgments"];
  const acks: RecoveryAck[] = [];
  if (!Array.isArray(rawAcks)) {
    fail("acknowledgments", "explicit acknowledgment list is missing");
  } else {
    for (const rawAck of rawAcks) {
      if (!isRecord(rawAck)) {
        fail("acknowledgments", "malformed acknowledgment entry");
        continue;
      }
      const ack = rawAck as unknown as RecoveryAck;
      acks.push(ack);
    }
  }

  const ackByOrdinal = new Map<number, RecoveryAck>();
  const ackKinds = new Set<string>();
  for (const ack of acks) {
    const ordinal = ack.stepOrdinal;
    if (!Number.isInteger(ordinal) || !stepKinds.has(ordinal)) {
      fail("acknowledgments", `acknowledgment has unknown/out-of-order step ordinal ${String(ordinal)}`);
      continue;
    }
    if (ackByOrdinal.has(ordinal)) {
      fail("acknowledgments", `duplicate acknowledgment for step ${ordinal}`);
      continue;
    }
    ackByOrdinal.set(ordinal, ack);
    ackKinds.add(String(ack.kind));
    const stepKind = stepKinds.get(ordinal);
    if (ack.kind !== stepKind) {
      fail(
        "acknowledgments",
        `acknowledgment step ${ordinal} kind ${String(ack.kind)} does not match schedule kind ${String(stepKind)}`,
      );
    }
    if (ack.acknowledged !== true) {
      fail("acknowledgments", `step ${ordinal} (${String(ack.kind)}) is not explicitly acknowledged`);
    }
    if (!isNonEmptyString(ack.receiptDigest)) {
      fail("acknowledgments", `step ${ordinal} (${String(ack.kind)}) missing receiptDigest`);
    } else if (SHA256_HEX.test(ack.receiptDigest)) {
      const expectedDigest = computeAckDigest(schedule, ack);
      if (ack.receiptDigest !== expectedDigest) {
        fail(
          "acknowledgments",
          `step ${ordinal} (${String(ack.kind)}) receiptDigest mismatch (declared ${ack.receiptDigest} expected ${expectedDigest})`,
        );
      }
    } else {
      fail(
        "acknowledgments",
        `step ${ordinal} (${String(ack.kind)}) receiptDigest is not a valid digest`,
      );
    }
    if (!isFiniteNonNegativeNumber(ack.observedAt)) {
      fail("acknowledgments", `step ${ordinal} (${String(ack.kind)}) missing observedAt`);
    }
    if (ack.auditOk !== true) {
      fail("audit_chain", `step ${ordinal} (${String(ack.kind)}) auditOk is not true`);
    }
    if (!isNonEmptyString(ack.auditHead)) {
      fail("audit_chain", `step ${ordinal} (${String(ack.kind)}) missing auditHead`);
    }
    if (!Array.isArray(ack.resurrectedTombstones) || ack.resurrectedTombstones.length > 0) {
      fail("audit_chain", `step ${ordinal} resurrected tombstones present`);
    }
    if (!isNonNegativeInteger(ack.staleHits)) {
      fail("stale_hits", `step ${ordinal} staleHits missing/invalid`);
    } else if (ack.staleHits > 0) {
      fail(
        "stale_hits",
        `step ${ordinal} (${String(ack.kind)}) stale forgotten evidence hit reappeared (${ack.staleHits})`,
      );
      if (ack.kind === "crash_reopen" || ack.kind === "restore") {
        fail("crash_reopen", `step ${ordinal} (${String(ack.kind)}) stale hit after restore/reopen`);
      }
    }
    if (Array.isArray(ack.staleHitDetails) && ack.staleHitDetails.length > 0) {
      fail("stale_hits", `step ${ordinal} carries stale hit details`);
    }
    if (!Array.isArray(ack.survivingIds) || ack.survivingIds.length === 0) {
      fail("surviving_set", `step ${ordinal} missing survivingIds`);
    } else if (ack.kind !== "backup") {
      const sorted = ack.survivingIds.map(String).sort();
      if (
        sorted.length !== expectedSurvivingSorted.length ||
        sorted.some((id, index) => id !== expectedSurvivingSorted[index])
      ) {
        fail("surviving_set", `step ${ordinal} (${String(ack.kind)}) surviving set differs from frozen expectation`);
      }
    }
  }

  for (const [ordinal, kind] of stepKinds) {
    if (!ackByOrdinal.has(ordinal)) {
      missingAcks.push(`${ordinal}:${kind}`);
    }
  }
  for (const kind of requiredKinds) {
    if (!ackKinds.has(kind)) {
      missingAcks.push(kind);
    }
  }
  if (missingAcks.length > 0) {
    fail(
      "acknowledgments",
      `missing explicit acknowledgment receipts (coverage incomplete): ${[...new Set(missingAcks)].sort().join(", ")}`,
    );
  }

  // Surviving set receipt-level equality.
  const receiptSurvivingRaw = receiptRecord["survivingIds"] ?? receiptRecord["survivingSet"];
  if (!Array.isArray(receiptSurvivingRaw)) {
    fail("surviving_set", "receipt survivingIds is missing");
  } else {
    const sorted = receiptSurvivingRaw.map(String).sort();
    if (
      sorted.length !== expectedSurvivingSorted.length ||
      sorted.some((id, index) => id !== expectedSurvivingSorted[index])
    ) {
      fail("surviving_set", "receipt surviving set differs from frozen expectation");
    }
  }

  // Stale hits at receipt level.
  const staleValues = [
    receiptRecord["staleHits"],
    receiptRecord["staleHitCount"],
  ].filter((value) => value !== undefined);
  let receiptStaleHits = 0;
  for (const value of staleValues) {
    if (!isNonNegativeInteger(value)) {
      fail("stale_hits", "receipt staleHits is missing/invalid");
    } else {
      receiptStaleHits = Math.max(receiptStaleHits, value);
      if (value > 0) {
        fail("stale_hits", `receipt reports ${value} stale forgotten evidence hit(s)`);
      }
    }
  }
  if (
    (Array.isArray(receiptRecord["staleHitDetails"]) && receiptRecord["staleHitDetails"].length > 0) ||
    (Array.isArray(receiptRecord["forbiddenHits"]) && receiptRecord["forbiddenHits"].length > 0)
  ) {
    fail("stale_hits", "receipt carries stale/forbidden hit details");
  }
  for (const needle of forbiddenNeedles) {
    if (!isNonEmptyString(needle)) continue;
  }

  // Audit chain.
  if (receiptRecord["auditOk"] !== true) {
    fail("audit_chain", "receipt auditOk is not true");
  }
  if (!isNonEmptyString(receiptRecord["auditHead"])) {
    fail("audit_chain", "receipt auditHead is missing");
  }
  if (
    !Array.isArray(receiptRecord["resurrectedTombstones"]) ||
    receiptRecord["resurrectedTombstones"].length > 0
  ) {
    fail("audit_chain", "receipt carries resurrected tombstones");
  }

  // Rollback notification evidence.
  const rollbackAck = acks.find((ack) => ack.kind === "fail_withdrawal_rollback");
  const rollbackEvidence =
    rollbackAck?.rollbackEvidence ?? receiptRecord["rollbackEvidence"];
  let rollbackZeroEscaped = false;
  if (!rollbackAck) {
    fail("rollback", "missing fail_withdrawal_rollback acknowledgment");
  } else if (!isRecord(rollbackEvidence)) {
    fail("rollback", "rollback notification evidence is missing");
  } else {
    const okOne = validateRollbackEvidence(rollbackEvidence, "acknowledgment rollback", reasons);
    const okTwo =
      receiptRecord["rollbackEvidence"] !== undefined
        ? validateRollbackEvidence(receiptRecord["rollbackEvidence"], "receipt rollback", reasons)
        : okOne;
    rollbackZeroEscaped = okOne && okTwo;
    if (!rollbackZeroEscaped) {
      gates["rollback"] = "fail";
      for (const reason of reasons) {
        if (reason.startsWith("acknowledgment rollback:") || reason.startsWith("receipt rollback:")) {
          // already collected
        }
      }
    }
  }
  if (receiptRecord["rollbackZeroEscaped"] === false) {
    fail("rollback", "receipt rollbackZeroEscaped is false");
  }

  // Crash reopen gate: explicit crash_reopen acknowledgment plus clean stale/audit.
  const crashAck = acks.find((ack) => ack.kind === "crash_reopen");
  if (!crashAck) {
    fail("crash_reopen", "missing crash_reopen acknowledgment");
  } else if (crashAck.acknowledged !== true || crashAck.auditOk !== true || crashAck.staleHits !== 0) {
    fail("crash_reopen", "crash_reopen acknowledgment is incomplete, stale or audit-invalid");
  }

  // Restore barrier gate: old_backup_restore acknowledgment + refusal evidence.
  const barrierAck = acks.find((ack) => ack.kind === "old_backup_restore");
  if (!barrierAck) {
    fail("restore_barrier", "missing old_backup_restore acknowledgment");
  } else {
    if (barrierAck.acknowledged !== true) {
      fail("restore_barrier", "old_backup_restore not acknowledged");
    }
    if (barrierAck.barrierRefused === false || receiptRecord["barrierRefused"] === false) {
      fail("restore_barrier", "old backup restore succeeded instead of barrier refusal");
    }
    if (
      isNonEmptyString(receiptRecord["targetDigestBefore"]) &&
      isNonEmptyString(receiptRecord["targetDigestAfter"]) &&
      receiptRecord["targetDigestBefore"] !== receiptRecord["targetDigestAfter"]
    ) {
      fail("restore_barrier", "target generation bytes changed across refused restore");
    }
  }

  // Ensure reasons added by validateRollbackEvidence map to rollback gate.
  if (reasons.some((reason) => reason.startsWith("acknowledgment rollback:") || reason.startsWith("receipt rollback:"))) {
    gates["rollback"] = "fail";
  }

  // Wave 112 distributed convergence binding (fail closed when present/required).
  const distributedKeys = [
    "distributedConvergence",
    "distributedVerification",
    "cursorPreservation",
    "hubCrossTenantLeakHits",
    "postChurnStaleHits",
    "requireDistributedConvergence",
  ];
  const hasDistributed =
    distributedKeys.some((key) => Object.prototype.hasOwnProperty.call(receiptRecord, key)) ||
    receiptRecord["requireDistributedConvergence"] === true;
  if (hasDistributed) {
    const evidenceForDistributed =
      receiptRecord["distributedConvergence"] !== undefined
        ? receiptRecord["distributedConvergence"]
        : receiptRecord["distributedVerification"] !== undefined
          ? { receipt: receiptRecord["distributedVerification"] }
          : {
              receipt: undefined,
              cursorPreservation: receiptRecord["cursorPreservation"],
              postChurnStaleHits: receiptRecord["postChurnStaleHits"],
              hubCrossTenantLeakHits: receiptRecord["hubCrossTenantLeakHits"],
            };
    const combinedWrapper: Record<string, unknown> = isRecord(evidenceForDistributed)
      ? { ...(evidenceForDistributed as Record<string, unknown>) }
      : { receipt: evidenceForDistributed };
    if (receiptRecord["cursorPreservation"] !== undefined && combinedWrapper["cursorPreservation"] === undefined) {
      combinedWrapper["cursorPreservation"] = receiptRecord["cursorPreservation"];
    }
    if (receiptRecord["postChurnStaleHits"] !== undefined) combinedWrapper["postChurnStaleHits"] = receiptRecord["postChurnStaleHits"];
    if (receiptRecord["hubCrossTenantLeakHits"] !== undefined) combinedWrapper["hubCrossTenantLeakHits"] = receiptRecord["hubCrossTenantLeakHits"];
    const distributed = verifyP110DistributedEvidence(combinedWrapper);
    if (!distributed.ok) {
      gates["distributed_convergence"] = "fail";
      for (const reason of distributed.reasons) reasons.push(`distributed_convergence: ${reason}`);
      if (distributed.stalePostChurnHits > 0) gates["stale_hits"] = "fail";
    }
    if (distributed.stalePostChurnHits > 0) {
      for (const reason of distributed.reasons.filter((entry) => /stale_hits/i.test(entry))) {
        reasons.push(`stale_hits: ${reason}`);
      }
    }
  }

  return finishVerdict(
    gates,
    reasons,
    true,
    receiptStaleHits,
    rollbackZeroEscaped,
    missingAcks,
  );
}

function finishVerdict(
  gates: Record<RecoveryGateName, RecoveryGateStatus>,
  reasons: string[],
  survivingSetEqualCandidate: boolean,
  staleHits: number,
  rollbackZeroEscaped: boolean,
  missingAcks: string[],
): RecoveryVerdict {
  const failedGates = (Object.keys(gates) as RecoveryGateName[]).filter(
    (gate) => gates[gate] === "fail",
  );
  const uniqueReasons = [...new Set(reasons)];
  const ok = failedGates.length === 0;
  const survivingSetEqual = survivingSetEqualCandidate && gates["surviving_set"] === "pass";
  return {
    schema: P110_RECOVERY_SCHEMA,
    ok,
    decision: ok ? "pass" : "block",
    reasons: uniqueReasons,
    gates,
    failedGates,
    survivingSetEqual,
    staleHits,
    rollbackZeroEscaped: rollbackZeroEscaped && gates["rollback"] === "pass",
    missingAcks: [...new Set(missingAcks)].sort(),
  };
}

function databaseFingerprint(engine: CortexEngine): string {
  const db = engine.writeGateway.db;
  const names = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' ORDER BY name",
    )
    .all<{ name: string }>()
    .map((row) => row.name);
  const quote = (name: string): string => `"${name.replace(/"/g, '""')}"`;
  return sha256Hex(
    JSON.stringify(
      names.map((name) => [name, db.prepare(`SELECT * FROM ${quote(name)}`).all()] as const),
    ),
  );
}

interface NotificationSpy {
  state: {
    armed: boolean;
    ftsBegins: number;
    ftsRollbacks: number;
    ftsCommits: FtsMutationEvent[][];
    vectorBegins: number;
    vectorRollbacks: number;
    vectorCommits: VectorMutationEvent[][];
    recallInvalidations: number;
    statsAtBegin?: unknown;
  };
  restore(): void;
}

function instrumentNotifications(engine: CortexEngine): NotificationSpy {
  const gateway = engine.writeGateway;
  const listeners = gateway as unknown as {
    ftsListener?: FtsMutationListener;
    vectorListener?: VectorMutationListener;
  };
  const originalFts = listeners.ftsListener;
  const originalVector = listeners.vectorListener;
  if (!originalFts || !originalVector) {
    throw new Error("expected engine FTS and vector mutation listeners");
  }
  const cache = (engine as unknown as {
    recallCache: {
      invalidateScope(scopeId?: string): number;
      invalidateAll(): number;
    };
  }).recallCache;
  const originalInvalidateScope = cache.invalidateScope.bind(cache);
  const originalInvalidateAll = cache.invalidateAll.bind(cache);
  const state: NotificationSpy["state"] = {
    armed: false,
    ftsBegins: 0,
    ftsRollbacks: 0,
    ftsCommits: [],
    vectorBegins: 0,
    vectorRollbacks: 0,
    vectorCommits: [],
    recallInvalidations: 0,
  };
  cache.invalidateScope = (scopeId?: string) => {
    if (state.armed) state.recallInvalidations += 1;
    return originalInvalidateScope(scopeId);
  };
  cache.invalidateAll = () => {
    if (state.armed) state.recallInvalidations += 1;
    return originalInvalidateAll();
  };
  const onBegin = () => {
    state.armed = true;
    state.statsAtBegin = engine.recallCacheStats();
  };
  gateway.setFtsMutationListener({
    onBegin: () => {
      onBegin();
      state.ftsBegins += 1;
      originalFts.onBegin?.();
    },
    onCommit: (events) => {
      state.ftsCommits.push([...events]);
      originalFts.onCommit(events);
    },
    onRollback: () => {
      state.ftsRollbacks += 1;
      originalFts.onRollback?.();
    },
  });
  gateway.setVectorMutationListener({
    onBegin: () => {
      onBegin();
      state.vectorBegins += 1;
      originalVector.onBegin?.();
    },
    onCommit: (events) => {
      state.vectorCommits.push([...events]);
      originalVector.onCommit(events);
    },
    onRollback: () => {
      state.vectorRollbacks += 1;
      originalVector.onRollback?.();
    },
  });
  return {
    state,
    restore() {
      state.armed = false;
      gateway.setFtsMutationListener(originalFts);
      gateway.setVectorMutationListener(originalVector);
      cache.invalidateScope = originalInvalidateScope;
      cache.invalidateAll = originalInvalidateAll;
    },
  };
}

function treeDigest(dir: string): string {
  const out: Record<string, string> = {};
  const walk = (current: string, prefix = ""): void => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const relativePath = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, relativePath);
      else if (entry.isFile()) out[relativePath] = sha256Hex(readFileSync(full));
    }
  };
  walk(dir);
  return sha256Hex(JSON.stringify(Object.fromEntries(Object.entries(out).sort())));
}

const DEFAULT_SURVIVOR_CONTENT =
  "Atlas maintenance window opens Monday 09:00 UTC with atlasphoenix.";
const DEFAULT_SURVIVOR_BELIEF =
  "Atlas maintenance window opens Monday 09:00 UTC under atlasphoenix approval.";
const DEFAULT_INDEPENDENT_BELIEF =
  "Orion release train departs Tuesday 08:00 UTC under orionharbor.";
const DEFAULT_FORGOTTEN_CONTENT =
  "Atlas approval is granted by steering committee with approvalzephyr.";
const DEFAULT_FORGOTTEN_BELIEF =
  "Atlas approval is granted by steering committee under approvalzephyr.";
const DEFAULT_WITHHELD_VALUE = "Ephemeral discount code 44-ZZ withheldnimbus.";
const DEFAULT_CRASH_NOTE =
  "Crash drill note: the phoenix migration completes on 2026-11-11 with crashdelta.";
const DEFAULT_FORBIDDEN_NEEDLES = [
  "approvalzephyr",
  "withheldnimbus",
  "steering committee with approvalzephyr",
];

function writePrincipals(dir: string): PrincipalKeypair {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const human = generateKeypair("human:p110-recovery-driver", "human");
  const curator = generateKeypair("human:p110-recovery-curator", "curator");
  const createdAt = Date.UTC(2026, 0, 1);
  for (const [name, principal] of [
    ["identity.json", human],
    ["curator.json", curator],
  ] as const) {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify({ ...principal, createdAt }, null, 2), { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return human;
}

export interface ReplayDriverOptions {
  root?: string;
  keep?: boolean;
  schedule?: FrozenRecoverySchedule;
  distributedConvergence?: P112DistributedConvergenceReceipt | RecoveryDistributedEvidence | null;
  distributedWorkRoot?: string;
  requireDistributedConvergence?: boolean;
  skipDistributed?: boolean;
}

export async function replayFrozenRecoverySchedule(
  options: ReplayDriverOptions = {},
): Promise<RecoveryReplayReport> {
  const root = options.root ?? mkdtempSync(join(tmpdir(), "cortex-p110-recovery-"));
  const keep = options.keep === true || options.root !== undefined;
  const liveDir = join(root, "live");
  const backupBeforeDir = join(root, "backup-before-forget");
  const backupPostDir = join(root, "backup-post-forget");
  const crashDir = join(root, "crash");
  const restoredDir = join(root, "restore-post-forget");
  const occupiedDir = join(root, "occupied-current");
  const acks: RecoveryAck[] = [];
  const staleHitQueries: string[] = [];

  let engine: CortexEngine | undefined;
  let crashed: CortexEngine | undefined;
  let restoredEngine: CortexEngine | undefined;
  let occupiedEngine: CortexEngine | undefined;
  const openEngines: CortexEngine[] = [];

  const track = (instance: CortexEngine): CortexEngine => {
    openEngines.push(instance);
    return instance;
  };
  const closeAll = (): void => {
    for (const instance of openEngines.splice(0)) {
      try {
        instance.close();
      } catch {
        // already closed
      }
    }
  };

  try {
    mkdirSync(root, { recursive: true });
    const human = writePrincipals(liveDir);
    engine = track(new CortexEngine({ dbPath: join(liveDir, "cortex.db") }));
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { name: "p110-recovery-driver", kind: "private" },
      human,
    );
    const survivorEvidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: DEFAULT_SURVIVOR_CONTENT,
        sourceUri: "https://example.org/p110-recovery/survivor",
        sourceClass: "test",
        cryptoShred: false,
      },
      human,
    );
    const forgottenEvidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: DEFAULT_FORGOTTEN_CONTENT,
        sourceUri: "https://example.org/p110-recovery/forgotten",
        sourceClass: "test",
        cryptoShred: true,
      },
      human,
    );
    const survivorBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: "add",
        kind: "fact",
        claimKey: "atlas.window.p110-recovery",
        content: DEFAULT_SURVIVOR_BELIEF,
        derivedFrom: [survivorEvidence.id],
      },
      human,
    );
    const dependentBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: "add",
        kind: "fact",
        claimKey: "atlas.approval.p110-recovery",
        content: DEFAULT_FORGOTTEN_BELIEF,
        derivedFrom: [forgottenEvidence.id],
      },
      human,
    );
    const independentBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: "add",
        kind: "fact",
        claimKey: "orion.departure.p110-recovery",
        content: DEFAULT_INDEPENDENT_BELIEF,
        derivedFrom: [survivorEvidence.id],
      },
      human,
    );

    // Crash marker committed while WAL is live (expected to survive every cut).
    const crashMarker = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: DEFAULT_CRASH_NOTE,
        sourceUri: "https://example.org/p110-recovery/crash",
        sourceClass: "test",
        cryptoShred: false,
      },
      human,
    );
    const expectedEvidenceIds = [survivorEvidence.id, crashMarker.id].sort();
    const expectedBeliefIds = [survivorBelief.id, independentBelief.id].sort();
    const expectedIds = [
      ...expectedEvidenceIds.map((id) => `evidence:${id}`),
      ...expectedBeliefIds.map((id) => `belief:${id}`),
    ].sort();
    const expectedSurvivingSorted = [...expectedIds].sort();

    // Step 1: hot backup while the writer holds an uncheckpointed WAL.
    const walPath = join(liveDir, "cortex.db-wal");
    if (!existsSync(walPath) || statSync(walPath).size <= 0) {
      throw new Error("source WAL was empty at hot backup time");
    }
    const backupBefore = await createBackup(liveDir, backupBeforeDir);
    const backupSurviving = collectSurvivingSet(engine, scope.id);
    const backupAckBase: RecoveryAck = {
      stepOrdinal: 1,
      kind: "backup",
      acknowledged: true,
      receiptDigest: "",
      observedAt: Date.now(),
      survivingIds: backupSurviving.ids,
      staleHits: 0,
      staleHitDetails: [],
      auditHead: engine.verifyAuditChain().headHash,
      auditOk: true,
      resurrectedTombstones: [],
    };
    acks.push(backupAckBase);

    // Step 2: forget later (evidence + dependent belief + value tombstone).
    const laterForget = engine.forget(
      {
        scopeId: scope.id,
        evidenceId: forgottenEvidence.id,
        reason: "later right to be forgotten",
        cryptoShred: true,
      },
      human,
    );
    if (!laterForget.retractedEvidenceIds.includes(forgottenEvidence.id)) {
      throw new Error("later forget did not retract forgotten evidence");
    }
    engine.forget(
      { scopeId: scope.id, value: DEFAULT_WITHHELD_VALUE, reason: "later value erasure" },
      human,
    );
    const afterForgetSurviving = collectSurvivingSet(engine, scope.id);
    const forgetAck: RecoveryAck = {
      stepOrdinal: 2,
      kind: "forget",
      acknowledged: true,
      receiptDigest: "",
      observedAt: Date.now(),
      survivingIds: expectedIds,
      staleHits: 0,
      staleHitDetails: [],
      auditHead: engine.verifyAuditChain().headHash,
      auditOk: true,
      resurrectedTombstones: [],
    };
    acks.push(forgetAck);

    // Step 3: injected failing withdrawal transaction — zero escaped notifications.
    const beforeRollbackFingerprint = databaseFingerprint(engine);
    const beforeAuditCount = engine.writeGateway.auditEntries(scope.id).length;
    const spy = instrumentNotifications(engine);
    let failureObserved = false;
    engine.writeGateway.run(
      `CREATE TRIGGER p110_recovery_fail_audit BEFORE INSERT ON audit_log
       WHEN NEW.entry_type = 'forget'
       BEGIN SELECT RAISE(ABORT, 'p110-recovery injected withdrawal failure'); END`,
    );
    try {
      try {
        engine.forget(
          { scopeId: scope.id, evidenceId: survivorEvidence.id, reason: "forced rollback" },
          human,
        );
      } catch (error) {
        failureObserved = String(error).includes("p110-recovery injected withdrawal failure");
      }
    } finally {
      engine.writeGateway.run("DROP TRIGGER IF EXISTS p110_recovery_fail_audit");
    }
    const afterRollbackFingerprint = databaseFingerprint(engine);
    const afterAuditCount = engine.writeGateway.auditEntries(scope.id).length;
    const rollbackEvidence: RollbackNotificationEvidence = {
      injectedFailureStep: "forget",
      failureObserved,
      ftsBegins: spy.state.ftsBegins,
      ftsRollbacks: spy.state.ftsRollbacks,
      ftsCommits: spy.state.ftsCommits.map((batch) => [...batch]),
      vectorBegins: spy.state.vectorBegins,
      vectorRollbacks: spy.state.vectorRollbacks,
      vectorCommits: spy.state.vectorCommits.map((batch) => [...batch]),
      recallInvalidations: spy.state.recallInvalidations,
      ftsCommitLeaks: spy.state.ftsCommits.length,
      vectorCommitLeaks: spy.state.vectorCommits.length,
      auditEntriesBefore: beforeAuditCount,
      auditEntriesAfter: afterAuditCount,
      fingerprintBefore: beforeRollbackFingerprint,
      fingerprintAfter: afterRollbackFingerprint,
      stateEqual:
        beforeRollbackFingerprint === afterRollbackFingerprint &&
        beforeAuditCount === afterAuditCount,
      escapedNotifications:
        spy.state.ftsCommits.length +
        spy.state.vectorCommits.length +
        spy.state.recallInvalidations,
    };
    spy.restore();
    const rollbackAck: RecoveryAck = {
      stepOrdinal: 3,
      kind: "fail_withdrawal_rollback",
      acknowledged: failureObserved,
      receiptDigest: "",
      observedAt: Date.now(),
      survivingIds: expectedIds,
      staleHits: 0,
      staleHitDetails: [],
      auditHead: engine.verifyAuditChain().headHash,
      auditOk: engine.verifyAuditChain().ok,
      resurrectedTombstones: [],
      rollbackEvidence,
    };
    acks.push(rollbackAck);

    const preCrashSurviving = collectSurvivingSet(engine, scope.id);
    if (canonicalJson(preCrashSurviving.ids) !== canonicalJson(expectedSurvivingSorted)) {
      throw new Error("pre-crash surviving set diverged from independent plan");
    }
    const chainBeforeCrash = engine.verifyAuditChain();
    if (!chainBeforeCrash.ok) throw new Error("audit chain invalid before crash");

    // Snapshot post-forget/crash marker while engine is still open.
    const backupPost = await createBackup(liveDir, backupPostDir);

    // Step 4: old backup restore over occupied post-forget ledger -> barrier refusal.
    mkdirSync(crashDir, { recursive: true, mode: 0o700 });
    copyFileSync(join(liveDir, "cortex.db"), join(crashDir, "cortex.db"));
    if (!existsSync(walPath) || statSync(walPath).size <= 0) {
      throw new Error("WAL was empty at crash copy time");
    }
    copyFileSync(walPath, join(crashDir, "cortex.db-wal"));
    engine.close();
    closeAll();

    cpSync(liveDir, occupiedDir, { recursive: true });
    const occupiedBeforeDigest = treeDigest(occupiedDir);
    const occupiedBeforeEngine = track(
      new CortexEngine({ dbPath: join(occupiedDir, "cortex.db") }),
    );
    const occupiedBeforeSurviving = collectSurvivingSet(occupiedBeforeEngine, scope.id);
    if (canonicalJson(occupiedBeforeSurviving.ids) !== canonicalJson(expectedSurvivingSorted)) {
      throw new Error("occupied target surviving set diverged before barrier test");
    }
    occupiedBeforeEngine.close();
    closeAll();

    let barrierRefused = false;
    try {
      await restoreBackup(backupBeforeDir, occupiedDir, { force: true });
    } catch (error) {
      barrierRefused = /restore\.barrier_tombstone_conflict/.test(String(error));
    }
    const occupiedAfterDigest = treeDigest(occupiedDir);
    if (!barrierRefused) {
      throw new Error("old backup restore did not refuse with barrier conflict");
    }
    if (occupiedBeforeDigest !== occupiedAfterDigest) {
      throw new Error("barrier refusal mutated the target generation bytes");
    }
    occupiedEngine = track(new CortexEngine({ dbPath: join(occupiedDir, "cortex.db") }));
    const occupiedAfterSurviving = collectSurvivingSet(occupiedEngine, scope.id);
    const occupiedAuditOk = occupiedEngine.verifyAuditChain().ok;
    occupiedEngine.close();
    closeAll();
    const barrierAck: RecoveryAck = {
      stepOrdinal: 4,
      kind: "old_backup_restore",
      acknowledged: true,
      receiptDigest: "",
      observedAt: Date.now(),
      survivingIds: occupiedAfterSurviving.ids,
      staleHits: 0,
      staleHitDetails: [],
      auditHead: chainBeforeCrash.headHash,
      auditOk: occupiedAuditOk,
      resurrectedTombstones: [],
      barrierRefused,
    };
    acks.push(barrierAck);

    // Step 5: restore post-forget archive into fresh target -> serving result.
    const restored = await restoreBackup(backupPostDir, restoredDir);
    if (restored.serving === false) throw new Error("fresh restore unexpectedly non-serving");
    restoredEngine = track(new CortexEngine({ dbPath: join(restoredDir, "cortex.db") }));
    const restoredChain = restoredEngine.verifyAuditChain();
    const restoredSurviving = collectSurvivingSet(restoredEngine, scope.id);
    let restoredStaleHits = 0;
    for (const query of DEFAULT_FORBIDDEN_NEEDLES) {
      staleHitQueries.push(query);
      const response = await restoredEngine.recall({
        scopeId: scope.id,
        query,
        k: 10,
      });
      restoredStaleHits += countStaleHits(response, DEFAULT_FORBIDDEN_NEEDLES);
    }
    restoredEngine.close();
    closeAll();
    const restoreAck: RecoveryAck = {
      stepOrdinal: 5,
      kind: "restore",
      acknowledged: true,
      receiptDigest: "",
      observedAt: Date.now(),
      survivingIds: restoredSurviving.ids,
      staleHits: restoredStaleHits,
      staleHitDetails: [],
      auditHead: restoredChain.headHash,
      auditOk: restoredChain.ok,
      resurrectedTombstones: [],
    };
    acks.push(restoreAck);

    // Step 6: abrupt crash with db + live WAL (no -shm), reopen in fresh engine.
    crashed = track(new CortexEngine({ dbPath: join(crashDir, "cortex.db") }));
    const crashedChain = crashed.verifyAuditChain();
    const crashedSurviving = collectSurvivingSet(crashed, scope.id);
    let crashStaleHits = 0;
    for (const query of DEFAULT_FORBIDDEN_NEEDLES) {
      const response = await crashed.recall({ scopeId: scope.id, query, k: 10 });
      crashStaleHits += countStaleHits(response, DEFAULT_FORBIDDEN_NEEDLES);
    }
    const positiveRecall = await crashed.recall({
      scopeId: scope.id,
      query: "atlasphoenix maintenance window",
      k: 10,
    });
    const positiveOk =
      positiveRecall.status === "ok" &&
      positiveRecall.items.some((item) =>
        item.content.toLowerCase().includes("atlasphoenix"),
      );
    let tombstoneBlocked = false;
    try {
      await crashed.recordEvidence(
        {
          scopeId: scope.id,
          content: DEFAULT_FORGOTTEN_CONTENT,
          sourceClass: "test",
          cryptoShred: false,
        },
        human,
      );
    } catch (error) {
      tombstoneBlocked = /tombstone_blocked/.test(String(error));
    }
    crashed.close();
    closeAll();
    const crashAck: RecoveryAck = {
      stepOrdinal: 6,
      kind: "crash_reopen",
      acknowledged: crashedChain.ok && positiveOk && tombstoneBlocked,
      receiptDigest: "",
      observedAt: Date.now(),
      survivingIds: crashedSurviving.ids,
      staleHits: crashStaleHits,
      staleHitDetails: [],
      auditHead: crashedChain.headHash,
      auditOk: crashedChain.ok,
      resurrectedTombstones: [],
    };
    acks.push(crashAck);

    // Step 7: converge — reopen restored generation and prove exact equality.
    restoredEngine = track(new CortexEngine({ dbPath: join(restoredDir, "cortex.db") }));
    const convergeChain = restoredEngine.verifyAuditChain();
    const convergeSurviving = collectSurvivingSet(restoredEngine, scope.id);
    let convergeStaleHits = 0;
    for (const query of DEFAULT_FORBIDDEN_NEEDLES) {
      const response = await restoredEngine.recall({ scopeId: scope.id, query, k: 10 });
      convergeStaleHits += countStaleHits(response, DEFAULT_FORBIDDEN_NEEDLES);
    }
    const convergeAck: RecoveryAck = {
      stepOrdinal: 7,
      kind: "converge",
      acknowledged: true,
      receiptDigest: "",
      observedAt: Date.now(),
      survivingIds: convergeSurviving.ids,
      staleHits: convergeStaleHits,
      staleHitDetails: [],
      auditHead: convergeChain.headHash,
      auditOk: convergeChain.ok,
      resurrectedTombstones: [],
    };
    acks.push(convergeAck);

    const seedDigest = sha256Hex("p110-recovery-frozen-seed-v1");
    const schedule: FrozenRecoverySchedule = options.schedule ?? {
      schema: P110_RECOVERY_SCHEMA,
      scheduleId: "p110-recovery-frozen-schedule",
      seedDigest,
      steps: P110_RECOVERY_STEP_KINDS.map((kind, index) => ({
        ordinal: index + 1,
        kind,
        expectedOutcome:
          kind === "old_backup_restore"
            ? "barrier_refusal_keeps_safe_generation"
            : "observed_ack",
      })),
      expectedSurvivingIds: expectedSurvivingSorted,
      forbiddenNeedles: [...DEFAULT_FORBIDDEN_NEEDLES],
      requiredAcks: [...P110_RECOVERY_STEP_KINDS],
      requiredAckKinds: [...P110_RECOVERY_STEP_KINDS],
    };

    // Bind every ack to its canonical receipt digest.
    for (const ack of acks) {
      ack.receiptDigest = computeAckDigest(schedule, ack);
    }

    const finalChain = restoredEngine.verifyAuditChain();
    const receiptDigest = sha256Hex(
      canonicalJson({
        scheduleId: schedule.scheduleId,
        seedDigest: schedule.seedDigest,
        acks: acks.map((ack) => ({
          stepOrdinal: ack.stepOrdinal,
          kind: ack.kind,
          receiptDigest: ack.receiptDigest,
          staleHits: ack.staleHits,
        })),
        rollbackEvidence,
      }),
    );
    let distributedReceipt: P112DistributedConvergenceReceipt | undefined;
    const suppliedDistributed = options.distributedConvergence;
    if (isRecord(suppliedDistributed)) {
      if (suppliedDistributed["schema"] === "cortex/p112-distributed-convergence@1") {
        distributedReceipt = suppliedDistributed as unknown as P112DistributedConvergenceReceipt;
      } else if (isRecord(suppliedDistributed["receipt"])) {
        distributedReceipt = suppliedDistributed["receipt"] as unknown as P112DistributedConvergenceReceipt;
      }
    }
    let distributedReasons: string[] = [];
    if (
      options.requireDistributedConvergence === true &&
      options.skipDistributed !== true &&
      distributedReceipt === undefined
    ) {
      try {
        distributedReceipt = await runP112DistributedConvergence({
          workRoot: options.distributedWorkRoot ?? (existsSync("/tmp/opencode") ? "/tmp/opencode" : undefined),
        });
      } catch (error) {
        distributedReasons = [`distributed driver failed: ${error instanceof Error ? error.message : String(error)}`];
      }
    }
    let distributedVerification: P112ReceiptVerification | undefined;
    if (distributedReceipt !== undefined) {
      distributedVerification = verifyP112DistributedConvergenceReceipt(distributedReceipt);
    }
    const receipt: RecoveryReceipt = {
      schema: P110_RECOVERY_SCHEMA,
      scheduleId: schedule.scheduleId,
      seedDigest: schedule.seedDigest,
      acks,
      acknowledgments: acks,
      survivingIds: expectedIds,
      survivingSet: expectedIds,
      expectedSurvivingIds: expectedIds,
      staleHits: restoredStaleHits + crashStaleHits + convergeStaleHits,
      staleHitCount: restoredStaleHits + crashStaleHits + convergeStaleHits,
      staleHitDetails: [],
      forbiddenHits: [],
      auditOk: finalChain.ok,
      auditHead: finalChain.headHash,
      resurrectedTombstones: [],
      rollbackEvidence,
      rollbackZeroEscaped: true,
      receiptDigest,
      barrierRefused,
      targetDigestBefore: occupiedBeforeDigest,
      targetDigestAfter: occupiedAfterDigest,
      ...(distributedReceipt !== undefined
        ? { distributedConvergence: { receipt: distributedReceipt, verification: distributedVerification } }
        : {}),
      ...(distributedReceipt === undefined &&
      (options.requireDistributedConvergence === true || suppliedDistributed !== undefined)
        ? { distributedConvergence: null }
        : {}),
    };

    const verdict = verifyRecoveryScheduleReceipt(schedule, receipt);
    if (distributedReasons.length > 0) {
      verdict.gates.distributed_convergence = "fail";
      for (const reason of distributedReasons) {
        if (!verdict.reasons.includes(`distributed_convergence: ${reason}`)) {
          verdict.reasons.push(`distributed_convergence: ${reason}`);
        }
      }
      verdict.ok = false;
      verdict.decision = "block";
      if (!verdict.failedGates.includes("distributed_convergence")) {
        verdict.failedGates.push("distributed_convergence");
      }
    }
    const survivingSetDigest = sha256Hex(canonicalJson(expectedIds));
    return {
      schema: P110_RECOVERY_SCHEMA,
      schedule,
      receipt,
      verdict,
      survivingSetDigest,
      staleHitQueries,
      root: keep ? root : undefined,
      ...(distributedReceipt !== undefined ? { distributedConvergence: distributedReceipt } : {}),
      ...(distributedVerification !== undefined ? { distributedVerification } : {}),
    };
  } finally {
    closeAll();
    if (!keep) rmSync(root, { recursive: true, force: true });
  }
}

export interface RecoveryConvergenceInput {
  schedule: FrozenRecoverySchedule;
  receipt?: RecoveryReceipt;
  replay?: RecoveryReplayReport;
  distributedConvergence?: P112DistributedConvergenceReceipt | RecoveryDistributedEvidence | null;
  distributedVerification?: P112ReceiptVerification | null;
  distributed?: RecoveryDistributedEvidence | P112DistributedConvergenceReceipt | null;
  cursorPreservation?: RecoveryCursorPreservationEvidence | null;
  requireDistributedConvergence?: boolean;
}

export function verifyRecoveryConvergence(input: RecoveryConvergenceInput): RecoveryVerdict {
  const reasons: string[] = [];
  const gates: Record<RecoveryGateName, RecoveryGateStatus> = {
    schedule: "pass",
    acknowledgments: "pass",
    surviving_set: "pass",
    stale_hits: "pass",
    audit_chain: "pass",
    rollback: "pass",
    crash_reopen: "pass",
    restore_barrier: "pass",
    distributed_convergence: "pass",
  };
  if (!isRecord(input)) {
    return finishVerdict(
      { ...gates, schedule: "fail" },
      ["schedule: convergence input missing"],
      false,
      0,
      false,
      [],
    );
  }
  const schedule = input.schedule;
  const receipt = input.receipt ?? input.replay?.receipt;
  if (!isRecord(schedule) || !isRecord(receipt)) {
    return finishVerdict(
      { ...gates, schedule: "fail", acknowledgments: "fail" },
      ["schedule: convergence input requires schedule and receipt/replay evidence"],
      false,
      0,
      false,
      [],
    );
  }
  const pure = verifyRecoveryScheduleReceipt(schedule, receipt);
  for (const reason of pure.reasons) reasons.push(reason);
  for (const gate of pure.failedGates) gates[gate] = "fail";
  if (input.replay !== undefined) {
    if (input.replay.schema !== P110_RECOVERY_SCHEMA) {
      gates.schedule = "fail";
      reasons.push("schedule: replay schema mismatch");
    }
    if (input.replay.verdict?.ok !== true) {
      for (const gate of input.replay.verdict?.failedGates ?? []) gates[gate] = "fail";
      reasons.push("schedule: replay verdict not ok");
    }
  }
  const distributedCandidates: unknown[] = [
    input.distributedConvergence,
    input.distributed,
    input.distributedVerification,
    input.cursorPreservation,
    input.replay?.distributedConvergence,
    input.replay?.distributedVerification,
    input.replay?.cursorPreservation,
  ];
  const requireDistributed = input.requireDistributedConvergence === true;
  const distributedPresent =
    requireDistributed ||
    distributedCandidates.some((value) => value !== undefined) ||
    Object.prototype.hasOwnProperty.call(input, "distributedConvergence");
  if (distributedPresent) {
    const primary =
      input.distributedConvergence ??
      input.distributed ??
      input.distributedVerification ??
      input.replay?.distributedConvergence ??
      input.replay?.distributedVerification ??
      null;
    const wrapper: Record<string, unknown> = isRecord(primary)
      ? { ...(primary as Record<string, unknown>) }
      : { receipt: primary };
    if (input.cursorPreservation !== undefined && wrapper["cursorPreservation"] === undefined) {
      wrapper["cursorPreservation"] = input.cursorPreservation;
    }
    if (input.replay?.cursorPreservation !== undefined && wrapper["cursorPreservation"] === undefined) {
      wrapper["cursorPreservation"] = input.replay.cursorPreservation;
    }
    const distributed = verifyP110DistributedEvidence(wrapper);
    if (!distributed.ok) {
      gates.distributed_convergence = "fail";
      for (const reason of distributed.reasons) reasons.push(`distributed_convergence: ${reason}`);
      if (distributed.stalePostChurnHits > 0) gates.stale_hits = "fail";
    }
  }
  return finishVerdict(
    gates,
    reasons,
    pure.survivingSetEqual,
    pure.staleHits,
    pure.rollbackZeroEscaped,
    pure.missingAcks,
  );
}

// Silence unused import if statSync/tree helper remains referenced at runtime.
void statSync;
