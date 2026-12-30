/**
 * Wave 52 §4.2 — bounded decision-resolution orchestration for CortexEngine.
 *
 * Opt-in `RecallRequest.resolution` path. When the extension is omitted the
 * ordinary recall pipeline is untouched. This module joins the pure modules:
 *
 *  - `p52-candidates` bounded candidate admission, focused search, reference
 *    follow-up, exact register lookup with 32+1 overflow and telemetry;
 *  - `p52-rules` signed-content reconstruction, authority/approval/coverage
 *    checks, two clocks, replacement/revocation semantics and dissent;
 *  - `p52-excerpts` + `packRecallItems` global packing under `k`/`maxTokens`;
 *  - `p52-spans` final returned-excerpt quote + single-measurement value/unit
 *    coverage (consolidated with `quoteEntailsValueUnit`);
 *  - `p52-authority` real Ed25519 signed `belief.approve` audit verification.
 *
 * All read orchestration is synchronous and write-free. A live state signature
 * and per-ref liveness check run after packing; a concurrent change discards
 * the stale material, retries at most once within the original budget, and on
 * a second change returns an insufficient (withheld) result.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import {
  isBeliefStandingLive,
  isEvidenceStatusVisible,
} from "./internal/visibility-seam.ts";
import { estimateTokensCount } from "./excerpt.ts";
import {
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  authoritySetting,
  decisionContent,
  decisionStatementIssues,
  effectiveAuthorityPolicy,
  validateResolution,
  type DecisionStatementV1,
  type ResolutionAuthorityPolicy,
  type ResolutionSettingPolicy,
} from "./resolution-contract.ts";
import {
  ablationEnabled,
  buildResolutionTelemetry,
  checkResolutionStop,
  followScopedReferences,
  runExactLookup,
  runFocusedSearch,
  selectScopedCandidates,
  type ExactLookupEvent,
  type FocusedVisibleEvidence,
  type ResolutionBudgetReason,
  type ResolutionFetchAblation,
  type ResolutionFetchTelemetry,
  type ResolutionStopSignal,
  type ScopedCandidate,
  type ScopedCandidateInputRecord,
  type ScopedReferenceHit,
  type ScopedReferenceSource,
} from "./p52-candidates.ts";
import {
  packScopedExcerpts,
  type PackedScopedExcerpt,
} from "./p52-excerpts.ts";
import type { RequiredQuote } from "./p52-spans.ts";
import {
  resolveDecisionRules,
  type DecisionBeliefInput,
  type DecisionCoverage,
  type DecisionEvidenceInput,
  type DecisionParentInput,
  type DecisionRulesInput,
  type SignedApprovalSeam,
} from "./p52-rules.ts";
import { quoteEntailsValueUnit } from "./p52-spans.ts";
import {
  AUTHORITY_POLICY_SCHEMA,
  type ApprovalPrincipal,
  type AuthorityMembership,
  type AuthorityPolicy,
  type SettingAuthority,
  type SignedAuditRecord,
} from "./p52-authority.ts";
import { referenceKey, scopedIdentityKey, type ReferenceFamily } from "./p52-refs.ts";
import { extractJoinKeys } from "./join-keys.ts";
import {
  applyRecallVisibilityView,
  buildRecallVisibilityView,
  matchesSourceFilter,
  type RecallVisibilityView,
  type SourceFilter,
} from "./source-filter.ts";
import {
  sanitizeResolutionRequestOptions,
  stampResolutionResult,
  verifyCoverageSnapshot,
  type ResolutionProvenance,
  type ResolutionMode,
  type ResolutionSanitizationDiagnostics,
  type ResolutionSanitizationContext,
  type CoverageSignerPolicy,
} from "./p57-coverage.ts";
import {
  ALL_SCOPES_WILDCARD,
  CortexError,
  RESOLUTION_MISSING_FIELDS,
  RESOLUTION_SCHEMA,
  type AuditEntry,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalRecord,
  type RecallItem,
  type RecallRequest,
  type Resolution,
  type ResolutionCapability,
  type ResolutionConclusion,
  type ResolutionCoverage,
  type ResolutionMissingField,
  type ResolutionReason,
  type ResolutionRegisterConfig,
  type ResolutionRecallAblation,
  type ResolutionRecallHooks,
  type ResolutionRecallOptions,
  type ResolutionRequest,
  type ResolutionState,
  type ResolutionUnsupported,
  type ScopeRecord,
  type SourceRef,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Host seam (implemented by CortexEngine)
// ---------------------------------------------------------------------------

export interface ResolutionHost {
  now(): number;
  listScopes(): ScopeRecord[];
  getScope(id: string): ScopeRecord | undefined;
  listEvidence(scopeId: string, includeRetracted?: boolean, includeArchived?: boolean): EvidenceRecord[];
  listBeliefs(scopeId: string, includeRetracted?: boolean): BeliefRecord[];
  getEvidence(id: string): EvidenceRecord | undefined;
  getBelief(id: string): BeliefRecord | undefined;
  listPrincipals(): PrincipalRecord[];
  auditEntries(): AuditEntry[];
  beliefParents(beliefId: string): Array<{
    parentType: string;
    parentId: string;
    scopeId: string;
  }>;
}

export interface ResolutionRecallResult {
  status: "ok" | "nothing_known";
  items: RecallItem[];
  resolution: Resolution;
  resolvedSubject: string;
  abstentionReason?: string;
  scopesQueried: string[];
  wasMultiRequest: boolean;
  k: number;
  maxTokens: number;
  usedTokens: number;
  fusedCandidates: number;
  candidateIds: string[];
  telemetry?: ResolutionFetchTelemetry;
  /** Provenance stamp produced by ingress sanitization (authoritative vs caller simulation). */
  authoritative?: boolean;
  provenance?: ResolutionProvenance;
  mode?: ResolutionMode;
  diagnostics?: ResolutionSanitizationDiagnostics;
  simulation?: {
    nonAuthoritative: true;
    provenance: "caller_simulation";
    callerOverrides: string[];
  };
}

interface AttemptOutput {
  result: ResolutionRecallResult;
  startSignature: string;
  allowedScopes: string[];
  beliefPayloads: Map<string, string>;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function safeClock(host: ResolutionHost, value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  return Math.trunc(host.now());
}

function orderMissing(fields: Iterable<string>): ResolutionMissingField[] {
  const set = new Set<string>();
  for (const field of fields) {
    if ((RESOLUTION_MISSING_FIELDS as readonly string[]).includes(field)) set.add(field);
  }
  return RESOLUTION_MISSING_FIELDS.filter((field) => set.has(field));
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function normalizeKey(value: string): string {
  return value.trim().replace(/\s+/gu, " ").toLowerCase();
}

function tokenize(value: string): string[] {
  return (normalizeKey(value).match(/[\p{L}\p{N}]+/gu) ?? []).filter((token) => token.length > 0);
}

const STATEMENT_KEYS = new Set([
  "schema",
  "reference",
  "role",
  "subject",
  "setting",
  "value",
  "unit",
  "target",
  "validAt",
  "invalidAt",
]);

function parseStatement(content: string): DecisionStatementV1 | undefined {
  if (typeof content !== "string" || content.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  for (const key of Object.keys(parsed)) {
    if (!STATEMENT_KEYS.has(key)) return undefined;
  }
  const statement = parsed as unknown as DecisionStatementV1;
  if (decisionStatementIssues(statement).length > 0) return undefined;
  try {
    if (decisionContent(statement) !== content) return undefined;
  } catch {
    return undefined;
  }
  return statement;
}

function mergeAblation(
  request: ResolutionRequest,
  options: ResolutionRecallOptions,
): ResolutionRecallAblation {
  const merged: ResolutionRecallAblation = {};
  if (options.ablation !== undefined && isRecord(options.ablation)) {
    Object.assign(merged, options.ablation);
  }
  if (request.ablation !== undefined && isRecord(request.ablation)) {
    Object.assign(merged, request.ablation);
  }
  if (options.ablation !== undefined && !isRecord(options.ablation)) {
    // ignore malformed additive options?
  }
  if (request.ablation !== undefined && !isRecord(request.ablation)) {
    // ignore malformed additive options?
  }
  return merged;
}

function asFetchAblation(ablation: ResolutionRecallAblation): ResolutionFetchAblation {
  return ablation as ResolutionFetchAblation;
}

function sourceFilterAllows(ev: EvidenceRecord, filter: SourceFilter | undefined): boolean {
  if (filter === undefined) return true;
  if (filter.include.length === 0 && filter.exclude.length === 0) return true;
  return matchesSourceFilter(ev.sourceUri, filter);
}

function evidenceRole(ev: EvidenceRecord): string | undefined {
  const meta = ev.metadata;
  return isRecord(meta) && typeof meta.role === "string" ? meta.role : undefined;
}

function evidenceSubject(ev: EvidenceRecord): string | undefined {
  const meta = ev.metadata;
  return isRecord(meta) && typeof meta.subject === "string" ? meta.subject : undefined;
}

function evidenceSetting(ev: EvidenceRecord): string | undefined {
  const meta = ev.metadata;
  return isRecord(meta) && typeof meta.setting === "string" ? meta.setting : undefined;
}

function evidenceInvalidAt(ev: EvidenceRecord): number | undefined {
  const meta = ev.metadata;
  if (isRecord(meta) && typeof meta.invalidAt === "number" && Number.isFinite(meta.invalidAt)) {
    return Math.trunc(meta.invalidAt);
  }
  return undefined;
}

function stateSignature(host: ResolutionHost, allowedScopes: readonly string[]): string {
  const scopes = host
    .listScopes()
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((scope) => ({
      id: scope.id,
      name: scope.name,
      kind: scope.kind,
      resolutionPolicies: scope.resolutionPolicies ?? [],
      resolutionRegisters: scope.resolutionRegisters ?? [],
    }));
  const scopeIds = [...new Set([...host.listScopes().map((scope) => scope.id), ...allowedScopes])].sort();
  const evidence: unknown[] = [];
  const beliefs: unknown[] = [];
  for (const scopeId of scopeIds) {
    const evRows = host.listEvidence(scopeId, true, true).slice().sort((a, b) => a.id.localeCompare(b.id));
    for (const row of evRows) {
      evidence.push([
        row.scopeId,
        row.id,
        row.status,
        row.contentHash,
        row.content === null,
        row.recordedAt,
        row.validAt ?? null,
        row.expiredAt ?? null,
      ]);
    }
    const beliefRows = host
      .listBeliefs(scopeId, true)
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id));
    for (const row of beliefRows) {
      beliefs.push([
        row.scopeId,
        row.id,
        row.standing,
        row.payloadHash,
        row.contentHash,
        row.expiredAt ?? null,
        row.invalidAt ?? null,
        row.recordedAt,
      ]);
    }
  }
  const audit = host
    .auditEntries()
    .map((entry) => [
      entry.seq,
      entry.scopeId,
      entry.entryType,
      entry.targetId ?? null,
      entry.payloadHash,
      entry.entryHash,
      entry.signedBy,
      entry.createdAt,
    ]);
  return sha256Hex(canonicalize({ scopes, evidence, beliefs, audit }));
}

// ---------------------------------------------------------------------------
// Authorization policy / approval seam construction
// ---------------------------------------------------------------------------

function collectPolicies(
  host: ResolutionHost,
  scopes: readonly ScopeRecord[],
  options: ResolutionRecallOptions,
): ResolutionAuthorityPolicy[] {
  const policies: ResolutionAuthorityPolicy[] = [];
  const seen = new Set<string>();
  const push = (policy: ResolutionAuthorityPolicy): void => {
    if (!isRecord(policy)) return;
    const serialized = canonicalize(policy);
    if (seen.has(serialized)) return;
    seen.add(serialized);
    policies.push(policy);
  };
  for (const scope of scopes) {
    for (const policy of scope.resolutionPolicies ?? []) push(policy);
  }
  for (const policy of options.policies ?? []) push(policy);
  return policies;
}

function collectRegisters(
  scopes: readonly ScopeRecord[],
  options: ResolutionRecallOptions,
): Array<{ scopeId: string; config: ResolutionRegisterConfig }> {
  const list: Array<{ scopeId: string; config: ResolutionRegisterConfig }> = [];
  for (const scope of scopes) {
    for (const config of scope.resolutionRegisters ?? []) {
      if (isRecord(config)) list.push({ scopeId: scope.id, config });
    }
  }
  if (Array.isArray(options.registers)) {
    for (const config of options.registers) {
      if (!isRecord(config)) continue;
      const explicitScope = (config as ResolutionRegisterConfig & { scopeId?: unknown }).scopeId;
      if (typeof explicitScope === "string" && explicitScope.length > 0) {
        list.push({ scopeId: explicitScope, config });
      }
    }
  }
  return list;
}

function buildSignedApprovalSeam(
  host: ResolutionHost,
  policies: readonly ResolutionAuthorityPolicy[],
  effective: ResolutionAuthorityPolicy | undefined,
): SignedApprovalSeam {
  const settings: Record<string, SettingAuthority> = {};
  for (const policy of policies) {
    if (!isRecord(policy) || !Array.isArray(policy.settings)) continue;
    for (const rule of policy.settings) {
      if (!isRecord(rule) || typeof rule.setting !== "string") continue;
      const existing = settings[rule.setting] ?? { sources: [], decisionMakers: [] };
      const sources = new Set<string>(existing.sources);
      for (const key of ["defaultSourceScopes", "registerSourceScopes", "decisionScopes"] as const) {
        const list = (rule as unknown as Record<string, unknown>)[key];
        if (Array.isArray(list)) {
          for (const entry of list) if (typeof entry === "string" && entry.length > 0) sources.add(entry);
        }
      }
      const decisionMakers: AuthorityMembership[] = [...existing.decisionMakers];
      const makers = (rule as unknown as Record<string, unknown>).decisionMakerPrincipalIds;
      if (Array.isArray(makers)) {
        for (const principalId of makers) {
          if (typeof principalId !== "string" || principalId.length === 0) continue;
          const grantedAt = isFiniteInt(policy.effectiveFrom) ? policy.effectiveFrom : 0;
          const revokedAt = isFiniteInt(policy.effectiveTo) ? policy.effectiveTo : undefined;
          if (
            !decisionMakers.some(
              (entry) =>
                entry.principalId === principalId &&
                entry.grantedAt === grantedAt &&
                entry.revokedAt === revokedAt,
            )
          ) {
            decisionMakers.push({
              principalId,
              grantedAt,
              ...(revokedAt !== undefined ? { revokedAt } : {}),
            });
          }
        }
      }
      settings[rule.setting] = { sources: [...sources], decisionMakers };
    }
  }
  const policy: AuthorityPolicy = {
    schema: AUTHORITY_POLICY_SCHEMA,
    revision: effective?.revision ?? policies[0]?.revision ?? "unavailable",
    settings,
  };
  const auditEntries: SignedAuditRecord[] = host.auditEntries().map((entry) => ({
    seq: entry.seq,
    scopeId: entry.scopeId,
    entryType: entry.entryType,
    ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
    payloadHash: entry.payloadHash,
    prevHash: entry.prevHash,
    entryHash: entry.entryHash,
    signature: entry.signature,
    signedBy: entry.signedBy,
    createdAt: entry.createdAt,
    ...(entry.metadata !== undefined ? { metadata: entry.metadata } : {}),
  }));
  const principals: ApprovalPrincipal[] = host.listPrincipals().map((principal) => ({
    principalId: principal.principalId,
    kind: principal.kind,
    publicKeyPem: principal.publicKeyPem,
    ...(principal.ownerPrincipalId !== undefined
      ? { ownerPrincipalId: principal.ownerPrincipalId }
      : {}),
  }));
  return { policy, auditEntries, principals };
}

// ---------------------------------------------------------------------------
// Scope resolution (OB-17 fail-closed; generic error, no id disclosure)
// ---------------------------------------------------------------------------

interface ScopeResolutionResult {
  allowedScopes: string[];
  wasMultiRequest: boolean;
}

function authorizedScopeSet(
  effective: ResolutionAuthorityPolicy | undefined,
  settingPolicy: ResolutionSettingPolicy | undefined,
  scopes: readonly ScopeRecord[],
  setting: string,
): Set<string> {
  // Fail closed (OB-17): an absent policy or unconfigured setting authorizes
  // zero scopes, so explicit scope requests throw generic `scope_forbidden`
  // before any lookup (indistinguishable from nonexistent scopes, zero leak).
  const set = new Set<string>();
  if (!effective || !settingPolicy) return set;
  for (const scopeId of [
    ...settingPolicy.defaultSourceScopes,
    ...settingPolicy.registerSourceScopes,
    ...settingPolicy.decisionScopes,
  ]) {
    if (typeof scopeId === "string" && scopeId.length > 0) set.add(scopeId);
  }
  void scopes;
  void setting;
  return set;
}

function resolveScopesForResolution(
  host: ResolutionHost,
  request: RecallRequest,
  authorizedUnion: Set<string> | undefined,
  allowForbiddenFallback: boolean,
): ScopeResolutionResult | undefined {
  const rawScopeId: unknown = request.scopeId;
  const rawScopeIds: unknown = request.scopeIds;
  if (rawScopeId === null) {
    throw new CortexError("invalid_request", "scopeId must be a string");
  }
  if (rawScopeIds === null) {
    throw new CortexError("invalid_request", 'scopeIds must be an array or "*"');
  }
  if (rawScopeId !== undefined && typeof rawScopeId !== "string") {
    throw new CortexError("invalid_request", "scopeId must be a string");
  }
  if (typeof rawScopeId === "string" && rawScopeId.trim().length === 0) {
    throw new CortexError("invalid_request", "scopeId must be a non-empty string");
  }
  if (rawScopeIds !== undefined) {
    if (typeof rawScopeIds === "string" && rawScopeIds !== ALL_SCOPES_WILDCARD) {
      throw new CortexError("invalid_request", 'scopeIds must be an array or "*"');
    }
    if (!Array.isArray(rawScopeIds) && rawScopeIds !== ALL_SCOPES_WILDCARD) {
      throw new CortexError("invalid_request", 'scopeIds must be an array or "*"');
    }
    if (Array.isArray(rawScopeIds) && rawScopeIds.length === 0) {
      throw new CortexError("invalid_request", "scopeIds must not be an empty array");
    }
  }
  const scopeId = typeof rawScopeId === "string" ? rawScopeId : undefined;
  const scopeIds = rawScopeIds as readonly string[] | "*" | undefined;
  if (scopeId !== undefined && scopeIds !== undefined) {
    throw new CortexError(
      "invalid_request",
      "scopeId cannot be combined with scopeIds on a read request",
    );
  }
  const wildcardArray =
    Array.isArray(scopeIds) && scopeIds.some((entry) => entry === ALL_SCOPES_WILDCARD);
  if (wildcardArray && scopeIds.length > 1) {
    throw new CortexError("invalid_request", 'a wildcard scopeIds array must be exactly ["*"]');
  }
  const wildcard =
    scopeIds === ALL_SCOPES_WILDCARD ||
    wildcardArray ||
    scopeId === ALL_SCOPES_WILDCARD;

  if (wildcard || (scopeId === undefined && scopeIds === undefined)) {
    const allIds = host.listScopes().map((scope) => scope.id);
    const filtered =
      authorizedUnion === undefined
        ? allIds
        : allIds.filter((id) => authorizedUnion.has(id));
    return { allowedScopes: filtered, wasMultiRequest: true };
  }

  const explicitIds: string[] = [];
  if (Array.isArray(scopeIds)) {
    const seen = new Set<string>();
    for (const entry of scopeIds) {
      if (!isNonEmptyString(entry)) {
        throw new CortexError("invalid_request", "scopeIds entries must be non-empty strings");
      }
      const trimmed = entry.trim();
      if (seen.has(trimmed)) continue;
      seen.add(trimmed);
      explicitIds.push(trimmed);
    }
  } else if (scopeId !== undefined) {
    explicitIds.push(scopeId.trim());
  }
  for (const id of explicitIds) {
    const exists = host.getScope(id) !== undefined;
    const authorized = authorizedUnion === undefined ? true : authorizedUnion.has(id);
    if (!exists || !authorized) {
      if (allowForbiddenFallback) return undefined;
      // Obligation OB-17: fail closed with no id/count/existence disclosure.
      throw new CortexError("scope_forbidden", "scope is forbidden");
    }
  }
  return {
    allowedScopes: explicitIds,
    wasMultiRequest: Array.isArray(scopeIds),
  };
}

function forbiddenFallbackResult(
  host: ResolutionHost,
  request: RecallRequest,
  subjectRaw: string,
): ResolutionRecallResult {
  const asOfValid = safeClock(host, request.asOfValid);
  const asOfRecorded = safeClock(host, request.asOfRecorded);
  const resolution: Resolution = {
    schema: RESOLUTION_SCHEMA,
    state: "unknown",
    reason: "missing_support",
    asOfValid,
    asOfRecorded,
    policyRevision: "unavailable",
    basis: [],
    alternatives: [],
    missing: orderMissing(["decision"]),
    instruction: false,
  };
  return {
    status: "nothing_known",
    items: [],
    resolution,
    resolvedSubject: subjectRaw,
    abstentionReason: "resolution_unknown",
    scopesQueried: [],
    wasMultiRequest: false,
    k: Math.max(1, Math.min(100, request.k ?? 8)),
    maxTokens: request.maxTokens ?? 2000,
    usedTokens: 0,
    fusedCandidates: 0,
    candidateIds: [],
  };
}

// ---------------------------------------------------------------------------
// Evidence / belief inspection
// ---------------------------------------------------------------------------

interface BeliefInfo {
  belief: BeliefRecord;
  statement: DecisionStatementV1;
  parents: DecisionParentInput[];
  primaryEvidenceId: string;
  primaryQuote: string;
  primaryContentHash: string;
  parentContents: Map<string, string>;
}

function chooseQuoteForParent(
  content: string,
  metadataQuotes: readonly string[],
  statement: DecisionStatementV1,
): string {
  if (content.length === 0) return "";
  const matching = metadataQuotes.filter(
    (quote) => quote.length > 0 && content.includes(quote),
  );
  if (statement.value !== undefined) {
    const decisive = matching.find((quote) =>
      quoteEntailsValueUnit(quote, statement.value, statement.unit),
    );
    if (decisive !== undefined) return decisive;
  } else if (matching.length > 0) {
    return matching[0] as string;
  }
  if (statement.value !== undefined) {
    const segments = content.split(/(?<=[.!?])\s+/u).map((part) => part.trim()).filter(Boolean);
    const segment = segments.find((part) =>
      quoteEntailsValueUnit(part, statement.value, statement.unit),
    );
    if (segment !== undefined) return segment;
  }
  return content;
}

function metadataQuotesOf(belief: BeliefRecord): string[] {
  const raw = belief.metadata?.quotes;
  return Array.isArray(raw)
    ? raw.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function evaluateBeliefs(
  host: ResolutionHost,
  liveBeliefs: ReadonlyArray<{ scopeId: string; belief: BeliefRecord }>,
  activeEvidenceByKey: ReadonlyMap<string, EvidenceRecord>,
  activeEvidenceById: ReadonlyMap<string, EvidenceRecord>,
): Map<string, BeliefInfo> {
  const infos = new Map<string, BeliefInfo>();
  for (const entry of liveBeliefs) {
    const belief = entry.belief;
    const statement = parseStatement(belief.content);
    if (!statement) continue;
    const rows = host
      .beliefParents(belief.id)
      .filter((row) => row.parentType === "evidence")
      .slice()
      .sort((a, b) => a.parentId.localeCompare(b.parentId));
    const metadataQuotes = metadataQuotesOf(belief);
    const gathered: Array<{
      parent: DecisionParentInput;
      content: string;
      entails: boolean;
    }> = [];
    for (const row of rows) {
      const ev =
        activeEvidenceByKey.get(`${belief.scopeId}\u0000${row.parentId}`) ??
        activeEvidenceById.get(row.parentId) ??
        host.getEvidence(row.parentId);
      if (!ev) continue;
      const content = typeof ev.content === "string" ? ev.content : "";
      const quote = chooseQuoteForParent(content, metadataQuotes, statement);
      const entails =
        statement.value === undefined
          ? true
          : quoteEntailsValueUnit(quote, statement.value, statement.unit);
      gathered.push({
        parent: {
          scopeId: ev.scopeId,
          evidenceId: ev.id,
          quote,
          contentHash: ev.contentHash,
        },
        content,
        entails,
      });
    }
    if (gathered.length === 0) continue;
    // The decisive (value/unit-entailing) parent is primary for p52-rules.
    gathered.sort((a, b) => {
      if (a.entails !== b.entails) return a.entails ? -1 : 1;
      return a.parent.evidenceId.localeCompare(b.parent.evidenceId);
    });
    const parents = gathered.map((entry) => entry.parent);
    const parentContents = new Map<string, string>();
    for (const entry of gathered) parentContents.set(entry.parent.evidenceId, entry.content);
    const primary = parents[0] as DecisionParentInput;
    if (!infos.has(belief.id)) {
      infos.set(belief.id, {
        belief,
        statement,
        parents,
        primaryEvidenceId: primary.evidenceId,
        primaryQuote: primary.quote,
        primaryContentHash: primary.contentHash,
        parentContents,
      });
    }
  }
  return infos;
}

function buildBeliefInputs(infos: ReadonlyMap<string, BeliefInfo>): DecisionBeliefInput[] {
  const inputs: DecisionBeliefInput[] = [];
  for (const info of infos.values()) {
    const belief = info.belief;
    const derivedFrom = [...new Set(info.parents.map((parent) => parent.evidenceId))];
    const imported =
      belief.metadata?.imported === true ||
      belief.metadata?.unreviewedImport === true ||
      belief.integrity === "untrusted_external";
    const input: DecisionBeliefInput = {
      id: belief.id,
      scopeId: belief.scopeId,
      kind: belief.kind,
      claimKey: belief.claimKey,
      content: belief.content,
      contentHash: belief.contentHash,
      parents: info.parents,
      derivedFrom,
      standing: belief.standing,
      integrity: belief.integrity,
      authorPrincipalId: belief.authorPrincipalId,
      recordedAt: belief.recordedAt,
      validAt: isFiniteInt(belief.validAt) ? belief.validAt : Number.NaN,
      payloadHash: belief.payloadHash,
      ...(belief.invalidAt !== undefined && isFiniteInt(belief.invalidAt)
        ? { invalidAt: belief.invalidAt }
        : {}),
      ...(belief.builderModel !== undefined ? { builderModel: belief.builderModel } : {}),
      ...(belief.builderEndpoint !== undefined ? { builderEndpoint: belief.builderEndpoint } : {}),
      ...(imported ? { imported: true } : {}),
      ...(belief.metadata !== undefined ? { metadata: belief.metadata } : {}),
    };
    inputs.push(input);
  }
  return inputs;
}

// ---------------------------------------------------------------------------
// Subject binding
// ---------------------------------------------------------------------------

interface SubjectBinding {
  resolvedSubject: string;
  ambiguous: boolean;
}

function bindSubject(
  subjectRaw: string,
  settingPolicy: ResolutionSettingPolicy | undefined,
  activeEvidence: readonly EvidenceRecord[],
  infos: ReadonlyMap<string, BeliefInfo>,
  options: ResolutionRecallOptions,
): SubjectBinding {
  if (subjectRaw.trim().length === 0) {
    return { resolvedSubject: subjectRaw, ambiguous: true };
  }
  const aliases = new Map<string, string>();
  const addAlias = (alias: string, canonical: string): void => {
    const key = normalizeKey(alias);
    if (key.length > 0 && canonical.trim().length > 0) aliases.set(key, canonical.trim());
  };
  for (const [alias, canonical] of Object.entries(settingPolicy?.subjectAliases ?? {})) {
    if (typeof canonical === "string") addAlias(alias, canonical);
  }
  for (const [alias, canonical] of Object.entries(options.aliases ?? {})) {
    if (typeof canonical === "string") addAlias(alias, canonical);
  }
  for (const ev of activeEvidence) {
    const text = typeof ev.content === "string" ? ev.content : "";
    const matches = text.matchAll(
      /Registry alias:\s*([^.\n]+?)\s+is the former name of\s+([^.\n]+?)\s*\./gu,
    );
    for (const match of matches) {
      const alias = match[1];
      const canonical = match[2];
      if (alias !== undefined && canonical !== undefined) addAlias(alias, canonical);
    }
  }
  const aliasCanonical = aliases.get(normalizeKey(subjectRaw));
  if (aliasCanonical !== undefined) {
    return { resolvedSubject: aliasCanonical, ambiguous: false };
  }

  const subjectEntries: Array<{ subject: string; scopeId: string }> = [];
  for (const info of infos.values()) {
    const subject = info.statement.subject;
    if (typeof subject !== "string" || subject === "*") continue;
    subjectEntries.push({ subject, scopeId: info.belief.scopeId });
  }
  const normalizedRequest = normalizeKey(subjectRaw);
  const exact = subjectEntries.filter((entry) => normalizeKey(entry.subject) === normalizedRequest);
  const partial = subjectEntries.filter((entry) => {
    const candidate = normalizeKey(entry.subject);
    return candidate !== normalizedRequest && candidate.includes(normalizedRequest);
  });
  let ambiguous = options.ambiguousSubject === true;
  let resolvedSubject = subjectRaw;
  if (exact.length > 0) {
    const partialKeys = new Set<string>();
    for (const entry of partial) {
      partialKeys.add(`${entry.scopeId}\u0000${normalizeKey(entry.subject)}`);
    }
    if (partialKeys.size >= 2) ambiguous = true;
    if (!ambiguous) resolvedSubject = exact[0]!.subject;
  } else {
    const generalDefault = settingPolicy?.generalDefaultSubjects?.includes(subjectRaw) === true;
    const hasWildcardDefaultForSetting = [...infos.values()].some(
      (info) =>
        info.statement.role === "default" &&
        info.statement.subject === "*" &&
        info.statement.setting === settingPolicy?.setting,
    );
    const requestTokens = new Set(tokenize(subjectRaw));
    const overlapKeys = new Set<string>();
    for (const entry of subjectEntries) {
      const tokens = tokenize(entry.subject);
      if (!tokens.some((token) => requestTokens.has(token))) continue;
      overlapKeys.add(`${entry.scopeId}\u0000${normalizeKey(entry.subject)}`);
    }
    if (!generalDefault && overlapKeys.size > 0) {
      ambiguous = true;
    } else if (!generalDefault && !hasWildcardDefaultForSetting) {
      const mentioned = activeEvidence.some((ev) => {
        if (typeof ev.content !== "string") return false;
        return normalizeKey(ev.content).includes(normalizedRequest);
      });
      if (mentioned) ambiguous = true;
    }
  }
  if (ambiguous) resolvedSubject = subjectRaw;
  return { resolvedSubject, ambiguous };
}

// ---------------------------------------------------------------------------
// Coverage proof building
// ---------------------------------------------------------------------------

interface CoverageBuildInput {
  host: ResolutionHost;
  scopes: readonly ScopeRecord[];
  configs: ReadonlyArray<{ scopeId: string; config: ResolutionRegisterConfig }>;
  requestSetting: string;
  resolvedSubject: string;
  rawSubject: string;
  asOfValid: number;
  asOfRecorded: number;
  effective: ResolutionAuthorityPolicy | undefined;
  settingPolicy: ResolutionSettingPolicy | undefined;
  exactCalled: boolean;
  exactOverflow: boolean;
  matchingEvents: number;
  poolOverflow: boolean;
  sourceFilter: SourceFilter | undefined;
  options: ResolutionRecallOptions;
  activeEvidenceByScope: ReadonlyMap<string, EvidenceRecord[]>;
  activeEvidenceByKey: ReadonlyMap<string, EvidenceRecord>;
  forgottenBeliefSubjects: ReadonlyArray<{
    scopeId: string;
    subject: string;
    setting: string;
    role: string;
  }>;
}

function registerRevision(
  config: ResolutionRegisterConfig,
  method: "register" | "snapshot",
  asOfValid: number,
  asOfRecorded: number,
  resolvedSubject: string,
): string {
  if (
    isRecord(config.revisionBySubject) &&
    typeof (config.revisionBySubject as Record<string, unknown>)[resolvedSubject] === "string"
  ) {
    const value = (config.revisionBySubject as Record<string, unknown>)[resolvedSubject];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  if (Array.isArray(config.revisions) && config.revisions.length > 0) {
    const clock = method === "snapshot" ? asOfValid : asOfRecorded;
    const applicable = config.revisions
      .filter(
        (entry) =>
          isRecord(entry) &&
          typeof entry.revision === "string" &&
          entry.revision.trim().length > 0 &&
          isFiniteInt(entry.from) &&
          entry.from <= clock &&
          (entry.to === undefined || (isFiniteInt(entry.to) && clock < entry.to)),
      )
      .slice()
      .sort((a, b) => (b.from as number) - (a.from as number));
    if (applicable[0] !== undefined) return applicable[0].revision;
  }
  return config.revision;
}

function buildCoverage(
  input: CoverageBuildInput,
): DecisionCoverage | undefined {
  const {
    host,
    configs,
    requestSetting,
    resolvedSubject,
    rawSubject,
    asOfValid,
    asOfRecorded,
    exactCalled,
    exactOverflow,
    matchingEvents,
    poolOverflow,
    sourceFilter,
  } = input;
  const witnesses: DecisionCoverage[] = [];
  for (const { scopeId, config } of configs) {
    if (!isRecord(config)) continue;
    if (
      Array.isArray(config.settings) &&
      config.settings.length > 0 &&
      !config.settings.includes(requestSetting)
    ) {
      continue;
    }
    if (Array.isArray(config.subjects) && config.subjects.length > 0) {
      const allowedSubjects = new Set(config.subjects.map((entry) => normalizeKey(String(entry))));
      if (
        !allowedSubjects.has(normalizeKey(resolvedSubject)) &&
        !allowedSubjects.has(normalizeKey(rawSubject)) &&
        !allowedSubjects.has("*")
      ) {
        continue;
      }
    }
    const method: "register" | "snapshot" = config.method === "snapshot" ? "snapshot" : "register";
    const revision = registerRevision(config, method, asOfValid, asOfRecorded, resolvedSubject);
    const feedState = config.feedState ?? "current";
    const configured =
      (config.authorized ?? true) &&
      (config.configured ?? true);
    const partialSync =
      config.partialSync ?? (feedState === "partial" || feedState === "interrupted");
    const missingFeeds = config.missingFeeds ?? feedState === "missing";
    const consistent = config.consistent ?? true;

    let filteredRequiredRecords = config.filteredRequiredRecords ?? false;
    if (sourceFilter !== undefined && (sourceFilter.include.length > 0 || sourceFilter.exclude.length > 0)) {
      const scopeEvidence = input.activeEvidenceByScope.get(scopeId) ?? [];
      for (const ev of scopeEvidence) {
        const metaSubject = evidenceSubject(ev);
        const metaSetting = evidenceSetting(ev);
        if (metaSetting !== undefined && metaSetting !== requestSetting) continue;
        if (
          metaSubject !== undefined &&
          metaSubject !== "*" &&
          normalizeKey(metaSubject) !== normalizeKey(resolvedSubject)
        ) {
          continue;
        }
        if (!sourceFilterAllows(ev, sourceFilter)) {
          filteredRequiredRecords = true;
          break;
        }
      }
    }

    let changedSince = config.changedSince ?? false;
    if (!changedSince) {
      const allRows = host.listEvidence(scopeId, true, true);
      if (
        allRows.some(
          (row) =>
            row.status === "retracted" ||
            row.content === null ||
            (typeof row.content === "string" && sha256Hex(row.content) !== row.contentHash),
        )
      ) {
        changedSince = true;
      }
      if (
        input.forgottenBeliefSubjects.some(
          (entry) => entry.scopeId === scopeId && entry.setting === requestSetting,
        )
      ) {
        changedSince = true;
      }
    }

    const truncated = (config.truncated ?? false) || poolOverflow;
    const overflowed =
      (config.overflowed ?? false) ||
      (method === "register" && exactCalled && (exactOverflow || matchingEvents > 32));
    const subjectForProof = resolvedSubject.trim().length > 0 ? resolvedSubject : rawSubject;
    if (method === "snapshot") {
      const coveredFrom = isFiniteInt(config.coveredFrom) ? config.coveredFrom : 0;
      const cryptoConfig = config as unknown as Record<string, unknown>;
      const coveredTo = isFiniteInt(config.coveredTo)
        ? config.coveredTo
        : isFiniteInt(cryptoConfig["coveredUntil"])
          ? (cryptoConfig["coveredUntil"] as number)
          : coveredFrom;
      // A declarative `signed: true` boolean is never cryptographic proof:
      // signed defaults false unless Ed25519 verification succeeds against a
      // registered principal authorized by the scope policy.
      let signed = false;
      const principals = host.listPrincipals().map((principal) => ({
        principalId: principal.principalId,
        publicKeyPem: principal.publicKeyPem,
        kind: principal.kind,
      }));
      const signerPolicy =
        (input.effective as unknown as CoverageSignerPolicy | undefined) ??
        (input.settingPolicy as unknown as CoverageSignerPolicy | undefined);
      if (signerPolicy !== undefined) {
        const proofCandidate: Record<string, unknown> = {
          ...cryptoConfig,
          ...(isNonEmptyString(cryptoConfig["registerId"])
            ? {}
            : isNonEmptyString(config.sourceId)
              ? { registerId: config.sourceId }
              : {}),
          ...(isNonEmptyString(cryptoConfig["subject"]) ? {} : { subject: subjectForProof }),
          ...(isNonEmptyString(cryptoConfig["setting"]) ? {} : { setting: requestSetting }),
        };
        const proofScopeId = isNonEmptyString(cryptoConfig["scopeId"])
          ? cryptoConfig["scopeId"]
          : undefined;
        const verified = verifyCoverageSnapshot(proofCandidate, {
          principals,
          policy: signerPolicy,
          setting: requestSetting,
          expectedSubject: subjectForProof,
          expectedSetting: requestSetting,
          ...(isNonEmptyString(config.sourceId) ? { registerId: config.sourceId } : {}),
          ...(proofScopeId === "scope:unscoped" ? {} : { allowedScopes: [scopeId] }),
          expectedRevision: revision,
          asOfValid,
          asOfRecorded,
          requireExhaustive: true,
        });
        signed = verified.ok === true && verified.signed === true;
      }
      witnesses.push({
        proof: {
          method: "snapshot",
          scopeId,
          revision,
          subject: subjectForProof,
          setting: requestSetting,
          asOfValid,
          signed,
          authorized: configured,
          coveredFrom,
          coveredTo,
          truncated,
          overflowed,
          partialSync,
          stale: config.stale ?? false,
          missingFeeds,
          unresolvedGaps: config.unresolvedGaps ?? false,
          scopeRestricted: config.scopeRestricted ?? false,
          filteredRequiredRecords,
          changedSince,
        },
        allowedScopes: undefined,
      } as DecisionCoverage);
    } else {
      witnesses.push({
        proof: {
          method: "register",
          scopeId,
          revision,
          subject: subjectForProof,
          setting: requestSetting,
          asOfValid,
          lookup: "exhaustive_allowed",
          authorized: configured,
          consistent,
          exhaustive: (config.exhaustive ?? true) && exactCalled,
          truncated,
          overflowed,
          partialSync,
          stale: config.stale ?? false,
          missingFeeds,
          unresolvedGaps: config.unresolvedGaps ?? false,
          scopeRestricted: config.scopeRestricted ?? false,
          filteredRequiredRecords,
          changedSince,
          matchingEvents: exactCalled ? matchingEvents : 0,
        },
        allowedScopes: undefined,
      } as DecisionCoverage);
    }
  }
  const extra = input.options.coverage;
  if (extra !== undefined) {
    if (Array.isArray(extra)) witnesses.push(...(extra as DecisionCoverage[]));
    else witnesses.push(extra as DecisionCoverage);
  }
  if (witnesses.length === 0) return undefined;
  return witnesses;
}

// ---------------------------------------------------------------------------
// Candidate pool helpers
// ---------------------------------------------------------------------------

function candidateToInput(candidate: ScopedCandidate, projectId: string): ScopedCandidateInputRecord {
  return {
    projectId,
    scopeId: candidate.scopeId,
    evidenceId: candidate.evidenceId,
    content: candidate.content,
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    visible: true,
    erased: false,
    stage: candidate.stage,
    ...(candidate.contentHash !== undefined ? { contentHash: candidate.contentHash } : {}),
    ...(candidate.quote !== undefined ? { quote: candidate.quote } : {}),
    ...(candidate.beliefId !== undefined ? { beliefId: candidate.beliefId } : {}),
    ...(candidate.approvalAuditHash !== undefined
      ? { approvalAuditHash: candidate.approvalAuditHash }
      : {}),
    ...(candidate.subject !== undefined ? { subject: candidate.subject } : {}),
    ...(candidate.setting !== undefined ? { setting: candidate.setting } : {}),
    ...(candidate.validAt !== undefined ? { validAt: candidate.validAt } : {}),
    ...(candidate.invalidAt !== undefined ? { invalidAt: candidate.invalidAt } : {}),
    ...(candidate.recordedAt !== undefined ? { recordedAt: candidate.recordedAt } : {}),
  };
}

function quoteSurvivesInPack(
  packItems: readonly PackedScopedExcerpt[],
  ref: { scopeId: string; evidenceId: string; contentHash?: string; quote: string },
): boolean {
  return packItems.some(
    (item) =>
      item.scopeId === ref.scopeId &&
      item.evidenceId === ref.evidenceId &&
      item.content.includes(ref.quote) &&
      (ref.contentHash === undefined ||
        item.contentHash === undefined ||
        item.contentHash === ref.contentHash),
  );
}

function sourceRefSurvives(packItems: readonly PackedScopedExcerpt[], ref: SourceRef): boolean {
  return quoteSurvivesInPack(packItems, ref);
}

function filteredRefs(
  packItems: readonly PackedScopedExcerpt[],
  refs: readonly SourceRef[],
): SourceRef[] {
  const seen = new Set<string>();
  const out: SourceRef[] = [];
  for (const ref of refs) {
    if (!sourceRefSurvives(packItems, ref)) continue;
    const key = [
      ref.scopeId,
      ref.evidenceId,
      ref.contentHash,
      ref.quote,
      ref.beliefId ?? "",
      ref.approvalAuditHash ?? "",
    ].join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
  }
  return out;
}

function requiredQuoteForRef(
  ref: SourceRef,
  id: string,
  infos: ReadonlyMap<string, BeliefInfo>,
  activeEvidenceByKey: ReadonlyMap<string, EvidenceRecord>,
): RequiredQuote {
  const info = ref.beliefId !== undefined ? infos.get(ref.beliefId) : undefined;
  const ev = activeEvidenceByKey.get(`${ref.scopeId}\u0000${ref.evidenceId}`);
  const isPrimary = info !== undefined && info.primaryEvidenceId === ref.evidenceId;
  const quote: RequiredQuote = {
    id,
    quote: ref.quote,
    scopeId: ref.scopeId,
    evidenceId: ref.evidenceId,
    contentHash: ref.contentHash,
    ...(ref.beliefId !== undefined ? { beliefId: ref.beliefId } : {}),
    ...(isPrimary && info !== undefined
      ? {
          ...(info.statement.value !== undefined ? { value: info.statement.value } : {}),
          ...(info.statement.unit !== undefined ? { unit: info.statement.unit } : {}),
        }
      : {}),
    ...(ev?.content !== null && typeof ev?.content === "string"
      ? { sourceContent: ev.content }
      : {}),
  };
  return quote;
}

function lexicalOverlap(query: string, content: string): number {
  const queryTokens = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])];
  if (queryTokens.length === 0) return 0;
  const lower = content.toLowerCase();
  let hits = 0;
  for (const token of queryTokens) if (lower.includes(token)) hits += 1;
  return hits / queryTokens.length;
}

function resolutionStatus(state: ResolutionState, itemsCount: number): "ok" | "nothing_known" {
  if (state === "unknown") return "nothing_known";
  if (state === "partial" && itemsCount === 0) return "nothing_known";
  return "ok";
}

function buildPackedItems(
  host: ResolutionHost,
  packItems: readonly PackedScopedExcerpt[],
  scoreByKey: ReadonlyMap<string, number>,
): RecallItem[] {
  const items: RecallItem[] = [];
  for (const packed of packItems) {
    const ev = host.getEvidence(packed.evidenceId);
    if (!ev || ev.scopeId !== packed.scopeId || ev.status !== "active") continue;
    const key = scopedIdentityKey({ scopeId: packed.scopeId, evidenceId: packed.evidenceId });
    const item: RecallItem = {
      id: packed.evidenceId,
      type: "evidence",
      scopeId: packed.scopeId,
      score: scoreByKey.get(key) ?? 1,
      content: packed.content,
      instruction: false,
      contentHash: packed.contentHash ?? ev.contentHash,
      integrity: ev.integrity,
      recordedAt: ev.recordedAt,
    };
    if (ev.sourceUri !== undefined) item.sourceUri = ev.sourceUri;
    if (isFiniteInt(ev.validAt)) item.validAt = ev.validAt;
    const invalidAt = evidenceInvalidAt(ev);
    if (invalidAt !== undefined) item.invalidAt = invalidAt;
    items.push(item);
  }
  return items;
}

// ---------------------------------------------------------------------------
// Live recheck
// ---------------------------------------------------------------------------

function liveRefsOk(
  host: ResolutionHost,
  result: ResolutionRecallResult,
  beliefPayloads: ReadonlyMap<string, string>,
): boolean {
  const refs = [...result.resolution.basis, ...result.resolution.alternatives];
  for (const ref of refs) {
    const ev = host.getEvidence(ref.evidenceId);
    if (
      !ev ||
      ev.scopeId !== ref.scopeId ||
      !isEvidenceStatusVisible(ev.status) ||
      typeof ev.content !== "string" ||
      sha256Hex(ev.content) !== ref.contentHash ||
      !ev.content.includes(ref.quote)
    ) {
      return false;
    }
    if (ref.beliefId !== undefined) {
      const belief = host.getBelief(ref.beliefId);
      if (
        !belief ||
        belief.scopeId !== ref.scopeId ||
        !isBeliefStandingLive(belief.standing)
      ) {
        return false;
      }
      const expected = beliefPayloads.get(ref.beliefId);
      if (expected !== undefined && belief.payloadHash !== expected) return false;
    }
    if (ref.approvalAuditHash !== undefined) {
      const found = host
        .auditEntries()
        .some(
          (entry) =>
            entry.entryHash === ref.approvalAuditHash &&
            entry.entryType === "belief.approve" &&
            (ref.beliefId === undefined || entry.targetId === ref.beliefId),
        );
      if (!found) return false;
    }
  }
  for (const item of result.items) {
    const ev = host.getEvidence(item.id);
    if (
      !ev ||
      ev.scopeId !== item.scopeId ||
      !isEvidenceStatusVisible(ev.status) ||
      ev.contentHash !== item.contentHash
    ) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// One resolution attempt
// ---------------------------------------------------------------------------

function computeAttempt(
  host: ResolutionHost,
  request: RecallRequest,
  resolutionRequest: ResolutionRequest,
  options: ResolutionRecallOptions,
  attempt: number,
): AttemptOutput | undefined {
  const rawSubject = typeof resolutionRequest.subject === "string" ? resolutionRequest.subject : "";
  const requestSetting =
    typeof resolutionRequest.setting === "string" ? resolutionRequest.setting.trim() : "";
  const subjectRaw = rawSubject.trim();
  const asOfValid = safeClock(host, request.asOfValid);
  const asOfRecorded = safeClock(host, request.asOfRecorded);
  const query = typeof request.query === "string" ? request.query : "";
  const k = Math.max(1, Math.min(100, isFiniteInt(request.k) ? request.k : 8));
  const maxTokens = Number.isFinite(request.maxTokens) ? Math.max(0, request.maxTokens as number) : 2000;
  const ablation = mergeAblation(resolutionRequest, options);
  const fetchAblation = asFetchAblation(ablation);
  const startedAtMs = host.now();
  const hooks: ResolutionRecallHooks | undefined = options.hooks;
  const stopSignal: ResolutionStopSignal =
    options.signal !== undefined
      ? options.signal
      : {
          ...(typeof options.deadlineAt === "number" && Number.isFinite(options.deadlineAt)
            ? { deadlineAt: options.deadlineAt }
            : {}),
          now: () => host.now(),
        };
  const stopped = checkResolutionStop(stopSignal, fetchAblation);

  const scopes = host.listScopes();
  const policies = collectPolicies(host, scopes, options);
  const effective = effectiveAuthorityPolicy(policies, asOfRecorded);
  const settingPolicy =
    effective === undefined || requestSetting.length === 0
      ? undefined
      : authoritySetting(effective, requestSetting);
  const authorizedUnion = authorizedScopeSet(effective, settingPolicy, scopes, requestSetting);
  const scopeInfo = resolveScopesForResolution(
    host,
    request,
    authorizedUnion,
    attempt > 0,
  );
  if (scopeInfo === undefined) return undefined;
  const allowedScopes = scopeInfo.allowedScopes;
  const allowedScopeSet = new Set(allowedScopes);
  const startSignature = stateSignature(host, allowedScopes);
  const projectId = isNonEmptyString(options.projectId) ? options.projectId : "cortex:local";
  const sourceFilter = request.sourceFilter;

  // ---- Gather visible evidence and beliefs -------------------------------
  const activeEvidence: EvidenceRecord[] = [];
  const activeEvidenceByScope = new Map<string, EvidenceRecord[]>();
  const activeEvidenceByKey = new Map<string, EvidenceRecord>();
  const activeEvidenceById = new Map<string, EvidenceRecord>();
  const forgottenEvidenceIds = new Set<string>();
  for (const scopeId of allowedScopes) {
    const active = host.listEvidence(scopeId, false, false);
    const list: EvidenceRecord[] = [];
    for (const ev of active) {
      if (!isEvidenceStatusVisible(ev.status)) continue;
      if (typeof ev.content !== "string") {
        forgottenEvidenceIds.add(ev.id);
        continue;
      }
      activeEvidence.push(ev);
      list.push(ev);
      activeEvidenceByKey.set(`${scopeId}\u0000${ev.id}`, ev);
      if (!activeEvidenceById.has(ev.id)) activeEvidenceById.set(ev.id, ev);
    }
    activeEvidenceByScope.set(scopeId, list);
    const allRows = host.listEvidence(scopeId, true, true);
    for (const row of allRows) {
      if (row.status === "retracted" || row.content === null) forgottenEvidenceIds.add(row.id);
    }
  }

  const liveBeliefs: Array<{ scopeId: string; belief: BeliefRecord }> = [];
  const forgottenBeliefIds = new Set<string>();
  const forgottenBeliefSubjects: Array<{
    scopeId: string;
    subject: string;
    setting: string;
    role: string;
  }> = [];
  for (const scopeId of allowedScopes) {
    for (const belief of host.listBeliefs(scopeId, false)) {
      if (!isBeliefStandingLive(belief.standing)) continue;
      liveBeliefs.push({ scopeId, belief });
    }
    for (const belief of host.listBeliefs(scopeId, true)) {
      if (!isBeliefStandingLive(belief.standing)) {
        forgottenBeliefIds.add(belief.id);
        const statement = parseStatement(belief.content);
        if (statement) {
          forgottenBeliefSubjects.push({
            scopeId,
            subject: statement.subject,
            setting: statement.setting,
            role: statement.role,
          });
        }
      }
    }
  }
  const infos = evaluateBeliefs(host, liveBeliefs, activeEvidenceByKey, activeEvidenceById);

  // ---- Subject binding ----------------------------------------------------
  const binding = bindSubject(subjectRaw, settingPolicy, activeEvidence, infos, options);
  const resolvedSubject = binding.resolvedSubject;
  const ambiguousSubject = binding.ambiguous;

  // ---- Evidence/belief rule inputs ---------------------------------------
  const evidenceInputs: DecisionEvidenceInput[] = activeEvidence.map((ev) => {
    const invalidAt = evidenceInvalidAt(ev);
    return {
      id: ev.id,
      scopeId: ev.scopeId,
      content: typeof ev.content === "string" ? ev.content : "",
      contentHash: ev.contentHash,
      recordedAt: ev.recordedAt,
      ...(isFiniteInt(ev.validAt) ? { validAt: ev.validAt } : {}),
      ...(invalidAt !== undefined ? { invalidAt } : {}),
      status: "active",
      ...(ev.sourceUri !== undefined ? { sourceUri: ev.sourceUri } : {}),
      sourceClass: ev.sourceClass,
    };
  });
  const beliefInputs = buildBeliefInputs(infos);
  const beliefPayloads = new Map<string, string>();
  for (const info of infos.values()) beliefPayloads.set(info.belief.id, info.belief.payloadHash);
  const seam = buildSignedApprovalSeam(host, policies, effective);

  // ---- Initial scoped candidate pool -------------------------------------
  const evidenceMetaByKey = new Map<string, { subject?: string; setting?: string; role?: string }>();
  for (const ev of activeEvidence) {
    const subject = evidenceSubject(ev);
    const setting = evidenceSetting(ev);
    const role = evidenceRole(ev);
    evidenceMetaByKey.set(`${ev.scopeId}\u0000${ev.id}`, {
      ...(subject !== undefined ? { subject } : {}),
      ...(setting !== undefined ? { setting } : {}),
      ...(role !== undefined ? { role } : {}),
    });
  }
  for (const info of infos.values()) {
    for (const parent of info.parents) {
      const key = `${parent.scopeId}\u0000${parent.evidenceId}`;
      const current = evidenceMetaByKey.get(key) ?? {};
      if (current.subject === undefined && info.statement.subject !== undefined) {
        current.subject = info.statement.subject;
      }
      if (current.setting === undefined && info.statement.setting !== undefined) {
        current.setting = info.statement.setting;
      }
      evidenceMetaByKey.set(key, current);
    }
  }
  const baseCandidates: ScopedCandidateInputRecord[] = activeEvidence.map((ev) => {
    const meta = evidenceMetaByKey.get(`${ev.scopeId}\u0000${ev.id}`) ?? {};
    return {
      projectId,
      scopeId: ev.scopeId,
      evidenceId: ev.id,
      content: typeof ev.content === "string" ? ev.content : "",
      live: true,
      authorized: true,
      owned: true,
      filterMatched: sourceFilterAllows(ev, sourceFilter),
      visible: true,
      erased: false,
      stage: "merged_search",
      contentHash: ev.contentHash,
      recordedAt: ev.recordedAt,
      ...(meta.subject !== undefined ? { subject: meta.subject } : {}),
      ...(meta.setting !== undefined && meta.setting !== "*" ? { setting: meta.setting } : {}),
    };
  });
  const selectSubject =
    resolvedSubject.trim().length > 0 ? resolvedSubject : subjectRaw.trim().length > 0 ? subjectRaw : "*";
  const selectSetting = requestSetting.length > 0 ? requestSetting : "*";
  const initialPool = selectScopedCandidates({
    projectId,
    authorizedScopes: allowedScopes,
    subject: selectSubject,
    setting: selectSetting,
    asOfValid,
    asOfRecorded,
    ...(Array.isArray(options.allowedEvidenceIds)
      ? { allowedEvidenceIds: options.allowedEvidenceIds }
      : {}),
    candidates: baseCandidates,
    ablation: fetchAblation,
  });
  let selectedCandidates = initialPool.candidates;
  let poolOverflow = initialPool.poolOverflow;

  // ---- Exact register lookup (separate from similarity ranking) ----------
  const exactEvents: ExactLookupEvent[] = [];
  for (const info of infos.values()) {
    const statement = info.statement;
    const key = `${info.belief.scopeId}\u0000${info.primaryEvidenceId}`;
    const ev = activeEvidenceByKey.get(key) ?? activeEvidenceById.get(info.primaryEvidenceId);
    if (!ev) continue;
    exactEvents.push({
      projectId,
      scopeId: ev.scopeId,
      evidenceId: ev.id,
      subject: statement.subject,
      setting: statement.setting,
      reference: statement.reference,
      role: statement.role,
      ...(statement.value !== undefined ? { value: statement.value } : {}),
      ...(statement.unit !== undefined ? { unit: statement.unit } : {}),
      ...(statement.target !== undefined ? { target: statement.target } : {}),
      validAt: statement.validAt,
      ...(statement.invalidAt !== undefined ? { invalidAt: statement.invalidAt } : {}),
      recordedAt: info.belief.recordedAt,
      live: true,
      authorized: allowedScopeSet.has(info.belief.scopeId),
      owned: true,
      filterMatched: sourceFilterAllows(ev, sourceFilter),
      visible: true,
      erased: false,
      contentHash: ev.contentHash,
      quote: info.primaryQuote,
      beliefId: info.belief.id,
    });
  }
  exactEvents.sort(
    (a, b) =>
      a.scopeId.localeCompare(b.scopeId) ||
      a.evidenceId.localeCompare(b.evidenceId) ||
      (a.beliefId ?? "").localeCompare(b.beliefId ?? ""),
  );
  const matchingExactCount = exactEvents.filter((event) => {
    if (!event.live || !event.authorized || !event.owned || !event.filterMatched) return false;
    if (event.projectId !== projectId) return false;
    if (event.scopeId !== undefined && !allowedScopeSet.has(event.scopeId)) return false;
    if (event.subject.trim() !== resolvedSubject.trim()) return false;
    if (event.setting.trim() !== requestSetting) return false;
    if (event.invalidAt !== undefined && event.invalidAt <= event.validAt) return false;
    if (asOfValid < event.validAt) return false;
    if (event.invalidAt !== undefined && asOfValid >= event.invalidAt) return false;
    if (asOfRecorded < event.recordedAt) return false;
    return true;
  }).length;
  const exactResult = runExactLookup(
    {
      projectId,
      authorizedScopes: allowedScopes,
      subject: selectSubject,
      setting: requestSetting,
      asOfValid,
      asOfRecorded,
      ...(Array.isArray(options.allowedEvidenceIds)
        ? { allowedEvidenceIds: options.allowedEvidenceIds }
        : {}),
      signal: stopSignal,
      ablation: fetchAblation,
    },
    hooks?.exactLookupSeam ?? (() => ({ events: exactEvents })),
  );
  const exactCalled = exactResult.called;
  const exactOverflow = exactResult.overflow || (exactCalled && matchingExactCount > 32);

  // ---- Coverage witnesses -------------------------------------------------
  const configs = collectRegisters(scopes, options);
  const coverageInputBase: CoverageBuildInput = {
    host,
    scopes,
    configs,
    requestSetting,
    resolvedSubject,
    rawSubject: subjectRaw,
    asOfValid,
    asOfRecorded,
    effective,
    settingPolicy,
    exactCalled,
    exactOverflow,
    matchingEvents: exactCalled ? matchingExactCount : 0,
    poolOverflow,
    sourceFilter,
    options,
    activeEvidenceByScope,
    activeEvidenceByKey,
    forgottenBeliefSubjects,
  };
  let coverage = buildCoverage(coverageInputBase);

  // ---- Policy revision ----------------------------------------------------
  const policyRevision = effective?.revision ?? "unavailable";
  const rulesBase = (cov: DecisionCoverage | undefined): DecisionRulesInput => ({
    request: { subject: resolvedSubject, setting: requestSetting },
    asOfValid,
    asOfRecorded,
    allowedScopes,
    policies,
    beliefs: beliefInputs,
    evidence: evidenceInputs,
    ...(cov !== undefined ? { coverage: cov } : {}),
    ...(ambiguousSubject ? { ambiguousSubject: true } : {}),
    signedApprovals: seam,
    forgottenEvidenceIds: [...forgottenEvidenceIds],
    forgottenBeliefIds: [...forgottenBeliefIds],
  });
  let pre = resolveDecisionRules(rulesBase(coverage));

  // ---- One focused policy search + one batched reference follow-up -------
  const visibleEvidenceForFocus: FocusedVisibleEvidence[] = selectedCandidates.map((candidate) => ({
    projectId,
    scopeId: candidate.scopeId,
    evidenceId: candidate.evidenceId,
    text: candidate.content,
    live: true,
    authorized: true,
    owned: true,
    filterMatched: true,
    visible: true,
    erased: false,
  }));
  let focusedHits: ScopedCandidate[] = [];
  const missingFacet =
    !effective || !settingPolicy
      ? "policy"
      : pre.missing.includes("policy")
        ? "policy"
        : pre.missing.includes("approval")
          ? "approval"
          : pre.missing.includes("decision") && exactResult.events.length === 0
            ? "decision"
            : "";
  if (
    !stopped.stopped &&
    missingFacet.length > 0 &&
    ablationEnabled(fetchAblation, "focusedSearch")
  ) {
    const focusedResult = runFocusedSearch(
      {
        projectId,
        authorizedScopes: allowedScopes,
        subject: selectSubject,
        setting: requestSetting,
        asOfValid,
        asOfRecorded,
        missingFacet,
        visibleEvidence: visibleEvidenceForFocus,
        ...(Array.isArray(options.allowedEvidenceIds)
          ? { allowedEvidenceIds: options.allowedEvidenceIds }
          : {}),
        signal: stopSignal,
        ablation: fetchAblation,
      },
      hooks?.focusedSearchSeam ??
        ((query) => {
          const hits: ScopedCandidateInputRecord[] = [];
          const lowerTerms = query.terms.map((term) => term.toLowerCase());
          for (const candidate of baseCandidates) {
            if (candidate.live !== true || candidate.authorized !== true) continue;
            if (!allowedScopeSet.has(candidate.scopeId)) continue;
            if (candidate.filterMatched !== true) continue;
            const lower = candidate.content.toLowerCase();
            if (!lowerTerms.some((term) => lower.includes(term))) continue;
            hits.push({ ...candidate, stage: "focused_search" });
            if (hits.length >= 40) break;
          }
          return hits;
        }),
    );
    focusedHits = focusedResult.hits;
  }

  let referenceHits: ScopedCandidate[] = [];
  const referenceSources: ScopedReferenceSource[] = selectedCandidates.map((candidate) => {
    const ev = activeEvidenceByKey.get(`${candidate.scopeId}\u0000${candidate.evidenceId}`);
    const metaRef = isRecord(ev?.metadata) && typeof ev.metadata.ref === "string"
      ? ev.metadata.ref
      : undefined;
    return {
      projectId,
      scopeId: candidate.scopeId,
      evidenceId: candidate.evidenceId,
      text: candidate.content,
      ...(metaRef !== undefined ? { ref: metaRef } : {}),
      live: true,
      authorized: true,
      owned: true,
      filterMatched: true,
      visible: true,
      erased: false,
    };
  });
  if (
    !stopped.stopped &&
    ablationEnabled(fetchAblation, "referenceFollowup")
  ) {
    const refResult = followScopedReferences(
      {
        projectId,
        authorizedScopes: allowedScopes,
        subject: selectSubject,
        setting: requestSetting,
        asOfValid,
        asOfRecorded,
        ...(Array.isArray(options.allowedEvidenceIds)
          ? { allowedEvidenceIds: options.allowedEvidenceIds }
          : {}),
        sources: referenceSources,
        signal: stopSignal,
        ablation: fetchAblation,
      },
      hooks?.referenceLookupSeam ??
        ((queries) => {
          const hits: ScopedReferenceHit[] = [];
          for (const query of queries) {
            for (const ev of activeEvidence) {
              const content = typeof ev.content === "string" ? ev.content : "";
              const meta = evidenceMetaByKey.get(`${ev.scopeId}\u0000${ev.id}`) ?? {};
              const explicit =
                isRecord(ev.metadata) && typeof ev.metadata.ref === "string"
                  ? ev.metadata.ref.trim()
                  : undefined;
              const mentions = extractJoinKeys(content);
              const matches =
                mentions.some(
                  (mention) =>
                    referenceKey(mention.family as ReferenceFamily, mention.normalized) === query.key,
                ) ||
                (explicit !== undefined &&
                  (referenceKey("reference", explicit) === query.key ||
                    extractJoinKeys(explicit).some(
                      (mention) =>
                        referenceKey(mention.family as ReferenceFamily, mention.normalized) ===
                        query.key,
                    )));
              if (!matches) continue;
              const validAt = isFiniteInt(ev.validAt) ? ev.validAt : 0;
              const invalidAt = evidenceInvalidAt(ev);
              const subject = meta.subject ?? selectSubject;
              hits.push({
                family: query.family,
                normalized: query.normalized,
                projectId,
                scopeId: ev.scopeId,
                evidenceId: ev.id,
                subject,
                setting: meta.setting ?? requestSetting,
                validAt,
                ...(invalidAt !== undefined ? { invalidAt } : {}),
                recordedAt: ev.recordedAt,
                contentHash: ev.contentHash,
                quote: content,
                live: true,
                authorized: true,
                owned: true,
                filterMatched: sourceFilterAllows(ev, sourceFilter),
                visible: true,
                erased: false,
              });
              if (hits.length >= 40) break;
            }
            if (hits.length >= 40) break;
          }
          return hits;
        }),
    );
    for (const hit of refResult.hits) {
      const ev =
        activeEvidenceByKey.get(`${hit.scopeId}\u0000${hit.evidenceId}`) ??
        activeEvidenceById.get(hit.evidenceId);
      if (!ev || typeof ev.content !== "string") continue;
      referenceHits.push({
        projectId: hit.projectId,
        scopeId: hit.scopeId,
        evidenceId: hit.evidenceId,
        stage: "reference_followup",
        content: ev.content,
        contentHash: ev.contentHash,
        ...(hit.quote !== undefined ? { quote: hit.quote } : {}),
        ...(hit.beliefId !== undefined ? { beliefId: hit.beliefId } : {}),
        ...(hit.approvalAuditHash !== undefined
          ? { approvalAuditHash: hit.approvalAuditHash }
          : {}),
        subject: hit.subject,
        setting: hit.setting,
        validAt: hit.validAt,
        recordedAt: hit.recordedAt,
        ...(hit.invalidAt !== undefined ? { invalidAt: hit.invalidAt } : {}),
      });
    }
  }

  if (focusedHits.length > 0 || referenceHits.length > 0) {
    const mergedRaw: ScopedCandidateInputRecord[] = [
      ...selectedCandidates.map((candidate) => candidateToInput(candidate, projectId)),
      ...focusedHits.map((candidate) => candidateToInput(candidate, projectId)),
      ...referenceHits.map((candidate) => candidateToInput(candidate, projectId)),
    ];
    const merged = selectScopedCandidates({
      projectId,
      authorizedScopes: allowedScopes,
      subject: selectSubject,
      setting: requestSetting,
      asOfValid,
      asOfRecorded,
      ...(Array.isArray(options.allowedEvidenceIds)
        ? { allowedEvidenceIds: options.allowedEvidenceIds }
        : {}),
      candidates: mergedRaw,
      ablation: fetchAblation,
    });
    selectedCandidates = merged.candidates;
    poolOverflow = poolOverflow || merged.poolOverflow;
    coverage = buildCoverage({ ...coverageInputBase, poolOverflow });
    pre = resolveDecisionRules(rulesBase(coverage));
  }

  // ---- Required quotes: basis + general rule + decision history ----------
  const basisRefs = pre.basis;
  const alternativeRefs = pre.alternatives;
  const refKey = (ref: { scopeId: string; evidenceId: string; quote: string }): string =>
    `${ref.scopeId}\u0000${ref.evidenceId}\u0000${ref.quote}`;
  const seenRefKeys = new Set<string>();
  for (const ref of [...basisRefs, ...alternativeRefs]) seenRefKeys.add(refKey(ref));
  const contextRefs: SourceRef[] = [];
  const addContextRef = (ref: SourceRef): void => {
    const key = refKey(ref);
    if (seenRefKeys.has(key)) return;
    seenRefKeys.add(key);
    contextRefs.push(ref);
  };
  const refFromBeliefInfo = (info: BeliefInfo): SourceRef => ({
    scopeId: info.belief.scopeId,
    evidenceId: info.primaryEvidenceId,
    contentHash: info.primaryContentHash,
    quote: info.primaryQuote,
    beliefId: info.belief.id,
  });
  // Exception events actually considered at the pinned clocks (including
  // revoked/expired/just-expired boundaries) explain why the rule applies.
  const relevantExceptionEvidenceKeys = new Set<string>();
  for (const event of exactResult.events) {
    if (event.role !== "grant" && event.role !== "deny" && event.role !== "revoke") continue;
    const info = event.beliefId !== undefined ? infos.get(event.beliefId) : undefined;
    if (!info) continue;
    relevantExceptionEvidenceKeys.add(`${info.belief.scopeId}\u0000${info.primaryEvidenceId}`);
    addContextRef(refFromBeliefInfo(info));
  }
  for (const info of infos.values()) {
    const statement = info.statement;
    if (statement.role !== "grant") continue;
    if (statement.subject !== resolvedSubject && statement.subject !== "*") continue;
    if (statement.setting !== requestSetting) continue;
    if (statement.invalidAt !== asOfValid) continue;
    if (info.belief.recordedAt > asOfRecorded) continue;
    relevantExceptionEvidenceKeys.add(`${info.belief.scopeId}\u0000${info.primaryEvidenceId}`);
    addContextRef(refFromBeliefInfo(info));
  }
  // Setting policy context documents are part of the visible explanation.
  const policyContextEvidenceKeys = new Set<string>();
  for (const ev of activeEvidence) {
    const meta = evidenceMetaByKey.get(`${ev.scopeId}\u0000${ev.id}`) ?? {};
    const content = typeof ev.content === "string" ? ev.content : "";
    if (meta.role === "context" && /^\s*Local policy for\s+/iu.test(content)) {
      policyContextEvidenceKeys.add(`${ev.scopeId}\u0000${ev.id}`);
      addContextRef({
        scopeId: ev.scopeId,
        evidenceId: ev.id,
        contentHash: ev.contentHash,
        quote: content,
      });
    }
  }

  const basisQuotes = basisRefs.map((ref, index) =>
    requiredQuoteForRef(ref, `basis-${index + 1}`, infos, activeEvidenceByKey),
  );
  const alternativeQuotes = alternativeRefs.map((ref, index) =>
    requiredQuoteForRef(ref, `alternative-${index + 1}`, infos, activeEvidenceByKey),
  );
  const contextQuotes = contextRefs.map((ref, index) =>
    requiredQuoteForRef(ref, `context-${index + 1}`, infos, activeEvidenceByKey),
  );
  const dedupeRequirements = (list: RequiredQuote[]): RequiredQuote[] => {
    const seen = new Set<string>();
    const out: RequiredQuote[] = [];
    for (const quote of list) {
      const key = `${quote.scopeId ?? ""}\u0000${quote.evidenceId ?? ""}\u0000${quote.quote}\u0000${quote.beliefId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(quote);
    }
    return out;
  };
  const requiredQuotes = dedupeRequirements([...basisQuotes, ...contextQuotes]);
  const packedAlternativeQuotes = dedupeRequirements(alternativeQuotes);

  // ---- Score candidates (required quotes, fit, reservation, relevance) ---
  const policySourceScopes = new Set<string>([
    ...(settingPolicy?.defaultSourceScopes ?? []),
    ...(settingPolicy?.registerSourceScopes ?? []),
    ...(settingPolicy?.decisionScopes ?? []),
  ]);
  const basisEvidenceIds = new Set(basisRefs.map((ref) => ref.evidenceId));
  const altEvidenceIds = new Set(alternativeRefs.map((ref) => ref.evidenceId));
  const contextEvidenceIds = new Set(contextRefs.map((ref) => ref.evidenceId));
  const requestEvidenceIds = new Set<string>();
  for (const info of infos.values()) {
    if (info.statement.role === "request") requestEvidenceIds.add(info.primaryEvidenceId);
  }
  const defaultEvidenceIds = new Set<string>();
  for (const info of infos.values()) {
    if (info.statement.role === "default") defaultEvidenceIds.add(info.primaryEvidenceId);
  }
  const relevantIds = new Set<string>([
    ...basisEvidenceIds,
    ...altEvidenceIds,
    ...contextEvidenceIds,
    ...relevantExceptionEvidenceKeys,
    ...policyContextEvidenceKeys,
  ]);
  let poolCandidates = selectedCandidates;
  if (ablation.additionalCandidates === false) {
    poolCandidates = poolCandidates.filter(
      (candidate) =>
        relevantIds.has(candidate.evidenceId) ||
        defaultEvidenceIds.has(candidate.evidenceId) ||
        requestEvidenceIds.has(candidate.evidenceId),
    );
  }
  const fitBonus = (content: string): number =>
    maxTokens > 0 && estimateTokensCount(content) <= maxTokens ? 1000 : 0;
  const sourceReservationEnabled = ablation.sourceReservation !== false;
  const reservationTargets = new Map<string, string>();
  if (sourceReservationEnabled) {
    for (const candidate of poolCandidates) {
      if (!policySourceScopes.has(candidate.scopeId)) continue;
      const current = reservationTargets.get(candidate.scopeId);
      if (current === undefined) reservationTargets.set(candidate.scopeId, candidate.evidenceId);
      else if (
        basisEvidenceIds.has(candidate.evidenceId) &&
        !basisEvidenceIds.has(current)
      ) {
        reservationTargets.set(candidate.scopeId, candidate.evidenceId);
      }
    }
  }
  const reservedKeys = new Set<string>();
  for (const [scopeId, evidenceId] of reservationTargets.entries()) {
    reservedKeys.add(scopedIdentityKey({ scopeId, evidenceId }));
  }
  const scoreByKey = new Map<string, number>();
  const scoredCandidates = poolCandidates.map((candidate) => {
    let base = 40;
    if (basisEvidenceIds.has(candidate.evidenceId)) base = 100;
    else if (altEvidenceIds.has(candidate.evidenceId)) base = 100;
    else if (relevantExceptionEvidenceKeys.has(`${candidate.scopeId}\u0000${candidate.evidenceId}`)) base = 95;
    else if (policyContextEvidenceKeys.has(`${candidate.scopeId}\u0000${candidate.evidenceId}`)) base = 90;
    else if (defaultEvidenceIds.has(candidate.evidenceId)) base = 85;
    else if (requestEvidenceIds.has(candidate.evidenceId)) base = 70;
    else {
      const metaRole = evidenceMetaByKey.get(`${candidate.scopeId}\u0000${candidate.evidenceId}`)?.role;
      if (metaRole === "context") base = 80;
    }
    const key = scopedIdentityKey({ scopeId: candidate.scopeId, evidenceId: candidate.evidenceId });
    const score =
      base +
      fitBonus(candidate.content) +
      lexicalOverlap(query, candidate.content) * 5 +
      (reservedKeys.has(key) ? 3 : 0);
    scoreByKey.set(key, score);
    return { ...candidate, score };
  });

  // ---- Pack under caller k/maxTokens and verify returned excerpts --------
  const pack = packScopedExcerpts({
    candidates: scoredCandidates,
    query,
    k,
    maxTokens,
    requiredQuotes,
    alternativeQuotes: packedAlternativeQuotes,
    ...(hooks?.measureReaderTokens !== undefined
      ? { measureReaderTokens: hooks.measureReaderTokens }
      : {}),
    signal: stopSignal,
    ablation: fetchAblation,
  });

  if (pack.stopped || stopped.stopped) {
    const stoppedNow = pack.stopped || stopped.stopped;
    const resolution: Resolution = {
      schema: RESOLUTION_SCHEMA,
      state: "unknown",
      reason: "budget",
      asOfValid,
      asOfRecorded,
      policyRevision,
      basis: [],
      alternatives: [],
      missing: orderMissing(["decision"]),
      instruction: false,
    };
    const result: ResolutionRecallResult = {
      status: "nothing_known",
      items: [],
      resolution,
      resolvedSubject,
      abstentionReason: "resolution_budget",
      scopesQueried: allowedScopes,
      wasMultiRequest: scopeInfo.wasMultiRequest,
      k,
      maxTokens,
      usedTokens: 0,
      fusedCandidates: selectedCandidates.length,
      candidateIds: [...new Set(selectedCandidates.map((candidate) => candidate.evidenceId))],
      ...(stoppedNow
        ? {
            telemetry: buildResolutionTelemetry({
              stages: [{ stage: "pack", count: 0 }],
              counts: {
                candidatesSelected: selectedCandidates.length,
                focusedSearchHits: focusedHits.length,
                referenceHits: referenceHits.length,
                exactEvents: exactResult.events.length,
                packedItems: 0,
              },
              k,
              maxTokens,
              exhaustedReasons: ["deadline"],
              startedAtMs,
              endedAtMs: host.now(),
              stop: checkResolutionStop(stopSignal, fetchAblation),
              ablation: fetchAblation,
            }),
          }
        : {}),
    };
    return {
      result,
      startSignature,
      allowedScopes,
      beliefPayloads,
    };
  }

  // ---- Final rules under returned-excerpt visibility ----------------------
  const packedEvidenceIds = new Set<string>();
  for (const ref of [...basisRefs, ...alternativeRefs, ...contextRefs]) {
    if (sourceRefSurvives(pack.items, ref)) packedEvidenceIds.add(ref.evidenceId);
  }
  const altGroups = new Map<string, SourceRef[]>();
  for (const ref of alternativeRefs) {
    const key = ref.beliefId ?? `${ref.scopeId}\u0000${ref.evidenceId}`;
    const list = altGroups.get(key) ?? [];
    list.push(ref);
    altGroups.set(key, list);
  }
  let survivedAltGroups = 0;
  for (const refs of altGroups.values()) {
    if (refs.every((ref) => sourceRefSurvives(pack.items, ref))) survivedAltGroups += 1;
  }
  const final = resolveDecisionRules({
    ...rulesBase(coverage),
    visibility: {
      packedEvidenceIds: [...packedEvidenceIds],
      maxAlternatives: survivedAltGroups,
    },
  });

  const allRequiredQuotesSurvived = requiredQuotes.every((quote) =>
    quote.scopeId !== undefined &&
    quote.evidenceId !== undefined &&
    quoteSurvivesInPack(pack.items, {
      scopeId: quote.scopeId,
      evidenceId: quote.evidenceId,
      ...(quote.contentHash !== undefined ? { contentHash: quote.contentHash } : {}),
      quote: quote.quote,
    }),
  );
  const allAlternativeQuotesSurvived = packedAlternativeQuotes.every((quote) =>
    quote.scopeId !== undefined &&
    quote.evidenceId !== undefined &&
    quoteSurvivesInPack(pack.items, {
      scopeId: quote.scopeId,
      evidenceId: quote.evidenceId,
      ...(quote.contentHash !== undefined ? { contentHash: quote.contentHash } : {}),
      quote: quote.quote,
    }),
  );
  const visibleBasis = filteredRefs(pack.items, basisRefs);
  const visibleAlternatives = filteredRefs(pack.items, alternativeRefs);

  let state: ResolutionState = final.state;
  let reason: ResolutionReason = final.reason;
  let basis: SourceRef[] = filteredRefs(pack.items, final.basis);
  let alternatives: SourceRef[] = filteredRefs(pack.items, final.alternatives);
  let missing: ResolutionMissingField[] = orderMissing(final.missing);
  let coverageOut: ResolutionCoverage | undefined =
    final.coverage ?? pre.coverage ?? undefined;
  let conclusion: ResolutionConclusion | undefined = final.conclusion
    ? { ...final.conclusion }
    : undefined;

  const visibleFullContent = pack.items.some((item) => {
    const ev = host.getEvidence(item.evidenceId);
    return ev !== undefined && typeof ev.content === "string" && ev.content === item.content;
  });
  const anyRequiredQuoteSurvived = requiredQuotes.some((quote) =>
    quote.scopeId !== undefined &&
    quote.evidenceId !== undefined &&
    quoteSurvivesInPack(pack.items, {
      scopeId: quote.scopeId,
      evidenceId: quote.evidenceId,
      ...(quote.contentHash !== undefined ? { contentHash: quote.contentHash } : {}),
      quote: quote.quote,
    }),
  );

  if (state === "supported") {
    let decisiveValueOk = false;
    if (conclusion !== undefined) {
      const candidatesRefs = basis.length > 0 ? basis : final.basis;
      for (const ref of candidatesRefs) {
        const info = ref.beliefId !== undefined ? infos.get(ref.beliefId) : undefined;
        if (
          info !== undefined &&
          info.statement.value !== undefined &&
          info.statement.value === conclusion.value &&
          (info.statement.unit ?? undefined) === (conclusion.unit ?? undefined)
        ) {
          for (const item of pack.items) {
            if (
              item.scopeId === ref.scopeId &&
              item.evidenceId === ref.evidenceId &&
              item.content.includes(ref.quote) &&
              quoteEntailsValueUnit(item.content, conclusion.value, conclusion.unit)
            ) {
              decisiveValueOk = true;
              break;
            }
          }
        }
        if (decisiveValueOk) break;
      }
    }
    if (
      !allRequiredQuotesSurvived ||
      !decisiveValueOk ||
      basis.length === 0 ||
      pre.basis.some((ref) => !sourceRefSurvives(pack.items, ref))
    ) {
      state = "partial";
      reason = "budget";
      conclusion = undefined;
      basis = visibleBasis;
      alternatives = [];
      missing = orderMissing(["quote"]);
      coverageOut = final.coverage ?? pre.coverage ?? undefined;
    }
  } else if (state === "contested") {
    if (
      alternatives.length < 2 ||
      !allRequiredQuotesSurvived ||
      !allAlternativeQuotesSurvived
    ) {
      if (!allAlternativeQuotesSurvived && alternatives.length < 2) {
        // picked up below
      }
      state = "partial";
      reason = "budget";
      conclusion = undefined;
      basis = visibleBasis;
      alternatives = visibleAlternatives;
      missing = orderMissing(["quote"]);
      coverageOut = final.coverage ?? pre.coverage ?? undefined;
    }
  } else if (state === "partial") {
    conclusion = undefined;
    if (missing.length === 0) missing = orderMissing(["decision"]);
    if (alternatives.length === 0 && final.alternatives.length > 0) {
      // budget downgrade may show a surviving alternative position.
      alternatives = visibleAlternatives;
    }
  } else {
    state = "unknown";
    conclusion = undefined;
    basis = [];
    alternatives = [];
    if (missing.length === 0) missing = orderMissing(["decision"]);
  }

  if (state === "partial" && !anyRequiredQuoteSurvived && !visibleFullContent) {
    state = "unknown";
    reason = "budget";
    conclusion = undefined;
    basis = [];
    alternatives = [];
    missing = orderMissing(["decision"]);
  }

  // A forgotten exception record with the request remaining cannot infer a
  // revocation or a personalized default fallback; report missing approval.
  const hasForgottenException = forgottenBeliefSubjects.some(
    (entry) =>
      (entry.role === "grant" || entry.role === "deny" || entry.role === "revoke") &&
      entry.setting === requestSetting &&
      entry.subject === resolvedSubject,
  );
  if (
    hasForgottenException &&
    state === "partial" &&
    reason === "incomplete_coverage"
  ) {
    reason = "missing_support";
    missing = orderMissing([...missing, "approval", "decision"]);
  }

  if (state === "unknown") {
    basis = [];
    alternatives = [];
    conclusion = undefined;
  }
  if (state === "supported") {
    alternatives = [];
    missing = [];
  }
  if (state === "contested") {
    missing = [];
  }

  const resolution: Resolution = {
    schema: RESOLUTION_SCHEMA,
    state,
    reason,
    asOfValid,
    asOfRecorded,
    policyRevision,
    ...(state !== "unknown" && coverageOut !== undefined ? { coverage: coverageOut } : {}),
    basis,
    alternatives,
    missing,
    ...(state === "supported" && conclusion !== undefined ? { conclusion } : {}),
    instruction: false,
  };
  // Defensive §4.3 runtime shape check: never emit an invalid resolution.
  const issues = validateResolution(resolution);
  let finalResolution = resolution;
  if (issues.length > 0) {
    finalResolution = {
      schema: RESOLUTION_SCHEMA,
      state: "unknown",
      reason: "missing_support",
      asOfValid,
      asOfRecorded,
      policyRevision,
      basis: [],
      alternatives: [],
      missing: orderMissing(["decision"]),
      instruction: false,
    };
  }

  const packItemsForResponse = finalResolution.state === "unknown" ? [] : pack.items;
  const items = buildPackedItems(host, packItemsForResponse, scoreByKey);
  const status = resolutionStatus(finalResolution.state, items.length);
  const telemetry = buildResolutionTelemetry({
    stages: [
      { stage: "merged_search", count: selectedCandidates.length },
      { stage: "focused_search", count: focusedHits.length },
      { stage: "reference_followup", count: referenceHits.length },
      { stage: "exact_lookup", count: exactResult.events.length },
      { stage: "pack", count: items.length },
    ],
    counts: {
      candidatesSelected: selectedCandidates.length,
      focusedSearchHits: focusedHits.length,
      referenceHits: referenceHits.length,
      exactEvents: exactResult.events.length,
      packedItems: items.length,
    },
    k,
    maxTokens,
    exhaustedReasons: [
      ...(poolOverflow ? (["pool_cap"] as ResolutionBudgetReason[]) : []),
      ...(exactOverflow ? (["register_overflow"] as ResolutionBudgetReason[]) : []),
      ...(finalResolution.state !== "supported" && finalResolution.reason === "budget"
        ? (["quote_missing"] as ResolutionBudgetReason[])
        : []),
    ],
    startedAtMs,
    endedAtMs: host.now(),
    stop: checkResolutionStop(stopSignal, fetchAblation),
    ablation: fetchAblation,
  });

  const result: ResolutionRecallResult = {
    status,
    items,
    resolution: finalResolution,
    resolvedSubject,
    ...(status === "nothing_known"
      ? { abstentionReason: `resolution_${finalResolution.reason}` }
      : {}),
    scopesQueried: allowedScopes,
    wasMultiRequest: scopeInfo.wasMultiRequest,
    k,
    maxTokens,
    usedTokens: pack.measuredTokens,
    fusedCandidates: selectedCandidates.length,
    candidateIds: [...new Set(selectedCandidates.map((candidate) => candidate.evidenceId))],
    ...(telemetry !== undefined ? { telemetry } : {}),
  };
  return {
    result,
    startSignature,
    allowedScopes,
    beliefPayloads,
  };
}

// ---------------------------------------------------------------------------
// Public orchestrator entry (retry-once on concurrent change)
// ---------------------------------------------------------------------------

function mergeOptions(resolutionRequest: ResolutionRequest): ResolutionRecallOptions {
  const options: ResolutionRecallOptions = {};
  if (isRecord(resolutionRequest.options)) Object.assign(options, resolutionRequest.options);
  if (resolutionRequest.deadlineAt !== undefined) options.deadlineAt = resolutionRequest.deadlineAt;
  if (resolutionRequest.projectId !== undefined) options.projectId = resolutionRequest.projectId;
  if (resolutionRequest.ambiguousSubject !== undefined) {
    options.ambiguousSubject = resolutionRequest.ambiguousSubject;
  }
  if (isRecord(resolutionRequest.aliases)) options.aliases = resolutionRequest.aliases;
  const raw = resolutionRequest as unknown as Record<string, unknown>;
  if (Array.isArray(raw["policies"]) && options.policies === undefined) {
    options.policies = raw["policies"] as ResolutionRecallOptions["policies"];
  }
  if (raw["coverage"] !== undefined && options.coverage === undefined) {
    options.coverage = raw["coverage"] as ResolutionRecallOptions["coverage"];
  }
  if (Array.isArray(raw["registers"]) && options.registers === undefined) {
    options.registers = raw["registers"] as ResolutionRecallOptions["registers"];
  }
  return options;
}

export interface SanitizeResolutionForRecallOptions extends ResolutionSanitizationContext {}

/** Sanitize an opt-in resolution request at a transport ingress boundary. */
export function sanitizeResolutionForRecall(
  input: unknown,
  context: SanitizeResolutionForRecallOptions = {},
): ReturnType<typeof sanitizeResolutionRequestOptions> {
  return sanitizeResolutionRequestOptions(input, context);
}

/** Wave 52 capability metadata for transport negotiation. */
export const RESOLUTION_CAPABILITY: ResolutionCapability = Object.freeze({
  schema: RESOLUTION_SCHEMA,
  supported: true,
});

export function resolutionCapability(supported = true): ResolutionCapability {
  return { schema: RESOLUTION_SCHEMA, supported };
}

export function resolutionUnsupported(
  supportedSchemas: readonly string[] = [],
): ResolutionUnsupported {
  return {
    schema: RESOLUTION_SCHEMA,
    status: "unsupported",
    feature: "resolution",
    supportedSchemas: [...supportedSchemas],
    instruction: false,
  };
}

function resolutionRequestNeedsVisibilityView(request: RecallRequest): boolean {
  const raw = request as RecallRequest & Record<string, unknown>;
  return (
    request.labels !== undefined ||
    request.asOfValid !== undefined ||
    request.asOfRecorded !== undefined ||
    request.eventInterval !== undefined ||
    raw["pageSlug"] !== undefined ||
    raw["source_filter"] !== undefined ||
    request.sourceFilter !== undefined
  );
}

function wrapResolutionHostWithVisibility(
  base: ResolutionHost,
  view: RecallVisibilityView,
): ResolutionHost {
  const cache = new Map<string, { evidence: EvidenceRecord[]; beliefs: BeliefRecord[]; evidenceById: Map<string, EvidenceRecord>; beliefById: Map<string, BeliefRecord> }>();
  const scopeCache = (scopeId: string) => {
    const cached = cache.get(scopeId);
    if (cached !== undefined) return cached;
    const evidenceMap = new Map<string, EvidenceRecord>();
    for (const ev of base.listEvidence(scopeId, false, false)) {
      if (isEvidenceStatusVisible(ev.status) && typeof ev.content === "string") evidenceMap.set(ev.id, ev);
    }
    const beliefMap = new Map<string, BeliefRecord>();
    for (const belief of base.listBeliefs(scopeId, false)) {
      if (isBeliefStandingLive(belief.standing)) {
        beliefMap.set(belief.id, belief);
      }
    }
    const applied = applyRecallVisibilityView(
      scopeId,
      evidenceMap,
      beliefMap,
      view,
      (beliefId) => base.beliefParents(beliefId),
    );
    const built = {
      evidence: [...applied.evidenceVisible.values()],
      beliefs: [...applied.beliefsVisible.values()],
      evidenceById: applied.evidenceVisible,
      beliefById: applied.beliefsVisible,
    };
    cache.set(scopeId, built);
    return built;
  };
  return {
    ...base,
    listEvidence: (scopeId, includeRetracted = false, includeArchived = false) => {
      if (includeRetracted || includeArchived) return base.listEvidence(scopeId, includeRetracted, includeArchived);
      cache.delete(scopeId);
      return scopeCache(scopeId).evidence;
    },
    listBeliefs: (scopeId, includeRetracted = false) => {
      if (includeRetracted) return base.listBeliefs(scopeId, true);
      cache.delete(scopeId);
      return scopeCache(scopeId).beliefs;
    },
    getEvidence: (id) => {
      const record = base.getEvidence(id);
      if (record === undefined) return undefined;
      return scopeCache(record.scopeId).evidenceById.get(id);
    },
    getBelief: (id) => {
      const record = base.getBelief(id);
      if (record === undefined) return undefined;
      return scopeCache(record.scopeId).beliefById.get(id);
    },
  };
}

export function resolveRecallWithResolution(
  host: ResolutionHost,
  request: RecallRequest,
): ResolutionRecallResult {
  const rawResolution = request.resolution;
  if (!isRecord(rawResolution)) {
    throw new CortexError("invalid_request", "resolution must be an object");
  }
  let effectiveHost = host;
  let visibilityView: RecallVisibilityView | undefined;
  if (resolutionRequestNeedsVisibilityView(request)) {
    visibilityView = { ...buildRecallVisibilityView(request, host.now()), sourceFilter: undefined };
    effectiveHost = wrapResolutionHostWithVisibility(host, visibilityView);
  }
  // Authoritative reads never trust caller-supplied policies/coverage/registers/
  // aliases; only an explicit simulation keeps them (and is stamped non-authoritative).
  const sanitized = sanitizeResolutionRequestOptions(rawResolution, { ingress: "engine" });
  const resolutionRequest = (sanitized.request ?? rawResolution) as unknown as ResolutionRequest;
  const options = mergeOptions(resolutionRequest);
  const hooks = options.hooks;
  const rawSubject = typeof resolutionRequest.subject === "string" ? resolutionRequest.subject.trim() : "";
  const stamp = (result: ResolutionRecallResult): ResolutionRecallResult => {
    const stamped = stampResolutionResult(
      { ...result, resolution: result.resolution },
      sanitized,
    );
    return {
      ...result,
      resolution: stamped.resolution as Resolution,
      authoritative: stamped.authoritative,
      provenance: stamped.provenance,
      mode: stamped.mode,
      diagnostics: stamped.diagnostics,
      ...(stamped.simulation !== undefined ? { simulation: stamped.simulation } : {}),
    };
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    let attemptOutput: AttemptOutput | undefined;
    const attemptHost =
      visibilityView !== undefined
        ? wrapResolutionHostWithVisibility(host, visibilityView)
        : effectiveHost;
    try {
      attemptOutput = computeAttempt(attemptHost, request, resolutionRequest, options, attempt);
    } catch (error) {
      if (error instanceof CortexError && error.code === "scope_forbidden") {
        if (attempt === 0) throw error;
        return stamp(forbiddenFallbackResult(attemptHost, request, rawSubject));
      }
      throw error;
    }
    if (attemptOutput === undefined) {
      return stamp(forbiddenFallbackResult(attemptHost, request, rawSubject));
    }
    hooks?.beforeRecheck?.(attempt);
    const liveOk = liveRefsOk(attemptHost, attemptOutput.result, attemptOutput.beliefPayloads);
    const endSignature = stateSignature(attemptHost, attemptOutput.allowedScopes);
    if (liveOk && attemptOutput.startSignature === endSignature) {
      return stamp(attemptOutput.result);
    }
    if (attempt === 1) {
      break;
    }
  }
  return stamp(forbiddenFallbackResult(effectiveHost, request, rawSubject));
}
