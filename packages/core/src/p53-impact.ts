/**
 * Wave 53 — pure, read-only impact projection (spec §5).
 *
 * This module is a deterministic projection seam. It accepts plain structural
 * snapshots of the parts a correction/expiry/archiving/revocation/forget can
 * affect — derivation edges, knowledge-page sections, compiled-skill rules,
 * handoffs and sync copy acknowledgments — and computes:
 *
 *  - which sections and compiled-skill rules are still supported (`retained`)
 *    and which lost their support (`withdrawn`), preserving independent support;
 *  - which material may appear on the first read after the change (unsupported
 *    guidance is suppressed even before a warm cache is repaired);
 *  - which handoffs need revalidation;
 *  - verified local changes, acknowledged copies and unknown/offline copies as
 *    separate buckets (a local deletion certificate never upgrades a peer);
 *  - a deterministic digest plus affected-version map. `recheckImpactPreview()`
 *    rechecks scope, affected versions, authorization and digest at submit and
 *    rejects a stale preview.
 *
 * Nothing here reads or writes an engine/database. Inputs are never mutated.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";

export const IMPACT_PREVIEW_SCHEMA = "cortex/impact-preview@1" as const;

export const IMPACT_MUTATION_KINDS = [
  "correction",
  "expiry",
  "archiving",
  "revocation",
  "permanent_forget",
] as const;

export type ImpactMutationKind = (typeof IMPACT_MUTATION_KINDS)[number];

export interface ImpactMutationMetadata {
  /** Locale key for the operation label (display strings live in locale catalogs). */
  labelKey: string;
  /** Locale key for the operation-specific confirmation text. */
  confirmationKey: string;
  effect: "replace" | "expire" | "archive" | "revoke" | "forget";
  reversible: boolean;
  /** Only permanent forget destroys local bytes / may issue a local certificate. */
  localErasure: boolean;
  requiresConfirmation: true;
}

export const IMPACT_MUTATION_METADATA: Record<ImpactMutationKind, ImpactMutationMetadata> = {
  correction: {
    labelKey: "impact.kind.correction",
    confirmationKey: "impact.confirm.correction",
    effect: "replace",
    reversible: true,
    localErasure: false,
    requiresConfirmation: true,
  },
  expiry: {
    labelKey: "impact.kind.expiry",
    confirmationKey: "impact.confirm.expiry",
    effect: "expire",
    reversible: false,
    localErasure: false,
    requiresConfirmation: true,
  },
  archiving: {
    labelKey: "impact.kind.archiving",
    confirmationKey: "impact.confirm.archiving",
    effect: "archive",
    reversible: true,
    localErasure: false,
    requiresConfirmation: true,
  },
  revocation: {
    labelKey: "impact.kind.revocation",
    confirmationKey: "impact.confirm.revocation",
    effect: "revoke",
    reversible: false,
    localErasure: false,
    requiresConfirmation: true,
  },
  permanent_forget: {
    labelKey: "impact.kind.permanent_forget",
    confirmationKey: "impact.confirm.permanent_forget",
    effect: "forget",
    reversible: false,
    localErasure: true,
    requiresConfirmation: true,
  },
};

export interface ImpactAuthorization {
  principalId: string;
  scopeId: string;
  allowed: boolean;
  /** Policy/authorization revision the decision was made under. */
  revision?: string;
  /** Specific grant/receipt id, when the mutation is authorized by one. */
  grantId?: string;
}

export interface ImpactMutationInput {
  id?: string;
  kind: ImpactMutationKind;
  scopeId: string;
  /** Directly affected evidence/belief ids whose support is withdrawn. */
  withdrawnIds: string[];
  /**
   * Replacement ids a correction introduces. Informational for projection:
   * an old guide is retained only by its own independent surviving support
   * set, never merely because a replacement id exists.
   */
  replacementIds?: string[];
}

/** One derivation edge: `id` derives from `parents` (evidence or belief ids). */
export interface ImpactDependencyEdge {
  id: string;
  parents: string[];
}

export interface ImpactSectionInput {
  pageSlug: string;
  sectionKey: string;
  beliefId: string;
  /** Page/section version used by the submit-time version recheck. */
  version?: number;
  /** Direct evidence/belief ids backing this section (all required by default). */
  derivedFromIds?: string[];
  /**
   * Alternative complete support sets: ANY completely unaffected set keeps the
   * section retained (independent support). When omitted, `derivedFromIds`
   * is treated as one complete set.
   */
  supportSets?: string[][];
}

export interface ImpactSkillRuleInput {
  beliefId: string;
  claimKey: string;
  evidence?: Array<{ evidenceId: string; contentHash?: string }>;
  evidenceIds?: string[];
  beliefParents?: string[];
  /** Optional alternative complete support sets for this rule. */
  supportSets?: string[][];
}

export interface ImpactSkillInput {
  slug: string;
  version?: string | number;
  scopeId?: string;
  rules: ImpactSkillRuleInput[];
}

export interface ImpactHandoffInput {
  id: string;
  beliefIds: string[];
  evidenceIds?: string[];
}

export interface ImpactCopyInput {
  replicaId: string;
  role: "local" | "replica";
  state: "verified" | "acknowledged" | "unknown" | "offline";
  /** Revision the replica acknowledged, when one was reported. */
  acknowledgedRevision?: string;
  /** State digest the replica acknowledged, when one was reported. */
  acknowledgedDigest?: string;
}

export interface ImpactDeletionCertificateInput {
  certificateId?: string;
  scopeId?: string;
  valueHash?: string;
  digest?: string;
}

export interface ImpactPreviewInput {
  scopeId: string;
  /** Opaque current local revision (compared at submit). */
  revision: string;
  mutation: ImpactMutationInput;
  authorization: ImpactAuthorization;
  sections: ImpactSectionInput[];
  skills?: ImpactSkillInput[];
  handoffs?: ImpactHandoffInput[];
  copies?: ImpactCopyInput[];
  dependencies?: ImpactDependencyEdge[];
  deletionCertificate?: ImpactDeletionCertificateInput | null;
}

export type ImpactSupportReason =
  | "unaffected"
  | "independent_support"
  | "support_withdrawn"
  | "record_withdrawn";

export interface ImpactSectionProjection {
  pageSlug: string;
  sectionKey: string;
  beliefId: string;
  version: number;
  status: "retained" | "withdrawn";
  reason: ImpactSupportReason;
  lostSupportIds: string[];
  supportSetCount: number;
  survivingSupportSets: number;
}

export interface ImpactSkillRuleProjection {
  slug: string;
  beliefId: string;
  claimKey: string;
  status: "retained" | "withdrawn";
  reason: ImpactSupportReason;
  lostSupportIds: string[];
  supportSetCount: number;
  survivingSupportSets: number;
}

export interface ImpactSkillArtifactProjection {
  slug: string;
  version?: string | number;
  stale: boolean;
  retainedRules: number;
  withdrawnRules: number;
}

export interface ImpactHandoffProjection {
  id: string;
  status: "retained" | "needs_revalidation";
  affectedIds: string[];
}

export type ImpactCopyStatus = "verified_local" | "acknowledged" | "unknown" | "offline";

export interface ImpactCopyProjection {
  replicaId: string;
  role: "local" | "replica";
  status: ImpactCopyStatus;
  acknowledgedRevision?: string;
  acknowledgedDigest?: string;
  detail: string;
}

export interface ImpactCopiesProjection {
  verifiedLocal: ImpactCopyProjection[];
  acknowledged: ImpactCopyProjection[];
  unknown: ImpactCopyProjection[];
  offline: ImpactCopyProjection[];
}

export interface ImpactPreview {
  schema: typeof IMPACT_PREVIEW_SCHEMA;
  scopeId: string;
  revision: string;
  /** Deterministic digest over core records (excludes sync copy state). */
  stateDigest: string;
  /** Deterministic digest over the entire preview snapshot. */
  digest: string;
  authorization: {
    principalId: string;
    scopeId: string;
    allowed: boolean;
    revision?: string;
    grantId?: string;
    fingerprint: string;
  };
  mutation: {
    id?: string;
    kind: ImpactMutationKind;
    labelKey: string;
    confirmationKey: string;
    effect: ImpactMutationMetadata["effect"];
    reversible: boolean;
    localErasure: boolean;
    requiresConfirmation: true;
    directWithdrawnIds: string[];
    /** Effective withdrawal closure including derivation dependents. */
    withdrawnIds: string[];
    replacementIds: string[];
  };
  affectedVersions: Record<string, number | string | null>;
  sections: {
    retained: ImpactSectionProjection[];
    withdrawn: ImpactSectionProjection[];
  };
  skills: {
    retained: ImpactSkillRuleProjection[];
    withdrawn: ImpactSkillRuleProjection[];
    artifacts: ImpactSkillArtifactProjection[];
  };
  handoffs: {
    retained: ImpactHandoffProjection[];
    needsRevalidation: ImpactHandoffProjection[];
  };
  copies: ImpactCopiesProjection;
  deletion: {
    localCertificatePresent: boolean;
    localCertificateApplies: boolean;
    localErasureVerified: boolean;
    remoteErasureClaimed: false;
    remoteErasureNoteKey: "impact.remoteErasure.localCertificateOnly";
  };
  firstRead: {
    visibleSectionKeys: string[];
    suppressedSectionKeys: string[];
    visibleSkillRules: string[];
    suppressedSkillRules: string[];
  };
  warnings: string[];
}

export type ImpactRecheckCode =
  | "scope_mismatch"
  | "version_mismatch"
  | "authorization_mismatch"
  | "digest_mismatch";

export interface ImpactRecheckFailure {
  ok: false;
  code: ImpactRecheckCode;
  reason: string;
  mismatches: ImpactRecheckCode[];
  details: string[];
}

export interface ImpactRecheckSuccess {
  ok: true;
  scopeId: string;
  revision: string;
  digest: string;
}

export type ImpactRecheckResult = ImpactRecheckSuccess | ImpactRecheckFailure;

// ---------------------------------------------------------------------------
// Normalization (all pure, all return fresh arrays/objects)
// ---------------------------------------------------------------------------

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => typeof value === "string" && value.length > 0))].sort();
}

function normalizeSupportSets(
  supportSets: string[][] | undefined,
  fallbackIds: string[] | undefined,
): string[][] {
  const rawSets =
    supportSets !== undefined
      ? supportSets
      : fallbackIds !== undefined
        ? [fallbackIds]
        : [];
  const seen = new Set<string>();
  const out: string[][] = [];
  for (const rawSet of rawSets) {
    const set = uniqueSorted(rawSet);
    if (set.length === 0) continue;
    const key = set.join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(set);
  }
  return out.sort((a, b) => (a.join("\u0000") < b.join("\u0000") ? -1 : a.join("\u0000") > b.join("\u0000") ? 1 : 0));
}

interface NormalizedSection {
  pageSlug: string;
  sectionKey: string;
  beliefId: string;
  version: number;
  supportSets: string[][];
}

function normalizeSections(sections: ImpactSectionInput[]): NormalizedSection[] {
  const out = sections.map((section) => ({
    pageSlug: section.pageSlug,
    sectionKey: section.sectionKey,
    beliefId: section.beliefId,
    version: section.version ?? 0,
    supportSets: normalizeSupportSets(section.supportSets, section.derivedFromIds),
  }));
  out.sort(
    (a, b) =>
      a.pageSlug.localeCompare(b.pageSlug) ||
      a.sectionKey.localeCompare(b.sectionKey) ||
      a.beliefId.localeCompare(b.beliefId),
  );
  return out;
}

interface NormalizedSkillRule {
  beliefId: string;
  claimKey: string;
  supportSets: string[][];
}

interface NormalizedSkill {
  slug: string;
  version: string | number | null;
  scopeId: string | null;
  rules: NormalizedSkillRule[];
}

function normalizeSkills(skills: ImpactSkillInput[] | undefined): NormalizedSkill[] {
  const out = (skills ?? []).map((skill) => {
    const rules = skill.rules.map((rule) => {
      const evidenceIds = [
        ...(rule.evidenceIds ?? []),
        ...(rule.evidence ?? []).map((entry) => entry.evidenceId),
      ];
      let supportSets: string[][];
      if (rule.supportSets !== undefined) {
        supportSets = normalizeSupportSets(rule.supportSets, undefined);
      } else {
        const dependency = uniqueSorted([
          rule.beliefId,
          ...(rule.beliefParents ?? []),
          ...evidenceIds,
        ]);
        supportSets = dependency.length > 0 ? [dependency] : [];
      }
      return {
        beliefId: rule.beliefId,
        claimKey: rule.claimKey,
        supportSets,
      };
    });
    rules.sort(
      (a, b) => a.beliefId.localeCompare(b.beliefId) || a.claimKey.localeCompare(b.claimKey),
    );
    return {
      slug: skill.slug,
      version: skill.version ?? null,
      scopeId: skill.scopeId ?? null,
      rules,
    };
  });
  out.sort((a, b) => a.slug.localeCompare(b.slug));
  return out;
}

interface NormalizedHandoff {
  id: string;
  beliefIds: string[];
  evidenceIds: string[];
}

function normalizeHandoffs(handoffs: ImpactHandoffInput[] | undefined): NormalizedHandoff[] {
  const out = (handoffs ?? []).map((handoff) => ({
    id: handoff.id,
    beliefIds: uniqueSorted(handoff.beliefIds),
    evidenceIds: uniqueSorted(handoff.evidenceIds ?? []),
  }));
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

interface NormalizedDependency {
  id: string;
  parents: string[];
}

function normalizeDependencies(dependencies: ImpactDependencyEdge[] | undefined): NormalizedDependency[] {
  const parentsById = new Map<string, Set<string>>();
  for (const edge of dependencies ?? []) {
    if (typeof edge.id !== "string" || edge.id.length === 0) continue;
    const parents = parentsById.get(edge.id) ?? new Set<string>();
    for (const parent of edge.parents) {
      if (typeof parent === "string" && parent.length > 0) parents.add(parent);
    }
    parentsById.set(edge.id, parents);
  }
  const out: NormalizedDependency[] = [];
  for (const [id, parents] of parentsById) {
    out.push({ id, parents: [...parents].sort() });
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

interface NormalizedCopy {
  replicaId: string;
  role: "local" | "replica";
  state: "verified" | "acknowledged" | "unknown" | "offline";
  acknowledgedRevision: string | null;
  acknowledgedDigest: string | null;
}

function normalizeCopies(copies: ImpactCopyInput[] | undefined): NormalizedCopy[] {
  const out = (copies ?? []).map((copy) => ({
    replicaId: copy.replicaId,
    role: copy.role,
    state: copy.state,
    acknowledgedRevision: copy.acknowledgedRevision ?? null,
    acknowledgedDigest: copy.acknowledgedDigest ?? null,
  }));
  out.sort(
    (a, b) => a.replicaId.localeCompare(b.replicaId) || a.role.localeCompare(b.role),
  );
  return out;
}

interface NormalizedCertificate {
  certificateId: string | null;
  scopeId: string | null;
  valueHash: string | null;
  digest: string | null;
}

function normalizeCertificate(
  cert: ImpactDeletionCertificateInput | null | undefined,
): NormalizedCertificate | null {
  if (!cert) return null;
  return {
    certificateId: cert.certificateId ?? null,
    scopeId: cert.scopeId ?? null,
    valueHash: cert.valueHash ?? null,
    digest: cert.digest ?? null,
  };
}

export function impactAuthorizationFingerprint(authorization: ImpactAuthorization): string {
  return sha256Hex(
    canonicalize({
      principalId: authorization.principalId,
      scopeId: authorization.scopeId,
      allowed: authorization.allowed,
      revision: authorization.revision,
      grantId: authorization.grantId,
    }),
  );
}

function directWithdrawnIds(input: ImpactPreviewInput): string[] {
  return uniqueSorted(input.mutation.withdrawnIds);
}

function effectiveWithdrawnIds(
  directIds: string[],
  dependencies: NormalizedDependency[],
): string[] {
  const withdrawn = new Set<string>(directIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const dependency of dependencies) {
      if (withdrawn.has(dependency.id)) continue;
      if (dependency.parents.some((parent) => withdrawn.has(parent))) {
        withdrawn.add(dependency.id);
        changed = true;
      }
    }
  }
  return [...withdrawn].sort();
}

function buildAffectedVersions(
  sections: NormalizedSection[],
  skills: NormalizedSkill[],
): Record<string, number | string | null> {
  const versions: Record<string, number | string | null> = {};
  for (const section of sections) {
    versions[`section:${section.pageSlug}#${section.sectionKey}`] = section.version;
  }
  for (const skill of skills) {
    versions[`skill:${skill.slug}`] = skill.version;
  }
  const sorted: Record<string, number | string | null> = {};
  for (const key of Object.keys(versions).sort()) {
    sorted[key] = versions[key] ?? null;
  }
  return sorted;
}

interface NormalizedState {
  scopeId: string;
  revision: string;
  mutation: {
    id: string | undefined;
    kind: ImpactMutationKind;
    scopeId: string;
    directWithdrawnIds: string[];
    replacementIds: string[];
  };
  authorizationFingerprint: string;
  sections: NormalizedSection[];
  skills: NormalizedSkill[];
  handoffs: NormalizedHandoff[];
  dependencies: NormalizedDependency[];
  deletionCertificate: NormalizedCertificate | null;
}

function normalizeState(input: ImpactPreviewInput): NormalizedState {
  if (!input || typeof input.scopeId !== "string" || input.scopeId.length === 0) {
    throw new Error("impact preview: scopeId is required");
  }
  if (typeof input.revision !== "string" || input.revision.length === 0) {
    throw new Error("impact preview: revision is required");
  }
  const mutation = input.mutation;
  if (!mutation || !(IMPACT_MUTATION_KINDS as readonly string[]).includes(mutation.kind)) {
    throw new Error("impact preview: unknown mutation kind");
  }
  if (mutation.scopeId !== input.scopeId) {
    throw new Error("impact preview: mutation scope does not match preview scope");
  }
  if (!input.authorization) {
    throw new Error("impact preview: authorization is required");
  }
  const dependencies = normalizeDependencies(input.dependencies);
  const directIds = directWithdrawnIds(input);
  return {
    scopeId: input.scopeId,
    revision: input.revision,
    mutation: {
      id: mutation.id,
      kind: mutation.kind,
      scopeId: mutation.scopeId,
      directWithdrawnIds: directIds,
      replacementIds: uniqueSorted(mutation.replacementIds ?? []),
    },
    authorizationFingerprint: impactAuthorizationFingerprint(input.authorization),
    sections: normalizeSections(input.sections ?? []),
    skills: normalizeSkills(input.skills),
    handoffs: normalizeHandoffs(input.handoffs),
    dependencies,
    deletionCertificate: normalizeCertificate(input.deletionCertificate),
  };
}

function computeStateDigest(state: NormalizedState): string {
  return sha256Hex(
    canonicalize({
      scopeId: state.scopeId,
      revision: state.revision,
      mutation: state.mutation,
      authorizationFingerprint: state.authorizationFingerprint,
      sections: state.sections,
      skills: state.skills,
      handoffs: state.handoffs,
      dependencies: state.dependencies,
      deletionCertificate: state.deletionCertificate,
    }),
  );
}

/** Deterministic digest over core preview records (excludes sync copy state). */
export function impactStateDigest(input: ImpactPreviewInput): string {
  return computeStateDigest(normalizeState(input));
}

// ---------------------------------------------------------------------------
// Support classification
// ---------------------------------------------------------------------------

interface SupportClassification {
  status: "retained" | "withdrawn";
  reason: ImpactSupportReason;
  lostSupportIds: string[];
  supportSetCount: number;
  survivingSupportSets: number;
}

function classifySupport(
  subjectId: string,
  supportSets: string[][],
  withdrawn: ReadonlySet<string>,
): SupportClassification {
  if (withdrawn.has(subjectId)) {
    const lost = new Set<string>([subjectId]);
    for (const set of supportSets) {
      for (const id of set) if (withdrawn.has(id)) lost.add(id);
    }
    return {
      status: "withdrawn",
      reason: "record_withdrawn",
      lostSupportIds: [...lost].sort(),
      supportSetCount: supportSets.length,
      survivingSupportSets: 0,
    };
  }
  if (supportSets.length === 0) {
    return {
      status: "retained",
      reason: "unaffected",
      lostSupportIds: [],
      supportSetCount: 0,
      survivingSupportSets: 0,
    };
  }
  let surviving = 0;
  const lostSupport = new Set<string>();
  for (const set of supportSets) {
    const lostInSet = set.filter((id) => withdrawn.has(id));
    if (lostInSet.length === 0) {
      surviving += 1;
    } else {
      for (const id of lostInSet) lostSupport.add(id);
    }
  }
  if (surviving > 0) {
    return {
      status: "retained",
      reason: lostSupport.size === 0 ? "unaffected" : "independent_support",
      lostSupportIds: [...lostSupport].sort(),
      supportSetCount: supportSets.length,
      survivingSupportSets: surviving,
    };
  }
  return {
    status: "withdrawn",
    reason: "support_withdrawn",
    lostSupportIds: [...lostSupport].sort(),
    supportSetCount: supportSets.length,
    survivingSupportSets: 0,
  };
}

// ---------------------------------------------------------------------------
// Copy classification
// ---------------------------------------------------------------------------

interface ClassifiedCopy {
  projection: ImpactCopyProjection;
  bucket: keyof ImpactCopiesProjection;
}

function classifyCopy(copy: NormalizedCopy, revision: string, stateDigest: string): ClassifiedCopy {
  if (copy.role === "local") {
    if (copy.state === "verified") {
      return {
        bucket: "verifiedLocal",
        projection: {
          replicaId: copy.replicaId,
          role: "local",
          status: "verified_local",
          ...(copy.acknowledgedRevision !== null
            ? { acknowledgedRevision: copy.acknowledgedRevision }
            : {}),
          ...(copy.acknowledgedDigest !== null
            ? { acknowledgedDigest: copy.acknowledgedDigest }
            : {}),
          detail: "local_verified",
        },
      };
    }
    if (copy.state === "offline") {
      return {
        bucket: "offline",
        projection: {
          replicaId: copy.replicaId,
          role: "local",
          status: "offline",
          detail: "local_offline",
        },
      };
    }
    return {
      bucket: "unknown",
      projection: {
        replicaId: copy.replicaId,
        role: "local",
        status: "unknown",
        detail: "local_not_verified",
      },
    };
  }

  if (copy.state === "offline") {
    return {
      bucket: "offline",
      projection: {
        replicaId: copy.replicaId,
        role: "replica",
        status: "offline",
        ...(copy.acknowledgedRevision !== null
          ? { acknowledgedRevision: copy.acknowledgedRevision }
          : {}),
        ...(copy.acknowledgedDigest !== null
          ? { acknowledgedDigest: copy.acknowledgedDigest }
          : {}),
        detail: "replica_offline",
      },
    };
  }

  if (copy.state !== "acknowledged") {
    return {
      bucket: "unknown",
      projection: {
        replicaId: copy.replicaId,
        role: "replica",
        status: "unknown",
        ...(copy.acknowledgedRevision !== null
          ? { acknowledgedRevision: copy.acknowledgedRevision }
          : {}),
        ...(copy.acknowledgedDigest !== null
          ? { acknowledgedDigest: copy.acknowledgedDigest }
          : {}),
        detail: "replica_unverified",
      },
    };
  }

  const hasRev = copy.acknowledgedRevision !== null;
  const hasDigest = copy.acknowledgedDigest !== null;
  const revMatches = hasRev && copy.acknowledgedRevision === revision;
  const digestMatches = hasDigest && copy.acknowledgedDigest === stateDigest;
  let current = false;
  if (hasRev && hasDigest) current = revMatches && digestMatches;
  else if (hasRev) current = revMatches;
  else if (hasDigest) current = digestMatches;

  return current
    ? {
        bucket: "acknowledged",
        projection: {
          replicaId: copy.replicaId,
          role: "replica",
          status: "acknowledged",
          ...(copy.acknowledgedRevision !== null
            ? { acknowledgedRevision: copy.acknowledgedRevision }
            : {}),
          ...(copy.acknowledgedDigest !== null
            ? { acknowledgedDigest: copy.acknowledgedDigest }
            : {}),
          detail: "acknowledged_current",
        },
      }
    : {
        bucket: "unknown",
        projection: {
          replicaId: copy.replicaId,
          role: "replica",
          status: "unknown",
          ...(copy.acknowledgedRevision !== null
            ? { acknowledgedRevision: copy.acknowledgedRevision }
            : {}),
          ...(copy.acknowledgedDigest !== null
            ? { acknowledgedDigest: copy.acknowledgedDigest }
            : {}),
          detail: !hasRev && !hasDigest ? "replica_unverified" : "stale_acknowledgment",
        },
      };
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

export function projectImpactPreview(input: ImpactPreviewInput): ImpactPreview {
  const state = normalizeState(input);
  const stateDigest = computeStateDigest(state);
  const normalizedCopies = normalizeCopies(input.copies);
  const digest = sha256Hex(canonicalize({ stateDigest, copies: normalizedCopies }));

  const effectiveWithdrawn = effectiveWithdrawnIds(
    state.mutation.directWithdrawnIds,
    state.dependencies,
  );
  const withdrawnSet = new Set(effectiveWithdrawn);

  const sectionProjections: ImpactSectionProjection[] = state.sections.map((section) => {
    const classification = classifySupport(section.beliefId, section.supportSets, withdrawnSet);
    return {
      pageSlug: section.pageSlug,
      sectionKey: section.sectionKey,
      beliefId: section.beliefId,
      version: section.version,
      ...classification,
    };
  });
  const retainedSections = sectionProjections.filter((section) => section.status === "retained");
  const withdrawnSections = sectionProjections.filter((section) => section.status === "withdrawn");

  const retainedRules: ImpactSkillRuleProjection[] = [];
  const withdrawnRules: ImpactSkillRuleProjection[] = [];
  const artifactProjections: ImpactSkillArtifactProjection[] = [];
  for (const skill of state.skills) {
    let skillRetained = 0;
    let skillWithdrawn = 0;
    for (const rule of skill.rules) {
      const classification = classifySupport(rule.beliefId, rule.supportSets, withdrawnSet);
      const projection: ImpactSkillRuleProjection = {
        slug: skill.slug,
        beliefId: rule.beliefId,
        claimKey: rule.claimKey,
        ...classification,
      };
      if (projection.status === "retained") {
        retainedRules.push(projection);
        skillRetained += 1;
      } else {
        withdrawnRules.push(projection);
        skillWithdrawn += 1;
      }
    }
    artifactProjections.push({
      slug: skill.slug,
      ...(skill.version !== null ? { version: skill.version } : {}),
      stale: skillWithdrawn > 0,
      retainedRules: skillRetained,
      withdrawnRules: skillWithdrawn,
    });
  }
  retainedRules.sort(
    (a, b) =>
      a.slug.localeCompare(b.slug) ||
      a.beliefId.localeCompare(b.beliefId) ||
      a.claimKey.localeCompare(b.claimKey),
  );
  withdrawnRules.sort(
    (a, b) =>
      a.slug.localeCompare(b.slug) ||
      a.beliefId.localeCompare(b.beliefId) ||
      a.claimKey.localeCompare(b.claimKey),
  );

  const handoffProjections: ImpactHandoffProjection[] = state.handoffs.map((handoff) => {
    const affectedIds = uniqueSorted([...handoff.beliefIds, ...handoff.evidenceIds]).filter((id) =>
      withdrawnSet.has(id),
    );
    return {
      id: handoff.id,
      status: affectedIds.length > 0 ? "needs_revalidation" : "retained",
      affectedIds,
    };
  });
  const retainedHandoffs = handoffProjections.filter((handoff) => handoff.status === "retained");
  const revalidateHandoffs = handoffProjections.filter(
    (handoff) => handoff.status === "needs_revalidation",
  );

  const copies: ImpactCopiesProjection = {
    verifiedLocal: [],
    acknowledged: [],
    unknown: [],
    offline: [],
  };
  for (const copy of normalizedCopies) {
    const classified = classifyCopy(copy, state.revision, stateDigest);
    copies[classified.bucket].push(classified.projection);
  }

  const meta = IMPACT_MUTATION_METADATA[state.mutation.kind];
  const cert = state.deletionCertificate;
  const certPresent = cert !== null;
  const certApplies =
    cert !== null && (cert.scopeId === null || cert.scopeId === state.scopeId);
  const localErasureVerified =
    certPresent && certApplies && state.mutation.kind === "permanent_forget";

  const warnings: string[] = [];
  if (state.mutation.kind === "permanent_forget") {
    if (copies.unknown.length > 0 || copies.offline.length > 0) {
      warnings.push("impact.warning.remoteCopiesUnconfirmed");
    }
    if (certPresent) warnings.push("impact.warning.localCertificateOnly");
  }

  const authorization = input.authorization;

  return {
    schema: IMPACT_PREVIEW_SCHEMA,
    scopeId: state.scopeId,
    revision: state.revision,
    stateDigest,
    digest,
    authorization: {
      principalId: authorization.principalId,
      scopeId: authorization.scopeId,
      allowed: authorization.allowed,
      ...(authorization.revision !== undefined ? { revision: authorization.revision } : {}),
      ...(authorization.grantId !== undefined ? { grantId: authorization.grantId } : {}),
      fingerprint: state.authorizationFingerprint,
    },
    mutation: {
      ...(state.mutation.id !== undefined ? { id: state.mutation.id } : {}),
      kind: state.mutation.kind,
      labelKey: meta.labelKey,
      confirmationKey: meta.confirmationKey,
      effect: meta.effect,
      reversible: meta.reversible,
      localErasure: meta.localErasure,
      requiresConfirmation: true,
      directWithdrawnIds: state.mutation.directWithdrawnIds,
      withdrawnIds: effectiveWithdrawn,
      replacementIds: state.mutation.replacementIds,
    },
    affectedVersions: buildAffectedVersions(state.sections, state.skills),
    sections: {
      retained: retainedSections,
      withdrawn: withdrawnSections,
    },
    skills: {
      retained: retainedRules,
      withdrawn: withdrawnRules,
      artifacts: artifactProjections,
    },
    handoffs: {
      retained: retainedHandoffs,
      needsRevalidation: revalidateHandoffs,
    },
    copies,
    deletion: {
      localCertificatePresent: certPresent,
      localCertificateApplies: certApplies,
      localErasureVerified,
      remoteErasureClaimed: false,
      remoteErasureNoteKey: "impact.remoteErasure.localCertificateOnly",
    },
    firstRead: {
      visibleSectionKeys: retainedSections.map(
        (section) => `${section.pageSlug}#${section.sectionKey}`,
      ),
      suppressedSectionKeys: withdrawnSections.map(
        (section) => `${section.pageSlug}#${section.sectionKey}`,
      ),
      visibleSkillRules: retainedRules.map((rule) => `${rule.slug}:${rule.beliefId}`),
      suppressedSkillRules: withdrawnRules.map((rule) => `${rule.slug}:${rule.beliefId}`),
    },
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Submit-time recheck
// ---------------------------------------------------------------------------

const RECHECK_REASONS: Record<ImpactRecheckCode, string> = {
  scope_mismatch: "preview scope does not match the current scope",
  version_mismatch: "affected version changed since the preview",
  authorization_mismatch: "authorization changed since the preview",
  digest_mismatch: "current records no longer match the preview digest",
};

/**
 * Recheck a read-only preview against the current snapshot at submit time.
 * Rejects scope, affected-version, authorization and digest drift without
 * mutating either argument. The preview is accepted only when all four match
 * and the current authorization is allowed for this scope.
 */
export function recheckImpactPreview(
  preview: ImpactPreview,
  current: ImpactPreviewInput,
): ImpactRecheckResult {
  const mismatches: ImpactRecheckCode[] = [];
  const details: string[] = [];
  const add = (code: ImpactRecheckCode, detail: string): void => {
    if (!mismatches.includes(code)) mismatches.push(code);
    details.push(detail);
  };

  if (current.scopeId !== preview.scopeId) {
    add("scope_mismatch", `scope ${current.scopeId} != preview ${preview.scopeId}`);
  }

  if (current.revision !== preview.revision) {
    add("version_mismatch", `revision ${current.revision} != preview ${preview.revision}`);
  }

  const authorization = current.authorization;
  const authorizationAllowed =
    authorization !== undefined &&
    authorization.allowed === true &&
    authorization.scopeId === current.scopeId;
  const currentAuthFingerprint = authorization
    ? impactAuthorizationFingerprint(authorization)
    : "";
  if (
    !authorizationAllowed ||
    currentAuthFingerprint !== preview.authorization.fingerprint
  ) {
    add("authorization_mismatch", "authorization changed or is not allowed for scope");
  }

  const currentPreview = projectImpactPreview(current);
  const currentVersions = canonicalize(currentPreview.affectedVersions);
  const previewVersions = canonicalize(preview.affectedVersions);
  if (currentVersions !== previewVersions) {
    const changedKeys = new Set<string>([
      ...Object.keys(currentPreview.affectedVersions),
      ...Object.keys(preview.affectedVersions),
    ]);
    const changes = [...changedKeys]
      .filter(
        (key) =>
          currentPreview.affectedVersions[key] !== preview.affectedVersions[key],
      )
      .sort();
    add("version_mismatch", `affected versions changed: ${changes.join(", ")}`);
  }

  if (currentPreview.digest !== preview.digest) {
    add(
      "digest_mismatch",
      `digest ${currentPreview.digest.slice(0, 12)} != preview ${preview.digest.slice(0, 12)}`,
    );
  }

  if (mismatches.length > 0) {
    const code = mismatches[0]!;
    return {
      ok: false,
      code,
      reason: RECHECK_REASONS[code],
      mismatches,
      details,
    };
  }

  return {
    ok: true,
    scopeId: preview.scopeId,
    revision: preview.revision,
    digest: preview.digest,
  };
}
