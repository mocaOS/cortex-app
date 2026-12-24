/**
 * Wave 52 (W52 §4.2) — bounded reference selection around join keys.
 *
 * For a missing facet the resolver may run at most one batched lookup of up to
 * four distinct references found in **visible** evidence. This module is the
 * pure selector around that rule:
 *
 *  - Extract candidate references from visible inputs with
 *    {@link extractJoinKeys}; an explicit stable source reference is kept
 *    literally when it is not itself a whole join key.
 *  - Recheck ownership, current authorization, erasure, original evidence
 *    filters, subject, setting and pinned UTC clocks on every hit. Validity is
 *    half-open: `validAt <= asOfValid < invalidAt`; recorded time is inclusive.
 *  - Deduplicate queries by reference identity and origins/hits by scoped
 *    identity `(scopeId, evidenceId)`.
 *  - Reject a reference reused across projects (from visible inputs or from
 *    the lookup result) instead of silently binding the wrong project's
 *    record, and flag that clarification is needed.
 *  - Perform one batched lookup call at a time, with at most
 *    {@link MAX_REFERENCE_LOOKUPS} distinct references; no recursive follow-up.
 *
 * All clocks are UTC milliseconds. All return values are plain
 * JSON-serializable objects; hidden hits never contribute identities, quotes or
 * source fields to the result diagnostics.
 */

import {
  extractJoinKeys,
  JOIN_KEY_FAMILIES,
  type JoinKeyFamily,
} from "./join-keys.ts";

/** At most this many distinct references may be looked up for one facet. */
export const MAX_REFERENCE_LOOKUPS = 4;
/** Bounded visible-input scan, aligned with the combined relevance-pool cap. */
export const MAX_REFERENCE_SOURCES = 40;
/** Bounded selected hits across all references, aligned with the pool cap. */
export const MAX_REFERENCE_HITS = 40;

export const REFERENCE_FAMILIES = [...JOIN_KEY_FAMILIES, "reference"] as const;
export type ReferenceFamily = (typeof REFERENCE_FAMILIES)[number];

/** Canonical identity of one reference `(family, normalized)`. */
export function referenceKey(family: ReferenceFamily, normalized: string): string {
  return `${family}:${normalized.trim()}`;
}

/** Canonical identity of one evidence hit: scope plus stable evidence id. */
export function scopedIdentityKey(identity: {
  scopeId: string;
  evidenceId: string;
}): string {
  return `${identity.scopeId.trim()}\u0000${identity.evidenceId.trim()}`;
}

/** Local structural locator shape; copied through without interpretation. */
export interface ReferenceLocator {
  kind?: string;
  [key: string]: unknown;
}

/** One candidate input already in the visible recall pool. */
export interface ReferenceSource {
  projectId: string;
  scopeId: string;
  evidenceId: string;
  /** Text scanned for join keys (bounded internally by extractJoinKeys). */
  text: string;
  /**
   * Optional stable reference carried by the document. Used as a join key when
   * it matches a whole join key, otherwise kept literally under the
   * `"reference"` family.
   */
  ref?: string;
  /** Defaults to true; false hides the source from selection. */
  visible?: boolean;
  /** Erasure takes precedence over visible text. */
  erased?: boolean;
}

/** One batched lookup query handed to the caller's pure lookup seam. */
export interface ReferenceQuery {
  family: ReferenceFamily;
  normalized: string;
  key: string;
}

/** One matching record returned by the batched reference lookup. */
export interface ReferenceLookupHit {
  family: ReferenceFamily;
  normalized: string;
  projectId: string;
  scopeId: string;
  evidenceId: string;
  subject: string;
  setting: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  contentHash?: string;
  quote?: string;
  locator?: ReferenceLocator;
  beliefId?: string;
  approvalAuditHash?: string;
  /** Defaults to true; false excludes the hit. */
  visible?: boolean;
  /** Erasure takes precedence over every other check. */
  erased?: boolean;
}

/** Pure seam: receives at most one batch of at most four distinct queries. */
export type ReferenceLookup = (
  queries: readonly ReferenceQuery[],
) => readonly ReferenceLookupHit[];

export interface ReferenceSelectionInput {
  /** Target project of this question. */
  projectId: string;
  /** Scopes currently authorized to the caller. */
  authorizedScopes: readonly string[];
  subject: string;
  setting: string;
  /** Pinned valid-time clock, UTC milliseconds. */
  asOfValid: number;
  /** Pinned recorded-time clock, UTC milliseconds. */
  asOfRecorded: number;
  /** Candidate visible inputs; visibility is rechecked, not trusted blindly. */
  sources: readonly ReferenceSource[];
  /** Original evidence-id filter, reapplied to sources and hits. */
  allowedEvidenceIds?: readonly string[];
  /** Caller may narrow the four-reference cap; never raise it. */
  maxReferences?: number;
}

/** Scoped origin of a selected reference, deduplicated by scoped identity. */
export interface ReferenceOrigin {
  projectId: string;
  scopeId: string;
  evidenceId: string;
}

/** One admitted, valid, visible hit. Unknown extra hit fields are dropped. */
export interface SelectedReferenceHit {
  family: ReferenceFamily;
  normalized: string;
  projectId: string;
  scopeId: string;
  evidenceId: string;
  subject: string;
  setting: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  contentHash?: string;
  quote?: string;
  locator?: ReferenceLocator;
  beliefId?: string;
  approvalAuditHash?: string;
}

export interface ReferenceSelection {
  family: ReferenceFamily;
  normalized: string;
  key: string;
  origins: ReferenceOrigin[];
  hits: SelectedReferenceHit[];
  /** True when the lookup exposed this exact reference in multiple projects. */
  collision: boolean;
}

export interface ReferenceCollision {
  family: ReferenceFamily;
  normalized: string;
  key: string;
  /** Where the cross-project reuse was observed. */
  stage: "source_inputs" | "lookup";
  projectCount: number;
}

export type ReferenceRejectionReason =
  | "invalid_hit"
  | "erased"
  | "hidden"
  | "other_project"
  | "hidden_scope"
  | "filtered_out"
  | "subject_mismatch"
  | "setting_mismatch"
  | "invalid_interval"
  | "not_yet_valid"
  | "expired"
  | "not_yet_recorded"
  | "duplicate";

/** Aggregated, identity-free rejection diagnostic. */
export interface ReferenceRejection {
  referenceKey: string;
  reason: ReferenceRejectionReason;
  count: number;
}

export interface ReferenceSelectionResult {
  validRequest: boolean;
  /** Distinct queries handed to the single lookup batch, in deterministic order. */
  queries: ReferenceQuery[];
  /** True iff the lookup seam was invoked (never invoked for an empty batch). */
  lookupCalled: boolean;
  /** One entry per query, in query order. */
  references: ReferenceSelection[];
  collisions: ReferenceCollision[];
  rejected: ReferenceRejection[];
  /** True when cross-project reuse makes exact reference identity ambiguous. */
  needsClarification: boolean;
  /** Clean candidate references left out by the four-reference cap. */
  skippedReferences: number;
  /** Admitted unique hits dropped by the bounded hit cap. */
  hitsCapped: number;
}

function isReferenceFamily(value: unknown): value is ReferenceFamily {
  return (
    typeof value === "string" &&
    (REFERENCE_FAMILIES as readonly string[]).includes(value)
  );
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function emptyResult(validRequest: boolean): ReferenceSelectionResult {
  return {
    validRequest,
    queries: [],
    lookupCalled: false,
    references: [],
    collisions: [],
    rejected: [],
    needsClarification: false,
    skippedReferences: 0,
    hitsCapped: 0,
  };
}

interface ExtractedReference {
  family: ReferenceFamily;
  normalized: string;
}

/** Extracts distinct references from one source, explicit ref first. */
function extractSourceReferences(source: ReferenceSource): ExtractedReference[] {
  const out: ExtractedReference[] = [];
  const seen = new Set<string>();
  const add = (family: ReferenceFamily, normalized: string): void => {
    const value = normalized.trim();
    if (value.length === 0) return;
    const key = referenceKey(family, value);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ family, normalized: value });
  };

  if (typeof source.ref === "string" && source.ref.trim().length > 0) {
    const explicit = source.ref.trim();
    const extracted = extractJoinKeys(explicit);
    const whole = extracted.find(
      (mention) => mention.startOffset === 0 && mention.endOffset === explicit.length,
    );
    if (whole !== undefined) add(whole.family, whole.normalized);
    else add("reference", explicit);
  }
  if (typeof source.text === "string" && source.text.length > 0) {
    for (const mention of extractJoinKeys(source.text)) {
      add(mention.family, mention.normalized);
    }
  }
  return out;
}

/**
 * Selects and looks up at most four distinct visible references.
 *
 * The lookup seam is called at most once with the exact distinct query batch.
 * Every hit must pass current visibility/ownership, original filters, subject,
 * setting, half-open valid-time and recorded-time checks before admission.
 */
export function selectReferences(
  input: ReferenceSelectionInput,
  lookup: ReferenceLookup,
): ReferenceSelectionResult {
  if (
    typeof input !== "object" ||
    input === null ||
    typeof input.projectId !== "string" ||
    input.projectId.trim().length === 0 ||
    typeof input.subject !== "string" ||
    input.subject.trim().length === 0 ||
    typeof input.setting !== "string" ||
    input.setting.trim().length === 0 ||
    !isFiniteNumber(input.asOfValid) ||
    !isFiniteNumber(input.asOfRecorded) ||
    !Array.isArray(input.authorizedScopes)
  ) {
    return emptyResult(false);
  }

  const projectId = input.projectId.trim();
  const subject = input.subject.trim();
  const setting = input.setting.trim();
  const scopeSet = new Set<string>();
  for (const scope of input.authorizedScopes) {
    if (typeof scope === "string" && scope.trim().length > 0) {
      scopeSet.add(scope.trim());
    }
  }
  const allowlist = Array.isArray(input.allowedEvidenceIds)
    ? new Set(
        input.allowedEvidenceIds
          .filter((value): value is string => typeof value === "string")
          .map((value) => value.trim())
          .filter((value) => value.length > 0),
      )
    : undefined;

  let maxQueries = MAX_REFERENCE_LOOKUPS;
  if (isFiniteNumber(input.maxReferences)) {
    maxQueries = Math.max(
      0,
      Math.min(MAX_REFERENCE_LOOKUPS, Math.trunc(input.maxReferences)),
    );
  }

  // ---- 1. Select distinct references from visible inputs ---------------
  const candidates = new Map<
    string,
    {
      family: ReferenceFamily;
      normalized: string;
      origins: ReferenceOrigin[];
      originIds: Set<string>;
    }
  >();
  const candidateOrder: string[] = [];
  const sourceProjectsByKey = new Map<string, Set<string>>();
  const seenSourceIds = new Set<string>();
  const sources = Array.isArray(input.sources) ? input.sources : [];
  let visibleSources = 0;

  for (const source of sources) {
    if (typeof source !== "object" || source === null) continue;
    if (typeof source.projectId !== "string" || source.projectId.trim().length === 0) {
      continue;
    }
    if (typeof source.scopeId !== "string" || source.scopeId.trim().length === 0) {
      continue;
    }
    if (typeof source.evidenceId !== "string" || source.evidenceId.trim().length === 0) {
      continue;
    }
    if (source.visible === false || source.erased === true) continue;
    const sourceProject = source.projectId.trim();
    const sourceScope = source.scopeId.trim();
    const sourceEvidence = source.evidenceId.trim();
    if (!scopeSet.has(sourceScope)) continue;
    if (allowlist !== undefined && !allowlist.has(sourceEvidence)) continue;

    const sourceIdentity = scopedIdentityKey({
      scopeId: sourceScope,
      evidenceId: sourceEvidence,
    });
    if (seenSourceIds.has(sourceIdentity)) continue;
    if (visibleSources >= MAX_REFERENCE_SOURCES) break;
    seenSourceIds.add(sourceIdentity);
    visibleSources += 1;

    for (const extracted of extractSourceReferences(source)) {
      const key = referenceKey(extracted.family, extracted.normalized);
      let projects = sourceProjectsByKey.get(key);
      if (projects === undefined) {
        projects = new Set<string>();
        sourceProjectsByKey.set(key, projects);
      }
      projects.add(sourceProject);

      if (sourceProject !== projectId) continue;
      let candidate = candidates.get(key);
      if (candidate === undefined) {
        candidate = {
          family: extracted.family,
          normalized: extracted.normalized,
          origins: [],
          originIds: new Set<string>(),
        };
        candidates.set(key, candidate);
        candidateOrder.push(key);
      }
      if (!candidate.originIds.has(sourceIdentity)) {
        candidate.originIds.add(sourceIdentity);
        candidate.origins.push({
          projectId: sourceProject,
          scopeId: sourceScope,
          evidenceId: sourceEvidence,
        });
      }
    }
  }

  const queries: ReferenceQuery[] = [];
  const collisions: ReferenceCollision[] = [];
  let skippedReferences = 0;

  for (const key of candidateOrder) {
    const candidate = candidates.get(key);
    if (candidate === undefined) continue;
    const projects = sourceProjectsByKey.get(key);
    if (projects !== undefined && projects.size > 1) {
      collisions.push({
        family: candidate.family,
        normalized: candidate.normalized,
        key,
        stage: "source_inputs",
        projectCount: projects.size,
      });
      continue;
    }
    if (queries.length >= maxQueries) {
      skippedReferences += 1;
      continue;
    }
    queries.push({
      family: candidate.family,
      normalized: candidate.normalized,
      key,
    });
  }

  // ---- 2. One batched lookup over the bounded query set ---------------
  let lookupCalled = false;
  const hitsByQuery = new Map<string, ReferenceLookupHit[]>();
  for (const query of queries) hitsByQuery.set(query.key, []);

  if (queries.length > 0) {
    lookupCalled = true;
    const returned = lookup(queries.map((query) => ({ ...query })));
    const rawHits: readonly unknown[] = Array.isArray(returned) ? returned : [];
    for (const raw of rawHits) {
      if (typeof raw !== "object" || raw === null) continue;
      const hit = raw as Partial<ReferenceLookupHit>;
      if (!isReferenceFamily(hit.family)) continue;
      if (typeof hit.normalized !== "string") continue;
      const normalized = hit.normalized.trim();
      if (normalized.length === 0) continue;
      const list = hitsByQuery.get(referenceKey(hit.family, normalized));
      if (list === undefined) continue;
      list.push(hit as ReferenceLookupHit);
    }
  }

  // ---- 3. Recheck every hit, deduplicate, reject cross-project reuse ---
  const rejectedCounts = new Map<string, ReferenceRejection>();
  const reject = (key: string, reason: ReferenceRejectionReason): void => {
    const mapKey = `${key}\u0000${reason}`;
    const existing = rejectedCounts.get(mapKey);
    if (existing === undefined) {
      rejectedCounts.set(mapKey, { referenceKey: key, reason, count: 1 });
    } else {
      existing.count += 1;
    }
  };

  const references: ReferenceSelection[] = [];
  let totalSelected = 0;
  let hitsCapped = 0;

  for (const query of queries) {
    const candidate = candidates.get(query.key);
    const origins = candidate === undefined ? [] : candidate.origins;
    const queryHits = hitsByQuery.get(query.key) ?? [];

    const hitProjects = new Set<string>();
    for (const hit of queryHits) {
      if (typeof hit.projectId === "string" && hit.projectId.trim().length > 0) {
        hitProjects.add(hit.projectId.trim());
      }
    }
    if (hitProjects.size > 1) {
      collisions.push({
        family: query.family,
        normalized: query.normalized,
        key: query.key,
        stage: "lookup",
        projectCount: hitProjects.size,
      });
      references.push({
        family: query.family,
        normalized: query.normalized,
        key: query.key,
        origins,
        hits: [],
        collision: true,
      });
      continue;
    }

    const seenHits = new Set<string>();
    const selectedHits: SelectedReferenceHit[] = [];

    for (const hit of queryHits) {
      const hitProjectId = typeof hit.projectId === "string" ? hit.projectId.trim() : "";
      const hitScopeId = typeof hit.scopeId === "string" ? hit.scopeId.trim() : "";
      const hitEvidenceId = typeof hit.evidenceId === "string" ? hit.evidenceId.trim() : "";
      const hitSubject = typeof hit.subject === "string" ? hit.subject.trim() : "";
      const hitSetting = typeof hit.setting === "string" ? hit.setting.trim() : "";
      const hitValidAt = hit.validAt;
      const hitRecordedAt = hit.recordedAt;
      const hitInvalidAt = hit.invalidAt;
      const locator = hit.locator;

      const structurallyValid =
        hitProjectId.length > 0 &&
        hitScopeId.length > 0 &&
        hitEvidenceId.length > 0 &&
        typeof hit.subject === "string" &&
        typeof hit.setting === "string" &&
        isFiniteNumber(hitValidAt) &&
        isFiniteNumber(hitRecordedAt) &&
        (hitInvalidAt === undefined || isFiniteNumber(hitInvalidAt)) &&
        (hit.contentHash === undefined || typeof hit.contentHash === "string") &&
        (hit.quote === undefined || typeof hit.quote === "string") &&
        (hit.beliefId === undefined || typeof hit.beliefId === "string") &&
        (hit.approvalAuditHash === undefined ||
          typeof hit.approvalAuditHash === "string") &&
        (hit.visible === undefined || typeof hit.visible === "boolean") &&
        (hit.erased === undefined || typeof hit.erased === "boolean") &&
        (locator === undefined ||
          (typeof locator === "object" && locator !== null));
      if (!structurallyValid) {
        reject(query.key, "invalid_hit");
        continue;
      }

      const reason: ReferenceRejectionReason | undefined =
        hit.erased === true
          ? "erased"
          : hit.visible === false
            ? "hidden"
            : hitProjectId !== projectId
              ? "other_project"
              : !scopeSet.has(hitScopeId)
                ? "hidden_scope"
                : allowlist !== undefined && !allowlist.has(hitEvidenceId)
                  ? "filtered_out"
                  : hitSubject !== subject
                    ? "subject_mismatch"
                    : hitSetting !== setting
                      ? "setting_mismatch"
                      : hitInvalidAt !== undefined && hitInvalidAt <= hitValidAt
                        ? "invalid_interval"
                        : input.asOfValid < hitValidAt
                          ? "not_yet_valid"
                          : hitInvalidAt !== undefined && input.asOfValid >= hitInvalidAt
                            ? "expired"
                            : input.asOfRecorded < hitRecordedAt
                              ? "not_yet_recorded"
                              : undefined;
      if (reason !== undefined) {
        reject(query.key, reason);
        continue;
      }

      const identity = scopedIdentityKey({
        scopeId: hitScopeId,
        evidenceId: hitEvidenceId,
      });
      if (seenHits.has(identity)) {
        reject(query.key, "duplicate");
        continue;
      }
      seenHits.add(identity);
      if (totalSelected >= MAX_REFERENCE_HITS) {
        hitsCapped += 1;
        continue;
      }
      totalSelected += 1;

      const selected: SelectedReferenceHit = {
        family: query.family,
        normalized: query.normalized,
        projectId: hitProjectId,
        scopeId: hitScopeId,
        evidenceId: hitEvidenceId,
        subject: hitSubject,
        setting: hitSetting,
        validAt: hitValidAt,
        recordedAt: hitRecordedAt,
        ...(hitInvalidAt !== undefined ? { invalidAt: hitInvalidAt } : {}),
        ...(hit.contentHash !== undefined ? { contentHash: hit.contentHash } : {}),
        ...(hit.quote !== undefined ? { quote: hit.quote } : {}),
        ...(locator !== undefined ? { locator } : {}),
        ...(hit.beliefId !== undefined ? { beliefId: hit.beliefId } : {}),
        ...(hit.approvalAuditHash !== undefined
          ? { approvalAuditHash: hit.approvalAuditHash }
          : {}),
      };
      selectedHits.push(selected);
    }

    references.push({
      family: query.family,
      normalized: query.normalized,
      key: query.key,
      origins,
      hits: selectedHits,
      collision: false,
    });
  }

  return {
    validRequest: true,
    queries,
    lookupCalled,
    references,
    collisions,
    rejected: [...rejectedCounts.values()],
    needsClarification: collisions.length > 0,
    skippedReferences,
    hitsCapped,
  };
}
