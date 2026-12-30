/**
 * Strictly internal audit and belief-integrity verification seam.
 *
 * Pure synchronous helpers for equal-or-down belief integrity propagation and
 * audit-chain payload/hash-link/signature verification. Callers own DB reads,
 * report assembly, failure aggregation order and checkpoint persistence.
 */

import { canonicalize, sha256Hex, verifySignature } from "../crypto.ts";
import { integrityRank, type IntegrityLevel } from "../types.ts";
import { isBeliefRowActive, isEvidenceStatusAlive } from "./visibility-seam.ts";

const ZERO_HASH = "0".repeat(64);

export interface BeliefIntegrityRowLike {
  standing: string;
  expired_at: number | null;
  integrity: IntegrityLevel;
}

export interface EvidenceIntegrityRowLike {
  status: string;
  integrity: IntegrityLevel;
}

export interface EqualOrDownIntegrityInput {
  beliefId: string;
  belief: BeliefIntegrityRowLike;
  edges: readonly { parent_type: string; parent_id: string }[];
  resolveEvidence: (id: string) => EvidenceIntegrityRowLike | undefined;
  resolveBelief: (id: string) => BeliefIntegrityRowLike | undefined;
}

export interface EqualOrDownIntegrityDecision {
  childLive: boolean;
  parentRanks: number[];
  weakestParentRank: number | null;
  childRank: number | null;
  exceedsParents: boolean;
  failure: string | null;
}

export function evaluateEqualOrDownIntegrity(
  input: EqualOrDownIntegrityInput,
): EqualOrDownIntegrityDecision {
  const childLive = isBeliefRowActive(input.belief);
  if (!childLive) {
    return {
      childLive: false,
      parentRanks: [],
      weakestParentRank: null,
      childRank: null,
      exceedsParents: false,
      failure: null,
    };
  }
  const parentRanks: number[] = [];
  for (const edge of input.edges) {
    if (edge.parent_type === "evidence") {
      const parent = input.resolveEvidence(edge.parent_id);
      if (parent !== undefined && isEvidenceStatusAlive(parent.status)) {
        parentRanks.push(integrityRank(parent.integrity));
      }
    } else {
      const parent = input.resolveBelief(edge.parent_id);
      if (parent !== undefined && isBeliefRowActive(parent)) {
        parentRanks.push(integrityRank(parent.integrity));
      }
    }
  }
  const weakestParentRank =
    parentRanks.length > 0 ? Math.max(...parentRanks) : null;
  const childRank = integrityRank(input.belief.integrity);
  const exceedsParents =
    weakestParentRank !== null && childRank < weakestParentRank;
  return {
    childLive: true,
    parentRanks,
    weakestParentRank,
    childRank,
    exceedsParents,
    failure: exceedsParents
      ? `belief ${input.beliefId}: integrity exceeds parent evidence (belief_integrity_exceeds_parent_evidence)`
      : null,
  };
}

export interface AuditChainEntryLike {
  seq: number;
  scopeId: string;
  entryType: string;
  targetId?: string;
  payloadHash: string;
  prevHash: string;
  entryHash: string;
  signature: string;
  signedBy: string;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export interface AuditChainEntryInput {
  entry: AuditChainEntryLike;
  previousHashByScope: ReadonlyMap<string, string>;
  principal: { publicKeyPem: string } | undefined;
  resolveBeliefPayloadHash: (targetId: string) => string | undefined;
}

export interface AuditChainEntryDecision {
  failures: string[];
  expectedPrevHash: string;
  expectedEntryHash: string;
  nextScopeHash: string;
}

export function computeAuditEntryHash(entry: AuditChainEntryLike): string {
  return sha256Hex(
    canonicalize({
      seq: entry.seq,
      scopeId: entry.scopeId,
      entryType: entry.entryType,
      targetId: entry.targetId ?? null,
      payloadHash: entry.payloadHash,
      prevHash: entry.prevHash,
      signedBy: entry.signedBy,
      createdAt: entry.createdAt,
    }),
  );
}

export function computeSyncImportPayloadHash(
  metadata: Record<string, unknown>,
): string {
  return sha256Hex(
    canonicalize({
      evidence: metadata.evidence ?? null,
      beliefs: metadata.beliefs ?? null,
      tombstones: metadata.tombstones ?? null,
      skipped: metadata.skipped ?? null,
      importedBeliefIds: metadata.importedBeliefIds ?? [],
      attachedDerivations: metadata.attachedDerivations ?? [],
    }),
  );
}

export function computeIdempotentReplayPayloadHash(
  beliefPayloadHash: string,
  attachedParentIds: readonly unknown[],
): string {
  const sorted = [
    ...new Set(
      attachedParentIds.filter(
        (parentId): parentId is string => typeof parentId === "string",
      ),
    ),
  ].sort();
  return sha256Hex(
    canonicalize({
      idempotent: true,
      beliefPayloadHash,
      attachedParentIds: sorted,
    }),
  );
}

export function verifyAuditChainEntry(
  input: AuditChainEntryInput,
): AuditChainEntryDecision {
  const { entry } = input;
  const metadata = entry.metadata ?? {};
  const failures: string[] = [];
  if (entry.entryType === "sync.import") {
    const hasBinding =
      Array.isArray(metadata.importedBeliefIds) ||
      Array.isArray(metadata.attachedDerivations);
    if (hasBinding) {
      const expected = computeSyncImportPayloadHash(metadata);
      if (entry.payloadHash !== expected) {
        failures.push(`audit ${entry.seq}: payload_hash mismatch`);
      }
    }
  }
  if (
    entry.entryType === "belief.assert" &&
    entry.targetId !== undefined &&
    metadata.idempotent === true &&
    Array.isArray(metadata.attachedParentIds)
  ) {
    const resolved = input.resolveBeliefPayloadHash(entry.targetId);
    if (resolved !== undefined) {
      const expected = computeIdempotentReplayPayloadHash(
        resolved,
        metadata.attachedParentIds,
      );
      if (entry.payloadHash !== expected) {
        failures.push(`audit ${entry.seq}: payload_hash mismatch`);
      }
    }
  }
  const expectedPrevHash =
    input.previousHashByScope.get(entry.scopeId) ?? ZERO_HASH;
  const expectedEntryHash = computeAuditEntryHash(entry);
  if (entry.prevHash !== expectedPrevHash) {
    failures.push(
      `audit ${entry.seq}: prev_hash mismatch (audit_prev_hash_mismatch)`,
    );
  }
  if (entry.entryHash !== expectedEntryHash) {
    failures.push(
      `audit ${entry.seq}: entry_hash mismatch (audit_entry_hash_mismatch)`,
    );
  }
  if (input.principal === undefined) {
    failures.push(`audit ${entry.seq}: signer ${entry.signedBy} missing`);
  } else if (
    !verifySignature(
      entry.entryHash,
      entry.signature,
      input.principal.publicKeyPem,
    )
  ) {
    failures.push(
      `audit ${entry.seq}: signature invalid (audit_signature_invalid)`,
    );
  }
  return {
    failures,
    expectedPrevHash,
    expectedEntryHash,
    nextScopeHash: entry.entryHash,
  };
}
