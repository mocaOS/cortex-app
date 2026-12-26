/**
 * Wave 60 §7 — change-triggered living-brief and compiled-skill invalidation,
 * idempotent delta refresh work orders, zero-LLM reads and safe delta merges.
 *
 * The contract is deliberately split into four pure steps so a commit, a
 * bounded worker and a paused-worker read all agree on the same state:
 *
 *  1. `planBriefInvalidationOnChange()` takes a changed/retracted/revoked/
 *     forgotten evidence or belief id set plus the live knowledge pages and
 *     compiled skills. It marks ONLY the dependent sections and skill rules
 *     `stale` immediately at commit time and returns every untouched section
 *     unchanged (byte-for-byte, no rewrite, no reorder).
 *  2. `enqueueDeltaRefreshOrders()` derives work orders from that plan and
 *     deduplicates by `(scopeId, artifactId, targetSectionId,
 *     sourceRevisionDigest)`, so rapid edits and retries never spawn redundant
 *     model jobs. Orders track `pending`, `in_progress`, `completed`, `failed`
 *     and `cancelled_by_erasure`.
 *  3. `readLivingBriefSafe()` is a pure, zero-LLM, zero-worker read path. While
 *     repair is paused, an order is pending/in-flight/failed, or a source was
 *     erased, stale sections (and stale compiled-skill rules) are withheld with
 *     a typed reason (`stale_pending_refresh` / `retracted_source`), while every
 *     independently supported section stays visible byte-for-byte.
 *  4. `applyRefreshedSectionDelta()` replaces only the refreshed target
 *     section(s), asserts every untouched section remained byte-identical, and
 *     discards a stale in-flight delta (cancelling its order) when a source was
 *     erased during the rebuild.
 *
 * Nothing here reads or writes the engine/database or calls a model. All inputs
 * are treated as immutable, and every output is deterministic for the same
 * input values.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type {
  KnowledgePage,
  KnowledgePageProofCount,
  KnowledgePageQuote,
  KnowledgePageSection,
} from "./knowledge-pages.ts";
import type {
  CompiledSkillArtifact,
  CompiledSkillEvidence,
  CompiledSkillProvenance,
  CompiledSkillProvenanceBelief,
  CompiledSkillProvenanceEvidence,
  CompiledSkillRule,
} from "./skill-compiler.ts";
import { CortexError } from "./types.ts";

export const LIVING_BRIEF_SCHEMA = "cortex/living-brief@1" as const;

export type BriefChangeKind = "changed" | "retracted" | "revoked" | "forgotten";

export type BriefSectionStatus = "fresh" | "stale";

/** Typed withhold reasons used by the paused-worker / failed-refresh read path. */
export type BriefWithholdReason = "stale_pending_refresh" | "retracted_source";

export type RefreshOrderState =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "cancelled_by_erasure";

export type BriefArtifactKind = "knowledge_page" | "compiled_skill";

// ---------------------------------------------------------------------------
// Living snapshots (input pages/skills + stale markers)
// ---------------------------------------------------------------------------

export interface LivingBriefSection extends KnowledgePageSection {
  /**
   * Omitted on untouched sections so an unaffected section preserves the exact
   * shape and bytes of the input `KnowledgePageSection`.
   */
  status?: BriefSectionStatus;
  staleReason?: BriefWithholdReason;
  staleSinceRevision?: string;
  staleSourceIds?: string[];
  contentDigest?: string;
}

export interface LivingBriefPage extends Omit<KnowledgePage, "sections"> {
  sections: LivingBriefSection[];
  status: BriefSectionStatus;
  staleSectionKeys: string[];
  staleSinceRevision?: string;
}

export interface LivingCompiledSkillRule extends CompiledSkillRule {
  /** Omitted on untouched rules so unaffected rules stay byte-identical. */
  status?: BriefSectionStatus;
  staleReason?: BriefWithholdReason;
  staleSinceRevision?: string;
  staleSourceIds?: string[];
}

export interface LivingCompiledSkill extends Omit<CompiledSkillArtifact, "rules"> {
  rules: LivingCompiledSkillRule[];
  /** Freshness of the compiled artifact (does not overwrite `status: "active"`). */
  freshness: BriefSectionStatus;
  staleReason?: BriefWithholdReason;
  staleSinceRevision?: string;
  staleSourceIds?: string[];
  staleRuleBeliefIds: string[];
}

// ---------------------------------------------------------------------------
// Small immutable helpers
// ---------------------------------------------------------------------------

function uniqueSorted(values: readonly unknown[]): string[] {
  return [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))].sort();
}

function uniquePreserveOrder(values: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function cloneQuotes(quotes: readonly KnowledgePageQuote[] | undefined): KnowledgePageQuote[] {
  return (quotes ?? []).map((entry) => ({ evidenceId: entry.evidenceId, quote: entry.quote }));
}

function cloneProofCount(proofCount: KnowledgePageProofCount): KnowledgePageProofCount {
  return {
    distinctEvidenceRoots: proofCount.distinctEvidenceRoots,
    distinctPrincipals: proofCount.distinctPrincipals,
    distinctSources: proofCount.distinctSources,
  };
}

function sectionCore(section: KnowledgePageSection): Record<string, unknown> {
  return {
    sectionKey: section.sectionKey,
    heading: section.heading,
    body: section.body,
    derivedFromIds: [...section.derivedFromIds],
    quotes: section.quotes.map((entry) => ({ evidenceId: entry.evidenceId, quote: entry.quote })),
    beliefId: section.beliefId,
    order: section.order,
    proofCount: {
      distinctEvidenceRoots: section.proofCount.distinctEvidenceRoots,
      distinctPrincipals: section.proofCount.distinctPrincipals,
      distinctSources: section.proofCount.distinctSources,
    },
  };
}

function sectionCoreSignature(section: KnowledgePageSection): string {
  return canonicalize(sectionCore(section));
}

/** Deterministic sha256 over one section's exact immutable content bytes. */
export function briefSectionContentDigest(section: KnowledgePageSection): string {
  return sha256Hex(sectionCoreSignature(section));
}

function normalizeLivingSection(
  section: KnowledgePageSection | LivingBriefSection,
): LivingBriefSection {
  return {
    ...section,
    derivedFromIds: [...section.derivedFromIds],
    quotes: cloneQuotes(section.quotes),
    proofCount: cloneProofCount(section.proofCount),
  };
}

function isSectionStale(section: KnowledgePageSection | LivingBriefSection): boolean {
  return (section as LivingBriefSection).status === "stale";
}

function normalizeLivingPage(page: KnowledgePage | LivingBriefPage): LivingBriefPage {
  const living = page as LivingBriefPage;
  const sections = page.sections.map(normalizeLivingSection);
  const staleSectionKeys = sections.filter(isSectionStale).map((section) => section.sectionKey);
  const firstStaleSince = sections
    .map((section) => section.staleSinceRevision)
    .find((value): value is string => typeof value === "string" && value.length > 0);
  const staleSinceRevision = living.staleSinceRevision ?? firstStaleSince;
  return {
    pageId: page.pageId,
    scopeId: page.scopeId,
    slug: page.slug,
    title: page.title,
    version: page.version,
    updatedAt: page.updatedAt,
    sections,
    status: staleSectionKeys.length > 0 ? "stale" : "fresh",
    staleSectionKeys,
    ...(staleSinceRevision !== undefined ? { staleSinceRevision } : {}),
  };
}

function buildLivingPage(
  base: Pick<KnowledgePage, "pageId" | "scopeId" | "slug" | "title" | "version" | "updatedAt">,
  sections: LivingBriefSection[],
  staleSinceRevision?: string,
): LivingBriefPage {
  const staleSectionKeys = sections.filter(isSectionStale).map((section) => section.sectionKey);
  const firstStaleSince = sections
    .map((section) => section.staleSinceRevision)
    .find((value): value is string => typeof value === "string" && value.length > 0);
  const since = staleSectionKeys.length > 0 ? (staleSinceRevision ?? firstStaleSince) : undefined;
  return {
    pageId: base.pageId,
    scopeId: base.scopeId,
    slug: base.slug,
    title: base.title,
    version: base.version,
    updatedAt: base.updatedAt,
    sections,
    status: staleSectionKeys.length > 0 ? "stale" : "fresh",
    staleSectionKeys,
    ...(since !== undefined ? { staleSinceRevision: since } : {}),
  };
}

function cloneSkillRuleEvidence(evidence: CompiledSkillEvidence): CompiledSkillEvidence {
  return {
    evidenceId: evidence.evidenceId,
    contentHash: evidence.contentHash,
    ...(evidence.sourceUri !== undefined ? { sourceUri: evidence.sourceUri } : {}),
    ...(evidence.quote !== undefined ? { quote: evidence.quote } : {}),
    status: evidence.status,
  };
}

function normalizeLivingRule(
  rule: CompiledSkillRule | LivingCompiledSkillRule,
): LivingCompiledSkillRule {
  return {
    ...rule,
    evidence: rule.evidence.map(cloneSkillRuleEvidence),
    beliefParents: [...rule.beliefParents],
  };
}

function plainSkillRule(rule: CompiledSkillRule | LivingCompiledSkillRule): CompiledSkillRule {
  const {
    status: _status,
    staleReason: _staleReason,
    staleSinceRevision: _staleSinceRevision,
    staleSourceIds: _staleSourceIds,
    ...rest
  } = rule as LivingCompiledSkillRule;
  return {
    beliefId: rest.beliefId,
    claimKey: rest.claimKey,
    content: rest.content,
    standing: rest.standing,
    integrity: rest.integrity,
    ...(rest.validAt !== undefined ? { validAt: rest.validAt } : {}),
    ...(rest.invalidAt !== undefined ? { invalidAt: rest.invalidAt } : {}),
    evidence: rest.evidence.map(cloneSkillRuleEvidence),
    beliefParents: [...rest.beliefParents],
  };
}

function cloneProvenanceBelief(
  belief: CompiledSkillProvenanceBelief,
): CompiledSkillProvenanceBelief {
  return { ...belief };
}

function cloneProvenanceEvidence(
  evidence: CompiledSkillProvenanceEvidence,
): CompiledSkillProvenanceEvidence {
  return { ...evidence };
}

function cloneProvenance(provenance: CompiledSkillProvenance): CompiledSkillProvenance {
  return {
    scopeId: provenance.scopeId,
    compiledAt: provenance.compiledAt,
    beliefIds: [...provenance.beliefIds],
    evidenceIds: [...provenance.evidenceIds],
    beliefs: provenance.beliefs.map(cloneProvenanceBelief),
    evidence: provenance.evidence.map(cloneProvenanceEvidence),
    contestedBeliefIds: [...provenance.contestedBeliefIds],
  };
}

function reasonForChangeKind(kind: BriefChangeKind): BriefWithholdReason {
  return kind === "changed" ? "stale_pending_refresh" : "retracted_source";
}

function mergeStaleReason(
  existing: BriefWithholdReason | undefined,
  next: BriefWithholdReason,
): BriefWithholdReason {
  if (existing === "retracted_source" || next === "retracted_source") return "retracted_source";
  return next;
}

function expandChangedIds(
  ids: readonly string[],
  dependencies: readonly BriefDependencyEdge[] | undefined,
): string[] {
  const changed = new Set(uniqueSorted(ids));
  if (!dependencies || dependencies.length === 0) return [...changed].sort();
  let progress = true;
  let guard = 0;
  while (progress && guard < 512) {
    progress = false;
    guard += 1;
    for (const dependency of dependencies) {
      if (typeof dependency.id !== "string" || dependency.id.length === 0) continue;
      if (changed.has(dependency.id)) continue;
      if (dependency.parents.some((parent) => changed.has(parent))) {
        changed.add(dependency.id);
        progress = true;
      }
    }
  }
  return [...changed].sort();
}

/** Stable target id of one knowledge-page section refresh job. */
export function briefSectionTargetId(pageSlug: string, sectionKey: string): string {
  return `${pageSlug}#${sectionKey}`;
}

/** Stable target id of one compiled-skill refresh job. */
export function briefSkillTargetId(skillSlug: string): string {
  return `skill:${skillSlug}`;
}

// ---------------------------------------------------------------------------
// 1. Commit-time invalidation planner
// ---------------------------------------------------------------------------

export interface BriefDependencyEdge {
  id: string;
  parents: readonly string[];
}

export interface PlanBriefInvalidationInput {
  scopeId: string;
  changeKind: BriefChangeKind;
  /** Changed/retracted/revoked/forgotten evidence or belief ids. */
  changedIds: readonly string[];
  sourceRevisionDigest: string;
  pages?: readonly (KnowledgePage | LivingBriefPage)[];
  skills?: readonly (CompiledSkillArtifact | LivingCompiledSkill)[];
  /** Optional derivation edges expanded transitively before matching. */
  dependencies?: readonly BriefDependencyEdge[];
}

export interface PlannedSectionInvalidation {
  scopeId: string;
  pageId: string;
  pageSlug: string;
  sectionKey: string;
  targetSectionId: string;
  beliefId: string;
  affectedIds: string[];
  staleReason: BriefWithholdReason;
  staleSinceRevision: string;
}

export interface PlannedSkillInvalidation {
  scopeId: string;
  skillSlug: string;
  artifactId: string;
  targetSectionId: string;
  affectedRuleBeliefIds: string[];
  affectedEvidenceIds: string[];
  affectedIds: string[];
  staleReason: BriefWithholdReason;
  staleSinceRevision: string;
}

export interface PreservedSectionRef {
  scopeId: string;
  pageId: string;
  pageSlug: string;
  sectionKey: string;
  beliefId: string;
  contentDigest: string;
  status: BriefSectionStatus;
}

export interface BriefInvalidationPlan {
  schema: typeof LIVING_BRIEF_SCHEMA;
  scopeId: string;
  changeKind: BriefChangeKind;
  changedIds: string[];
  sourceRevisionDigest: string;
  hasChanges: boolean;
  affectedSections: PlannedSectionInvalidation[];
  affectedSkills: PlannedSkillInvalidation[];
  preservedSections: PreservedSectionRef[];
  pages: LivingBriefPage[];
  skills: LivingCompiledSkill[];
}

function pageSectionSupport(section: KnowledgePageSection): string[] {
  return uniqueSorted([
    section.beliefId,
    ...section.derivedFromIds,
    ...section.quotes.map((quote) => quote.evidenceId),
  ]);
}

function skillRuleSupport(rule: CompiledSkillRule): string[] {
  return uniqueSorted([
    rule.beliefId,
    ...rule.beliefParents,
    ...rule.evidence.map((entry) => entry.evidenceId),
  ]);
}

function planSkillInvalidation(
  skill: CompiledSkillArtifact | LivingCompiledSkill,
  scopeId: string,
  changedSet: ReadonlySet<string>,
  changeKind: BriefChangeKind,
  sourceRevisionDigest: string,
): {
  living: LivingCompiledSkill;
  invalidation?: PlannedSkillInvalidation;
} {
  const existing = skill as LivingCompiledSkill;
  const existingStale = existing.freshness === "stale";
  const existingReason = existing.staleReason;
  const existingSince = existing.staleSinceRevision;
  const existingSources = uniqueSorted(existing.staleSourceIds ?? []);
  const existingStaleRuleIds = new Set(uniqueSorted(existing.staleRuleBeliefIds ?? []));

  const nextReason = reasonForChangeKind(changeKind);
  const newlyAffectedRuleBeliefs = new Set<string>();
  const newlyAffectedEvidenceIds = new Set<string>();
  const newlyAffectedAll = new Set<string>();
  let anyRuleAffected = false;

  const livingRules: LivingCompiledSkillRule[] = [];
  for (const rawRule of skill.rules) {
    const rule = normalizeLivingRule(rawRule);
    const support = skillRuleSupport(rule);
    const hits = support.filter((id) => changedSet.has(id));
    if (hits.length === 0) {
      livingRules.push(rule);
      continue;
    }
    anyRuleAffected = true;
    const reason = mergeStaleReason(rule.staleReason, nextReason);
    const staleSinceRevision = rule.staleSinceRevision ?? sourceRevisionDigest;
    const staleSourceIds = uniqueSorted([...(rule.staleSourceIds ?? []), ...hits]);
    const evidenceHitIds = uniqueSorted(
      rule.evidence
        .map((entry) => entry.evidenceId)
        .filter((evidenceId) => changedSet.has(evidenceId)),
    );
    newlyAffectedRuleBeliefs.add(rule.beliefId);
    for (const evidenceId of evidenceHitIds) newlyAffectedEvidenceIds.add(evidenceId);
    for (const hit of hits) newlyAffectedAll.add(hit);

    livingRules.push({
      ...rule,
      status: "stale",
      staleReason: reason,
      staleSinceRevision,
      staleSourceIds,
    });
  }

  const provenanceHits = uniqueSorted([
    ...(skill.provenance?.beliefIds ?? []),
    ...(skill.provenance?.evidenceIds ?? []),
  ]).filter((id) => changedSet.has(id));
  const skillAffected = anyRuleAffected || provenanceHits.length > 0;
  const allStaleRuleIds = uniqueSorted([
    ...existingStaleRuleIds,
    ...livingRules
      .filter((rule) => rule.status === "stale")
      .map((rule) => rule.beliefId),
    ...newlyAffectedRuleBeliefs,
  ]);
  const staleSources = uniqueSorted([
    ...existingSources,
    ...livingRules.flatMap((rule) => rule.staleSourceIds ?? []),
    ...provenanceHits,
  ]);
  const { rules: _rawRules, freshness: _freshness, staleReason: _staleReason, staleSinceRevision: _staleSinceRevision, staleSourceIds: _staleSourceIds, staleRuleBeliefIds: _staleRuleBeliefIds, ...baseSkill } =
    skill as LivingCompiledSkill;

  if (!skillAffected) {
    const freshness = existingStale ? "stale" : "fresh";
    const living: LivingCompiledSkill = {
      ...baseSkill,
      provenance: cloneProvenance(skill.provenance),
      rules: livingRules,
      freshness,
      staleRuleBeliefIds: allStaleRuleIds,
      ...(existingReason !== undefined ? { staleReason: existingReason } : {}),
      ...(existingSince !== undefined ? { staleSinceRevision: existingSince } : {}),
      ...(staleSources.length > 0 ? { staleSourceIds: staleSources } : {}),
    };
    return { living };
  }

  const staleSinceRevision = existingSince ?? sourceRevisionDigest;
  const staleReason = mergeStaleReason(existingReason, nextReason);
  for (const hit of provenanceHits) newlyAffectedAll.add(hit);

  const living: LivingCompiledSkill = {
    ...baseSkill,
    provenance: cloneProvenance(skill.provenance),
    rules: livingRules,
    freshness: "stale",
    staleReason,
    staleSinceRevision,
    ...(staleSources.length > 0 ? { staleSourceIds: staleSources } : {}),
    staleRuleBeliefIds: allStaleRuleIds,
  };

  const invalidation: PlannedSkillInvalidation = {
    scopeId,
    skillSlug: skill.slug,
    artifactId: skill.slug,
    targetSectionId: briefSkillTargetId(skill.slug),
    affectedRuleBeliefIds: uniqueSorted([...newlyAffectedRuleBeliefs]),
    affectedEvidenceIds: uniqueSorted([...newlyAffectedEvidenceIds]),
    affectedIds: uniqueSorted([...newlyAffectedAll]),
    staleReason,
    staleSinceRevision,
  };
  return { living, invalidation };
}

/**
 * Identify exactly which sections and compiled-skill rules depend on the
 * changed evidence/belief ids, mark only them `stale`, and leave every
 * untouched independent section with identical bytes and belief id.
 */
export function planBriefInvalidationOnChange(
  input: PlanBriefInvalidationInput,
): BriefInvalidationPlan {
  const scopeId = input.scopeId.trim();
  if (scopeId.length === 0) {
    throw new CortexError("brief.scope_required", "planBriefInvalidationOnChange needs a scopeId");
  }
  if (typeof input.sourceRevisionDigest !== "string" || input.sourceRevisionDigest.length === 0) {
    throw new CortexError("brief.revision_required", "planBriefInvalidationOnChange needs a sourceRevisionDigest");
  }
  const changedIds = expandChangedIds(input.changedIds ?? [], input.dependencies);
  const changedSet = new Set(changedIds);
  const staleReason = reasonForChangeKind(input.changeKind);
  const affectedSections: PlannedSectionInvalidation[] = [];
  const affectedSkills: PlannedSkillInvalidation[] = [];
  const preservedSections: PreservedSectionRef[] = [];
  const pages: LivingBriefPage[] = [];
  const skills: LivingCompiledSkill[] = [];

  for (const rawPage of input.pages ?? []) {
    if (rawPage.scopeId !== scopeId) continue;
    const normalizedPage = normalizeLivingPage(rawPage);
    const livingSections: LivingBriefSection[] = [];
    for (const section of normalizedPage.sections) {
      const support = pageSectionSupport(section);
      const hits = support.filter((id) => changedSet.has(id));
      if (hits.length === 0) {
        // Preserve the untouched section exactly: same keys, same bytes.
        const preserved = normalizeLivingSection(section);
        livingSections.push(preserved);
        preservedSections.push({
          scopeId: rawPage.scopeId,
          pageId: rawPage.pageId,
          pageSlug: rawPage.slug,
          sectionKey: section.sectionKey,
          beliefId: section.beliefId,
          contentDigest: briefSectionContentDigest(section),
          status: isSectionStale(section) ? "stale" : "fresh",
        });
        continue;
      }
      const reason = mergeStaleReason(section.staleReason, staleReason);
      const staleSinceRevision = section.staleSinceRevision ?? input.sourceRevisionDigest;
      const staleSourceIds = uniqueSorted([...(section.staleSourceIds ?? []), ...hits]);
      const marked: LivingBriefSection = {
        ...normalizeLivingSection(section),
        status: "stale",
        staleReason: reason,
        staleSinceRevision,
        staleSourceIds,
        contentDigest: briefSectionContentDigest(section),
      };
      livingSections.push(marked);
      affectedSections.push({
        scopeId: rawPage.scopeId,
        pageId: rawPage.pageId,
        pageSlug: rawPage.slug,
        sectionKey: section.sectionKey,
        targetSectionId: briefSectionTargetId(rawPage.slug, section.sectionKey),
        beliefId: section.beliefId,
        affectedIds: uniqueSorted(hits),
        staleReason: reason,
        staleSinceRevision,
      });
    }
    pages.push(
      buildLivingPage(
        normalizedPage,
        livingSections,
        normalizedPage.staleSinceRevision,
      ),
    );
  }

  for (const rawSkill of input.skills ?? []) {
    if (rawSkill.scopeId !== scopeId) continue;
    const result = planSkillInvalidation(
      rawSkill,
      scopeId,
      changedSet,
      input.changeKind,
      input.sourceRevisionDigest,
    );
    skills.push(result.living);
    if (result.invalidation) affectedSkills.push(result.invalidation);
  }

  return {
    schema: LIVING_BRIEF_SCHEMA,
    scopeId,
    changeKind: input.changeKind,
    changedIds,
    sourceRevisionDigest: input.sourceRevisionDigest,
    hasChanges: affectedSections.length > 0 || affectedSkills.length > 0,
    affectedSections,
    affectedSkills,
    preservedSections,
    pages,
    skills,
  };
}

// ---------------------------------------------------------------------------
// 2. Idempotent work-order deduplicator
// ---------------------------------------------------------------------------

export interface BriefRefreshTarget {
  scopeId?: string;
  artifactId: string;
  artifactKind: BriefArtifactKind;
  artifactSlug?: string;
  targetSectionId: string;
  staleReason: BriefWithholdReason;
  affectedIds: readonly string[];
  baseBeliefId?: string;
  baseSectionDigest?: string;
}

/** Deterministic dedup key for one refresh work order. */
export function briefRefreshOrderKey(input: {
  scopeId: string;
  artifactId: string;
  targetSectionId: string;
  sourceRevisionDigest: string;
}): string {
  return sha256Hex(
    canonicalize({
      scopeId: input.scopeId,
      artifactId: input.artifactId,
      targetSectionId: input.targetSectionId,
      sourceRevisionDigest: input.sourceRevisionDigest,
    }),
  );
}

export interface DeltaRefreshOrder {
  orderId: string;
  dedupKey: string;
  scopeId: string;
  artifactId: string;
  artifactKind: BriefArtifactKind;
  artifactSlug?: string;
  targetSectionId: string;
  sourceRevisionDigest: string;
  staleReason: BriefWithholdReason;
  affectedIds: string[];
  state: RefreshOrderState;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  completedAt?: number;
  failedAt?: number;
  cancelledAt?: number;
  failure?: string;
  cancelReason?: string;
  erasureIds?: string[];
  baseBeliefId?: string;
  baseSectionDigest?: string;
  payloadDigest: string;
}

export interface EnqueueDeltaRefreshOrdersInput {
  scopeId: string;
  sourceRevisionDigest: string;
  targets?: readonly BriefRefreshTarget[];
  /** Convenience: derive targets directly from a commit invalidation plan. */
  plan?: BriefInvalidationPlan;
  existingOrders?: readonly DeltaRefreshOrder[];
  now?: number;
  /** Re-open an existing failed order for the same dedup key (never creates a duplicate). */
  retryFailed?: boolean;
  /** Ids erased at commit; intersecting orders become `cancelled_by_erasure`. */
  erasedIds?: readonly string[];
}

export interface DeltaRefreshDeduplication {
  dedupKey: string;
  orderId: string;
  existingState: RefreshOrderState;
  reason:
    | "duplicate_pending"
    | "duplicate_in_progress"
    | "duplicate_completed"
    | "existing_failed"
    | "cancelled_by_erasure";
}

export interface EnqueueDeltaRefreshOrdersResult {
  orders: DeltaRefreshOrder[];
  enqueued: DeltaRefreshOrder[];
  requeued: DeltaRefreshOrder[];
  deduplicated: DeltaRefreshDeduplication[];
  cancelled: DeltaRefreshOrder[];
}

/** Build the refresh targets implied by an invalidation plan. */
export function briefRefreshTargetsFromPlan(plan: BriefInvalidationPlan): BriefRefreshTarget[] {
  const targets: BriefRefreshTarget[] = [];
  for (const section of plan.affectedSections) {
    targets.push({
      scopeId: section.scopeId,
      artifactId: section.pageId,
      artifactKind: "knowledge_page",
      artifactSlug: section.pageSlug,
      targetSectionId: section.targetSectionId,
      staleReason: section.staleReason,
      affectedIds: section.affectedIds,
      baseBeliefId: section.beliefId,
    });
  }
  for (const skill of plan.affectedSkills) {
    targets.push({
      scopeId: skill.scopeId,
      artifactId: skill.artifactId,
      artifactKind: "compiled_skill",
      artifactSlug: skill.skillSlug,
      targetSectionId: skill.targetSectionId,
      staleReason: skill.staleReason,
      affectedIds: skill.affectedIds,
    });
  }
  return targets;
}

function refreshPayloadDigest(input: {
  scopeId: string;
  artifactId: string;
  artifactKind: BriefArtifactKind;
  artifactSlug?: string;
  targetSectionId: string;
  sourceRevisionDigest: string;
  staleReason: BriefWithholdReason;
  affectedIds: readonly string[];
  baseBeliefId?: string;
  baseSectionDigest?: string;
}): string {
  return sha256Hex(
    canonicalize({
      scopeId: input.scopeId,
      artifactId: input.artifactId,
      artifactKind: input.artifactKind,
      artifactSlug: input.artifactSlug ?? null,
      targetSectionId: input.targetSectionId,
      sourceRevisionDigest: input.sourceRevisionDigest,
      staleReason: input.staleReason,
      affectedIds: uniqueSorted(input.affectedIds),
      baseBeliefId: input.baseBeliefId ?? null,
      baseSectionDigest: input.baseSectionDigest ?? null,
    }),
  );
}

function cloneRefreshOrder(order: DeltaRefreshOrder): DeltaRefreshOrder {
  return {
    ...order,
    affectedIds: [...order.affectedIds],
    ...(order.erasureIds !== undefined ? { erasureIds: [...order.erasureIds] } : {}),
  };
}

function cancelOrderOnErasure(
  order: DeltaRefreshOrder,
  now: number,
  erasedIds: readonly string[],
  reason: string,
): DeltaRefreshOrder {
  const mergedErasureIds = uniqueSorted([...(order.erasureIds ?? []), ...erasedIds]);
  return {
    ...cloneRefreshOrder(order),
    state: "cancelled_by_erasure",
    updatedAt: now,
    cancelledAt: order.cancelledAt ?? now,
    cancelReason: reason,
    ...(mergedErasureIds.length > 0 ? { erasureIds: mergedErasureIds } : {}),
  };
}

/**
 * Enqueue idempotent delta-refresh work orders.
 *
 * One order exists per `(scopeId, artifactId, targetSectionId,
 * sourceRevisionDigest)` tuple. Replaying the same event or retrying a
 * dispatch returns the existing order in `deduplicated` and never creates a
 * second work order or redundant model job.
 */
export function enqueueDeltaRefreshOrders(
  input: EnqueueDeltaRefreshOrdersInput,
): EnqueueDeltaRefreshOrdersResult {
  if (typeof input.sourceRevisionDigest !== "string" || input.sourceRevisionDigest.length === 0) {
    throw new CortexError("brief.revision_required", "enqueueDeltaRefreshOrders needs a sourceRevisionDigest");
  }
  const now = input.now ?? Date.now();
  const erasedIds = uniqueSorted(input.erasedIds ?? []);
  const erasedSet = new Set(erasedIds);
  const targets = input.targets ?? (input.plan ? briefRefreshTargetsFromPlan(input.plan) : []);

  const orders: DeltaRefreshOrder[] = (input.existingOrders ?? []).map(cloneRefreshOrder);
  const indexByKey = new Map<string, number>();
  orders.forEach((order, index) => indexByKey.set(order.dedupKey, index));

  const enqueued: DeltaRefreshOrder[] = [];
  const requeued: DeltaRefreshOrder[] = [];
  const deduplicated: DeltaRefreshDeduplication[] = [];
  const cancelled: DeltaRefreshOrder[] = [];
  const cancelledOrderIds = new Set<string>();

  // Cancel existing in-flight/failed orders whose sources were erased.
  if (erasedIds.length > 0) {
    for (let index = 0; index < orders.length; index += 1) {
      const order = orders[index] as DeltaRefreshOrder;
      if (order.state !== "pending" && order.state !== "in_progress" && order.state !== "failed") continue;
      if (!order.affectedIds.some((id) => erasedSet.has(id))) continue;
      const updated = cancelOrderOnErasure(order, now, erasedIds, "source_erased_at_commit");
      orders[index] = updated;
      cancelledOrderIds.add(updated.orderId);
      cancelled.push(updated);
    }
  }

  for (const target of targets) {
    const scopeId = target.scopeId ?? input.scopeId;
    const affectedIds = uniqueSorted(target.affectedIds ?? []);
    const dedupKey = briefRefreshOrderKey({
      scopeId,
      artifactId: target.artifactId,
      targetSectionId: target.targetSectionId,
      sourceRevisionDigest: input.sourceRevisionDigest,
    });
    const existingIndex = indexByKey.get(dedupKey);
    const existing = existingIndex !== undefined ? orders[existingIndex] : undefined;
    const erasureHit = affectedIds.filter((id) => erasedSet.has(id));

    if (erasureHit.length > 0) {
      if (existing) {
        if (existing.state === "pending" || existing.state === "in_progress" || existing.state === "failed") {
          const updated = cancelOrderOnErasure(existing, now, erasureHit, "source_erased_at_commit");
          orders[existingIndex as number] = updated;
          if (!cancelledOrderIds.has(updated.orderId)) {
            cancelledOrderIds.add(updated.orderId);
            cancelled.push(updated);
          }
        }
        continue;
      }
      const orderId = `ro_${sha256Hex(dedupKey).slice(0, 24)}`;
      const created: DeltaRefreshOrder = {
        orderId,
        dedupKey,
        scopeId,
        artifactId: target.artifactId,
        artifactKind: target.artifactKind,
        ...(target.artifactSlug !== undefined ? { artifactSlug: target.artifactSlug } : {}),
        targetSectionId: target.targetSectionId,
        sourceRevisionDigest: input.sourceRevisionDigest,
        staleReason: target.staleReason,
        affectedIds,
        state: "cancelled_by_erasure",
        attempts: 0,
        createdAt: now,
        updatedAt: now,
        cancelledAt: now,
        cancelReason: "source_erased_at_commit",
        erasureIds: uniqueSorted(erasureHit),
        ...(target.baseBeliefId !== undefined ? { baseBeliefId: target.baseBeliefId } : {}),
        ...(target.baseSectionDigest !== undefined ? { baseSectionDigest: target.baseSectionDigest } : {}),
        payloadDigest: refreshPayloadDigest({
          scopeId,
          artifactId: target.artifactId,
          artifactKind: target.artifactKind,
          artifactSlug: target.artifactSlug,
          targetSectionId: target.targetSectionId,
          sourceRevisionDigest: input.sourceRevisionDigest,
          staleReason: target.staleReason,
          affectedIds,
          baseBeliefId: target.baseBeliefId,
          baseSectionDigest: target.baseSectionDigest,
        }),
      };
      orders.push(created);
      indexByKey.set(dedupKey, orders.length - 1);
      cancelled.push(created);
      continue;
    }

    if (existing) {
      if (existing.state === "failed" && input.retryFailed === true) {
        const updated: DeltaRefreshOrder = {
          ...cloneRefreshOrder(existing),
          state: "pending",
          updatedAt: now,
        };
        delete updated.failure;
        delete updated.failedAt;
        orders[existingIndex as number] = updated;
        requeued.push(updated);
        continue;
      }
      const reason: DeltaRefreshDeduplication["reason"] =
        existing.state === "pending"
          ? "duplicate_pending"
          : existing.state === "in_progress"
            ? "duplicate_in_progress"
            : existing.state === "completed"
              ? "duplicate_completed"
              : existing.state === "failed"
                ? "existing_failed"
                : "cancelled_by_erasure";
      deduplicated.push({
        dedupKey,
        orderId: existing.orderId,
        existingState: existing.state,
        reason,
      });
      continue;
    }

    const orderId = `ro_${sha256Hex(dedupKey).slice(0, 24)}`;
    const created: DeltaRefreshOrder = {
      orderId,
      dedupKey,
      scopeId,
      artifactId: target.artifactId,
      artifactKind: target.artifactKind,
      ...(target.artifactSlug !== undefined ? { artifactSlug: target.artifactSlug } : {}),
      targetSectionId: target.targetSectionId,
      sourceRevisionDigest: input.sourceRevisionDigest,
      staleReason: target.staleReason,
      affectedIds,
      state: "pending",
      attempts: 0,
      createdAt: now,
      updatedAt: now,
      ...(target.baseBeliefId !== undefined ? { baseBeliefId: target.baseBeliefId } : {}),
      ...(target.baseSectionDigest !== undefined ? { baseSectionDigest: target.baseSectionDigest } : {}),
      payloadDigest: refreshPayloadDigest({
        scopeId,
        artifactId: target.artifactId,
        artifactKind: target.artifactKind,
        artifactSlug: target.artifactSlug,
        targetSectionId: target.targetSectionId,
        sourceRevisionDigest: input.sourceRevisionDigest,
        staleReason: target.staleReason,
        affectedIds,
        baseBeliefId: target.baseBeliefId,
        baseSectionDigest: target.baseSectionDigest,
      }),
    };
    orders.push(created);
    indexByKey.set(dedupKey, orders.length - 1);
    enqueued.push(created);
  }

  return {
    orders,
    enqueued,
    requeued,
    deduplicated,
    cancelled,
  };
}

export interface UpdateDeltaRefreshOrderOptions {
  now?: number;
  failure?: string;
  cancelReason?: string;
  erasureIds?: readonly string[];
}

/**
 * Immutably transition one refresh order. Transitioning into `in_progress`
 * increments `attempts` (one dispatch attempt); retrying a failed order through
 * `enqueueDeltaRefreshOrders({ retryFailed: true })` keeps the same order id.
 */
export function updateDeltaRefreshOrderState(
  orders: readonly DeltaRefreshOrder[],
  orderId: string,
  state: RefreshOrderState,
  options: UpdateDeltaRefreshOrderOptions = {},
): DeltaRefreshOrder[] {
  let found = false;
  const now = options.now ?? Date.now();
  const next = orders.map((order) => {
    if (order.orderId !== orderId) return order;
    found = true;
    const base = cloneRefreshOrder(order);
    const updated: DeltaRefreshOrder = {
      ...base,
      state,
      updatedAt: now,
    };
    if (state === "in_progress") {
      updated.attempts = order.state === "in_progress" ? order.attempts : order.attempts + 1;
      updated.startedAt = order.startedAt ?? now;
    } else if (state === "completed") {
      updated.completedAt = now;
      delete updated.failure;
      delete updated.failedAt;
    } else if (state === "failed") {
      updated.failedAt = now;
      updated.failure = options.failure ?? order.failure ?? "refresh_failed";
    } else if (state === "cancelled_by_erasure") {
      updated.cancelledAt = now;
      updated.cancelReason = options.cancelReason ?? "source_erased";
      const ids = uniqueSorted([...(order.erasureIds ?? []), ...(options.erasureIds ?? [])]);
      if (ids.length > 0) updated.erasureIds = ids;
    }
    return updated;
  });
  if (!found) {
    throw new CortexError(
      "brief.refresh_order_not_found",
      `no refresh order ${orderId}`,
      { orderId },
    );
  }
  return next;
}

function orderMatchesPage(order: DeltaRefreshOrder, page: KnowledgePage): boolean {
  if (order.scopeId !== page.scopeId) return false;
  return (
    order.artifactId === page.pageId ||
    order.artifactId === page.slug ||
    order.artifactSlug === page.slug
  );
}

function orderMatchesSkill(order: DeltaRefreshOrder, skill: { slug: string; scopeId: string }): boolean {
  if (order.scopeId !== skill.scopeId) return false;
  return (
    order.artifactId === skill.slug ||
    order.artifactSlug === skill.slug ||
    order.targetSectionId === briefSkillTargetId(skill.slug)
  );
}

function newestFirst(orders: readonly DeltaRefreshOrder[]): DeltaRefreshOrder[] {
  return [...orders].sort(
    (a, b) =>
      b.updatedAt - a.updatedAt ||
      b.createdAt - a.createdAt ||
      a.orderId.localeCompare(b.orderId),
  );
}

function isWithholdingOrderState(state: RefreshOrderState): boolean {
  return (
    state === "pending" ||
    state === "in_progress" ||
    state === "failed" ||
    state === "cancelled_by_erasure"
  );
}

/** The latest matching order withholds only if it is itself still active. */
function latestWithholdingOrder(
  matchingOrders: readonly DeltaRefreshOrder[],
): DeltaRefreshOrder | undefined {
  const latest = matchingOrders[0];
  if (!latest) return undefined;
  return isWithholdingOrderState(latest.state) ? latest : undefined;
}

// ---------------------------------------------------------------------------
// 3. Zero-LLM read and paused-worker projection
// ---------------------------------------------------------------------------

export interface ReadLivingBriefSafeInput {
  scopeId?: string;
  pages: readonly (KnowledgePage | LivingBriefPage)[];
  skills?: readonly (CompiledSkillArtifact | LivingCompiledSkill)[];
  orders?: readonly DeltaRefreshOrder[];
  repairPaused?: boolean;
  /** Source ids erased/retracted since the page was produced (fail-closed). */
  erasedIds?: readonly string[];
  /** Alias for `erasedIds` when the caller has a retraction list. */
  retractedIds?: readonly string[];
  /** Zero-LLM path: accepted for clarity and never consulted/required. */
  modelConfigured?: boolean;
  workerAvailable?: boolean;
}

export interface WithheldBriefSection {
  scopeId: string;
  pageId: string;
  pageSlug: string;
  sectionKey: string;
  targetSectionId: string;
  beliefId: string;
  reason: BriefWithholdReason;
  affectedIds: string[];
  staleSinceRevision?: string;
  orderId?: string;
  orderState?: RefreshOrderState;
}

export interface WithheldBriefSkillRule {
  scopeId: string;
  skillSlug: string;
  beliefId: string;
  claimKey: string;
  reason: BriefWithholdReason;
  affectedIds: string[];
  orderId?: string;
  orderState?: RefreshOrderState;
}

export interface SafeBriefPage extends Omit<KnowledgePage, "sections"> {
  sections: KnowledgePageSection[];
  withheldSectionKeys: string[];
  /** `partial` means some independent sections remain visible. */
  status: "fresh" | "partial" | "stale";
}

export interface SafeBriefSkill extends Omit<CompiledSkillArtifact, "markdown" | "rules"> {
  /** Only untouched fresh skills carry the byte-identical compiled markdown. */
  markdown: string | null;
  rules: CompiledSkillRule[];
  freshness: "fresh" | "partial" | "stale";
  withheldRuleBeliefIds: string[];
}

export interface PendingRepairEntry {
  orderId: string;
  artifactKind: BriefArtifactKind;
  artifactId: string;
  targetSectionId: string;
  state: RefreshOrderState;
  failure?: string;
}

export interface FailedRefreshEntry {
  orderId: string;
  artifactKind: BriefArtifactKind;
  artifactId: string;
  targetSectionId: string;
  failure: string;
}

export interface LivingBriefReadResult {
  schema: typeof LIVING_BRIEF_SCHEMA;
  scopeId?: string;
  pages: SafeBriefPage[];
  skills: SafeBriefSkill[];
  withheldSections: WithheldBriefSection[];
  withheldSkillRules: WithheldBriefSkillRule[];
  preservedIndependentSectionIds: string[];
  pendingRepair: PendingRepairEntry[];
  failedRefreshes: FailedRefreshEntry[];
  repairPaused: boolean;
  modelCalls: 0;
  workerCalls: 0;
  readPath: "zero_llm";
  wrote: false;
}

function plainSection(section: KnowledgePageSection | LivingBriefSection): KnowledgePageSection {
  return {
    sectionKey: section.sectionKey,
    heading: section.heading,
    body: section.body,
    derivedFromIds: [...section.derivedFromIds],
    quotes: cloneQuotes(section.quotes),
    beliefId: section.beliefId,
    order: section.order,
    proofCount: cloneProofCount(section.proofCount),
  };
}

function pageSectionOrders(
  orders: readonly DeltaRefreshOrder[],
  page: KnowledgePage,
  sectionKey: string,
): DeltaRefreshOrder[] {
  const targetId = briefSectionTargetId(page.slug, sectionKey);
  return newestFirst(
    orders.filter(
      (order) =>
        orderMatchesPage(order, page) &&
        (order.targetSectionId === targetId || order.targetSectionId === sectionKey),
    ),
  );
}

function skillOrders(
  orders: readonly DeltaRefreshOrder[],
  skill: Pick<KnowledgePage, "slug" | "scopeId"> | { slug: string; scopeId: string },
): DeltaRefreshOrder[] {
  return newestFirst(
    orders.filter(
      (order) =>
        orderMatchesSkill(order, skill) &&
        (order.targetSectionId === briefSkillTargetId(skill.slug) ||
          order.targetSectionId === skill.slug),
    ),
  );
}

function readSkillSafe(
  skill: CompiledSkillArtifact | LivingCompiledSkill,
  matchingOrders: readonly DeltaRefreshOrder[],
  erasedSet: ReadonlySet<string>,
  scopeId: string,
  withheldSkillRules: WithheldBriefSkillRule[],
): SafeBriefSkill {
  const living = skill as LivingCompiledSkill;
  const skillFreshness = living.freshness ?? "fresh";
  const skillStaleRuleIds = new Set(uniqueSorted(living.staleRuleBeliefIds ?? []));
  const activeOrder = latestWithholdingOrder(matchingOrders);
  const orderCancelled = activeOrder?.state === "cancelled_by_erasure";

  const freshRules: CompiledSkillRule[] = [];
  const withheldRuleBeliefIds: string[] = [];

  for (const rawRule of skill.rules) {
    const rule = rawRule as LivingCompiledSkillRule;
    const support = skillRuleSupport(rule);
    const erasureHit = support.filter((id) => erasedSet.has(id));
    const orderHit = activeOrder
      ? support.filter((id) => activeOrder.affectedIds.includes(id))
      : [];
    const orderTouchesRule =
      activeOrder !== undefined &&
      (orderHit.length > 0 || activeOrder.affectedIds.length === 0);
    const staleByArtifactFlag =
      rule.status === "stale" ||
      (skillStaleRuleIds.size > 0
        ? skillStaleRuleIds.has(rule.beliefId)
        : skillFreshness === "stale");

    const isStale = staleByArtifactFlag || orderTouchesRule || erasureHit.length > 0;
    if (!isStale) {
      freshRules.push(plainSkillRule(rule));
      continue;
    }

    const forcedErasure =
      erasureHit.length > 0 ||
      (orderCancelled && orderTouchesRule) ||
      (staleByArtifactFlag &&
        (rule.staleReason === "retracted_source" ||
          living.staleReason === "retracted_source" ||
          orderCancelled));
    const reason: BriefWithholdReason = forcedErasure
      ? "retracted_source"
      : (rule.staleReason ?? living.staleReason ?? "stale_pending_refresh");
    const affectedIds = uniqueSorted([
      ...erasureHit,
      ...orderHit,
      ...(rule.staleSourceIds ?? []),
    ]);
    withheldRuleBeliefIds.push(rule.beliefId);
    withheldSkillRules.push({
      scopeId,
      skillSlug: skill.slug,
      beliefId: rule.beliefId,
      claimKey: rule.claimKey,
      reason,
      affectedIds,
      ...(activeOrder ? { orderId: activeOrder.orderId, orderState: activeOrder.state } : {}),
    });
  }

  const deadBeliefIds = new Set(uniqueSorted(withheldRuleBeliefIds));
  const freshRuleBeliefIds = new Set<string>();
  const freshEvidenceIds = new Set<string>();
  for (const rule of freshRules) {
    freshRuleBeliefIds.add(rule.beliefId);
    for (const parentId of rule.beliefParents) freshRuleBeliefIds.add(parentId);
    for (const evidence of rule.evidence) freshEvidenceIds.add(evidence.evidenceId);
  }

  const freshOpenContested = skill.openContested.filter(
    (entry) => !deadBeliefIds.has(entry.beliefId),
  );
  const freshProvenance: CompiledSkillProvenance = {
    scopeId: skill.provenance.scopeId,
    compiledAt: skill.provenance.compiledAt,
    beliefIds: [...freshRuleBeliefIds].sort(),
    evidenceIds: [...freshEvidenceIds].sort(),
    beliefs: skill.provenance.beliefs
      .filter((entry) => freshRuleBeliefIds.has(entry.beliefId))
      .map(cloneProvenanceBelief),
    evidence: skill.provenance.evidence
      .filter((entry) => freshEvidenceIds.has(entry.evidenceId))
      .map(cloneProvenanceEvidence),
    contestedBeliefIds: skill.provenance.contestedBeliefIds.filter(
      (id) => !deadBeliefIds.has(id) && freshOpenContested.some((entry) => entry.beliefId === id),
    ),
  };

  const freshness: SafeBriefSkill["freshness"] =
    withheldRuleBeliefIds.length === 0
      ? skillFreshness === "stale"
        ? "stale"
        : "fresh"
      : freshRules.length > 0
        ? "partial"
        : "stale";
  const {
    markdown: originalMarkdown,
    rules: _rules,
    freshness: _freshness,
    staleReason: _staleReason,
    staleSinceRevision: _staleSinceRevision,
    staleSourceIds: _staleSourceIds,
    staleRuleBeliefIds: _staleRuleBeliefIds,
    ...skillBase
  } = living;

  if (freshness === "fresh") {
    return {
      ...skillBase,
      provenance: cloneProvenance(skill.provenance),
      markdown: originalMarkdown,
      rules: freshRules,
      openContested: skill.openContested.map((entry) => ({ ...entry })),
      counts: { ...skill.counts },
      warnings: [...skill.warnings],
      freshness: "fresh",
      withheldRuleBeliefIds: [],
    };
  }

  return {
    ...skillBase,
    provenance: freshProvenance,
    markdown: null,
    rules: freshRules,
    openContested: freshOpenContested.map((entry) => ({ ...entry })),
    counts: {
      rules: freshRules.length,
      evidence: freshProvenance.evidenceIds.length,
      contested: freshOpenContested.length,
    },
    warnings: [...skill.warnings],
    freshness,
    withheldRuleBeliefIds: uniqueSorted(withheldRuleBeliefIds),
  };
}

function readPageSafe(
  rawPage: KnowledgePage | LivingBriefPage,
  orders: readonly DeltaRefreshOrder[],
  erasedSet: ReadonlySet<string>,
  withheldSections: WithheldBriefSection[],
  preservedIndependentSectionIds: string[],
  pendingRepair: PendingRepairEntry[],
): SafeBriefPage {
  const livingPage = normalizeLivingPage(rawPage);
  const visibleSections: KnowledgePageSection[] = [];
  const withheldSectionKeys: string[] = [];

  for (const section of livingPage.sections) {
    const support = pageSectionSupport(section);
    const erasureHit = support.filter((id) => erasedSet.has(id));
    const matchingOrders = pageSectionOrders(orders, livingPage, section.sectionKey);
    const activeOrder = latestWithholdingOrder(matchingOrders);
    const orderCancelled = activeOrder?.state === "cancelled_by_erasure" || (activeOrder?.erasureIds ?? []).some((id) => erasedSet.has(id));
    const orderErasureHit = (activeOrder?.affectedIds ?? []).filter((id) => erasedSet.has(id));
    const orderActive =
      activeOrder !== undefined &&
      (activeOrder.state === "pending" ||
        activeOrder.state === "in_progress" ||
        activeOrder.state === "failed" ||
        activeOrder.state === "cancelled_by_erasure");

    const staleByFlag = isSectionStale(section);
    const staleByOrder = orderActive;
    const staleByErasure =
      erasureHit.length > 0 || orderCancelled || orderErasureHit.length > 0;
    const isStale = staleByFlag || staleByOrder || staleByErasure;

    if (activeOrder) {
      pendingRepair.push({
        orderId: activeOrder.orderId,
        artifactKind: activeOrder.artifactKind,
        artifactId: activeOrder.artifactId,
        targetSectionId: activeOrder.targetSectionId,
        state: activeOrder.state,
        ...(activeOrder.failure !== undefined ? { failure: activeOrder.failure } : {}),
      });
    }

    if (!isStale) {
      visibleSections.push(plainSection(section));
      preservedIndependentSectionIds.push(briefSectionTargetId(livingPage.slug, section.sectionKey));
      continue;
    }

    withheldSectionKeys.push(section.sectionKey);
    const reason: BriefWithholdReason = staleByErasure
      ? "retracted_source"
      : (section.staleReason ?? "stale_pending_refresh");
    const affectedIds = uniqueSorted([
      ...erasureHit,
      ...(section.staleSourceIds ?? []),
      ...(activeOrder ? activeOrder.affectedIds.filter((id) => support.includes(id) || erasedSet.has(id)) : []),
    ]);
    withheldSections.push({
      scopeId: livingPage.scopeId,
      pageId: livingPage.pageId,
      pageSlug: livingPage.slug,
      sectionKey: section.sectionKey,
      targetSectionId: briefSectionTargetId(livingPage.slug, section.sectionKey),
      beliefId: section.beliefId,
      reason,
      affectedIds,
      ...(section.staleSinceRevision !== undefined
        ? { staleSinceRevision: section.staleSinceRevision }
        : {}),
      ...(activeOrder ? { orderId: activeOrder.orderId, orderState: activeOrder.state } : {}),
    });
  }

  const status: SafeBriefPage["status"] =
    withheldSectionKeys.length === 0
      ? "fresh"
      : visibleSections.length > 0
        ? "partial"
        : "stale";

  return {
    pageId: livingPage.pageId,
    scopeId: livingPage.scopeId,
    slug: livingPage.slug,
    title: livingPage.title,
    version: livingPage.version,
    updatedAt: livingPage.updatedAt,
    sections: visibleSections,
    withheldSectionKeys,
    status,
  };
}

/**
 * Zero-LLM, zero-worker read projection.
 *
 * Every stale section/rule is withheld with a typed reason; untouched
 * independently supported sections remain visible with byte-identical bodies,
 * headings, quotes and belief ids. Pausing repair never hides a fresh
 * independent section, and a failed/pending order never serves stale text.
 */
export function readLivingBriefSafe(input: ReadLivingBriefSafeInput): LivingBriefReadResult {
  const scopeFilter = input.scopeId;
  const orders = [...(input.orders ?? [])].map(cloneRefreshOrder);
  const erasedSet = new Set(
    uniqueSorted([...(input.erasedIds ?? []), ...(input.retractedIds ?? [])]),
  );
  const withheldSections: WithheldBriefSection[] = [];
  const withheldSkillRules: WithheldBriefSkillRule[] = [];
  const preservedIndependentSectionIds: string[] = [];
  const pendingRepair: PendingRepairEntry[] = [];
  const failedRefreshes: FailedRefreshEntry[] = [];
  const pages: SafeBriefPage[] = [];
  const skills: SafeBriefSkill[] = [];

  for (const order of orders) {
    if (scopeFilter !== undefined && order.scopeId !== scopeFilter) continue;
    if (order.state === "failed") {
      failedRefreshes.push({
        orderId: order.orderId,
        artifactKind: order.artifactKind,
        artifactId: order.artifactId,
        targetSectionId: order.targetSectionId,
        failure: order.failure ?? "refresh_failed",
      });
    }
  }

  for (const rawPage of input.pages) {
    if (scopeFilter !== undefined && rawPage.scopeId !== scopeFilter) continue;
    pages.push(
      readPageSafe(
        rawPage,
        orders,
        erasedSet,
        withheldSections,
        preservedIndependentSectionIds,
        pendingRepair,
      ),
    );
  }

  for (const rawSkill of input.skills ?? []) {
    if (scopeFilter !== undefined && rawSkill.scopeId !== scopeFilter) continue;
    const matchingOrders = skillOrders(orders, {
      slug: rawSkill.slug,
      scopeId: rawSkill.scopeId,
    });
    const activeOrder = latestWithholdingOrder(matchingOrders);
    if (activeOrder) {
      pendingRepair.push({
        orderId: activeOrder.orderId,
        artifactKind: activeOrder.artifactKind,
        artifactId: activeOrder.artifactId,
        targetSectionId: activeOrder.targetSectionId,
        state: activeOrder.state,
        ...(activeOrder.failure !== undefined ? { failure: activeOrder.failure } : {}),
      });
    }
    skills.push(
      readSkillSafe(
        rawSkill,
        matchingOrders,
        erasedSet,
        rawSkill.scopeId,
        withheldSkillRules,
      ),
    );
  }

  return {
    schema: LIVING_BRIEF_SCHEMA,
    ...(scopeFilter !== undefined ? { scopeId: scopeFilter } : {}),
    pages,
    skills,
    withheldSections,
    withheldSkillRules,
    preservedIndependentSectionIds: uniqueSorted(preservedIndependentSectionIds),
    pendingRepair,
    failedRefreshes,
    repairPaused: input.repairPaused === true,
    modelCalls: 0,
    workerCalls: 0,
    readPath: "zero_llm",
    wrote: false,
  };
}

// ---------------------------------------------------------------------------
// 4. Delta section merger
// ---------------------------------------------------------------------------

export interface RefreshedSectionDelta {
  scopeId?: string;
  pageId?: string;
  pageSlug: string;
  sectionKey: string;
  heading: string;
  body: string;
  derivedFromIds: readonly string[];
  quotes?: readonly KnowledgePageQuote[];
  order?: number;
  proofCount?: KnowledgePageProofCount;
  /** Optional new belief id minted by the refresh worker. */
  newBeliefId?: string;
  /** Base section belief id the refresh started from (CAS guard). */
  baseBeliefId?: string;
  /** Base section content digest the refresh started from (CAS guard). */
  baseSectionDigest?: string;
  /** Revision digest when the refresh was dispatched (CAS guard). */
  baseSourceRevisionDigest?: string;
  /** All source ids the rebuild consulted (defaults to derived/quoted/base ids). */
  consultedIds?: readonly string[];
  refreshOrderId?: string;
  refreshOrderKey?: string;
}

export interface ApplyRefreshedSectionDeltaInput {
  page: KnowledgePage | LivingBriefPage;
  delta?: RefreshedSectionDelta;
  deltas?: readonly RefreshedSectionDelta[];
  sourceRevisionDigest: string;
  /** Source ids erased during the rebuild (mid-refresh erasure). */
  erasedIds?: readonly string[];
  erasureRevisionDigest?: string;
  orders?: readonly DeltaRefreshOrder[];
  now?: number;
}

export type BriefDeltaDiscardReason =
  | "cancelled_by_erasure"
  | "stale_base_revision"
  | "base_section_changed";

export interface AppliedSectionSummary {
  pageSlug: string;
  sectionKey: string;
  beliefId: string;
  contentDigest: string;
  orderId?: string;
}

export interface DiscardedRefreshDelta {
  pageSlug: string;
  sectionKey: string;
  reason: BriefDeltaDiscardReason;
  erasedIds: string[];
  orderId?: string;
}

export interface UntouchedSectionSummary {
  pageSlug: string;
  sectionKey: string;
  beliefId: string;
  contentDigest: string;
}

export interface ApplyRefreshedSectionDeltaResult {
  schema: typeof LIVING_BRIEF_SCHEMA;
  applied: boolean;
  page: LivingBriefPage;
  writtenSections: AppliedSectionSummary[];
  untouchedSections: UntouchedSectionSummary[];
  discarded: DiscardedRefreshDelta[];
  discardedReason?: BriefDeltaDiscardReason;
  orders: DeltaRefreshOrder[];
  cancelledOrderIds: string[];
  completedOrderIds: string[];
  untouchedByteIdentical: boolean;
}

function matchingDeltaOrders(
  orders: readonly DeltaRefreshOrder[],
  page: KnowledgePage,
  delta: RefreshedSectionDelta,
): DeltaRefreshOrder[] {
  const targetId = briefSectionTargetId(page.slug, delta.sectionKey);
  return orders.filter(
    (order) =>
      (delta.refreshOrderId !== undefined && order.orderId === delta.refreshOrderId) ||
      (delta.refreshOrderKey !== undefined && order.dedupKey === delta.refreshOrderKey) ||
      (orderMatchesPage(order, page) &&
        (order.targetSectionId === targetId || order.targetSectionId === delta.sectionKey)),
  );
}

/**
 * Apply refreshed section delta(s) to a page.
 *
 * Only named target sections are replaced. Every untouched section is asserted
 * byte-identical (same section key, heading, body, parents, quotes, belief id,
 * order and proof count) before the result is returned. If any source was
 * erased during the rebuild, the in-flight delta is discarded, the page target
 * section is marked stale as `retracted_source`, and matching refresh orders
 * become `cancelled_by_erasure`.
 */
export function applyRefreshedSectionDelta(
  input: ApplyRefreshedSectionDeltaInput,
): ApplyRefreshedSectionDeltaResult {
  if (typeof input.sourceRevisionDigest !== "string" || input.sourceRevisionDigest.length === 0) {
    throw new CortexError("brief.revision_required", "applyRefreshedSectionDelta needs a sourceRevisionDigest");
  }
  const deltas = input.deltas !== undefined ? [...input.deltas] : input.delta ? [input.delta] : [];
  if (deltas.length === 0) {
    throw new CortexError("brief.no_delta", "applyRefreshedSectionDelta needs at least one delta");
  }
  const now = input.now ?? Date.now();
  const erasedIds = uniqueSorted(input.erasedIds ?? []);
  const erasedSet = new Set(erasedIds);
  const pageNorm = normalizeLivingPage(input.page);
  let orders = (input.orders ?? []).map(cloneRefreshOrder);
  const sectionsByKey = new Map<string, LivingBriefSection>();
  for (const section of pageNorm.sections) sectionsByKey.set(section.sectionKey, section);

  const targetKeys = new Set<string>();
  for (const delta of deltas) {
    if (delta.scopeId !== undefined && delta.scopeId !== pageNorm.scopeId) {
      throw new CortexError(
        "brief.delta_scope_mismatch",
        `delta scope ${delta.scopeId} does not match page scope ${pageNorm.scopeId}`,
        { scopeId: delta.scopeId, pageScopeId: pageNorm.scopeId },
      );
    }
    if (delta.pageSlug !== pageNorm.slug) {
      throw new CortexError(
        "brief.delta_page_mismatch",
        `delta page '${delta.pageSlug}' does not match page '${pageNorm.slug}'`,
        { pageSlug: delta.pageSlug, expectedSlug: pageNorm.slug },
      );
    }
    if (delta.pageId !== undefined && delta.pageId !== pageNorm.pageId) {
      throw new CortexError(
        "brief.delta_page_mismatch",
        `delta pageId '${delta.pageId}' does not match page '${pageNorm.pageId}'`,
        { pageId: delta.pageId, expectedPageId: pageNorm.pageId },
      );
    }
    if (delta.sectionKey.trim().length === 0) {
      throw new CortexError("brief.invalid_section", "delta sectionKey is required");
    }
    if (targetKeys.has(delta.sectionKey)) {
      throw new CortexError(
        "brief.duplicate_section_delta",
        `delta names section '${delta.sectionKey}' twice`,
        { sectionKey: delta.sectionKey },
      );
    }
    if (!sectionsByKey.has(delta.sectionKey)) {
      throw new CortexError(
        "brief.section_not_found",
        `page '${pageNorm.slug}' has no section '${delta.sectionKey}'`,
        { pageSlug: pageNorm.slug, sectionKey: delta.sectionKey },
      );
    }
    targetKeys.add(delta.sectionKey);
  }

  const beforeUntouched = new Map<string, { signature: string; digest: string }>();
  for (const section of pageNorm.sections) {
    if (targetKeys.has(section.sectionKey)) continue;
    beforeUntouched.set(section.sectionKey, {
      signature: sectionCoreSignature(section),
      digest: briefSectionContentDigest(section),
    });
  }

  const writtenSections: AppliedSectionSummary[] = [];
  const discarded: DiscardedRefreshDelta[] = [];
  const cancelledOrderIds = new Set<string>();
  const completedOrderIds = new Set<string>();

  const updateOrderById = (
    orderId: string,
    state: RefreshOrderState,
    patch: { cancelReason?: string; erasedIds?: readonly string[]; failure?: string },
  ): DeltaRefreshOrder | undefined => {
    let updatedOrder: DeltaRefreshOrder | undefined;
    orders = orders.map((order) => {
      if (order.orderId !== orderId) return order;
      const updated: DeltaRefreshOrder = { ...cloneRefreshOrder(order), state, updatedAt: now };
      if (state === "completed") {
        updated.completedAt = now;
        delete updated.failure;
        delete updated.failedAt;
      } else if (state === "cancelled_by_erasure") {
        updated.cancelledAt = order.cancelledAt ?? now;
        updated.cancelReason = patch.cancelReason ?? "source_erased_during_rebuild";
        const merged = uniqueSorted([...(order.erasureIds ?? []), ...(patch.erasedIds ?? [])]);
        if (merged.length > 0) updated.erasureIds = merged;
      } else if (state === "failed") {
        updated.failedAt = now;
        updated.failure = patch.failure ?? order.failure ?? "refresh_failed";
      }
      updatedOrder = updated;
      return updated;
    });
    return updatedOrder;
  };

  for (const delta of deltas) {
    const existing = sectionsByKey.get(delta.sectionKey) as LivingBriefSection;
    const deltaOrders = matchingDeltaOrders(orders, pageNorm, delta);
    const consultedIds = uniqueSorted([
      ...(delta.consultedIds ?? []),
      ...delta.derivedFromIds,
      ...(delta.quotes ?? []).map((quote) => quote.evidenceId),
      ...existing.derivedFromIds,
      ...existing.quotes.map((quote) => quote.evidenceId),
      ...deltaOrders.flatMap((order) => order.affectedIds),
    ]);
    const erasedHit = consultedIds.filter((id) => erasedSet.has(id));
    const revisionMismatch =
      delta.baseSourceRevisionDigest !== undefined &&
      delta.baseSourceRevisionDigest !== input.sourceRevisionDigest;
    const baseBeliefMismatch =
      delta.baseBeliefId !== undefined && delta.baseBeliefId !== existing.beliefId;
    const baseDigestMismatch =
      delta.baseSectionDigest !== undefined &&
      delta.baseSectionDigest !== briefSectionContentDigest(existing);

    let discardReason: BriefDeltaDiscardReason | undefined;
    if (erasedHit.length > 0) {
      discardReason = "cancelled_by_erasure";
    } else if (revisionMismatch) {
      discardReason = "stale_base_revision";
    } else if (baseBeliefMismatch || baseDigestMismatch) {
      discardReason = "base_section_changed";
    }

    if (discardReason !== undefined) {
      const matchedOrderIds = uniqueSorted(deltaOrders.map((order) => order.orderId));
      discarded.push({
        pageSlug: pageNorm.slug,
        sectionKey: delta.sectionKey,
        reason: discardReason,
        erasedIds: erasedHit,
        ...(matchedOrderIds.length > 0 ? { orderId: matchedOrderIds[0] } : {}),
      });
      if (discardReason === "cancelled_by_erasure") {
        const toCancel = new Set<string>(matchedOrderIds);
        for (const order of orders) {
          if (
            (order.state === "pending" || order.state === "in_progress" || order.state === "failed") &&
            orderMatchesPage(order, pageNorm) &&
            order.affectedIds.some((id) => erasedSet.has(id))
          ) {
            toCancel.add(order.orderId);
          }
        }
        for (const orderId of [...toCancel].sort()) {
          const order = orders.find((entry) => entry.orderId === orderId);
          if (!order) continue;
          if (order.state === "pending" || order.state === "in_progress" || order.state === "failed") {
            updateOrderById(orderId, "cancelled_by_erasure", {
              cancelReason: "source_erased_during_rebuild",
              erasedIds: erasedHit.length > 0 ? erasedHit : erasedIds,
            });
            cancelledOrderIds.add(orderId);
          }
        }
        sectionsByKey.set(delta.sectionKey, {
          ...normalizeLivingSection(existing),
          status: "stale",
          staleReason: mergeStaleReason(existing.staleReason, "retracted_source"),
          staleSinceRevision: existing.staleSinceRevision ?? input.sourceRevisionDigest,
          staleSourceIds: uniqueSorted([...(existing.staleSourceIds ?? []), ...erasedHit]),
          contentDigest: briefSectionContentDigest(existing),
        });
      } else {
        sectionsByKey.set(delta.sectionKey, {
          ...normalizeLivingSection(existing),
          status: "stale",
          staleReason: mergeStaleReason(existing.staleReason, "stale_pending_refresh"),
          staleSinceRevision: existing.staleSinceRevision ?? input.sourceRevisionDigest,
          contentDigest: briefSectionContentDigest(existing),
        });
      }
      continue;
    }

    const appliedBase: LivingBriefSection = {
      sectionKey: existing.sectionKey,
      heading: delta.heading,
      body: delta.body,
      derivedFromIds: uniquePreserveOrder(delta.derivedFromIds),
      quotes:
        delta.quotes !== undefined ? cloneQuotes(delta.quotes) : cloneQuotes(existing.quotes),
      beliefId: delta.newBeliefId ?? existing.beliefId,
      order: delta.order ?? existing.order,
      proofCount:
        delta.proofCount !== undefined
          ? cloneProofCount(delta.proofCount)
          : cloneProofCount(existing.proofCount),
      status: "fresh",
    };
    const applied: LivingBriefSection = {
      ...appliedBase,
      contentDigest: briefSectionContentDigest(appliedBase),
    };
    sectionsByKey.set(delta.sectionKey, applied);

    const matchedOrderIds = uniqueSorted(deltaOrders.map((order) => order.orderId));
    for (const orderId of matchedOrderIds) {
      const order = orders.find((entry) => entry.orderId === orderId);
      if (!order) continue;
      if (
        order.state === "pending" ||
        order.state === "in_progress" ||
        order.state === "failed" ||
        order.state === "completed"
      ) {
        updateOrderById(orderId, "completed", {});
        completedOrderIds.add(orderId);
      }
    }
    writtenSections.push({
      pageSlug: pageNorm.slug,
      sectionKey: delta.sectionKey,
      beliefId: applied.beliefId,
      contentDigest: applied.contentDigest as string,
      ...(matchedOrderIds.length > 0 ? { orderId: matchedOrderIds[0] } : {}),
    });
  }

  const orderedSections = pageNorm.sections.map(
    (section) => sectionsByKey.get(section.sectionKey) as LivingBriefSection,
  );

  const untouchedSections: UntouchedSectionSummary[] = [];
  for (const [sectionKey, before] of beforeUntouched) {
    const after = sectionsByKey.get(sectionKey);
    if (!after) {
      throw new CortexError(
        "brief.untouched_section_mutated",
        `untouched section '${sectionKey}' disappeared during delta merge`,
        { pageSlug: pageNorm.slug, sectionKey },
      );
    }
    const afterSignature = sectionCoreSignature(after);
    const afterDigest = briefSectionContentDigest(after);
    if (afterSignature !== before.signature || afterDigest !== before.digest) {
      throw new CortexError(
        "brief.untouched_section_mutated",
        `untouched section '${sectionKey}' changed bytes during delta merge`,
        {
          pageSlug: pageNorm.slug,
          sectionKey,
          beforeDigest: before.digest,
          afterDigest,
        },
      );
    }
    untouchedSections.push({
      pageSlug: pageNorm.slug,
      sectionKey,
      beliefId: after.beliefId,
      contentDigest: afterDigest,
    });
  }

  const page = buildLivingPage(
    pageNorm,
    orderedSections,
    pageNorm.staleSinceRevision,
  );

  return {
    schema: LIVING_BRIEF_SCHEMA,
    applied: writtenSections.length > 0,
    page,
    writtenSections,
    untouchedSections,
    discarded,
    ...(discarded.length > 0 && discarded[0] ? { discardedReason: discarded[0].reason } : {}),
    orders,
    cancelledOrderIds: [...cancelledOrderIds].sort(),
    completedOrderIds: [...completedOrderIds].sort(),
    untouchedByteIdentical: true,
  };
}
