/**
 * Cortex v2 core domain contracts.
 *
 * Every type in this file is part of the public `@mocaos/cortex-core` surface.
 * The engine implements all mutations through a single internal WriteGateway so
 * no adapter can bypass signing, tombstone checks or the audit hash chain.
 */

import type { ScopeOntology } from "./ontology.ts";
import type { EvidenceLocator } from "./evidence-locator.ts";
import type {
  AbstentionGateEligibilityDiagnostic,
  GateRuleDiagnostic,
} from "./abstention-gate.ts";
import type { PackedSufficiencyDiagnostic } from "./sufficiency.ts";
import type { LearningProfile } from "./learning-profile.ts";
import {
  isEvidenceStatusAlive as visibilityStatusAlive,
  isEvidenceStatusVisible as visibilityStatusVisible,
} from "./internal/visibility-seam.ts";

/**
 * Honest runtime state on the pluggable `Reranker` contract.
 *
 * Additive optional fields: a reranker may degrade at runtime (e.g.
 * `OnnxLocalReranker` falling back to `CpuCrossFeatureReranker`) and advertise
 * the effective mode so the engine never treats degraded CPU heuristic scores
 * as neural-calibrated.
 */
declare module "./reranker.ts" {
  interface Reranker {
    /** Effective execution mode after runtime degradation, when it differs from `mode`. */
    readonly effectiveMode?: "cpu" | "http" | "onnx";
    /** True once the reranker has fallen back to a degraded path. */
    readonly degraded?: boolean;
    /** Concise, sanitized reason for the degraded state. */
    readonly degradedReason?: string;
  }
}

export type ScopeKind = "private" | "team" | "org";

export interface ScopePolicy {
  id: string;
  name: string;
  kind: ScopeKind;
  minDistinctPrincipals: number;
  minDistinctEvidenceRoots: number;
  requireHumanApproval: boolean;
  allowedModels?: string[];
  allowedEndpoints?: string[];
  /**
   * Optional declarative per-scope entity/edge schema (Wave 30
   * `ScopeOntology`). Persisted inside `scopes.policy_json`, so a scope without
   * one keeps the built-in Cortex vocabulary and a byte-identical policy row.
   */
  ontology?: ScopeOntology;
  /**
   * Wave 52 additive local resolution policy registry. Persisted inside the
   * same `policy_json` row (no schema migration); ordinary recall ignores it.
   */
  resolutionPolicies?: import("./resolution-contract.ts").ResolutionAuthorityPolicy[];
  /**
   * Wave 52 additive register / signed-snapshot coverage configuration for
   * this scope. Persisted inside `policy_json`; ordinary recall ignores it.
   */
  resolutionRegisters?: ResolutionRegisterConfig[];
  /** Spec 27 §91 scope learning profile: operator ceiling, never consent. */
  learningProfile?: LearningProfile;
}

export interface ScopeRecord extends ScopePolicy {
  createdAt: number;
  createdBy: string;
}

export interface ScopeStatsRecord extends ScopeRecord {
  counts: {
    evidence: number;
    beliefs: number;
    contested: number;
    retractedEvidence: number;
    /** Evidence rows parked by `archiveEvidence()` (hidden from recall, still citable). */
    archivedEvidence: number;
    entities: number;
    relations: number;
  };
}

/**
 * Integrity ordering. Index order is the strict ranking used for
 * equal-or-down propagation through derivations.
 */
export type IntegrityLevel =
  | "trusted_human"
  | "verified_internal"
  | "agent_derived"
  | "untrusted_external";

export const INTEGRITY_ORDER: readonly IntegrityLevel[] = [
  "trusted_human",
  "verified_internal",
  "agent_derived",
  "untrusted_external",
] as const;

export type Standing =
  | "proposed"
  | "corroborated"
  | "accepted"
  | "contested"
  | "superseded"
  | "retracted";

/** Ordered from weakest to strongest for `minStanding` filters. */
export const STANDING_ORDER: readonly Standing[] = [
  "retracted",
  "proposed",
  "corroborated",
  "accepted",
  "contested",
  "superseded",
] as const;

/**
 * Belief kinds.
 *
 * `"task"` is ephemeral and **FTS-only**: it is written to `beliefs` and
 * `belief_fts` (so `recall()` finds it lexically) but never gets a dense
 * vector, because a short-lived task would otherwise pollute semantic recall
 * and be re-embedded by every `reembedScope()` pass. `"instruction"` is a
 * normal embedded kind.
 */
export type BeliefKind =
  | "fact"
  | "entity"
  | "relation"
  | "procedure"
  | "summary"
  | "community"
  | "task"
  | "instruction";

export type PrincipalKind = "human" | "agent" | "curator" | "service";

export interface PrincipalKeypair {
  principalId: string;
  kind: PrincipalKind;
  publicKeyPem: string;
  privateKeyPem: string;
  keyId: string;
  machineId?: string;
  ownerPrincipalId?: string;
}

export interface PrincipalRecord extends PrincipalKeypair {
  createdAt: number;
}

/**
 * Optional first-class multimodal payload attached to evidence.
 *
 * `dataBase64` carries the bytes inline (small images, page renders);
 * `uri` references externally stored media. Both `caption` and `text` feed
 * the embedder when a multimodal embedding model is unavailable.
 */
export interface EvidenceMedia {
  mimeType: string;
  dataBase64?: string;
  uri?: string;
  caption?: string;
  sha256?: string;
}

export type EvidenceStatus = "active" | "archived" | "retracted";

/**
 * Visibility predicate: only `active` evidence is recalled, indexed and listed
 * by default. Archived evidence stays a valid citation anchor but is not a
 * recall candidate; retracted evidence is not even alive.
 */
export function isEvidenceStatusVisible(status: EvidenceStatus | string): boolean {
  return visibilityStatusVisible(status);
}

/**
 * Liveness predicate: archived evidence still supports the beliefs derived
 * from it (a citation anchor and an independent support root), so every
 * cascade / support / provenance check must use this instead of an `active`
 * comparison.
 */
export function isEvidenceStatusAlive(status: EvidenceStatus | string): boolean {
  return visibilityStatusAlive(status);
}

export interface EvidenceInput {
  scopeId: string;
  content: string;
  sourceUri?: string;
  sourceClass?: string;
  assertedBy?: string;
  validAt?: number;
  invalidAt?: number;
  retrievedAt?: number;
  recordedAt?: number;
  metadata?: Record<string, unknown>;
  /** Defaults to true. Per-record AES-256-GCM key enables crypto-shredding. */
  cryptoShred?: boolean;
  integrity?: IntegrityLevel;
  evidenceId?: string;
  /** Optional image/PDF-render/audio payload stored encrypted with the text. */
  media?: EvidenceMedia;
}

/**
 * Internal publication hooks for `CortexEngine.recordEvidence` (never accepted
 * from a wire payload). `beforePublish` runs inside the write transaction
 * before any row is inserted; `onPublished` runs inside the same transaction
 * after evidence + vector are written; `learning` supplies provenance metadata.
 */
export interface EvidencePublishHooks {
  learning?: { role: string; speakerId?: string; revision?: string };
  beforePublish?: () => void;
  onPublished?: (record: EvidenceRecord) => void;
}

export interface EvidenceRecord {
  id: string;
  scopeId: string;
  /** Plaintext when retained; null once crypto-shredded. */
  content: string | null;
  contentHash: string;
  sourceUri?: string;
  sourceClass: string;
  recordedBy: string;
  assertedBy: string;
  retrievedAt: number;
  validAt?: number;
  recordedAt: number;
  expiredAt?: number;
  /**
   * `active`, `retracted`, and — at runtime — `archived`.
   *
   * The field stays typed as the pre-archive two-state union so existing
   * downstream consumers (`portable sync bundles`, adapters) keep compiling;
   * `EvidenceStatus` is the exhaustive public union and
   * `isEvidenceStatusVisible()` / `isEvidenceStatusAlive()` are the supported
   * predicates. `getEvidence()` reports the exact archived status.
   */
  status: "active" | "retracted";
  integrity: IntegrityLevel;
  embedderId: string;
  dim: number;
  cryptoShred: boolean;
  keyId?: string;
  signature: string;
  seq: number;
  metadata?: Record<string, unknown>;
  /** Present when the evidence carries a multimodal payload. */
  media?: EvidenceMedia;
}

export type BeliefOperation = "add" | "corroborate" | "supersede" | "contest";

/** One bulk-evidence write whose content is blocked by a value tombstone. */
export interface EvidenceBatchBlocked {
  content: string;
  tombstoneId: string;
  reason: string;
}

/**
 * Result of `recordEvidenceBatch()`: the records written in one atomic
 * transaction, the tombstone-blocked inputs (never thrown), and the inputs that
 * were already present (idempotent re-ingest).
 */
export interface EvidenceBatchResult {
  records: EvidenceRecord[];
  blocked: EvidenceBatchBlocked[];
  duplicates: EvidenceRecord[];
  /** Number of `embedBatch()` calls made (one per 32-text chunk). */
  embedBatches: number;
  firstSeq?: number;
  lastSeq?: number;
}

/**
 * Result of `assertBeliefBatch()`: the beliefs committed in order, the inputs
 * that failed validation (never thrown, so one bad quote or tombstoned claim
 * cannot abort the whole batch), and the batch-embedding call count.
 */
export interface BeliefBatchResult {
  beliefs: BeliefRecord[];
  failed: Array<{ index: number; claimKey: string; error: string }>;
  embedBatches: number;
}

export interface RelationInput {
  from: string;
  predicate: string;
  to: string;
  weight?: number;
}

export interface EntityInput {
  name: string;
  kind?: string;
}

export interface BeliefInput {
  scopeId: string;
  operation?: BeliefOperation;
  kind: BeliefKind;
  claimKey: string;
  content: string;
  derivedFrom?: string[];
  quotes?: string[];
  entities?: Array<string | EntityInput>;
  relations?: RelationInput[];
  validAt?: number;
  invalidAt?: number;
  recordedAt?: number;
  builderModel?: string;
  builderEndpoint?: string;
  /** Caller-supplied standing is refused for agent callers. */
  standing?: Standing;
  approvedByHuman?: boolean;
  metadata?: Record<string, unknown>;
  beliefId?: string;
}

export interface BeliefRecord {
  id: string;
  scopeId: string;
  kind: BeliefKind;
  claimKey: string;
  content: string;
  contentHash: string;
  normalizedContent: string;
  normalizedClaim: string;
  integrity: IntegrityLevel;
  standing: Standing;
  authorPrincipalId: string;
  ownerPrincipalId: string;
  builderModel?: string;
  builderEndpoint?: string;
  validAt?: number;
  invalidAt?: number;
  recordedAt: number;
  expiredAt?: number;
  supersededBy?: string;
  /**
   * Explicit L4 `supersedes` chain: the belief this record was written to
   * replace. Distinct from `supersededBy`, which is set on the superseded
   * record; this field points forward from the replacement.
   */
  supersedesBeliefId?: string;
  payloadHash: string;
  signature: string;
  seq: number;
  metadata?: Record<string, unknown>;
}

export interface EntityNode {
  id: string;
  scopeId: string;
  name: string;
  normalizedName: string;
  kind?: string;
  createdAt: number;
  createdBy: string;
}

export interface EntityLink {
  id: string;
  scopeId: string;
  subjectType: "evidence" | "belief";
  subjectId: string;
  entityId: string;
  relation: string;
  createdAt: number;
}

export interface RelationEdge {
  id: string;
  scopeId: string;
  fromEntityId: string;
  toEntityId: string;
  predicate: string;
  beliefId?: string;
  weight?: number;
  createdAt: number;
}

export interface DerivationEdge {
  childId: string;
  parentType: "evidence" | "belief";
  parentId: string;
  edgeStrength: "strict" | "weak";
  scopeId: string;
  createdAt: number;
  /**
   * `true` when this edge was attached to an already-signed belief by an
   * idempotent corroboration / paraphrase replay. Such an edge is support, not
   * part of the signed `payload_hash` preimage, so `verifyAuditChain()` only
   * hashes edges with `attached_after_sign = 0`.
   */
  attachedAfterSign?: boolean;
}

export interface TombstoneRecord {
  id: string;
  scopeId: string;
  valueHash: string;
  targetId?: string;
  reason: string;
  signedBy: string;
  signature: string;
  createdAt: number;
  seq: number;
}

export type AuditEntryType =
  | "scope.create"
  | "scope.update"
  | "principal.register"
  | "evidence.record"
  | "belief.assert"
  | "belief.approve"
  | "belief.retract"
  | "forget"
  | "evidence.supersede"
  | "evidence.archive"
  | "evidence.unarchive"
  | "tombstone"
  | "work_order.create"
  | "work_order.claim"
  | "work_order.submit"
  | "work_order.release"
  | "work_order.cancel"
  | "work_order.fail"
  | "watch.create"
  | "intent.create"
  | "handoff.create"
  | "sync.import"
  | "continuity.append"
  | "continuity.ack"
  | "continuity.feedback"
  | "continuity.delete_capture"
  | "question.define"
  | "page.section_withhold"
  | "procedure.outcome"
  | "procedure.retirement"
  | "procedure.approval"
  | "rebuild";

export interface AuditEntry {
  seq: number;
  scopeId: string;
  entryType: AuditEntryType;
  targetId?: string;
  payloadHash: string;
  prevHash: string;
  entryHash: string;
  signature: string;
  signedBy: string;
  createdAt: number;
  metadata?: Record<string, unknown>;
}

export type WorkOrderStatus = "open" | "claimed" | "done" | "cancelled" | "failed";

export interface WorkOrder {
  id: string;
  scopeId: string;
  kind: string;
  operation: Record<string, unknown>;
  status: WorkOrderStatus;
  createdBy: string;
  createdAt: number;
  leaseOwner?: string;
  leaseExpiresAt?: number;
  result?: Record<string, unknown>;
  updatedAt: number;
  /** Spec 27 §90 durable lease fencing and attempt recovery state. */
  generation?: number;
  attempt?: number;
  nextEligibleAt?: number;
  failureCode?: string;
  inputRevision?: string;
  effectKey?: string;
}

export interface WatchRecord {
  id: string;
  scopeId: string;
  query: string;
  active: boolean;
  createdBy: string;
  createdAt: number;
  lastSeenSeq: number;
}

export interface WatchDelta {
  watchId: string;
  scopeId: string;
  eventType: string;
  targetId: string;
  summary: string;
  seq: number;
  createdAt: number;
}

export interface IntentRecord {
  id: string;
  scopeId: string;
  subject: string;
  content: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
  active: boolean;
}

export interface HandoffRecord {
  id: string;
  scopeId: string;
  fromPrincipal: string;
  toPrincipal: string;
  beliefIds: string[];
  note?: string;
  createdAt: number;
  signature: string;
}

/**
 * Per-request recall ablations for the Wave 27 retrieval legs.
 *
 * Every flag defaults to *on*: an absent map, or an absent field, runs the leg
 * exactly as the engine's tuned default. A flag set to `false` turns that leg
 * off for one request, so an evaluation can measure the leg's contribution (or
 * prove a regression came from it) without changing engine configuration.
 */
export interface RecallAblationFlags {
  propositionLift?: boolean;
  tripleIndex?: boolean;
  synonymEdges?: boolean;
  recognitionFilter?: boolean;
  contextualRetrieval?: boolean;
  convexFusion?: boolean;
  communityIndex?: boolean;
  contestedSurface?: boolean;
  fairPacking?: boolean;
  /**
   * Wave 28 levers. Same contract as the Wave 27 flags above: absent (or
   * `undefined`) runs the lever as tuned, `false` disables it for one request.
   */
  subjectMentions?: boolean;
  residualGating?: boolean;
  hopChains?: boolean;
  writeInvariant?: boolean;
  confidenceRouter?: boolean;
  semanticGain?: boolean;
  corefSchema?: boolean;
  conformalSizing?: boolean;
  /**
   * Wave 35 levers. The live Wave 35 4-tier snapshot ablation proved five of
   * them regress by default (`selectiveBm25`, `rm3Prf`, `timeBuckets`,
   * `timelineChangePoints`, `aspectCoverage`): pruning them lifted Tier D 5-core
   * `91.41 → 92.36`, `musique_2wiki 0.908 → 0.925`, `longmemeval 0.907 → 0.924`,
   * 3-hop `0.563 → 0.708`, `crossdoc 0.838 → 0.866` and the `D / C` separation
   * `1.107× → 1.174×`. They are therefore **opt-in** now: absent (or `false`)
   * leaves the lever off, `true` runs it. The pure helpers stay exported and
   * tested.
   *
   * The proven Wave 35 winners stay default-ON with the Wave 35 contract
   * (absent runs the lever as tuned, `false` disables it for one request):
   * `densePrf`, `trigraph` (LinearRAG), `paths` (`enumerateFlowPaths` into the
   * chain leg), `setRisk` (`R_G` repair), `gbr`, `aspectMatrix`.
   *
   * `aspectCoverage` gates both the off-domain `noveltyWeight: 0.12` on
   * `selectNoisyOrFacetSet` and `selectAspectCoveredWithDedup`; the proven
   * `DEFAULT_DEDUP_COSINE_THRESHOLD = 0.93` on `isGlobalQuery` is *not* gated by
   * it and keeps running on the default path.
   */
  selectiveBm25?: boolean;
  rm3Prf?: boolean;
  timeBuckets?: boolean;
  aspectCoverage?: boolean;
  /** Long-question topic/facet diversity window (default-ON; `false` disables). */
  synthesisDiversity?: boolean;
  densePrf?: boolean;
  trigraph?: boolean;
  paths?: boolean;
  setRisk?: boolean;
  gbr?: boolean;
  aspectMatrix?: boolean;
  timelineChangePoints?: boolean;
  /**
   * Wave 36 levers. The live Wave 37 snapshot ablations split them in two, so
   * the earlier "every Wave 36 lever is default-ON" rule no longer holds:
   * `bilingualAnchor` stays **default-ON** (absent runs the lever as tuned,
   * `false` disables it for one request), while `residualHop`, `anchorBinding`,
   * `coverageWindow`, `predicateScan` and `comparativeFairness` are **opt-in**
   * (`=== true`): absent *and* `false` both leave them off, `true` runs the
   * lever. The live Wave 37 ablations proved every one of those five regress by
   * default, so — exactly like the pruned Wave 35 levers above (`selectiveBm25`,
   * `rm3Prf`, `timeBuckets`, `aspectCoverage`, `timelineChangePoints`) — they
   * only run when a caller opts in explicitly. Their pure helpers stay exported
   * and tested.
   *
   * - `bilingualAnchor` — the Tier A/B (`minCosine === undefined`) zero-model
   *   DE↔EN cognate/anchor leg. It never runs on Tier C/D, so the D/C ratio is
   *   structurally untouched.
   * - `residualHop` — EviReform residual-query planning + one-step shared-entity
   *   propagation inside Heavy rounds 2+.
   * - `anchorBinding` — GroundRAG typed anchor binding and the zero-LLM surface
   *   containment repair inside Heavy rounds 2+.
   * - `coverageWindow` — SetR/GroundRAG submodular coverage-aware 5-slot
   *   completion (rank 0 pinned, verified deep hops promoted).
   * - `comparativeFairness` — per-arm max-min (leximin) window for
   *   `comparative_dual`.
   * - `predicateScan` — GlobalRAG on-topic facet/theme cluster coverage for
   *   `global_synthesis`.
   */
  bilingualAnchor?: boolean;
  residualHop?: boolean;
  anchorBinding?: boolean;
  coverageWindow?: boolean;
  comparativeFairness?: boolean;
  predicateScan?: boolean;
  /** Wave 42 calibrated abstention & entity-anchor refusal gate (default-ON; `false` disables). */
  abstentionGate?: boolean;
  /**
   * Wave 43 levers (`NORC-11` anti-bloat ablation discipline).
   *
   * Live Wave 43 same-snapshot causal ablations proved both `multiHopChains`
   * (`0.663` / `0.637` vs `0.674` mean OFF on `multihop_hidden_bridge`) and
   * `coverageSelector` (`0.848` vs `0.864`, 6 wins / 19 losses on
   * `crossdoc_synthesis`) regress by default, so — identical to the pruned
   * Wave 35/36 levers above — they are **opt-in** (`=== true`): absent or
   * `false` leaves them off, `true` enables them. Their pure adapters in
   * `w43-retrieval-bridge.ts` stay exported and tested.
   *
   * - `multiHopChains`: bounded depth-3/4 frontier expansion via
   *   `expandMultiHopBridgeCandidates()` inside Heavy Mode pre-rerank bridge
   *   injection (`deep_mediated` / `targeted_bridge`).
   * - `coverageSelector`: corroboration- and coverage-aware synthesis selection
   *   via `applyCoverageConstrainedSynthesis()` on `global_synthesis` /
   *   `comparative_dual` vetted pools.
   * - `graphFastPass`: reserved Wave 43 fast-pass router flag.
   * - `ftsStrictSkip`: reserved Wave 43 FTS fast-skip flag.
   */
  multiHopChains?: boolean;
  coverageSelector?: boolean;
  graphFastPass?: boolean;
  ftsStrictSkip?: boolean;
  /**
   * Wave 59 retrieval levers (Spec 24 §6). Every flag is default-ON with the
   * same contract: absent/`undefined` runs the lever as tuned, `false` disables
   * it for one request, and `true` enables it explicitly so evaluation can run
   * single-switch and leave-one-out ablations without changing configuration.
   */
  /** Structured lexical tokenizer, exact-identifier FTS + structured scoring. */
  structuredLexical?: boolean;
  /** Parent-document passage windows and calibrated cross-lingual dense fusion. */
  windowDenseFusion?: boolean;
  /** Complementary multi-hop chain discovery and facet-gain selection. */
  complementaryChainRerank?: boolean;
  /** Complete-set-first citation-safe evidence bundle packing. */
  evidenceBundlePack?: boolean;
  /** Untouched-default profile-conditioned packed sufficiency. */
  defaultPackedSufficiency?: boolean;
  /** Content-free retrieval stage trace emitted when explain/trace is requested. */
  stageTrace?: boolean;
}

/**
 * Multi-scope read wildcard (`cortex/multi-scope@1` §2).
 *
 * `scopeId: "*"` (or `scopeIds: "*"` / omitted scope parameters on a read)
 * resolves to every scope in the store; writes stay strictly single-scope.
 */
export const ALL_SCOPES_WILDCARD = "*" as const;

/** Distinct scopes contributing to a multi-scope recall's returned items. */
export interface ScopeFacet {
  scopeId: string;
  count: number;
}

// ---------------------------------------------------------------------------
// Wave 52 — additive decision resolution contract (`cortex/resolution@1`)
// ---------------------------------------------------------------------------
//
// Spec: docs/v2/23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md §4.3. These
// logical types are transport-neutral: every transport uses its native
// spelling (JSON camelCase; `cortex/resolution@1`). Ordinary recall is
// byte-for-byte unchanged when `RecallRequest.resolution` is omitted.

export const RESOLUTION_SCHEMA = "cortex/resolution@1" as const;
export type ResolutionSchema = typeof RESOLUTION_SCHEMA;

export const RESOLUTION_STATES = [
  "supported",
  "partial",
  "contested",
  "unknown",
] as const;
export type ResolutionState = (typeof RESOLUTION_STATES)[number];

export const RESOLUTION_REASONS = [
  "authorized_grant",
  "applicable_default",
  "missing_support",
  "ambiguous_subject",
  "incomplete_coverage",
  "conflict",
  "budget",
] as const;
export type ResolutionReason = (typeof RESOLUTION_REASONS)[number];

/**
 * Finite allowlist for `Resolution.missing`. Entries are field/fact names, not
 * source ids or free prose — an inaccessible source id must never leak through
 * a reason or missing list.
 */
export const RESOLUTION_MISSING_FIELDS = [
  "approval",
  "authority",
  "coverage",
  "decision",
  "policy",
  "quote",
  "subject",
  "validity",
] as const;
export type ResolutionMissingField = (typeof RESOLUTION_MISSING_FIELDS)[number];

/** Ablation switches for the W52 bounded read (absent/true enables a stage). */
export interface ResolutionRecallAblation {
  /** Reserve at least one candidate per authorized policy source scope. */
  sourceReservation?: boolean;
  /** Include deeper/context candidates beyond the decisive evidence set. */
  additionalCandidates?: boolean;
  /** p52-refs batched exact-reference follow-up (<=4 distinct references). */
  referenceFollowup?: boolean;
  /** p52 exact register event lookup (<=32 events + overflow sentinel). */
  exactLookup?: boolean;
  /** p52 focused policy search (at most one, visible-evidence terms only). */
  focusedSearch?: boolean;
  /** p52 global score packing; false uses fixed per-scope round-robin. */
  globalPacking?: boolean;
  /** p52 conflicting-support classification; false picks first top tier. */
  conflictSupport?: boolean;
  /** p52 content-free telemetry; false omits resolutionTelemetry. */
  telemetry?: boolean;
  /** p52 cancellation/deadline checks; false ignores the stop signal. */
  cancellation?: boolean;
}

/** Optional runtime hooks (race injection, custom pure seams). */
export interface ResolutionRecallHooks {
  /** Called after lookup before the final live recheck; may mutate state. */
  beforeRecheck?: (attempt: number) => void;
  /** Observe stage counts (content-free). */
  onStage?: (stage: string, count: number) => void;
  /** Optional exact lookup seam override (tests / W55 ablations). */
  exactLookupSeam?: import("./p52-candidates.ts").ExactRegisterLookup;
  /** Optional focused search seam override. */
  focusedSearchSeam?: import("./p52-candidates.ts").FocusedSearchSeam;
  /** Optional reference lookup seam override. */
  referenceLookupSeam?: import("./p52-candidates.ts").ScopedReferenceLookup;
  /** Optional measured reader token estimator for packing. */
  measureReaderTokens?: (content: string) => number;
}

/** Additive bounded-reader options for an opt-in resolution request. */
export interface ResolutionRecallOptions {
  ablation?: ResolutionRecallAblation;
  /** Absolute UTC-ms deadline propagated unchanged to every stage. */
  deadlineAt?: number;
  /** Optional caller-owned cancellation/deadline signal (p52-candidates shape). */
  signal?: import("./p52-candidates.ts").ResolutionStopSignal;
  /** Optional opaque project/ownership id (defaults to local engine project). */
  projectId?: string;
  /** Caller assertion of subject ambiguity (clarification control). */
  ambiguousSubject?: boolean;
  /** Extra authorized aliases: alias -> canonical subject identity. */
  aliases?: Record<string, string>;
  /** Original evidence-id filter; narrows only, never authorizes a scope. */
  allowedEvidenceIds?: readonly string[];
  /** Optional extra policies (merged with scope-persisted local policies). */
  policies?: import("./resolution-contract.ts").ResolutionAuthorityPolicy[];
  /** Optional coverage witness override (still validated by policy + q52). */
  coverage?: import("./p52-rules.ts").DecisionCoverage;
  /** Optional extra synthetic register/snapshot configs (local test seam). */
  registers?: ResolutionRegisterConfig[];
  /** Explicit caller simulation of overrides (non-authoritative). */
  simulation?: boolean;
  hooks?: ResolutionRecallHooks;
}

/** Opt-in request extension; existing scope/query/clock/k/maxTokens still apply. */
export interface ResolutionRequest {
  /** Exact registry identity or unambiguous authorized alias. */
  subject: string;
  /** Versioned local-policy setting key. */
  setting: string;
  /** Optional additive bounded-read options; omitted defaults apply. */
  options?: ResolutionRecallOptions;
  /** Convenience additive aliases for the same options. */
  ablation?: ResolutionRecallAblation;
  deadlineAt?: number;
  projectId?: string;
  ambiguousSubject?: boolean;
  aliases?: Record<string, string>;
  /** Top-level caller assumption overrides (stripped in authoritative reads). */
  policies?: import("./resolution-contract.ts").ResolutionAuthorityPolicy[];
  coverage?: import("./p52-rules.ts").DecisionCoverage;
  registers?: ResolutionRegisterConfig[];
  /** Explicit caller simulation: marks results non-authoritative. */
  simulation?: boolean;
}

/**
 * Wave 52 scope-persisted register / snapshot coverage configuration.
 * Effective only when the setting policy authorizes the owning scope and the
 * caller's authorized scopes include it; every proof still passes through
 * q52-coverage and resolveDecisionRules.
 */
export interface ResolutionRegisterConfig {
  /** Stable opaque source id (defaults to the owning scope id). */
  sourceId?: string;
  /** Optional owning scope id stamped into signed snapshot payloads. */
  scopeId?: string;
  /** Settings served; absent means every setting. */
  settings?: string[];
  /** Optional subject restriction; absent means every subject. */
  subjects?: string[];
  /** `register` (default) or `snapshot` completeness proof. */
  method?: "register" | "snapshot";
  /** Opaque coverage revision (non-empty). */
  revision: string;
  /** Optional revision schedule by pinned clock: latest matching `from` wins. */
  revisions?: Array<{ revision: string; from: number; to?: number }>;
  /** Optional subject-specific revision overrides (latest matching twice). */
  revisionBySubject?: Record<string, string>;
  /** Snapshot covered half-open valid interval `[coveredFrom, coveredTo)`. */
  coveredFrom?: number;
  coveredTo?: number;
  /** Alias for `coveredTo` (signed snapshot payload field). */
  coveredUntil?: number;
  /** Declarative flag; only cryptographic verification makes a snapshot signed. */
  signed?: boolean;
  /** Cryptographic snapshot proof fields (Ed25519 over canonical payload). */
  payloadHash?: string;
  signerPrincipalId?: string;
  signedBy?: string;
  signerKeyId?: string;
  signature?: string;
  recordHashes?: string[];
  setting?: string;
  registerId?: string;
  subject?: string;
  /** Register configured/authorized flag (both methods). */
  authorized?: boolean;
  /** Optional explicit configured flag for register sources. */
  configured?: boolean;
  /** Feed state, mapped to partial_sync/missing_feeds failures. */
  feedState?: "current" | "partial" | "missing" | "interrupted";
  /** Register consistency/exhaustiveness flags (default true). */
  consistent?: boolean;
  exhaustive?: boolean;
  /** Failure flags copied onto the coverage proof. */
  truncated?: boolean;
  overflowed?: boolean;
  partialSync?: boolean;
  stale?: boolean;
  missingFeeds?: boolean;
  unresolvedGaps?: boolean;
  scopeRestricted?: boolean;
  filteredRequiredRecords?: boolean;
  changedSince?: boolean;
}

/** One verified span from a live parent evidence record. */
export interface SourceRef {
  scopeId: string;
  evidenceId: string;
  contentHash: string;
  quote: string;
  locator?: EvidenceLocator;
  beliefId?: string;
  /** Present only when a signed `belief.approve` receipt verified. */
  approvalAuditHash?: string;
}

/** Which local source proved completeness, and the opaque revision it covered. */
export interface ResolutionCoverage {
  method: "register" | "snapshot";
  revision: string;
}

/** Resolved value and its half-open validity interval `[validAt, invalidAt)`. */
export interface ResolutionConclusion {
  value: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
}

/**
 * Result payload. All instants are UTC milliseconds. `instruction` is always
 * `false`: no resolution state grants a tool permission.
 */
export interface Resolution {
  schema: ResolutionSchema;
  state: ResolutionState;
  reason: ResolutionReason;
  asOfValid: number;
  asOfRecorded: number;
  policyRevision: string;
  coverage?: ResolutionCoverage;
  basis: SourceRef[];
  alternatives: SourceRef[];
  missing: string[];
  conclusion?: ResolutionConclusion;
  instruction: false;
  /** Wave 57 stamped ingress provenance; present only on stamped results. */
  authoritative?: boolean;
  provenance?: "authoritative" | "caller_simulation";
  mode?: "authoritative" | "simulation";
  simulation?: boolean;
}

/** Additive capability discovery shape for negotiation with older daemons. */
export interface ResolutionCapability {
  schema: ResolutionSchema;
  supported: boolean;
}

/**
 * Typed client outcome when a transport/daemon predates `resolution` support.
 * A missing extension is never a verified answer.
 */
export interface ResolutionUnsupported {
  schema: ResolutionSchema;
  status: "unsupported";
  feature: "resolution";
  supportedSchemas: string[];
  instruction: false;
}

export interface RecallRequest {
  /**
   * Target scope id, or `"*"` for all scopes in the store.
   * When both `scopeId` and `scopeIds` are omitted, core recall searches `"*"`
   * (every existing scope). A single concrete `scopeId` executes the
   * byte-identical single-scope pipeline.
   */
  scopeId?: string;
  /**
   * Explicit multi-scope list or `"*"`. Cannot be combined with a concrete
   * `scopeId` (`invalid_request`). An explicit empty array is also rejected.
   */
  scopeIds?: readonly string[] | "*";
  query: string;
  k?: number;
  maxTokens?: number;
  minStanding?: Standing;
  includeHistory?: boolean;
  asOfValid?: number;
  asOfRecorded?: number;
  embedderId?: string;
  /** Minimum fused relevance required before abstaining honestly. */
  minRelevance?: number;
  /**
   * Opt-in cross-encoder rerank of the top fused candidates. Off by default so
   * default recall stays ultra-fast; requires a configured `reranker`.
   */
  rerank?: boolean;
  /**
   * Opt-in HippoRAG-2-style recognition-memory screening. One batched
   * `/decisions` predicate call over the top candidates drops query-irrelevant
   * false positives and upweights verified passages. Off by default (zero
   * latency impact); requires a configured `decisionModel`.
   */
  recognitionMemory?: boolean;
  /**
   * Opt-in model-assisted query expansion (multi-hop sub-queries + synonym
   * leg). Requires a configured `queryDecomposer`; off by default so Tier 0
   * recall is byte-for-byte unchanged.
   */
  useDecomposer?: boolean;
  /**
   * Return each selected item's full content instead of a query-focused
   * excerpt. Off by default so the fair token packer can fit `k` long sessions
   * inside `maxTokens`.
   */
  fullContent?: boolean;
  /**
   * Opt-in HippoRAG-2 online recognition filter over retrieved triple facts.
   * Off by default; requires a configured `recognitionFilter`.
   */
  useRecognitionFilter?: boolean;
  /** Per-request Wave 27 leg ablations; every absent flag means "leg enabled". */
  ablation?: RecallAblationFlags;
  /** Optional Wave 28 confidence router threshold τ (0 disables escalation / always fast; default comes from engine or 0.55). */
  routerTau?: number;
  /** Optional explicit evidence-set budget (bounded by k and MAX_EVIDENCE_BUDGET). */
  evidenceBudget?: number;
  /** Optional CHASE conformal significance level α (default 0.20). */
  conformalAlpha?: number;
  /** Optional pre-calibrated CHASE conformal threshold for evidence-set sizing. */
  conformalCalibration?: import("./evidence-set.ts").ConformalCalibration;
  /** Optional flag to record a traversal trace row in `traversal_traces` (default false to keep hot-path writes zero-overhead unless opted in). */
  recordTrace?: boolean;
  /**
   * Opt-in evidence-only projection: return only exact immutable evidence
   * passages whose locators verify against the evidence record (derived
   * beliefs and unverified citations are omitted). Absent keeps ordinary
   * recall byte-for-byte unchanged.
   */
  evidenceOnly?: boolean;
  /**
   * Opt-in adjacent sibling passage expansion: for each top retrieved chunk
   * from a multi-chunk `sourceUri`, attach its immediate active in-scope
   * sibling chunks (`chunkIndex - 1`, `chunkIndex + 1`) as clearly labelled
   * `neighbor_context` with exact verified locators, packed atomically from
   * leftover `maxTokens` budget (never truncating the decisive top-k quote).
   * Absent/`false` keeps ordinary recall byte-for-byte unchanged.
   */
  includeNeighbors?: boolean;
  /**
   * Opt-in content-free retrieval explanation including the Wave 59 stage
   * trace (zero raw query/content leakage). Absent keeps ordinary recall
   * response bytes unchanged.
   */
  explain?: boolean;
  /**
   * Opt-in Wave 31 cosine de-duplication of the ranked recall items. When set
   * to a threshold in `(0, 1]` (e.g. `0.65`), a lower-ranked item whose stored
   * dense vector has cosine `>= threshold` against an already-kept
   * higher-ranked item is greedily dropped. Absent/`undefined` keeps the
   * existing result byte-identical.
   */
  dedupCosineThreshold?: number;
  /**
   * Optional parsed source include/exclude filter pushed down into federated
   * multi-scope recall before global rerank windowing and `k` slicing.
   */
  sourceFilter?: import("./source-filter.ts").SourceFilter;
  /**
   * Wave 93 — bounded exact metadata-label selector over declared
   * `metadata.labels` only. Labels narrow retrieval before every arm's
   * candidate cap and `k` slicing; they never grant access.
   */
  labels?:
    | import("./label-filter.ts").LabelFilter
    | import("./label-filter.ts").LabelFilterInput;
  /**
   * Wave 93 — explicit request-time anchor used for relative temporal
   * interpretation (prefers explicit referenceTime, then asOfValid, then the
   * single request instant).
   */
  referenceTime?: number;
  /** Wave 93 — IANA time zone echoed and validated for time interpretation. */
  timeZone?: string;
  /**
   * Wave 93 — explicit half-open `[start, end)` event occurrence interval over
   * `validAt` only (never `recordedAt`); undated occurrences are excluded.
   */
  eventInterval?: { start: number; end: number };
  /** Wave 93 — explicit living-page slug selector for side-field projections. */
  pageSlug?: string;
  /** Wave 93 — sublimit (tokens) for recall side fields inside `maxTokens`. */
  sourceContextTokens?: number;
  /**
   * Opt-in Wave 52 applicability resolution (`cortex/resolution@1`). Omitted
   * keeps ordinary recall byte-for-byte unchanged; a missing extension on an
   * old daemon cannot imply a verified answer.
   */
  resolution?: ResolutionRequest;
  /**
   * Wave 61 — ergonomic bounded-work preset (`low` | `mid` | `high`). Maps
   * deterministically onto candidate / hop / rerank caps and a default
   * end-to-end deadline. Explicit `k`, `maxTokens` and `rerank` stay
   * authoritative; omitted preserves the tuned default pipeline.
   */
  budget?: import("./p61-deadline-router.ts").RecallBudgetPreset;
  /** Wave 61 — end-to-end recall deadline in milliseconds (clamped to 60s). */
  deadlineMs?: number;
  /** Wave 61 — caller-owned cancellation signal propagated through every stage. */
  signal?: AbortSignal;
  /**
   * Wave 84 — strictly opt-in lossless sufficiency verifier. Omitted keeps
   * offline zero-model CPU recall byte-for-byte unchanged with zero overhead.
   */
  sufficiencyVerifier?: import("./p84-sufficiency-verifier.ts").OptionalSufficiencyVerifier;
}

export interface RecallCitation {
  evidenceId: string;
  contentHash: string;
  quote?: string;
  /** SHA-256 hex digest of the verified verbatim quote, or null when absent. */
  quoteDigest?: string | null;
  /** ISO timestamp when the quote was verified and pinned, or null when unverified/withdrawn. */
  verifiedAt?: string | null;
  /** Quote binding status projected from persisted parent evidence. */
  quoteStatus?: "verified" | "withdrawn" | "unverified" | "legacy_ambiguous";
  sourceUri?: string;
  /** Optional structured source coordinates for the cited evidence. */
  locator?: EvidenceLocator;
}

export interface ContestedAlternative {
  beliefId: string;
  content: string;
  standing: Standing;
  authorPrincipalId: string;
}

export interface RecallItem {
  id: string;
  type: "evidence" | "belief";
  scopeId: string;
  score: number;
  content: string;
  instruction: false;
  contentHash: string;
  integrity: IntegrityLevel;
  recordedAt: number;
  sourceUri?: string;
  kind?: BeliefKind;
  claimKey?: string;
  standing?: Standing;
  validAt?: number;
  invalidAt?: number;
  citations?: RecallCitation[];
  contestedAlternatives?: ContestedAlternative[];
  derivedFrom?: string[];
  /** Optional structured source coordinates for this item's evidence. */
  locator?: EvidenceLocator;
  /**
   * Optional adjacent sibling passage context (present only when
   * `RecallRequest.includeNeighbors === true`). Each entry carries its exact
   * verbatim quote and verified `{ sourceUri, startLine, endLine, page,
   * section, quote, ... }` locator.
   */
  neighbors?: import("./neighbor-passages.ts").RecallNeighbor[];
}

export interface RecallLegStats {
  candidates: number;
  bestScore: number;
}

/**
 * Wave 28 confidence-router telemetry for one recall call.
 *
 * `route` says whether the fast (zero-LLM) leg answered or the heavy rounds
 * were escalated to; `tau` is the threshold that was in force, so an
 * evaluation can prove which side of the router a query landed on.
 */
export interface RecallRouterStats {
  route: "routed_fast" | "escalated";
  confidence: number;
  tau: number;
  policy: string;
  reasonCodes: string[];
  rounds: number;
  llmCalls: number;
}

/**
 * Wave 28 traversal telemetry for one recall call: the bounded policy that was
 * chosen, how much of the beam/evidence budget it consumed, and — when the
 * evidence set was conformal-sized — whether the certificate held.
 */
export interface RecallTraversalStats {
  maxDepth: number;
  beamWidth: number;
  evidenceBudget: number;
  chainsScored: number;
  gainEdgesUsed: number;
  evidenceLinksUsed: number;
  subjectMentionsUsed: number;
  facetsCovered?: number;
  facetsTotal?: number;
  conformalCertified?: boolean;
  abstentionReason?: string;
}

/**
 * Additive recall phase timings (doc 21 §1.3).
 *
 * Every field is optional so existing consumers and snapshots stay
 * backwards-compatible. Durations are wall-clock milliseconds rounded to two
 * decimals; `fusedCandidates`-style counts are plain integers. The fields
 * separate costs that `RecallStats.rerankMs` used to lump together: a
 * cross-encoder HTTP round-trip (`rerankHttpMs`) is a network cost, while hop
 * chain scoring (`chainScoringMs`) is SQL plus decrypts.
 */
export interface RecallPhaseStats {
  visibilityMs?: number;
  embedMs?: number;
  ftsMs?: number;
  /** Synchronous in-memory FTS index build time during this recall (`0` when warm or async). */
  ftsIndexBuildMs?: number;
  /** Whether lexical recall used a warm in-memory FTS index, served SQLite while a background build ran, or used SQLite directly. */
  ftsIndexState?: "warm" | "building" | "sqlite_fallback";
  /** Synchronous corpus-level lexical rescore index build time during this recall (`0` when warm, skipped, or ineligible). */
  lexicalCorpusBuildMs?: number;
  /** Whether the scope's lexical rescore corpus was warm, built synchronously, skipped for a large scope, or ineligible. */
  lexicalCorpusState?: "warm" | "built" | "skipped_large_scope" | "ineligible";
  vectorMs?: number;
  contextMs?: number;
  tripleMs?: number;
  pprMs?: number;
  propositionLiftMs?: number;
  fusionMs?: number;
  rerankHttpMs?: number;
  chainScoringMs?: number;
  excerptMs?: number;
  decryptMs?: number;
  dbMs?: number;
  /** True when every query embedding of this pass came from the LRU. */
  embedCacheHit?: boolean;
  /** Documents whose cross-encoder score was served from the rerank LRU. */
  rerankCacheHits?: number;
  /** OB-14 sparse-graph guard diagnostic when the live graph is starved. */
  pprSkipped?: "graph_starved";
}

export interface RecallStats {
  scopeId: string;
  query: string;
  k: number;
  fts: RecallLegStats;
  vector: RecallLegStats;
  ppr: RecallLegStats;
  fusedCandidates: number;
  returned: number;
  abstained: boolean;
  elapsedMs: number;
  /** True when a cross-encoder reranker reordered the fused candidates. */
  reranked?: boolean;
  /** Wall-clock time spent in the reranker, when it ran. */
  rerankMs?: number;
  /** True when a recognition-memory decision screen ran. */
  recognitionMemory?: boolean;
  /** Candidates dropped as query-irrelevant by the recognition screen. */
  recognitionFiltered?: number;
  /** Evidence items lifted from belief-level proposition hits. */
  propositionsLifted?: number;
  /** Embedded graph triples matched by the query (HippoRAG-2 triple index). */
  triplesMatched?: number;
  /** Evidence hits contributed by the contextual-retrieval legs. */
  contextHits?: number;
  /** Community summaries matched by the dual-level community index. */
  communitiesMatched?: number;
  /** Triple facts the online recognition filter kept. */
  recognitionFilterKept?: number;
  /** Recall items whose content was excerpted to fit the token budget. */
  excerptedItems?: number;
  /** Estimated tokens consumed by the returned items and attached neighbours. */
  usedTokens?: number;
  /** Adjacent sibling passages attached when `includeNeighbors` was requested. */
  neighborsIncluded?: number;
  /** Wave 28 confidence-router outcome, when the router ran. */
  router?: RecallRouterStats;
  /** Wave 28 traversal-policy telemetry, when bounded traversal ran. */
  traversal?: RecallTraversalStats;
  /** Ordered scope ids searched on a multi-scope recall. */
  scopesQueried?: string[];
  /** Total candidate scopes screened when pre-screening narrowed a large scope set. */
  scopesScreened?: number;
  /** Globally comparable scoring regime used to merge cross-scope hits. */
  crossScopeScoring?: "reranker" | "dense_bm25" | "bm25_score";
  /** Additive per-phase latency breakdown (doc 21 §1.3). */
  phases?: RecallPhaseStats;
  /** W51 bounded gate-eligibility diagnostic (rule/applied|skipped/finite reason). */
  gateEligibility?: AbstentionGateEligibilityDiagnostic;
  /** W51 bounded per-rule diagnostics when the calibrated abstention gate ran. */
  gateRules?: GateRuleDiagnostic[];
  /** W51 bounded final packed-sufficiency diagnostic (rule/outcome/finite reason). */
  sufficiency?: PackedSufficiencyDiagnostic;
  /** Structured disambiguation guidance on an ambiguous refusal, when present. */
  clarificationNeeded?: import("./p68-grounded-packet.ts").AmbiguousQueryClarification;
  /** W59 profile-conditioned untouched-default packed-sufficiency diagnostic. */
  defaultSufficiency?: import("./p59-default-sufficiency.ts").DefaultSufficiencyDiagnostic;
  /** W59 content-free retrieval stage trace (only when explain/trace requested). */
  stageTrace?: import("./p59-stage-trace.ts").RetrievalStageTrace;
  /** W60 OB-14 sparse-graph diagnostic; set only on genuinely sparse graphs. */
  pprSkipped?: "graph_starved";
  /** Wave 61 — revision-safe recall cache outcome for this response. */
  recallCache?: {
    hit: boolean;
    entries?: number;
    misses?: number;
  };
  /** Wave 61 — typed honest degradation outcome when a deadline expired/aborted. */
  deadline?: import("./p61-deadline-router.ts").DegradedRecallOutcome;
  /** Wave 61 — mirror of the response-level degradation fields. */
  degraded?: true;
  incompleteReason?: "deadline_exceeded" | "aborted";
  queueWaitMs?: number;
  stagesCompleted?: Array<"candidate" | "rerank" | "graph" | "verify">;
  servedStale?: false;
}

export interface RecallAdaptiveRoutingStats {
  /** True only when an actual neural reranker is present for this recall. */
  hasNeuralReranker: boolean;
  /** Truthful reranker mode (`none` when no reranker is configured). */
  rerankerMode: import("./p79-rerank-routing.ts").EffectiveRerankerMode;
  /** Remaining recall budget forwarded to the adaptive router, or null when uncapped. */
  budgetMs: number | null;
  tier: import("./p66-adaptive-router.ts").AdaptiveRetrievalTier;
  fastPath: boolean;
  useDense: boolean;
  useNeuralReranker: boolean;
  reasonCodes: Array<import("./p66-adaptive-router.ts").AdaptiveRoutingReasonCode>;
  /** Bounded rerank route decision, when the rerank stage was evaluated. */
  boundedRerankRoute?: import("./p79-rerank-routing.ts").RerankRoutingDecision;
}

/** W51 additive bounded, content-free recall explanation. */
export interface RecallExplanation {
  gateEligibility?: AbstentionGateEligibilityDiagnostic;
  gateRules?: GateRuleDiagnostic[];
  sufficiency?: PackedSufficiencyDiagnostic;
  /** Structured disambiguation guidance on an ambiguous refusal, when present. */
  clarificationNeeded?: import("./p68-grounded-packet.ts").AmbiguousQueryClarification;
  /** W59 untouched-default packed-sufficiency diagnostic, when it ran. */
  defaultSufficiency?: import("./p59-default-sufficiency.ts").DefaultSufficiencyDiagnostic;
  /** W59 content-free stage trace, when explain/trace was requested. */
  stageTrace?: import("./p59-stage-trace.ts").RetrievalStageTrace;
  /** W60 OB-14 sparse-graph diagnostic, when the live graph is starved. */
  pprSkipped?: "graph_starved";
  /** W76 question-conditioned facet sufficiency router decision. */
  qfsrDecision?: import("./p76-qfsr-router.ts").QfsrDecision;
  /** Wave 79 truthful adaptive-routing diagnostics (explain/trace requested only). */
  adaptiveRouting?: RecallAdaptiveRoutingStats;
  /** Wave 84 opt-in lossless sufficiency verifier diagnostic (when opted in). */
  optionalSufficiencyVerification?: import("./p84-sufficiency-verifier.ts").OptionalSufficiencyDiagnostic;
}

/** Wave 93 additive interpretation of the bound request clock. */
export interface RecallTimeInterpretation {
  /** Bound request instant: explicit referenceTime, else asOfValid, else now. */
  referenceTime: number;
  /** Validated IANA time zone used for relative calendar windows. */
  timeZone: string;
  /** Which input supplied `referenceTime`. */
  anchorSource: "referenceTime" | "asOfValid" | "requestNow";
  /** Present only when the request carried an explicit event interval. */
  eventInterval?: { start: number; end: number };
  /** Present when relative query language resolved to a concrete window. */
  relativeWindow?: { start: number; end: number };
}

export interface RecallResponse {
  status: "ok" | "nothing_known";
  items: RecallItem[];
  watchDeltas: WatchDelta[];
  fencedContext: string;
  stats: RecallStats;
  instruction: false;
  /** Wave 93 additive request-clock interpretation populated by engine.recall. */
  timeInterpretation?: RecallTimeInterpretation;
  /**
   * Machine-readable reason for an honest `status === "nothing_known"`
   * abstention (for example `"beyond_reachability"` or
   * `"below_min_relevance"`), so callers never have to parse prose.
   */
  abstentionReason?: string;
  /**
   * Structured disambiguation guidance attached to an ambiguous refusal so an
   * agent knows which terms are underspecified and which candidate
   * interpretations to ask the user about.
   */
  clarificationNeeded?: import("./p68-grounded-packet.ts").AmbiguousQueryClarification;
  /** Present on multi-scope recall (and optional on single-scope): ordered scopes searched. */
  scopesQueried?: string[];
  /** Distinct scopes contributing to `items`, ordered by count desc then scopeId asc. */
  scopeFacets?: ScopeFacet[];
  /** W51 additive bounded, content-free explanation diagnostics. */
  explanation?: RecallExplanation;
  /**
   * W59 content-free retrieval stage trace. Present only when
   * `RecallRequest.explain`/`recordTrace` was requested and the `stageTrace`
   * ablation is enabled; pseudonymous ids only, never raw query/content.
   */
  stageTrace?: import("./p59-stage-trace.ts").RetrievalStageTrace;
  /** W59 untouched-default packed-sufficiency diagnostic, when it ran. */
  defaultSufficiency?: import("./p59-default-sufficiency.ts").DefaultSufficiencyDiagnostic;
  /**
   * Additive read-only projection of stored living-page blocks, attached only
   * when the queried scope has at least one persisted living page.
   */
  livingBlocks?: import("./p74-living-recall.ts").LivingRecallProjection;
  /**
   * Present only when `RecallRequest.resolution` was requested and the
   * responder supports `cortex/resolution@1`. `status` still means retrieval
   * returned data; only `resolution.state === "supported"` may carry a
   * resolved value.
   */
  resolution?: Resolution;
  /**
   * Additive canonical subject bound by resolution (exact registry identity or
   * unambiguous authorized alias). Absent on ordinary recall.
   */
  resolutionSubject?: string;
  /**
   * Additive visible candidate-pool ids observed by the bounded resolution
   * read (deduplicated evidence ids, <= 40). Absent on ordinary recall.
   */
  resolutionCandidateIds?: string[];
  /**
   * Additive content-free bounded-read telemetry when resolution ran and the
   * telemetry ablation is enabled. Absent on ordinary recall.
   */
  resolutionTelemetry?: import("./p52-candidates.ts").ResolutionFetchTelemetry;
  /** Wave 57 ingress provenance stamp; present only when resolution ran. */
  authoritative?: boolean;
  provenance?: "authoritative" | "caller_simulation";
  mode?: "authoritative" | "simulation";
  diagnostics?: {
    mode: "authoritative" | "simulation";
    simulation: boolean;
    authoritative: boolean;
    provenance: "authoritative" | "caller_simulation";
    strippedOverrides: string[];
    simulationOverrides: string[];
    ingress?: string;
    /** Optional machine-envelope omission receipt (never untrusted prompt text). */
  omissionReceipt?: import("./data-fence.ts").RecallOmissionReceipt;
  /** Optional recall-packing omission receipt for the single fit decision. */
  packing?: RecallPackingReceipt;
};
  simulation?: {
    nonAuthoritative: true;
    provenance: "caller_simulation";
    callerOverrides: string[];
  };
  /**
   * Wave 61 typed honest degradation fields. Present only when the recall
   * deadline expired or the caller's AbortSignal fired. No stale cached
   * result is ever substituted (`servedStale: false`).
   */
  degraded?: true;
  incompleteReason?: "deadline_exceeded" | "aborted";
  queueWaitMs?: number;
  stagesCompleted?: Array<"candidate" | "rerank" | "graph" | "verify">;
  verifyReserveMs?: number;
  verifyProtected?: true;
  servedStale?: false;
  deadline?: import("./p61-deadline-router.ts").DegradedRecallOutcome;
}

export interface ForgetInput {
  scopeId?: string;
  evidenceId?: string;
  beliefId?: string;
  value?: string;
  reason: string;
  cryptoShred?: boolean;
}

export interface ForgetResult {
  scopeId: string;
  tombstoneId?: string;
  tombstoneIds: string[];
  retractedEvidenceIds: string[];
  retractedBeliefIds: string[];
  survivingIndependentIds: string[];
  rebuildWorkOrderIds: string[];
  cryptoShredded: boolean;
  auditHash: string;
  signature: string;
}

/**
 * Bulk forget: retract many evidence rows with ONE transaction, ONE derivation
 * expansion and ONE provenance scrub / degree rebuild.
 *
 * Semantics are exactly N sequential `forget({ evidenceId })` calls: one
 * value-keyed tombstone set per retracted evidence (OB-09), one `forget` audit
 * entry per evidence, the same memo-repair cascade for dependent beliefs and
 * the same `rebuild_summary` work orders for stale `summary` / `community`
 * rows. The only difference is the cost, which no longer scales with
 * `recomputeScopeDegrees()` per row.
 */
export interface ForgetBatchInput {
  scopeId: string;
  evidenceIds: readonly string[];
  reason: string;
  cryptoShred?: boolean;
}

export interface ForgetBatchResult {
  scopeId: string;
  tombstoneIds: string[];
  retractedEvidenceIds: string[];
  /** Input ids that do not exist in the scope (or were already retracted). */
  failedEvidenceIds: string[];
  retractedBeliefIds: string[];
  survivingIndependentIds: string[];
  rebuildWorkOrderIds: string[];
  cryptoShredded: boolean;
  auditHash: string;
  signature: string;
}

/** Archive one evidence id, or every active id under a `source_uri` prefix. */
export interface ArchiveEvidenceInput {
  scopeId?: string;
  evidenceId?: string;
  sourcePrefix?: string;
  limit?: number;
  /**
   * Why the rows are parked. Trimmed and, when non-empty, folded into the
   * signed `evidence.archive` audit payload preimage and metadata so the
   * archive decision has the same provenance as `forget`/`supersede`.
   */
  reason?: string;
}

/** Options for `CortexEngine.archiveBySourcePrefix()`. */
export interface ArchiveBySourceInput {
  limit?: number;
  /** Forwarded to {@link ArchiveEvidenceInput.reason}. */
  reason?: string;
}

export interface ArchiveEvidenceResult {
  scopeId: string;
  archived: number;
  evidenceIds: string[];
  auditHash: string;
}

export interface UnarchiveEvidenceInput {
  scopeId?: string;
  evidenceId?: string;
  sourcePrefix?: string;
  limit?: number;
}

export interface UnarchiveEvidenceResult {
  scopeId: string;
  restored: number;
  evidenceIds: string[];
  /** Archived ids skipped because their value (or target) is tombstoned. */
  skippedTombstoned: string[];
  auditHash: string;
}

/**
 * Retract ONE evidence row because a newer version of the same source replaced
 * it (an edited file, a rewritten wiki page) — never because the value is
 * banned.
 *
 * `ForgetInput` is a ban: it writes a permanent value-keyed tombstone (`OB-09`
 * immutable rejection ledger). Supersession is an *edit marker*, so it writes
 * no tombstone and a later `v1 → v2 → v1` revert can re-record the exact same
 * text, while an explicit `forget({ value })` keeps blocking it forever.
 */
export interface SupersedeEvidenceInput {
  /** Defaults to the owning scope of `evidenceId`. */
  scopeId?: string;
  evidenceId: string;
  reason: string;
}

export interface SupersedeEvidenceResult {
  scopeId: string;
  /** The replaced evidence row: retracted, never deleted, never tombstoned. */
  supersededEvidenceId: string;
  /** Descendant beliefs withdrawn because their support disappeared. */
  retractedBeliefIds: string[];
  /** Descendant beliefs that kept independent support and stayed active. */
  survivingIndependentIds: string[];
  /** `rebuild_summary` work orders queued for withdrawn derived beliefs. */
  rebuildWorkOrderIds: string[];
  auditHash: string;
  signature: string;
}

export interface ApprovalResult {
  belief: BeliefRecord;
  approvedBy: string;
  auditHash: string;
}

export type VerifyAuditMode = "full" | "incremental";

export interface VerifyAuditOptions {
  /**
   * `"full"` (default) re-verifies the complete audit chain and every
   * evidence, belief and tombstone row. `"incremental"` verifies the chain
   * from a persisted checkpoint (or an explicit `sinceSeq`) through the
   * latest audit row and only the records newly created/referenced after
   * that checkpoint; it never claims historical untouched rows were scanned.
   */
  mode?: VerifyAuditMode;
  /** Explicit starting audit sequence for incremental mode (default: checkpoint). */
  sinceSeq?: number;
}

export interface VerifyAuditPhaseTimings {
  auditChainMs: number;
  evidenceMs: number;
  beliefsMs: number;
  tombstonesMs: number;
}

export interface VerifyAuditCoverage {
  auditRowsChecked: number;
  evidenceChecked: number;
  beliefsChecked: number;
  tombstonesChecked: number;
  sinceAuditSeq?: number;
  latestAuditSeq: number;
  fullVerificationRequiredForHistoricalTamper: boolean;
}

export interface VerifyAuditResult {
  ok: boolean;
  auditEntries: number;
  evidenceChecked: number;
  beliefChecked: number;
  tombstoneChecked: number;
  failures: string[];
  headHash: string;
  /**
   * Rows that are explicitly unverifiable (for example legacy media rows
   * crypto-shredded before the signed `{ mimeType, sha256 }` descriptor was
   * preserved) rather than tampered. Additive/optional for out-of-tree
   * verifiers; CortexEngine.verifyAuditChain() always emits it.
   */
  unverifiable?: string[];
  /** Count of explicitly unverifiable rows (legacy shredded media etc.). */
  evidenceUnverifiable?: number;
  /** Overall verification status: verified, unverifiable, or invalid. */
  verificationStatus?: "verified" | "unverifiable" | "invalid";
  /**
   * Wave 47 additive timing/mode/coverage telemetry. Optional on the shared
   * interface so older/out-of-tree verifiers (e.g. the Postgres hub adapter)
   * remain assignable; `CortexEngine.verifyAuditChain()` always returns the
   * complete {@link VerifyAuditReport}.
   */
  elapsedMs?: number;
  phases?: VerifyAuditPhaseTimings;
  mode?: VerifyAuditMode;
  coverage?: VerifyAuditCoverage;
}

/** Complete `VerifyAuditResult` produced by `CortexEngine.verifyAuditChain()`. */
export type VerifyAuditReport = VerifyAuditResult &
  Required<Pick<VerifyAuditResult, "elapsedMs" | "phases" | "mode" | "coverage">>;

export interface RebuildResult {
  scopeId: string;
  evidenceIndexed: number;
  beliefsIndexed: number;
  tombstoneBlocked: number;
  vectorsIndexed: number;
  auditHash: string;
}

export interface PromoteAutoGraphOptions {
  /** Maximum auto entities promoted into `entities` (default 2,000). */
  maxEntities?: number;
  /** Maximum co-occurrence relations inserted into `relations` (default 20,000). */
  maxRelations?: number;
  /**
   * Minimum number of documents in which two entities must co-occur before the
   * pair becomes a `co_occurs` relation (default 2).
   */
  minCooccurrence?: number;
  /**
   * Keep at least the head that is already promoted. Ingest jobs use this so
   * their default caps never shrink a graph an operator grew explicitly.
   */
  preserveHead?: boolean;
}

export interface PromoteAutoGraphResult {
  /** Auto entities newly promoted into the visible `entities` graph. */
  entities: number;
  /** `co_occurs` relations newly inserted into the visible `relations` graph. */
  relations: number;
  /** Auto-entity candidates scanned from `auto_entity_stats`. */
  entitiesScanned: number;
  elapsedMs: number;
}

export interface SyncBundle {
  scopeId: string;
  sinceSeq: number;
  exportedAt: number;
  exportedBy?: string;
  evidence: EvidenceRecord[];
  beliefs: BeliefRecord[];
  derivations: DerivationEdge[];
  entities: EntityNode[];
  entityLinks: EntityLink[];
  relations: RelationEdge[];
  tombstones: TombstoneRecord[];
  /**
   * The exact temporal boundary each exported belief was signed with. A
   * replica has no original `belief.assert` entry, so carrying the signed
   * `invalidAt` is what keeps `verifyAuditChain()` exact after a supersede.
   */
  signedTemporalBoundaries?: Array<{ beliefId: string; invalidAt: number | null }>;
  /**
   * The `integrity` each exported belief was signed with (Wave 47). New v2
   * beliefs bind `integrity` into their `payload_hash` preimage and carry
   * `signed_integrity` locally; a replica needs this stamp to reproduce the
   * exact signed preimage. Absent on bundles exported by older builds, whose
   * beliefs are verified through the legacy preimage + equal-or-down check.
   */
  signedIntegrities?: Array<{ beliefId: string; integrity: IntegrityLevel }>;
  signature?: string;
}

export interface SyncImportResult {
  scopeId: string;
  evidenceImported: number;
  beliefsImported: number;
  derivationsImported: number;
  entitiesImported: number;
  relationsImported: number;
  tombstonesImported: number;
  tombstoneBlocked: number;
  evidenceRetractedByTombstone: string[];
  skipped: number;
  signatureValid: boolean;
  /** Local-only record families rejected because replicas never carry them. */
  rejectedLocalOnlyTypes?: string[];
  /** Monotonic local projection invalidation generation after replica apply. */
  projectionGeneration?: number;
  /** Replica imports never add support votes; recompute counts from roots. */
  newVotes?: number;
}

export interface MarkdownExportResult {
  scopeId: string;
  outDir: string;
  files: string[];
  evidenceCount: number;
  beliefCount: number;
}


/** Omission/packing receipt emitted by the single budget fit decision. */
export interface RecallPackingOmission {
  kind: string;
  ids: string[];
  reason: string;
  missingFacet?: string;
  requiredTokens?: number;
  remainingTokens?: number;
}
export interface RecallPackingReceipt {
  schema: "cortex/recall-packing@1";
  tokenizer: string;
  budgetTokens: number;
  usedTokens: number;
  fenceTokens: number;
  omissions: RecallPackingOmission[];
}

export interface WhyNode {
  beliefId: string;
  claimKey: string;
  standing: Standing;
  content: string;
  derivedFrom: Array<{
    parentType: "evidence" | "belief";
    parentId: string;
    edgeStrength: "strict" | "weak";
    active: boolean;
    node?: WhyNode;
    evidence?: {
      sourceUri?: string;
      contentHash: string;
      status: string;
      quoteVerified: boolean;
      quote?: string | null;
      locator?: Record<string, unknown>;
    };
  }>;
}

export interface GraphInspectResult {
  scopeId: string;
  entities: EntityNode[];
  neighborhood?: {
    entityId: string;
    depth: number;
    entityIds: string[];
    relationIds: string[];
    beliefIds: string[];
  };
  why?: WhyNode;
  contested: BeliefRecord[];
  /**
   * Compact graph communities (largest first) detected over the curated graph
   * plus the derived auto-entity co-occurrence graph.
   */
  communities?: Array<{
    id: string;
    label: string;
    size: number;
    cohesion: number;
    entityNames: string[];
    evidenceIds: string[];
    /** Human-readable LLM community summary, when one was stored for this cluster. */
    summary?: string;
  }>;
  stats: {
    evidence: number;
    /** Distinct active source documents behind the evidence chunks. */
    documents: number;
    beliefs: number;
    entities: number;
    relations: number;
    /** Distinct entities auto-extracted from raw evidence on write (zero-LLM Auto-KG). */
    autoEntities: number;
    /** Total evidence↔auto-entity links used by HippoRAG-2 PPR. */
    autoEntityLinks: number;
    tombstones: number;
    derivations: number;
    /** Total thematic communities detected over the graph (not just the returned head). */
    communities: number;
  };
}

export interface ForgetBySourceResult {
  scopeId: string;
  sourcePrefix: string;
  /** Evidence rows that matched the active-source prefix. */
  matched: number;
  /** Evidence rows successfully retracted by this call. */
  retracted: number;
  failed: number;
  evidenceIds: string[];
}

export interface CommunityStatsResult {
  /** Communities detected at the minimum size floor (2). */
  total: number;
  /** Per-threshold counts, for choosing a meaningful display floor. */
  thresholds: Array<{ minSize: number; communities: number; members: number }>;
  /** Largest detected communities, for inspection. */
  largest: Array<{ id: string; label: string; size: number; cohesion: number }>;
}

export interface CommunityDiagnosisOptions {
  /** Minimum detected community size that counts as summary-eligible (default 3). */
  minCommunitySize?: number;
}

export interface CommunityDiagnosisCheckpoint {
  importId: string;
  scopeId: string;
  phase: string;
  cursor: number;
  rowsDone: number;
  completed: boolean;
  updatedAt: number;
}

/**
 * Zero-LLM, read-only migration & community-summary diagnostic.
 *
 * Answers "why does my migrated scope show 0 community summaries?" without
 * writing a single row or calling a model. Every field is derived from stored
 * checkpoints, `community_summaries`, evidence/relation counts and one
 * deterministic `detectCommunities()` pass.
 */
export interface CommunityDiagnosis {
  scopeId: string;
  minCommunitySize: number;
  storedSummaries: {
    total: number;
    fromV1Import: number;
    fromWorker: number;
  };
  detectedCommunities: {
    total: number;
    eligibleCount: number;
    minCommunitySize: number;
    sizeHistogram: {
      ltMin: number;
      eqOrGtMin: number;
      maxSize: number;
    };
  };
  eligibility: {
    activeEvidenceCount: number;
    untrustedExternalCount: number;
    eligibleEvidenceCount: number;
    nonCoOccursRelationsCount: number;
  };
  v1ImportCheckpoints: {
    tablePresent: boolean;
    checkpoints: CommunityDiagnosisCheckpoint[];
    completedPhases: string[];
    incompletePhases: string[];
    skippedPhases: string[];
    skippedCount: number;
  };
  lastEnrich: {
    enrichedEvidenceCount: number;
    lastEnrichedAt: number | null;
    workerSummaries: number;
  };
  /** Human-clear diagnostic codes/reasons, never raw model prose. */
  likelyCauses: string[];
  /** Actionable next command for an operator. */
  recommendedAction: string;
}

export interface EntityLookupNeighbor {
  id: string;
  name: string;
  normalizedName: string;
  kind?: string;
  predicate: string;
  weight: number;
  /** Human-readable description of the connecting relation, when enriched. */
  description?: string;
}

export interface EntityLookupEvidence {
  id: string;
  sourceUri?: string;
  content: string;
  contentHash: string;
  integrity: IntegrityLevel;
  recordedAt: number;
}

export interface EntityLookupMatch {
  id: string;
  /** Scope that owns this match on a multi-scope lookup. */
  scopeId?: string;
  name: string;
  normalizedName: string;
  kind?: string;
  /** Enriched entity description, when one was stored by the LLM layer. */
  description?: string;
  /** Known surface-form aliases, when the entity was enriched. */
  aliases?: string[];
  docFreq: number;
  relationCount: number;
  neighbors: EntityLookupNeighbor[];
  evidence: EntityLookupEvidence[];
}

export interface EntityLookupResult {
  scopeId: string;
  /** Ordered scope ids searched on a multi-scope entity lookup. */
  scopesQueried?: string[];
  query: string;
  matches: EntityLookupMatch[];
}

export interface CommunitySearchHit {
  id: string;
  /** Scope that owns this community hit on a multi-scope search. */
  scopeId?: string;
  label: string;
  size: number;
  cohesion: number;
  score: number;
  entityNames: string[];
  evidenceIds: string[];
  /** Human-readable LLM community summary, when one was stored for this cluster. */
  summary?: string;
}

export interface CommunitySearchResult {
  scopeId: string;
  /** Ordered scope ids searched on a multi-scope community search. */
  scopesQueried?: string[];
  query: string;
  totalCommunities: number;
  matches: CommunitySearchHit[];
}

export interface V1ImportOptions {
  dryRun?: boolean;
  includeCollections?: boolean;
  /**
   * Allow falling back to the deterministic hash embedder when the archive
   * manifest or target scope declares a real embedding model/dimension.
   * Defaults to `false` (fail closed with `v1_import.embedder_mismatch`).
   */
  allowDefaultEmbedder?: boolean;
  /** Batch size for `recordEvidenceBatch()` / `assertBeliefBatch()` (default 500). */
  batchSize?: number;
  /** Resume from persisted `import_checkpoints` rows (default `true`). */
  resume?: boolean;
  /**
   * Clear ONLY these persisted `import_checkpoints` phases before re-running
   * (e.g. `["communities"]`). Tombstones, evidence and the id map are untouched,
   * so `OB-02`/`OB-09` remain intact.
   */
  resetPhases?: readonly string[];
  /**
   * Clear every persisted `import_checkpoints` phase for this import/scope
   * before re-running. Tombstones, evidence and the id map are untouched.
   */
  forceReimport?: boolean;
  /**
   * Keep the per-stream `v1://…/<stream>.ndjson` provenance evidence rows in
   * the active recall pool. Default `false`: they are archived immediately
   * after creation, so they remain valid citation anchors for the imported
   * beliefs without polluting recall, FTS, vectors or document listings.
   */
  keepStreamAnchors?: boolean;
  /** Optional progress callback fired per batch/phase. */
  onProgress?: (event: {
    phase: string;
    done: number;
    total?: number;
    skipped?: boolean;
  }) => void;
}

export interface V1ImportSummary {
  sourcePath: string;
  scopeId: string;
  dryRun: boolean;
  collections: number;
  documents: number;
  chunks: number;
  entities: number;
  retiredEntities: number;
  relationships: number;
  communities: number;
  evidenceCreated: number;
  beliefsCreated: number;
  relationsCreated: number;
  scopesCreated: number;
  skipped: number;
  /**
   * Additive breakdown of `skipped` by reason (`missing_provenance`,
   * `stream_absent`, `blocked_tombstone`, `duplicate`, `missing_fields`,
   * `belief_failed`). Never changes existing counters.
   */
  skippedReasons: Record<string, number>;
  embeddingCompatible: boolean;
  warnings: string[];
  errors: string[];
  evidenceIds: string[];
  beliefIds: string[];
}

export type WorkOrderListFilter = {
  status?: WorkOrderStatus;
  kind?: string;
  leaseOwner?: string;
};

export interface CreateWorkOrderInput {
  scopeId: string;
  kind: string;
  operation?: Record<string, unknown>;
  workOrderId?: string;
  inputRevision?: string;
  effectKey?: string;
}

export interface CreateWatchInput {
  scopeId: string;
  query: string;
  active?: boolean;
  watchId?: string;
}

export interface CreateIntentInput {
  scopeId: string;
  subject: string;
  content: string;
  ttlMs: number;
  intentId?: string;
}

export interface CreateHandoffInput {
  scopeId: string;
  toPrincipal: string;
  beliefIds: string[];
  note?: string;
  handoffId?: string;
}

export interface CortexEngineOptions {
  dbPath?: string;
  db?: import("./sqlite.ts").DatabaseHandle;
  /** Insert the default `scope:private` row on open (default true). */
  ensureDefaultScope?: boolean;
  embedder?: import("./embedder.ts").Embedder;
  curatorPrincipalId?: string;
  /** Optional off-agent human/curator signer used by governed impact commits. */
  curatorSigner?: PrincipalKeypair;
  /** Pause the impact repair worker while preserving persisted stale markers. */
  repairPaused?: boolean;
  /** Alias for `repairPaused`. */
  pauseRepair?: boolean;
  /**
   * Additive Wave 54 continuity transport options (capture off by default,
   * grants, clock, bounded revalidation and cursor-history retention).
   */
  continuity?: import("./continuity.ts").ContinuityEngineTransportOptions;
  /** Clock injection for deterministic tests. */
  now?: () => number;
  /** Optional decision model for write-time injection/contradiction screening. */
  decisionModel?: import("./decision.ts").DecisionModel;
  /** Policy knobs for the decision model; ignored when no model is set. */
  decisionPolicy?: import("./decision.ts").DecisionPolicy;
  /** Optional cross-encoder reranker for opt-in `recall({ rerank: true })`. */
  reranker?: import("./reranker.ts").Reranker;
  /**
   * Optional HippoRAG-2 online recognition filter for retrieved triple facts.
   * Only consulted by `recall({ useRecognitionFilter: true })` and always
   * fail-open: a filter outage never changes recall correctness.
   */
  recognitionFilter?: import("./recognition-filter.ts").RecognitionFilter;
  /**
   * Optional model-backed query decomposer. Recall's zero-LLM syntactic
   * decomposition always runs; this only adds extra micro-queries, and is
   * never called when unset.
   */
  queryDecomposer?: import("./decompose.ts").QueryDecomposer;
  /** Optional pre-warmed vector index (one is built on open when omitted). */
  vectorIndex?: import("./vector-index.ts").InMemoryVectorIndex;
  /**
   * Optional hard cap on accounted in-memory vector typed-array bytes for this
   * engine (binary partitions + float snapshots + auxiliary arrays + staging +
   * compaction copies). Omitted/undefined preserves current unlimited behavior;
   * 0 refuses all vector-slab allocations and uses bounded SQLite streaming.
   * Existing per-snapshot 4,096-row and 64 MiB limits remain in force.
   */
  maxVectorSlabBytes?: number;
  /**
   * Concurrent in-flight `embedBatch()` calls during `recordEvidenceBatch()`
   * (default 4, clamped 1–64).
   */
  embedConcurrency?: number;
  /** Default confidence-router threshold τ when `queryDecomposer` is configured (default 0.55; 0 = always fast). */
  routerTau?: number;
  /** Default CHASE conformal α (default 0.20). */
  conformalAlpha?: number;
  /** Optional pre-calibrated CHASE conformal parameters. */
  conformalCalibration?: import("./evidence-set.ts").ConformalCalibration;
  /** Optional recall admission backpressure tuning; `false` disables gating. */
  recallAdmission?: import("./p70-scale-fastpath.ts").RecallAdmissionOptions | false;
  /** Prewarm bounded per-scope scale caches on open (default false; opt-in). */
  warmScaleFastpath?: boolean;
  /**
   * Optional graph-ablation seam: transforms the rebuild-invariant per-scope
   * bridge graph before it is cached. Documents, tokens and lexical scores stay
   * identical across arms; only the graph representation changes.
   */
  bridgeGraphTransform?: (
    scopeId: string,
    index: import("./bridge-graph.ts").BridgeGraphIndex,
  ) => import("./bridge-graph.ts").BridgeGraphIndex;
}

/**
 * `facts_per_scope` bucket (doc 11 §8.1 H1).
 *
 * The trigger is arithmetic, so the ladder is not a display nicety: `>=1M` in a
 * scope sustained for 14 days is H1 itself. Thresholds are the documented
 * ones, upper bound exclusive.
 */
export type FactsPerScopeBucket = "<1k" | "1k-10k" | "10k-100k" | "100k-1M" | ">=1M";

/**
 * Additive `facts_per_scope` reading of one scope or of a scope set: the raw
 * count (`evidence + beliefs + tombstones`, doc 11 §3 and §8.1) plus the bucket
 * it falls into. Derived from counts the reporting route already read, so it
 * adds no query to `GET /v1/graph?mode=stats`.
 */
export interface FactsPerScopeBuckets {
  /** `count(evidence) + count(beliefs) + count(tombstones)` — never a subset. */
  factsCount: number;
  factsBucket: FactsPerScopeBucket;
}

/**
 * Additive zero-syscall operational telemetry (`GET /health`).
 *
 * Every field is an in-process counter read through a getter: no SQL, no
 * syscall, no schema change and no new `CORTEX_*` environment variable
 * (doc 08 §12, doc 11 §8.5). Optional as a whole so a caller that only knows
 * the older `/health` shape keeps type-checking.
 */
export interface OperationalMetrics {
  /** Audit appends this process performed (write-gateway counter). */
  writes: number;
  /** The subset that corrected rather than added (doc 08 §12.1). */
  corrections: number;
  /** `corrections / writes * 100`, two decimals. */
  correctionsPer100Writes: number;
  /**
   * H2's `journal_busy_rate` in **percent of writes**: `busyErrors /
   * totalWrites * 100`. The denominator is write statements only, so a
   * read-heavy process cannot dilute the trigger below the documented
   * `> 0.5 %` threshold.
   */
  journalBusyRate: number;
  /** `SQLITE_BUSY` / `database is locked` errors observed after `busy_timeout`. */
  busyErrors: number;
  /** Statements this process executed (activity, not the H2 denominator). */
  totalStatements: number;
  /** The subset that can contend for the journal (`.run()` + mutating `exec`). */
  totalWrites: number;
  /** `evidenceCount + beliefCount + tombstoneCount` — no extra store walk. */
  totalFacts: number;
}

/**
 * Bounded, read-only cold-start warm-up options (`engine.prewarmScope`).
 *
 * Warm-up materializes the epoch-stamped lazy caches a default-live recall
 * reads on its first call — the live evidence/belief visibility maps, the
 * entity search index and the known-entity dictionary — without any LLM,
 * embedder, network or write. `maxEvidenceRows` / `maxBeliefRows` bound the
 * per-scope memory budget: a scope over budget is skipped with a
 * `skippedReason` instead of being materialized.
 */
export interface PrewarmScopeOptions {
  maxEvidenceRows?: number;
  maxBeliefRows?: number;
  includeEntityIndex?: boolean;
  signal?: AbortSignal;
}

/**
 * Per-scope warm-up result (`engine.prewarmScope`).
 *
 * `warmed` is true only when the visibility maps (and, unless disabled, the
 * entity index) were materialized for the reported `epoch`. A skipped or
 * aborted scope carries `skippedReason` and never throws.
 */
export interface PrewarmScopeResult {
  scopeId: string;
  warmed: boolean;
  skippedReason?: string;
  evidenceRows: number;
  beliefRows: number;
  entityCount: number;
  epoch: number;
  elapsedMs: number;
  phases: { visibilityMs: number; entityIndexMs: number };
}

/** Multi-scope warm-up budget and progress hook (`engine.prewarmScopes`). */
export interface PrewarmScopesOptions extends PrewarmScopeOptions {
  /** Cap on scopes actually warmed (default 16); the rest are skipped. */
  maxScopes?: number;
  /** Optional per-scope completion hook so a daemon can publish live progress. */
  onScopeResult?: (result: PrewarmScopeResult) => void;
}

/** Structured, machine-readable engine failure. */
export class CortexError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = "CortexError";
    this.code = code;
    this.details = details;
  }
}

export function integrityRank(level: IntegrityLevel): number {
  const idx = INTEGRITY_ORDER.indexOf(level);
  return idx === -1 ? INTEGRITY_ORDER.length : idx;
}

/** Equal-or-down propagation: the weakest parent wins. */
export function lowestIntegrity(levels: IntegrityLevel[]): IntegrityLevel {
  if (levels.length === 0) return "agent_derived";
  let lowest = levels[0] as IntegrityLevel;
  for (const level of levels) {
    if (integrityRank(level) > integrityRank(lowest)) lowest = level;
  }
  return lowest;
}

export function standingRank(standing: Standing): number {
  const idx = STANDING_ORDER.indexOf(standing);
  return idx === -1 ? 0 : idx;
}

export function normalizeStandingRank(standing: Standing): number {
  const rank: Record<Standing, number> = {
    retracted: 0,
    proposed: 1,
    corroborated: 2,
    contested: 2,
    accepted: 3,
    superseded: 0,
  };
  return rank[standing] ?? 0;
}
