/**
 * Ranker governance for fitted ranking models.
 *
 * A fitted model is promotable only when its provenance names the model,
 * feature version, unique features, a training corpus digest and a verified
 * train/evaluation split separation. Candidate pools are canonically hashed so
 * pointwise and graph rankers can prove they scored the same pool, and a
 * bounded ranker step checks an injected deadline before every score call,
 * falling back to a deterministic permutation of the input pool when expired.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";

export const P78_RANKER_GOVERNANCE_SCHEMA = "cortex/p78-ranker-governance@1" as const;

export interface FittedModelProvenance {
  modelId: string;
  featureVersion: string;
  featureNames: readonly string[];
  trainingCorpusDigest: string | null;
  splitSeparationVerified: boolean;
  calibrationDigest?: string | null;
}

export interface ProvenanceAuditResult {
  schema: typeof P78_RANKER_GOVERNANCE_SCHEMA;
  promotable: boolean;
  reasons: string[];
}

export interface BoundedRankerExecutionResult {
  schema: typeof P78_RANKER_GOVERNANCE_SCHEMA;
  poolDigest: string;
  orderedIds: string[];
  deadlineExpired: boolean;
  fallbackUsed: boolean;
  scoredCount: number;
  elapsedMs: number;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function auditFittedRankerProvenance(meta: FittedModelProvenance): ProvenanceAuditResult {
  const reasons: string[] = [];

  if (!isNonEmptyString(meta?.modelId)) reasons.push("missing_model_id");
  if (!isNonEmptyString(meta?.featureVersion)) reasons.push("missing_feature_version");

  const featureNames = Array.isArray(meta?.featureNames) ? meta.featureNames : [];
  if (featureNames.length === 0) {
    reasons.push("missing_feature_names");
  } else {
    const seen = new Set<string>();
    let hasInvalidName = false;
    let hasDuplicateName = false;
    for (const name of featureNames) {
      if (!isNonEmptyString(name)) {
        hasInvalidName = true;
        continue;
      }
      const canonicalName = name.trim();
      if (seen.has(canonicalName)) {
        hasDuplicateName = true;
      } else {
        seen.add(canonicalName);
      }
    }
    if (hasInvalidName) reasons.push("invalid_feature_names");
    if (hasDuplicateName) reasons.push("duplicate_feature_names");
  }

  if (!isNonEmptyString(meta?.trainingCorpusDigest)) {
    reasons.push("missing_training_corpus_digest");
  }
  if (meta?.splitSeparationVerified !== true) {
    reasons.push("unverified_split_separation");
  }

  return {
    schema: P78_RANKER_GOVERNANCE_SCHEMA,
    promotable: reasons.length === 0,
    reasons,
  };
}

export function computeCandidatePoolDigest(candidateIds: readonly string[]): string {
  const uniqueIds = [...new Set(candidateIds.map((id) => String(id)))];
  uniqueIds.sort(compareCodeUnits);
  return sha256Hex(canonicalize(uniqueIds));
}

export function runBoundedGraphRankerStep(input: {
  candidateIds: readonly string[];
  deadlineMs: number;
  nowMs: () => number;
  scoreFn: (id: string) => number;
}): BoundedRankerExecutionResult {
  const candidateIds = Array.isArray(input.candidateIds) ? [...input.candidateIds] : [];
  const poolDigest = computeCandidatePoolDigest(candidateIds);
  const startedAt = input.nowMs();

  const scored: Array<{ id: string; score: number; index: number }> = [];
  let deadlineExpired = false;
  let firstUnscoredIndex = candidateIds.length;
  let elapsedMs = 0;

  for (let index = 0; index < candidateIds.length; index += 1) {
    const currentElapsed = input.nowMs() - startedAt;
    elapsedMs = currentElapsed >= 0 ? currentElapsed : 0;
    if (currentElapsed >= input.deadlineMs) {
      deadlineExpired = true;
      firstUnscoredIndex = index;
      break;
    }
    const id = candidateIds[index]!;
    scored.push({ id, score: input.scoreFn(id), index });
  }

  scored.sort((a, b) => {
    const aScore = Number.isFinite(a.score) ? a.score : Number.NEGATIVE_INFINITY;
    const bScore = Number.isFinite(b.score) ? b.score : Number.NEGATIVE_INFINITY;
    if (aScore !== bScore) return bScore - aScore;
    const byId = compareCodeUnits(a.id, b.id);
    return byId !== 0 ? byId : a.index - b.index;
  });

  const orderedIds = scored.map((entry) => entry.id);
  for (let index = firstUnscoredIndex; index < candidateIds.length; index += 1) {
    orderedIds.push(candidateIds[index]!);
  }

  return {
    schema: P78_RANKER_GOVERNANCE_SCHEMA,
    poolDigest,
    orderedIds,
    deadlineExpired,
    fallbackUsed: deadlineExpired,
    scoredCount: scored.length,
    elapsedMs,
  };
}
