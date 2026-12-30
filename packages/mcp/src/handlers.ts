/**
 * Tool handlers — thin, stateless adapters over `CortexEngine`.
 *
 * Every mutating call routes through the engine (and therefore the core
 * `WriteGateway`). Nothing here holds state the database does not, and every
 * result is returned in wire shape (`snake_case`) so `structuredContent` is the
 * same object the REST API and SDK see.
 */

import { readFileSync, statSync } from "node:fs";

import {
  attachCanonicalRecallProofFields,
  validateCanonicalQuoteObjects,
  validateCanonicalScopeIdStrict,
} from "./p75-proof-projection.ts";

import {
  ALL_SCOPES_WILDCARD,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  authoritySetting,
  effectiveAuthorityPolicy,
  extractEvidenceLocator,
  invalidateScopeProjectionCaches,
  formatEvidenceLocator,
  formatNeighborContextLines,
  normalizeValueKey,
  parseSourceFilter,
  projectQfsrEnvelope,
  recallItemMatchesSourceFilter,
  recallRestrictionReceipt,
  requestedRecallRestrictionFields,
  resolveRelativeTemporalWindow,
  AbsentLocalDateError,
  resolveRequestTime,
  sanitizeResolutionRequestOptions,
  sha256Hex,
  type BeliefKind,
  type BeliefRecord,
  type CortexEngine,
  type EvidenceMedia,
  type PrincipalKeypair,
  type RecallResponse,
  type ScopeRecord,
  type ScopeStatsRecord,
  type SourceFilter,
  type IntegrityLevel,
  type Standing,
  type WorkOrder,
  type WorkOrderStatus,
  type ScopeKind,
  validateLabels,
} from "@mocaos/cortex-core";

import {
  CITATION_CAUSE_CODES,
  ToolError,
  toToolError,
  type ToolErrorCode,
} from "./errors.ts";
import {
  resolveEffectiveMcpRerank,
  type McpRerankDefaultState,
} from "./startup-models.ts";
import {
  digest,
  estimateTokens,
  fence,
  handle,
  iso,
  parseTime,
  renderJson,
} from "./wire.ts";

export interface ToolContext {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  defaultScopeId?: string;
  /** Startup model-stack rerank default; omitted derives from `engine.reranker`. */
  rerankDefault?: McpRerankDefaultState;
  /**
   * Caller's scope allowlist (`cortex/multi-scope@1` R2/R3/R4).
   *
   * Unset means the caller is unrestricted. When set, it is the only set of
   * scopes the caller may read or discover: `"*"` grants every scope, a
   * concrete list grants exactly those scope ids. Explicit reads outside the
   * allowlist fail closed with `scope_violation` before any existence check.
   */
  allowedScopes?: readonly string[];
}

export interface ToolOutcome {
  structuredContent: Record<string, unknown>;
  /** Human/LLM rendering of the same data; defaults to pretty JSON. */
  text?: string;
}

type Args = Record<string, unknown>;

const STORE_TO_WIRE_STATUS: Record<WorkOrderStatus, string> = {
  open: "open",
  claimed: "claimed",
  done: "submitted",
  cancelled: "rejected",
  failed: "expired",
};

const WIRE_TO_STORE_STATUS: Record<string, WorkOrderStatus> = {
  open: "open",
  claimed: "claimed",
  submitted: "done",
  accepted: "done",
  rejected: "cancelled",
  expired: "failed",
};

/** True when the caller's allowlist (unset = unrestricted) covers `scopeId`. */
function callerAllowsScope(ctx: ToolContext, scopeId: string): boolean {
  const allowed = ctx.allowedScopes;
  if (allowed === undefined) return true;
  return allowed.includes(ALL_SCOPES_WILDCARD) || allowed.includes(scopeId);
}

function authorizedResolutionScopes(
  engine: CortexEngine,
  setting: string,
  asOfRecorded: number,
): Set<string> {
  const scopes = engine.listScopes();
  const policies = scopes.flatMap((scope) => scope.resolutionPolicies ?? []);
  const effective = effectiveAuthorityPolicy(policies, asOfRecorded);
  if (!effective) return new Set();
  const settingPolicy = authoritySetting(effective, setting);
  if (!settingPolicy) return new Set();
  return new Set([
    ...settingPolicy.defaultSourceScopes,
    ...settingPolicy.registerSourceScopes,
    ...settingPolicy.decisionScopes,
  ]);
}

function resolutionPolicyRevision(engine: CortexEngine, asOfRecorded: number): string {
  const policies = engine.listScopes().flatMap((scope) => scope.resolutionPolicies ?? []);
  return effectiveAuthorityPolicy(policies, asOfRecorded)?.revision ?? "unavailable";
}

/**
 * R5 — writes stay strictly single-scope.
 *
 * `scope_id: "*"` is never a write target; a concrete explicit scope must be
 * inside the caller's allowlist (when one is set) and must exist. Omitting
 * `scope_id` keeps the historical single-scope default.
 */
function scopeOf(ctx: ToolContext, args: Args): string {
  const requested = args.scope_id;
  if (typeof requested === "string" && requested.length > 0) {
    if (requested === ALL_SCOPES_WILDCARD) {
      throw new ToolError("invalid_argument", 'scope_id "*" is a read wildcard and is not valid on a write', {
        details: { scope_id: requested },
      });
    }
    const scopeCheck = validateCanonicalScopeIdStrict(requested);
    if (!scopeCheck.ok) {
      throw new ToolError(
        "invalid_argument",
        scopeCheck.message ?? "scope_id is not canonical",
        {
          details: {
            code: scopeCheck.code,
            field: "scope_id",
            scope_id: requested,
          },
        },
      );
    }
    if (!callerAllowsScope(ctx, requested)) {
      throw new ToolError("scope_violation", `scope ${requested} is outside the caller's allowed scopes`, {
        details: { scope_id: requested, allowed_scopes: [...(ctx.allowedScopes ?? [])] },
      });
    }
    if (requested !== DEFAULT_PRIVATE_SCOPE_ID && !ctx.engine.getScope(requested)) {
      throw new ToolError("scope_unknown", `scope ${requested} does not exist`, {
        details: { scope_id: requested },
      });
    }
    return requested;
  }
  const fallback = ctx.defaultScopeId ?? DEFAULT_PRIVATE_SCOPE_ID;
  if (!callerAllowsScope(ctx, fallback)) {
    throw new ToolError("scope_violation", `scope ${fallback} is outside the caller's allowed scopes`, {
      details: { scope_id: fallback, allowed_scopes: [...(ctx.allowedScopes ?? [])] },
    });
  }
  return fallback;
}

/** Resolved target scopes for one multi-scope read (`cortex/multi-scope@1` R1–R3). */
interface ResolvedMcpReadScopes {
  /** Deduplicated, authorization-clipped target scopes. */
  scopeIds: string[];
  /** True when the caller passed a plain concrete `scope_id` and nothing else. */
  isExplicitSingle: boolean;
  /** True when the request used `"*"`, a plural list or omitted both parameters. */
  wasMultiRequest: boolean;
  /** True only when the request was a wildcard (`"*"`, `["*"]`, or omitted both parameters). */
  isWildcard: boolean;
}

function dedupeScopeIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * R1–R3 — resolve a read request to its authorized target scopes.
 *
 * - `scope_id` and `scope_ids` are mutually exclusive, a plural empty array is
 *   rejected and only the exact `"*"` / `["*"]` form is a wildcard;
 * - explicit concrete scopes are checked against the caller's allowlist
 *   *first* (fail closed, no scope-existence leak) and then against the store;
 * - omitted parameters, `"*"` and `["*"]` all resolve to every existing scope,
 *   clipped to the caller's allowlist when one is set.
 */
function resolveMcpReadScopes(
  ctx: ToolContext,
  args: Args,
  resolutionRequested = false,
): ResolvedMcpReadScopes {
  const rawScopeId = args.scope_id;
  const rawScopeIds = args.scope_ids;

  if (rawScopeId !== undefined) {
    const scopeCheck = validateCanonicalScopeIdStrict(rawScopeId, {
      allowWildcard: true,
    });
    if (!scopeCheck.ok) {
      throw new ToolError(
        "invalid_argument",
        scopeCheck.message ?? "scope_id is not canonical",
        {
          details: {
            code: scopeCheck.code,
            field: "scope_id",
            scope_id: rawScopeId,
          },
        },
      );
    }
  }
  if (Array.isArray(rawScopeIds)) {
    for (const entry of rawScopeIds) {
      const scopeCheck = validateCanonicalScopeIdStrict(entry, {
        allowWildcard: true,
      });
      if (!scopeCheck.ok) {
        throw new ToolError(
          "invalid_argument",
          scopeCheck.message ?? "scope_ids entry is not canonical",
          {
            details: {
              code: scopeCheck.code,
              field: "scope_ids",
              scope_id: entry,
            },
          },
        );
      }
    }
  }
  if (rawScopeId !== undefined && rawScopeIds !== undefined) {
    throw new ToolError("invalid_argument", "scope_id cannot be combined with scope_ids", {
      details: { scope_id: rawScopeId, scope_ids: rawScopeIds },
    });
  }
  if (Array.isArray(rawScopeIds) && rawScopeIds.length === 0) {
    throw new ToolError("invalid_argument", "scope_ids must not be an empty array");
  }
  if (
    Array.isArray(rawScopeIds) &&
    rawScopeIds.length > 1 &&
    rawScopeIds.some((entry) => entry === ALL_SCOPES_WILDCARD)
  ) {
    throw new ToolError("invalid_argument", 'a wildcard scope_ids array must be exactly ["*"]', {
      details: { scope_ids: rawScopeIds },
    });
  }

  const wildcard =
    rawScopeId === ALL_SCOPES_WILDCARD ||
    rawScopeIds === ALL_SCOPES_WILDCARD ||
    (Array.isArray(rawScopeIds) && rawScopeIds.length === 1 && rawScopeIds[0] === ALL_SCOPES_WILDCARD) ||
    (rawScopeId === undefined && rawScopeIds === undefined);

  if (wildcard) {
    const existing = ctx.engine.listScopes().map((scope) => scope.id);
    const allowed =
      ctx.allowedScopes === undefined || ctx.allowedScopes.includes(ALL_SCOPES_WILDCARD)
        ? existing
        : existing.filter((id) => ctx.allowedScopes?.includes(id));
    return { scopeIds: dedupeScopeIds(allowed), isExplicitSingle: false, wasMultiRequest: true, isWildcard: true };
  }

  if (Array.isArray(rawScopeIds)) {
    const requested = dedupeScopeIds(rawScopeIds.filter((entry): entry is string => typeof entry === "string"));
    for (const id of requested) {
      if (!callerAllowsScope(ctx, id)) {
        if (resolutionRequested) {
          throw new ToolError("scope_forbidden", "scope is forbidden");
        }
        throw new ToolError("scope_violation", `scope ${id} is outside the caller's allowed scopes`, {
          details: { scope_id: id, allowed_scopes: [...(ctx.allowedScopes ?? [])] },
        });
      }
    }
    for (const id of requested) {
      if (!ctx.engine.getScope(id)) {
        if (resolutionRequested) {
          throw new ToolError("scope_forbidden", "scope is forbidden");
        }
        throw new ToolError("scope_unknown", `scope ${id} does not exist`, {
          details: { scope_id: id },
        });
      }
    }
    return { scopeIds: requested, isExplicitSingle: false, wasMultiRequest: true, isWildcard: false };
  }

  const scopeId = rawScopeId as string;
  if (!callerAllowsScope(ctx, scopeId)) {
    if (resolutionRequested) {
      throw new ToolError("scope_forbidden", "scope is forbidden");
    }
    throw new ToolError("scope_violation", `scope ${scopeId} is outside the caller's allowed scopes`, {
      details: { scope_id: scopeId, allowed_scopes: [...(ctx.allowedScopes ?? [])] },
    });
  }
  if (!ctx.engine.getScope(scopeId)) {
    if (resolutionRequested) {
      throw new ToolError("scope_forbidden", "scope is forbidden");
    }
    throw new ToolError("scope_unknown", `scope ${scopeId} does not exist`, {
      details: { scope_id: scopeId },
    });
  }
  return { scopeIds: [scopeId], isExplicitSingle: true, wasMultiRequest: false, isWildcard: false };
}

/** `{ id: "*", name: "All scopes" }` — the scope ref for a multi-scope read. */
function allScopesRef(): Record<string, unknown> {
  return { id: ALL_SCOPES_WILDCARD, name: "All scopes" };
}

/** Distinct scopes behind returned items, `count DESC, scopeId ASC`. */
function scopeFacetsFromItems(
  items: ReadonlyArray<{ scope_id: unknown }>,
): Array<{ scope_id: string; count: number }> {
  const counts = new Map<string, number>();
  for (const item of items) {
    if (typeof item.scope_id !== "string") continue;
    counts.set(item.scope_id, (counts.get(item.scope_id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([scope_id, count]) => ({ scope_id, count }))
    .sort((a, b) => b.count - a.count || a.scope_id.localeCompare(b.scope_id));
}

function scopeRef(scope: ScopeRecord): Record<string, unknown> {
  return { id: scope.id, kind: scope.kind, name: scope.name };
}

/** Raw `media` argument as accepted by `cortex_record` (snake_case or core camelCase). */
interface MediaArgs {
  mime_type?: string;
  mimeType?: string;
  data_base64?: string;
  dataBase64?: string;
  uri?: string;
  caption?: string;
  sha256?: string;
}

function mediaFromArgs(args: Args): EvidenceMedia | undefined {
  const raw = args.media as MediaArgs | undefined;
  if (!raw) return undefined;
  const mimeType = raw.mime_type ?? raw.mimeType;
  if (!mimeType) {
    throw new ToolError("invalid_argument", "media.mime_type is required", {
      details: { field: "media.mime_type" },
    });
  }
  const dataBase64 = raw.data_base64 ?? raw.dataBase64;
  return {
    mimeType,
    ...(dataBase64 ? { dataBase64 } : {}),
    ...(raw.uri ? { uri: raw.uri } : {}),
    ...(raw.caption ? { caption: raw.caption } : {}),
    ...(raw.sha256 ? { sha256: raw.sha256 } : {}),
  };
}

/** Compact wire view of a stored media payload (never echoes inline bytes). */
function mediaView(media: EvidenceMedia): Record<string, unknown> {
  return {
    mime_type: media.mimeType,
    uri: media.uri ?? null,
    caption: media.caption ?? null,
    sha256: media.sha256 ?? null,
    bytes_base64: media.dataBase64?.length ?? 0,
    inline: Boolean(media.dataBase64),
  };
}

/**
 * Surfaces the engine's `metadata.decisionScreening` (write-time injection
 * quarantine) and `metadata.contradictsBeliefIds` (implicit contradiction
 * detection) in wire shape. Absent when no decision model fired.
 */
function decisionScreeningView(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata) return undefined;
  const screening = metadata.decisionScreening as
    | {
        model?: string;
        quarantined?: boolean;
        injectionProbability?: number;
        contradictionProbability?: number;
      }
    | undefined;
  const contradicts = metadata.contradictsBeliefIds;
  if (!screening && !Array.isArray(contradicts)) return undefined;
  return {
    ...(typeof screening?.model === "string" ? { model: screening.model } : {}),
    ...(typeof screening?.quarantined === "boolean" ? { quarantined: screening.quarantined } : {}),
    ...(typeof screening?.injectionProbability === "number"
      ? { injection_probability: screening.injectionProbability }
      : {}),
    ...(typeof screening?.contradictionProbability === "number"
      ? { contradiction_probability: screening.contradictionProbability }
      : {}),
    ...(Array.isArray(contradicts)
      ? { contradicts_belief_ids: contradicts.filter((id): id is string => typeof id === "string") }
      : {}),
  };
}

function requireString(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolError("invalid_argument", `${key} is required`, { details: { field: key } });
  }
  return value;
}

/** Epoch milliseconds from an epoch-ms number or a numeric/ISO-8601 timestamp string. */
function restrictionEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const asNumber = Number(value);
    if (Number.isFinite(asNumber)) return asNumber;
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function requireRestrictionTimestamp(value: unknown, field: string): number {
  const parsed = restrictionEpochMs(value);
  if (parsed === undefined) {
    throw new ToolError(
      "invalid_argument",
      `${field} must be a finite epoch-ms timestamp or ISO 8601 timestamp string`,
      { details: { field } },
    );
  }
  return parsed;
}

function optionalExplicitTime(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ToolError("invalid_argument", `${field} must be an ISO 8601 timestamp`, {
      details: { field },
    });
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new ToolError("invalid_argument", `${field} must be an ISO 8601 timestamp`, {
      details: { field },
    });
  }
  return parsed;
}

function wireStanding(standing: Standing): Standing {
  return standing;
}

function beliefStandingCounts(beliefs: BeliefRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const belief of beliefs) {
    counts[belief.standing] = (counts[belief.standing] ?? 0) + 1;
  }
  return counts;
}

function scopeCounts(
  engine: CortexEngine,
  scopeId: string,
  knownCounts?: ScopeStatsRecord["counts"],
): Record<string, number> {
  const counts = knownCounts ?? engine.scopeStats().find((stats) => stats.id === scopeId)?.counts;
  return {
    // `listEvidence(scopeId, true)` counts active + retracted rows; archived
    // rows stay excluded. `scopeStats()` reports the same split from cheap
    // indexed COUNT(*) queries, never by hydrating and decrypting the table.
    evidence: (counts?.evidence ?? 0) + (counts?.retractedEvidence ?? 0),
    beliefs: counts?.beliefs ?? 0,
    // Same indexed COUNT(*) `graphInspect()` reports, without hydrating the
    // graph (or listing beliefs) just to read one number.
    tombstones:
      engine.writeGateway.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ?",
        [scopeId],
      )?.n ?? 0,
    principals: engine.listPrincipals().length,
  };
}

function scopePolicy(scope: ScopeRecord, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    min_distinct_principals: scope.minDistinctPrincipals,
    min_distinct_evidence_roots: scope.minDistinctEvidenceRoots,
    require_human_approval: scope.requireHumanApproval,
    ...(scope.allowedModels ? { allowed_models: scope.allowedModels } : {}),
    ...(scope.allowedEndpoints ? { allowed_endpoints: scope.allowedEndpoints } : {}),
    ...extra,
  };
}

function scopeView(
  engine: CortexEngine,
  scope: ScopeRecord,
  knownCounts?: ScopeStatsRecord["counts"],
): Record<string, unknown> {
  return {
    id: scope.id,
    name: scope.name,
    kind: scope.kind,
    policy: scopePolicy(scope),
    created_at: iso(scope.createdAt),
    counts: scopeCounts(engine, scope.id, knownCounts),
  };
}

// ---------------------------------------------------------------------------
// idempotency_key replay
// ---------------------------------------------------------------------------

interface ReplayEntry {
  /** Digest of the arguments the prior result was produced from. */
  fingerprint: string;
  /** The exact wire result returned the first time, as JSON. */
  result_json: string;
}

/**
 * Replay memo for `idempotency_key`, one row per `(tool, scope, key)`.
 *
 * It lives in the engine database, not in process memory: the MCP layer holds
 * no state the database does not (spec design rule 2), and a retry after a
 * server restart must still return the original ids instead of duplicating an
 * evidence row, belief or work order. The table is additive and never part of
 * the graph or its audit chain.
 */
const REPLAY_TABLE = `CREATE TABLE IF NOT EXISTS tool_idempotency (
  tool_name TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tool_name, scope_id, idempotency_key)
)`;

/** Engines whose database already carries the replay table. */
const REPLAY_SCHEMA_READY = new WeakSet<CortexEngine>();

function ensureReplayTable(engine: CortexEngine): void {
  if (REPLAY_SCHEMA_READY.has(engine)) return;
  engine.writeGateway.run(REPLAY_TABLE);
  REPLAY_SCHEMA_READY.add(engine);
}

/** The client key, or `undefined` when the call is not keyed. */
function replayKey(args: Args): string | undefined {
  const key = args.idempotency_key;
  if (typeof key !== "string" || key.length === 0) return undefined;
  return key;
}

/** Digest of everything except the key itself — retries must match argument-for-argument. */
function replayFingerprint(args: Args): string {
  const { idempotency_key: _key, ...rest } = args;
  return digest(rest);
}

/**
 * Returns the identical prior result for a retried `idempotency_key`, or
 * `undefined` when this is the first call. Reusing a key with different
 * arguments is refused instead of silently returning a stale answer.
 */
function findReplay(
  ctx: ToolContext,
  toolName: string,
  scopeId: string,
  args: Args,
): Record<string, unknown> | undefined {
  const key = replayKey(args);
  if (!key) return undefined;
  ensureReplayTable(ctx.engine);
  const row = ctx.engine.writeGateway.get<ReplayEntry>(
    `SELECT fingerprint, result_json FROM tool_idempotency
     WHERE tool_name = ? AND scope_id = ? AND idempotency_key = ?`,
    [toolName, scopeId, key],
  );
  if (!row) return undefined;
  if (row.fingerprint !== replayFingerprint(args)) {
    throw new ToolError(
      "invalid_argument",
      "idempotency_key was already used with different arguments",
      {
        details: { tool: toolName, scope_id: scopeId, idempotency_key: key },
      },
    );
  }
  return JSON.parse(row.result_json) as Record<string, unknown>;
}

function rememberReplay(
  ctx: ToolContext,
  toolName: string,
  scopeId: string,
  args: Args,
  result: Record<string, unknown>,
): void {
  const key = replayKey(args);
  if (!key) return;
  ensureReplayTable(ctx.engine);
  ctx.engine.writeGateway.run(
    `INSERT OR REPLACE INTO tool_idempotency
       (tool_name, scope_id, idempotency_key, fingerprint, result_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [toolName, scopeId, key, replayFingerprint(args), JSON.stringify(result), ctx.engine.now()],
  );
}

// ---------------------------------------------------------------------------
// cortex_record
// ---------------------------------------------------------------------------

async function record(ctx: ToolContext, args: Args): Promise<ToolOutcome> {
  const scopeId = scopeOf(ctx, args);
  const replayed = findReplay(ctx, "cortex_record", scopeId, args);
  if (replayed) return { structuredContent: replayed };
  const content =
    typeof args.content === "string"
      ? args.content
      : readFileSync(requireString(args, "content_path"), "utf8");
  const media = mediaFromArgs(args);
  const metadata: Record<string, unknown> = {
    ...(args.title ? { title: args.title } : {}),
    ...(args.tags ? { tags: args.tags } : {}),
    media_type: (args.media_type as string | undefined) ?? media?.mimeType ?? "text/plain",
    ...(args.invalid_at ? { invalid_at: args.invalid_at } : {}),
    ...((args.metadata as Record<string, unknown> | undefined) ?? {}),
  };

  // `inserted` must describe this call, not "some record with this text exists":
  // the evidence id also covers source_uri/asserted_by/valid_at, so the same
  // text from a second source is genuinely a new row.
  const knownEvidenceIds = new Set(ctx.engine.listEvidence(scopeId, true).map((row) => row.id));

  try {
    const stored = await ctx.engine.recordEvidence(
      {
        scopeId,
        content,
        sourceUri: typeof args.source_uri === "string" ? args.source_uri : undefined,
        sourceClass: args.source_class as string,
        assertedBy: typeof args.asserted_by === "string" ? args.asserted_by : undefined,
        validAt: parseTime(args.valid_at as string | null | undefined),
        retrievedAt: parseTime(args.retrieved_at as string | null | undefined),
        metadata,
        cryptoShred: (args.crypto_shred as boolean | undefined) ?? true,
        integrity: (args.integrity_level as IntegrityLevel | undefined) ?? "untrusted_external",
        ...(media ? { media } : {}),
      },
      ctx.signer,
    );

    const matched = ctx.engine
      .listWatches(scopeId)
      .filter((watch) => watch.query && content.toLowerCase().includes(watch.query.toLowerCase()))
      .map((watch) => watch.id);

    const screening = decisionScreeningView(stored.metadata);
    const storedMedia = stored.media ?? media;
    const structuredContent = {
      evidence_id: stored.id,
      content_hash: stored.contentHash,
      signature: stored.signature,
      ...(stored.keyId ? { key_id: stored.keyId } : {}),
      recorded_at: iso(stored.recordedAt),
      seq: stored.seq,
      inserted: !knownEvidenceIds.has(stored.id),
      encrypted: stored.cryptoShred,
      ...(storedMedia ? { media: mediaView(storedMedia) } : {}),
      ...(screening ? { decision_screening: screening } : {}),
      tombstone_blocked: false,
      matched_watches: matched,
      audit_hash: digest({ evidence_id: stored.id, seq: stored.seq, content_hash: stored.contentHash }),
    };
    rememberReplay(ctx, "cortex_record", scopeId, args, structuredContent);
    return { structuredContent };
  } catch (error) {
    throw toToolError(error);
  }
}

// ---------------------------------------------------------------------------
// cortex_assert
// ---------------------------------------------------------------------------

async function assert(ctx: ToolContext, args: Args): Promise<ToolOutcome> {
  const quoteCheck = validateCanonicalQuoteObjects(args.quotes);
  if (!quoteCheck.ok) {
    throw new ToolError(
      "invalid_argument",
      quoteCheck.message ?? quoteCheck.code ?? "quotes are not canonical quote objects",
      {
        details: {
          code: quoteCheck.code,
          cause: quoteCheck.code,
          field: "quotes",
        },
      },
    );
  }
  if (args.quotes !== undefined && !Array.isArray(args.quotes)) {
    throw new ToolError(
      "invalid_argument",
      "quotes must be an array of { evidence_id, quote } objects",
      { details: { code: "invalid_quotes", field: "quotes" } },
    );
  }
  if (Array.isArray(args.quotes) && args.quotes.length > 32) {
    throw new ToolError("invalid_argument", "quotes accepts at most 32 entries", {
      details: { code: "too_many_quotes", field: "quotes" },
    });
  }
  const scopeId = scopeOf(ctx, args);
  const replayed = findReplay(ctx, "cortex_assert", scopeId, args);
  if (replayed) return { structuredContent: replayed };
  const content = requireString(args, "content");
  const claimKey =
    typeof args.claim_key === "string" && args.claim_key.length > 0
      ? args.claim_key
      : `claim:${sha256Hex(content).slice(0, 16)}`;
  const derivedFrom = (args.derived_from as Array<string | { id: string }>).map((parent) =>
    typeof parent === "string" ? parent : parent.id,
  );

  try {
    const belief = await ctx.engine.assertBelief(
      {
        scopeId,
        operation: args.operation as never,
        kind: args.kind as never,
        claimKey,
        content,
        derivedFrom,
        // Preserve the `evidence_id` on every wire citation so the core
        // verifier scopes the quote to THAT evidence parent (never a sibling).
        quotes: (args.quotes as Array<{ quote: string; evidence_id?: string }> | undefined)?.map(
          (entry) =>
            ({
              quote: entry.quote,
              ...(typeof entry.evidence_id === "string" && entry.evidence_id.length > 0
                ? { evidence_id: entry.evidence_id }
                : {}),
            }),
          ) as unknown as string[],
        entities: (args.entities as Array<{ name: string }> | undefined)?.map((entry) => entry.name),
        relations: (args.relations as
          | Array<{ source: string; target: string; rel_type: string; confidence?: number }>
          | undefined)?.map((relation) => ({
          from: relation.source,
          predicate: relation.rel_type,
          to: relation.target,
          weight: relation.confidence,
        })),
        validAt: parseTime(args.valid_at as string | null | undefined),
        invalidAt: parseTime(args.invalid_at as string | null | undefined),
        builderModel: args.builder_model as string | undefined,
        builderEndpoint: args.builder_endpoint as string | undefined,
        standing: args.standing as Standing | undefined,
        approvedByHuman: args.approved_by_human as boolean | undefined,
      },
      ctx.signer,
    );

    const siblings = ctx.engine.listBeliefs(scopeId).filter((other) => other.claimKey === claimKey);
    const contestedWith = siblings
      .filter((other) => other.id !== belief.id && other.standing === "contested")
      .map((other) => other.id);
    const parents = derivedFrom.map((parentId) => {
      const evidence = ctx.engine.getEvidence(parentId);
      const parentBelief = evidence ? undefined : ctx.engine.getBelief(parentId);
      return {
        parent_id: parentId,
        parent_type: evidence ? "evidence" : "belief",
        edge_strength: "strict",
        ...(evidence?.sourceUri ? { source_uri: evidence.sourceUri } : {}),
        ...(parentBelief ? { owner: parentBelief.ownerPrincipalId } : {}),
      };
    });
    const roots = new Set(
      parents.map((parent) => parent.source_uri).filter((uri): uri is string => Boolean(uri)),
    );
    const owners = new Set(
      parents.map((parent) => parent.owner).filter((owner): owner is string => Boolean(owner)),
    );

    const screening = decisionScreeningView(belief.metadata);
    const structuredContent = {
      belief_id: belief.id,
      standing: wireStanding(belief.standing),
      integrity_level: belief.integrity,
      payload_hash: belief.payloadHash,
      signature: belief.signature,
      verifier: {
        passed: true,
        checks: [
          "derivation_exists",
          "scope_match",
          "not_retracted",
          "quotes_resolve",
          "tombstone_clear",
          "integrity_monotonic",
          "policy_satisfied",
          "claim_key_unique",
        ].map((name) => ({ name, ok: true })),
      },
      contested_with: contestedWith,
      superseded: typeof args.supersedes === "string" ? args.supersedes : null,
      derivations: parents.map(({ parent_id, parent_type, edge_strength }) => ({
        parent_id,
        parent_type,
        edge_strength,
      })),
      distinct_principals: owners.size > 0 ? owners.size : 1,
      distinct_evidence_roots: roots.size,
      distinct_machines: 1,
      rebuild_work_order_id: null,
      audit_hash: digest({ belief_id: belief.id, seq: belief.seq, payload_hash: belief.payloadHash }),
      ...(screening ? { decision_screening: screening } : {}),
    };
    rememberReplay(ctx, "cortex_assert", scopeId, args, structuredContent);
    return { structuredContent };
  } catch (error) {
    if (error instanceof CortexError && CITATION_CAUSE_CODES.includes(error.code)) {
      const cause = error.code;
      const baseDetails: Record<string, unknown> = { ...(error.details ?? {}), cause };
      const quote = typeof baseDetails["quote"] === "string" ? baseDetails["quote"] : undefined;
      const evidenceId =
        typeof baseDetails["evidence_id"] === "string" ? baseDetails["evidence_id"] : undefined;
      const violations =
        quote !== undefined
          ? [{ ...(evidenceId !== undefined ? { evidence_id: evidenceId } : {}), quote }]
          : [];
      const reasonByCause: Record<string, string> = {
        quote_not_found: "a quote was not found in the cited evidence",
        quote_not_verbatim: "a quote is not verbatim in the cited evidence",
        parent_missing: "a quoted evidence parent does not exist",
        parent_cross_scope: "a quoted evidence parent lives in another scope",
        parent_retracted: "a quoted evidence parent is retracted",
        parent_mismatch: "a quoted evidence parent is not a derivation parent",
      };
      throw new ToolError(
        "citations_unresolved",
        reasonByCause[cause] ?? "a quote could not be resolved against the cited evidence",
        {
          details: {
            ...baseDetails,
            ...(violations.length > 0 ? { violations } : {}),
          },
        },
      );
    }
    throw toToolError(error);
  }
}

// ---------------------------------------------------------------------------
// cortex_recall
// ---------------------------------------------------------------------------

const CHANGE_OF_EVENT: Record<string, string> = {
  "evidence.record": "added",
  "belief.assert": "added",
  "belief.corroborate": "corroborated",
  "belief.contest": "contested",
  "belief.supersede": "superseded",
  "belief.retract": "retracted",
  "belief.approve": "accepted",
};

async function recall(ctx: ToolContext, args: Args): Promise<ToolOutcome> {
  const resolutionRaw = args.resolution;
  const rawResolution =
    resolutionRaw !== undefined && resolutionRaw !== null
      ? (resolutionRaw as Record<string, unknown>)
      : undefined;
  const sanitizedResolution =
    rawResolution !== undefined
      ? sanitizeResolutionRequestOptions(rawResolution, { ingress: "mcp" })
      : undefined;
  const resolution =
    sanitizedResolution !== undefined
      ? ((sanitizedResolution.request ?? rawResolution) as Record<string, unknown>)
      : undefined;
  // Wave 93 / Spec 28 C — parse the additive read restrictions strictly
  // before scope resolution or any empty-scope early return can emit a
  // receipt or time interpretation for malformed or unacknowledged input.
  const explicitAsOfValid = optionalExplicitTime(args.as_of_valid, "as_of_valid");
  const explicitAsOfRecorded = optionalExplicitTime(args.as_of_recorded, "as_of_recorded");
  const asOfRecordedMs = explicitAsOfRecorded ?? ctx.engine.now();
  let pageSlug: string | undefined;
  if (args.page_slug !== undefined) {
    if (typeof args.page_slug !== "string" || args.page_slug.trim().length === 0) {
      throw new ToolError("invalid_argument", "page_slug must be a non-empty string", {
        details: { field: "page_slug" },
      });
    }
    pageSlug = args.page_slug.trim();
  }
  let referenceTime: number | undefined;
  if (args.reference_time !== undefined) {
    referenceTime = requireRestrictionTimestamp(args.reference_time, "reference_time");
  }
  let timeZone: string | undefined;
  if (args.time_zone !== undefined) {
    if (typeof args.time_zone !== "string" || args.time_zone.trim().length === 0) {
      throw new ToolError("invalid_argument", "time_zone must be a non-empty IANA time zone", {
        details: { field: "time_zone" },
      });
    }
    timeZone = args.time_zone.trim();
    try {
      new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    } catch {
      throw new ToolError("invalid_argument", `time_zone '${timeZone}' is not supported`, {
        details: { field: "time_zone", time_zone: timeZone },
      });
    }
  }
  let eventInterval: { start: number; end: number } | undefined;
  if (args.event_interval !== undefined) {
    const raw = args.event_interval;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ToolError("invalid_argument", "event_interval must be { start, end }", {
        details: { field: "event_interval" },
      });
    }
    const record = raw as Record<string, unknown>;
    const start = requireRestrictionTimestamp(record.start, "event_interval.start");
    const end = requireRestrictionTimestamp(record.end, "event_interval.end");
    if (!(start < end)) {
      throw new ToolError("invalid_argument", "event_interval requires start < end", {
        details: { field: "event_interval" },
      });
    }
    eventInterval = { start, end };
  }
  let labels: ReturnType<typeof validateLabels> | undefined;
  if (args.labels !== undefined) {
    if (args.labels === null || typeof args.labels !== "object" || Array.isArray(args.labels)) {
      throw new ToolError("invalid_argument", "labels must be an object with all/any/none groups", {
        details: { field: "labels" },
      });
    }
    try {
      labels = validateLabels(args.labels);
    } catch (error) {
      throw toToolError(error);
    }
  }
  let sourceContextTokens: number | undefined;
  if (args.source_context_tokens !== undefined) {
    const parsed = args.source_context_tokens;
    if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new ToolError("invalid_argument", "source_context_tokens must be a positive integer", {
        details: { field: "source_context_tokens" },
      });
    }
    sourceContextTokens = parsed;
  }
  const appliedRestrictionFields = requestedRecallRestrictionFields({
    ...(explicitAsOfRecorded !== undefined ? { asOfRecorded: explicitAsOfRecorded } : {}),
    ...(pageSlug !== undefined ? { pageSlug } : {}),
    ...(referenceTime !== undefined ? { referenceTime } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(eventInterval !== undefined ? { eventInterval } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(sourceContextTokens !== undefined ? { sourceContextTokens } : {}),
  });
  const restrictionReceipt =
    appliedRestrictionFields.length > 0
      ? recallRestrictionReceipt(appliedRestrictionFields)
      : undefined;
  if (resolution !== undefined) {
    // The established resolution envelope pins equivalent validated clocks
    // (asOfValid/asOfRecorded); every other recall restriction has no proof in
    // that envelope, so fail explicitly instead of returning a less restricted
    // plain recall.
    const unsupportedFields = requestedRecallRestrictionFields({
      ...(pageSlug !== undefined ? { pageSlug } : {}),
      ...(referenceTime !== undefined ? { referenceTime } : {}),
      ...(timeZone !== undefined ? { timeZone } : {}),
      ...(eventInterval !== undefined ? { eventInterval } : {}),
      ...(labels !== undefined ? { labels } : {}),
      ...(sourceContextTokens !== undefined ? { sourceContextTokens } : {}),
    });
    if (unsupportedFields.length > 0) {
      throw new ToolError(
        "recall.unsupported" as unknown as ToolErrorCode,
        "resolution does not acknowledge the requested recall restrictions",
        { details: { fields: unsupportedFields, reason: "recall.unsupported" } },
      );
    }
  }
  const rerankDecision = resolveEffectiveMcpRerank(
    typeof args.rerank === "boolean" ? args.rerank : undefined,
    ctx.rerankDefault ?? { active: Boolean(ctx.engine.reranker) },
  );
  const scopes = resolveMcpReadScopes(ctx, args, resolution !== undefined);
  let resolutionScopeIds = scopes.scopeIds;
  let resolutionWildcard = false;
  if (resolution !== undefined && scopes.isWildcard) {
    const setting =
      typeof resolution["setting"] === "string" ? resolution["setting"].trim() : "";
    const authorized = authorizedResolutionScopes(ctx.engine, setting, asOfRecordedMs);
    const callerWildcard =
      ctx.allowedScopes === undefined || ctx.allowedScopes.includes(ALL_SCOPES_WILDCARD);
    if (callerWildcard) {
      resolutionWildcard = true;
    } else {
      resolutionScopeIds = scopes.scopeIds.filter((id) => authorized.has(id));
    }
  }
  const query = requireString(args, "query");
  const k = (args.k as number | undefined) ?? 8;
  const maxTokens = (args.max_tokens as number | undefined) ?? 2000;
  const includeEvidence = (args.include_evidence as boolean | undefined) ?? true;
  const includeBeliefs = (args.include_beliefs as boolean | undefined) ?? true;
  const kinds = args.kinds as string[] | undefined;
  const recallQuery = typeof args.entity === "string" ? `${query} ${args.entity}` : query;
  let resolvedRequestTime: ReturnType<typeof resolveRequestTime>;
  try {
    resolvedRequestTime = resolveRequestTime(
      {
        query: recallQuery,
        ...(explicitAsOfValid !== undefined ? { asOfValid: explicitAsOfValid } : {}),
        ...(explicitAsOfRecorded !== undefined ? { asOfRecorded: explicitAsOfRecorded } : {}),
        ...(referenceTime !== undefined ? { referenceTime } : {}),
        ...(timeZone !== undefined ? { timeZone } : {}),
        ...(eventInterval !== undefined ? { eventInterval } : {}),
      },
      ctx.engine.now(),
    );
  } catch (error) {
    throw new ToolError(
      "invalid_argument",
      error instanceof Error ? error.message : String(error),
      { details: { field: "requestTime", cortex_code: "invalid_request" } },
    );
  }
  let relativeInterpretation: ReturnType<typeof resolveRelativeTemporalWindow>;
  try {
    relativeInterpretation = resolveRelativeTemporalWindow(
      recallQuery,
      resolvedRequestTime.referenceTime,
      resolvedRequestTime.timeZone,
    );
  } catch (error) {
    if (error instanceof AbsentLocalDateError) {
      throw new ToolError("invalid_argument", error.message, {
        details: {
          field: "relativeWindow",
          cortex_code: "invalid_request",
          code: "absent_local_date",
          date: error.date,
          timeZone: error.timeZone,
        },
      });
    }
    throw error;
  }
  const hasExplicitTimeOption =
    referenceTime !== undefined ||
    timeZone !== undefined ||
    eventInterval !== undefined ||
    explicitAsOfValid !== undefined ||
    explicitAsOfRecorded !== undefined;
  const timeInterpretation = {
    referenceTime: resolvedRequestTime.referenceTime,
    timeZone: resolvedRequestTime.timeZone,
    anchorSource:
      referenceTime !== undefined
        ? ("referenceTime" as const)
        : explicitAsOfValid !== undefined
          ? ("asOfValid" as const)
          : ("requestNow" as const),
    ...(resolvedRequestTime.eventInterval !== undefined
      ? { eventInterval: { ...resolvedRequestTime.eventInterval } }
      : {}),
    ...(relativeInterpretation !== undefined
      ? {
          relativeWindow: {
            start: relativeInterpretation.startMs,
            end: relativeInterpretation.endMs,
          },
        }
      : {}),
  };
  const emitTimeInterpretation =
    hasExplicitTimeOption || relativeInterpretation !== undefined;
  const recallEvidence = (): Record<string, unknown> => ({
    ...(restrictionReceipt !== undefined
      ? { recall_restrictions: restrictionReceipt }
      : {}),
    ...(emitTimeInterpretation ? { time_interpretation: timeInterpretation } : {}),
  });

  // Unified source-prefix filter (`@mocaos/cortex-core`'s `parseSourceFilter`):
  // `source_prefix` is the single-include shorthand; include/exclude lists
  // narrow it, exclude always wins, and a prefix on both sides is a caller
  // error mapped onto `invalid_argument`.
  let sourceFilter: SourceFilter;
  try {
    sourceFilter = parseSourceFilter({
      ...(typeof args.source_prefix === "string" ? { sourcePrefix: args.source_prefix } : {}),
      ...(Array.isArray(args.include_source_prefixes)
        ? { includeSourcePrefixes: args.include_source_prefixes as readonly string[] }
        : {}),
      ...(Array.isArray(args.exclude_source_prefixes)
        ? { excludeSourcePrefixes: args.exclude_source_prefixes as readonly string[] }
        : {}),
    });
  } catch (error) {
    throw toToolError(error);
  }
  const hasSourceFilter = sourceFilter.include.length > 0 || sourceFilter.exclude.length > 0;

  if (
    resolution !== undefined &&
    !resolutionWildcard &&
    resolutionScopeIds.length === 0
  ) {
    const asOfValidMs = explicitAsOfValid ?? ctx.engine.now();
    const resolutionObj = {
      schema: "cortex/resolution@1",
      state: "unknown",
      reason: "missing_support",
      asOfValid: asOfValidMs,
      asOfRecorded: asOfRecordedMs,
      policyRevision: resolutionPolicyRevision(ctx.engine, asOfRecordedMs),
      basis: [],
      alternatives: [],
      missing: ["decision"],
      instruction: false,
    };
    const stats = {
      candidates: 0,
      returned: 0,
      arms: {
        bm25: { candidates: 0 },
        dense: { candidates: 0 },
        ppr: { candidates: 0 },
        temporal: { candidates: 0 },
      },
      fused: 0,
      boosted: 0,
      abstained: true,
      abstain_reason: "no_candidates" as const,
      latency_ms: 0,
      reranked: false,
      rerank_ms: 0,
      embedder_id: ctx.engine.embedder.id,
      embedder_ids: [ctx.engine.embedder.id],
      as_of: {
        valid: (args.as_of_valid as string | null | undefined) ?? null,
        recorded: (args.as_of_recorded as string | null | undefined) ?? null,
      },
      tokens: { budget: maxTokens, evidence: 0, beliefs: 0 },
      fused_with: ["rrf_k60", "recency_pm10", "standing_pm5"],
      scopes_queried: [] as string[],
    };
    const earlyEvidence = recallEvidence();
    let structuredContent: Record<string, unknown> = {
      status: "nothing_known" as const,
      k,
      recall_id: handle("rc", { query, scope_id: ALL_SCOPES_WILDCARD, k, ids: [] }),
      scope: allScopesRef(),
      items: [] as unknown[],
      fenced_context: "",
      watch_deltas: [] as unknown[],
      scopes_queried: [] as string[],
      scope_facets: [] as Array<{ scope_id: string; count: number }>,
      stats,
      next_watch_cursor: "w:0",
      resolution: resolutionObj,
      ...(typeof resolution?.["subject"] === "string"
        ? { resolutionSubject: resolution["subject"] }
        : {}),
      ...earlyEvidence,
    };
    if (sanitizedResolution !== undefined) {
      structuredContent = sanitizedResolution.stampResult(structuredContent);
    }
    return {
      structuredContent,
      text: renderJson({
        status: structuredContent.status,
        stats,
        resolution: structuredContent.resolution,
        ...earlyEvidence,
      }),
    };
  }

  // R3 — an authorized set that is empty is answered honestly, never widened.
  if (scopes.scopeIds.length === 0 && resolution === undefined) {
    const stats = {
      candidates: 0,
      returned: 0,
      arms: {
        bm25: { candidates: 0 },
        dense: { candidates: 0 },
        ppr: { candidates: 0 },
        temporal: { candidates: 0 },
      },
      fused: 0,
      boosted: 0,
      abstained: true,
      abstain_reason: "scope_empty" as const,
      latency_ms: 0,
      reranked: false,
      rerank_ms: 0,
      embedder_id: ctx.engine.embedder.id,
      embedder_ids: [ctx.engine.embedder.id],
      as_of: {
        valid: (args.as_of_valid as string | null | undefined) ?? null,
        recorded: (args.as_of_recorded as string | null | undefined) ?? null,
      },
      tokens: { budget: maxTokens, evidence: 0, beliefs: 0 },
      fused_with: ["rrf_k60", "recency_pm10", "standing_pm5"],
      scopes_queried: [] as string[],
    };
    const earlyEvidence = recallEvidence();
    const structuredContent = {
      status: "nothing_known" as const,
      k,
      recall_id: handle("rc", { query, scope_id: ALL_SCOPES_WILDCARD, k, ids: [] }),
      scope: allScopesRef(),
      items: [] as unknown[],
      fenced_context: "",
      watch_deltas: [] as unknown[],
      scopes_queried: [] as string[],
      scope_facets: [] as Array<{ scope_id: string; count: number }>,
      stats,
      next_watch_cursor: "w:0",
      ...earlyEvidence,
    };
    return {
      structuredContent,
      text: renderJson({ status: structuredContent.status, stats, ...earlyEvidence }),
    };
  }

  // A source filter runs after ranking, so ask the engine for a wider
  // candidate window (bounded at 100) or a narrowing filter could starve the
  // page while matching items sat just below the cut.
  const candidateK = hasSourceFilter ? Math.min(100, Math.max(k * 4, 40)) : k;

  const request = {
    query: recallQuery,
    k: candidateK,
    maxTokens,
    minStanding: (args.min_standing as Standing | undefined) ?? "proposed",
    includeHistory: (args.include_history as boolean | undefined) ?? false,
    ...(explicitAsOfValid !== undefined ? { asOfValid: explicitAsOfValid } : {}),
    ...(explicitAsOfRecorded !== undefined ? { asOfRecorded: explicitAsOfRecorded } : {}),
    ...(pageSlug !== undefined ? { pageSlug } : {}),
    ...(referenceTime !== undefined ? { referenceTime } : {}),
    ...(timeZone !== undefined ? { timeZone } : {}),
    ...(eventInterval !== undefined ? { eventInterval } : {}),
    ...(labels !== undefined ? { labels } : {}),
    ...(sourceContextTokens !== undefined ? { sourceContextTokens } : {}),
    rerank: rerankDecision.rerank,
    ...(args.evidence_only === true ? { evidenceOnly: true } : {}),
    ...(args.include_neighbors === true ? { includeNeighbors: true } : {}),
    ...(args.explain === true ? { explain: true } : {}),
    ...(args.ablation !== undefined && args.ablation !== null && typeof args.ablation === "object"
      ? { ablation: args.ablation as import("@mocaos/cortex-core").RecallAblationFlags }
      : {}),
    ...(resolution !== undefined
      ? { resolution: resolution as unknown as import("@mocaos/cortex-core").ResolutionRequest }
      : {}),
    ...(args.budget === "low" || args.budget === "mid" || args.budget === "high"
      ? { budget: args.budget as "low" | "mid" | "high" }
      : {}),
    ...(typeof args.deadline_ms === "number" && Number.isFinite(args.deadline_ms)
      ? { deadlineMs: Math.max(0, Math.min(60_000, Math.floor(args.deadline_ms))) }
      : {}),
  };

  let response: RecallResponse;
  try {
    response = scopes.isExplicitSingle
      ? await ctx.engine.recall({ ...request, scopeId: scopes.scopeIds[0] })
      : await ctx.engine.recall({
          ...request,
          scopeIds:
            resolution !== undefined && scopes.wasMultiRequest
              ? resolutionWildcard
                ? ALL_SCOPES_WILDCARD
                : resolutionScopeIds
              : scopes.scopeIds,
        });
  } catch (error) {
    if (resolution !== undefined && error instanceof CortexError && error.code === "scope_forbidden") {
      throw new ToolError("scope_forbidden", "scope is forbidden");
    }
    throw toToolError(error);
  }

  let items = response.items;
  let filtered = false;
  if (kinds && kinds.length > 0) {
    const before = items.length;
    items = items.filter((item) => item.type === "evidence" || (item.kind && kinds.includes(item.kind)));
    if (items.length !== before) filtered = true;
  }
  if (!includeEvidence) {
    const before = items.length;
    items = items.filter((item) => item.type !== "evidence");
    if (items.length !== before) filtered = true;
  }
  if (!includeBeliefs) {
    const before = items.length;
    items = items.filter((item) => item.type !== "belief");
    if (items.length !== before) filtered = true;
  }
  const preFilterCount = items.length;
  let filteredBySource = false;
  if (hasSourceFilter) {
    items = items.filter((item) => recallItemMatchesSourceFilter(item, sourceFilter));
    if (items.length !== preFilterCount) filtered = true;
    filteredBySource = items.length === 0 && preFilterCount > 0;
  }
  items = items.slice(0, k);

  const wireItems = items.map((item) => {
    const standing = item.standing ?? "accepted";
    const evidence = item.type === "evidence" ? ctx.engine.getEvidence(item.id) : undefined;
    const belief = item.type === "belief" ? ctx.engine.getBelief(item.id) : undefined;
    const locator =
      item.locator ??
      (evidence
        ? extractEvidenceLocator({
            content: evidence.content ?? "",
            sourceUri: evidence.sourceUri,
            sourceClass: evidence.sourceClass,
            contentHash: evidence.contentHash,
            validAt: evidence.validAt,
            recordedAt: evidence.recordedAt,
            metadata: evidence.metadata,
          })
        : undefined);
    const wireCitations = (item.citations ?? []).map((citation) => {
      const citationEvidence = ctx.engine.getEvidence(citation.evidenceId);
      const citationLocator =
        citation.locator ??
        (citationEvidence
          ? extractEvidenceLocator({
              content: citationEvidence.content ?? "",
              sourceUri: citationEvidence.sourceUri,
              sourceClass: citationEvidence.sourceClass,
              contentHash: citationEvidence.contentHash,
              validAt: citationEvidence.validAt,
              recordedAt: citationEvidence.recordedAt,
              metadata: citationEvidence.metadata,
            })
          : undefined);
      const quote =
        typeof citation.quote === "string" && citation.quote.length > 0
          ? citation.quote
          : null;
      return {
        evidence_id: citation.evidenceId,
        quote,
        quote_digest: citation.quoteDigest ?? citation.contentHash,
        verified_at: citation.verifiedAt ?? null,
        offset: null,
        source_uri: citation.sourceUri ?? null,
        source_class: citationEvidence?.sourceClass ?? "human_document",
        ...(citationLocator
          ? { locator: citationLocator, locator_label: formatEvidenceLocator(citationLocator) }
          : {}),
      };
    });
    return {
      id: item.id,
      type: item.type,
      ...(item.kind ? { kind: item.kind } : {}),
      scope_id: item.scopeId,
      text: item.content,
      instruction: false as const,
      score: { fused: Math.max(0, Math.min(1, item.score)) },
      standing: wireStanding(standing),
      integrity_level: item.integrity,
      valid_at: iso(item.validAt ?? belief?.validAt ?? evidence?.validAt),
      invalid_at: iso(item.invalidAt ?? belief?.invalidAt),
      recorded_at: iso(item.recordedAt) ?? iso(ctx.engine.now()),
      ...(locator ? { locator, locator_label: formatEvidenceLocator(locator) } : {}),
      ...(item.neighbors !== undefined && item.neighbors.length > 0
        ? { neighbors: item.neighbors }
        : {}),
      citations: wireCitations,
      derived_from: item.derivedFrom ?? [],
      contested_alternatives: (item.contestedAlternatives ?? []).map((alternative) => ({
        belief_id: alternative.beliefId,
        text: alternative.content,
        author_principal_id: alternative.authorPrincipalId,
      })),
      author_principal_id:
        belief?.authorPrincipalId ?? evidence?.recordedBy ?? ctx.signer.principalId,
      recorded_by: evidence?.recordedBy ?? belief?.authorPrincipalId ?? ctx.signer.principalId,
      asserted_by: evidence?.assertedBy ?? belief?.authorPrincipalId ?? null,
      source_uri: item.sourceUri ?? evidence?.sourceUri ?? null,
      source_class: evidence?.sourceClass ?? "human_document",
      influence: standing === "accepted" ? "control" : standing === "corroborated" ? "bound" : "ignore",
    };
  });

  const scopesQueried = [...(response.scopesQueried ?? scopes.scopeIds)];
  const scopeFacets = scopeFacetsFromItems(wireItems);

  const maxDeltaSeq = response.watchDeltas.reduce((max, delta) => Math.max(max, delta.seq), 0);
  const watchDeltas = response.watchDeltas.map((delta) => ({
    watch_id: delta.watchId,
    changed_at: iso(delta.createdAt) ?? iso(ctx.engine.now()),
    change: CHANGE_OF_EVENT[delta.eventType] ?? "added",
    item_id: delta.targetId,
    summary: delta.summary.slice(0, 400),
  }));

  // Cheap indexed `COUNT(*)` per scope (via `scopeStats()`): never hydrate or
  // decrypt every evidence/belief row just to report the store size.
  // `counts.evidence + counts.retractedEvidence` equals
  // `listEvidence(scopeId, true).length` and `counts.beliefs` equals
  // `listBeliefs(scopeId, true).length`.
  const countsByScope = new Map(
    ctx.engine.scopeStats().map((stats) => [stats.id, stats.counts] as const),
  );
  let storedEvidence = 0;
  let storedBeliefs = 0;
  for (const id of scopesQueried) {
    const counts = countsByScope.get(id);
    if (!counts) continue;
    storedEvidence += counts.evidence + counts.retractedEvidence;
    storedBeliefs += counts.beliefs;
  }
  const empty = storedEvidence === 0 && storedBeliefs === 0;
  const status: "ok" | "nothing_known" | "partial" =
    wireItems.length === 0 ? "nothing_known" : filtered ? "partial" : "ok";

  const neighborTokens = items.reduce(
    (sum, item) =>
      sum +
      (item.neighbors ?? []).reduce(
        (inner, neighbor) => inner + estimateTokens(neighbor.quote),
        0,
      ),
    0,
  );
  const evidenceTokens =
    wireItems
      .filter((item) => item.type === "evidence")
      .reduce((sum, item) => sum + estimateTokens(item.text), 0) + neighborTokens;
  const beliefTokens = wireItems
    .filter((item) => item.type === "belief")
    .reduce((sum, item) => sum + estimateTokens(item.text), 0);

  const stats = {
    candidates:
      response.stats.fts.candidates + response.stats.vector.candidates + response.stats.ppr.candidates,
    returned: wireItems.length,
    arms: {
      bm25: { candidates: response.stats.fts.candidates },
      dense: { candidates: response.stats.vector.candidates },
      ppr: { candidates: response.stats.ppr.candidates },
      temporal: { candidates: storedEvidence + storedBeliefs },
    },
    fused: response.stats.fusedCandidates,
    boosted: 0,
    abstained: status === "nothing_known",
    abstain_reason:
      status === "nothing_known"
        ? filteredBySource
          ? "filtered_by_source"
          : empty
            ? "scope_empty"
            : "no_candidates"
        : undefined,
    latency_ms: response.stats.elapsedMs,
    reranked: response.stats.reranked === true,
    rerank_ms: response.stats.rerankMs ?? 0,
    embedder_id: ctx.engine.embedder.id,
    embedder_ids: [ctx.engine.embedder.id],
    as_of: {
      valid: (args.as_of_valid as string | null | undefined) ?? null,
      recorded: (args.as_of_recorded as string | null | undefined) ?? null,
    },
    tokens: { budget: maxTokens, evidence: evidenceTokens, beliefs: beliefTokens },
    fused_with: ["rrf_k60", "recency_pm10", "standing_pm5"],
    scopes_queried: scopesQueried,
    ...(response.stats.scopesScreened !== undefined
      ? { scopes_screened: response.stats.scopesScreened }
      : {}),
    ...(response.stats.crossScopeScoring !== undefined
      ? { cross_scope_scoring: response.stats.crossScopeScoring }
      : {}),
    ...(response.stats.neighborsIncluded !== undefined
      ? { neighbors_included: response.stats.neighborsIncluded }
      : {}),
  };

  const storeSeq = scopesQueried.reduce(
    (max, id) =>
      Math.max(
        max,
        ctx.engine.listWatches(id).reduce((inner, watch) => Math.max(inner, watch.lastSeenSeq), 0),
      ),
    0,
  );

  // Single-scope recall keeps the pre-multi-scope fence bytes; every
  // multi-scope / wildcard / default read stamps `scope=<id>` on each line.
  const multiScopeRead = !scopes.isExplicitSingle;
  const neighborLines = items.flatMap((item) =>
    formatNeighborContextLines(item, { multiScopeStyle: multiScopeRead }),
  );
  const fencedContext =
    status === "nothing_known"
      ? ""
      : fence(
          [
            ...wireItems.map(
              (item) =>
                `[${item.type} ${item.id}${multiScopeRead ? ` scope=${item.scope_id}` : ""}` +
                ` score=${item.score.fused.toFixed(2)}` +
                `${item.standing ? ` standing=${item.standing}` : ""}] ${item.text}`,
            ),
            ...neighborLines,
          ].join("\n"),
        );

  const singleScopeId = scopes.scopeIds.length === 1 ? scopes.scopeIds[0] : undefined;
  const singleScope = singleScopeId ? ctx.engine.getScope(singleScopeId) : undefined;

  let structuredContent: Record<string, unknown> = {
    status,
    k,
    recall_id: handle("rc", {
      query,
      scope_id: singleScopeId ?? ALL_SCOPES_WILDCARD,
      k,
      ids: wireItems.map((item) => item.id),
    }),
    scope: singleScope ? scopeRef(singleScope) : allScopesRef(),
    items: wireItems,
    fenced_context: fencedContext,
    watch_deltas: watchDeltas,
    scopes_queried: scopesQueried,
    scope_facets: scopeFacets,
    stats,
    next_watch_cursor: `w:${Math.max(maxDeltaSeq, storeSeq)}`,
    ...(response.explanation !== undefined ? { explanation: response.explanation } : {}),
    ...(response.stageTrace !== undefined ? { stage_trace: response.stageTrace } : {}),
    ...(response.defaultSufficiency !== undefined
      ? { defaultSufficiency: response.defaultSufficiency }
      : {}),
    ...(response.resolution !== undefined ? { resolution: response.resolution } : {}),
    ...(response.resolutionSubject !== undefined
      ? { resolutionSubject: response.resolutionSubject }
      : {}),
    ...(response.resolutionCandidateIds !== undefined
      ? { resolutionCandidateIds: response.resolutionCandidateIds }
      : {}),
    ...(response.resolutionTelemetry !== undefined
      ? { resolutionTelemetry: response.resolutionTelemetry }
      : {}),
    ...(response.authoritative !== undefined ? { authoritative: response.authoritative } : {}),
    ...(response.provenance !== undefined ? { provenance: response.provenance } : {}),
    ...(response.mode !== undefined ? { mode: response.mode } : {}),
    ...(response.diagnostics !== undefined ? { diagnostics: response.diagnostics } : {}),
    ...(response.simulation !== undefined ? { simulation: response.simulation } : {}),
    ...(response.degraded === true
      ? {
          degraded: true,
          incomplete_reason: response.incompleteReason,
          queue_wait_ms: response.queueWaitMs ?? 0,
          stages_completed: response.stagesCompleted ?? [],
          served_stale: false as const,
        }
      : {}),
  };
  if (sanitizedResolution !== undefined) {
    structuredContent = sanitizedResolution.stampResult(structuredContent);
  }
  const qfsrDecision = response.explanation?.qfsrDecision;
  if (qfsrDecision !== undefined) {
    structuredContent.qfsr = projectQfsrEnvelope(qfsrDecision, {
      compact: false,
    });
  }
  const engineRestrictionReceipt = (
    response as { recallRestrictions?: unknown }
  ).recallRestrictions;
  structuredContent = attachCanonicalRecallProofFields(structuredContent, {
    ...response,
    ...(engineRestrictionReceipt !== undefined
      ? { recallRestrictions: engineRestrictionReceipt }
      : restrictionReceipt !== undefined
        ? { recallRestrictions: restrictionReceipt }
        : {}),
    ...(response.timeInterpretation !== undefined
      ? { timeInterpretation: response.timeInterpretation }
      : emitTimeInterpretation
        ? { timeInterpretation }
        : {}),
  });
  return {
    structuredContent,
    text:
      fencedContext ||
      renderJson({
        status,
        stats,
        ...(structuredContent.resolution !== undefined
          ? { resolution: structuredContent.resolution }
          : {}),
        ...(structuredContent.clarification_needed !== undefined
          ? { clarification_needed: structuredContent.clarification_needed }
          : {}),
        ...(structuredContent.living_blocks !== undefined
          ? { living_blocks: structuredContent.living_blocks }
          : {}),
        ...(structuredContent.recall_restrictions !== undefined
          ? { recall_restrictions: structuredContent.recall_restrictions }
          : {}),
        ...(structuredContent.time_interpretation !== undefined
          ? { time_interpretation: structuredContent.time_interpretation }
          : {}),
      }),
  };
}

// ---------------------------------------------------------------------------
// cortex_graph
// ---------------------------------------------------------------------------

/** Belief-level narrowing options advertised by `cortex_graph`. */
interface GraphFilter {
  kind?: BeliefKind;
  minStanding?: Standing;
  asOfValid?: number;
}

/**
 * Standing ladder used by `min_standing`. `contested` sits with `proposed`
 * (it is asserted but not corroborated) and retracted/superseded beliefs fall
 * below every floor.
 */
const STANDING_RANK: Record<Standing, number> = {
  retracted: -1,
  superseded: -1,
  proposed: 0,
  contested: 0,
  corroborated: 1,
  accepted: 2,
};

/** Reads the advertised filters; `undefined` means "do not filter at all". */
function graphFilter(args: Args): GraphFilter | undefined {
  const filter: GraphFilter = {};
  if (typeof args.kind === "string" && args.kind.length > 0) {
    filter.kind = args.kind as BeliefKind;
  }
  if (typeof args.min_standing === "string" && args.min_standing.length > 0) {
    filter.minStanding = args.min_standing as Standing;
  }
  const asOfValid = parseTime(args.as_of_valid as string | null | undefined);
  if (asOfValid !== undefined) filter.asOfValid = asOfValid;
  return Object.keys(filter).length > 0 ? filter : undefined;
}

/** Same temporal rule the engine applies to recall under `as_of_valid`. */
function beliefPassesFilter(belief: BeliefRecord, filter: GraphFilter): boolean {
  if (filter.kind && belief.kind !== filter.kind) return false;
  if (filter.minStanding && STANDING_RANK[belief.standing] < STANDING_RANK[filter.minStanding]) {
    return false;
  }
  if (filter.asOfValid !== undefined) {
    if (belief.validAt !== undefined && belief.validAt > filter.asOfValid) return false;
    if (belief.invalidAt !== undefined && belief.invalidAt <= filter.asOfValid) return false;
  }
  return true;
}

function filterBeliefIds(
  engine: CortexEngine,
  ids: readonly string[],
  filter: GraphFilter | undefined,
): string[] {
  if (!filter) return [...ids];
  return ids.filter((id) => {
    const belief = engine.getBelief(id);
    return belief ? beliefPassesFilter(belief, filter) : false;
  });
}

function flattenWhy(
  engine: CortexEngine,
  why: NonNullable<ReturnType<CortexEngine["graphInspect"]>["why"]>,
) {
  const chain: Array<Record<string, unknown>> = [];
  const walk = (
    node: NonNullable<ReturnType<CortexEngine["graphInspect"]>["why"]>,
    depth: number,
    relationship: string,
  ) => {
    chain.push({
      id: node.beliefId,
      type: "belief",
      depth,
      relationship,
      evidence_quote: null,
      integrity_level: engine.getBelief(node.beliefId)?.integrity ?? "agent_derived",
    });
    for (const parent of node.derivedFrom) {
      if (parent.parentType === "evidence") {
        chain.push({
          id: parent.parentId,
          type: "evidence",
          depth: depth + 1,
          relationship: "derived_from",
          evidence_quote: parent.evidence?.quote ?? null,
          integrity_level: engine.getEvidence(parent.parentId)?.integrity ?? "agent_derived",
        });
      } else if (parent.node) {
        walk(parent.node, depth + 1, "derived_from");
      }
    }
  };
  walk(why, 0, "derived_from");
  return chain;
}

function databaseBytes(ctx: ToolContext): number {
  return ctx.engine.db.path !== ":memory:" ? statSync(ctx.engine.db.path).size : 0;
}

interface GraphAggregate {
  stats: Record<string, unknown>;
  contested: BeliefRecord[];
}

/**
 * Aggregate the counters `cortex_graph` advertises across an ordered list of
 * scopes. Entities and relations are summed, standing counts are merged and
 * contested beliefs are collected (honouring the same kind/standing/as_of
 * filter the single-scope view applies).
 */
function aggregateGraphStats(
  ctx: ToolContext,
  scopeIds: readonly string[],
  filter: GraphFilter | undefined,
): GraphAggregate {
  let evidence = 0;
  let entities = 0;
  let relations = 0;
  let tombstones = 0;
  const beliefs: Record<string, number> = {};
  const contested: BeliefRecord[] = [];
  for (const scopeId of scopeIds) {
    const inspected = ctx.engine.graphInspect(scopeId);
    evidence += inspected.stats.evidence;
    entities += inspected.stats.entities;
    relations += inspected.stats.relations;
    tombstones += inspected.stats.tombstones;
    for (const belief of ctx.engine.listBeliefs(scopeId, true)) {
      beliefs[belief.standing] = (beliefs[belief.standing] ?? 0) + 1;
    }
    for (const belief of inspected.contested) {
      if (!filter || beliefPassesFilter(belief, filter)) contested.push(belief);
    }
  }
  return {
    stats: {
      evidence,
      beliefs,
      entities,
      relations,
      tombstones,
      contested_claims: contested.length,
      bytes: databaseBytes(ctx),
      index_bytes: 0,
    },
    contested,
  };
}

function contestedGroupsView(
  ctx: ToolContext,
  contested: readonly BeliefRecord[],
): Array<{ claim_key: string; belief_ids: string[]; since: string | null }> {
  const groups = new Map<string, BeliefRecord[]>();
  for (const belief of contested) {
    const group = groups.get(belief.claimKey) ?? [];
    group.push(belief);
    groups.set(belief.claimKey, group);
  }
  return [...groups.entries()].map(([claimKey, beliefs]) => ({
    claim_key: claimKey,
    belief_ids: beliefs.map((belief) => belief.id),
    since: iso(Math.min(...beliefs.map((belief) => belief.recordedAt))) ?? iso(ctx.engine.now()),
  }));
}

/** `mode: "entity"` across several scopes: every matching node carries its scope. */
function graphEntityAcrossScopes(
  ctx: ToolContext,
  args: Args,
  scopeIds: readonly string[],
  filter: GraphFilter | undefined,
  base: Record<string, unknown>,
): ToolOutcome {
  const needle = requireString(args, "entity").trim().toLowerCase();
  const matches: Array<{
    scopeId: string;
    entity: { id: string; name: string; kind?: string; normalizedName: string };
    mentionCount: number;
    beliefIds: string[];
  }> = [];
  for (const scopeId of scopeIds) {
    const inspected = ctx.engine.graphInspect(scopeId);
    for (const entity of inspected.entities) {
      if (!entity.normalizedName.includes(needle)) continue;
      const links = ctx.engine.writeGateway.all<{ subject_id: string }>(
        "SELECT subject_id FROM entity_links WHERE entity_id = ? AND scope_id = ?",
        [entity.id, scopeId],
      );
      matches.push({
        scopeId,
        entity,
        mentionCount: links.length,
        beliefIds: filterBeliefIds(
          ctx.engine,
          links.map((link) => link.subject_id),
          filter,
        ),
      });
    }
  }
  matches.sort(
    (a, b) =>
      a.entity.normalizedName.localeCompare(b.entity.normalizedName) ||
      a.scopeId.localeCompare(b.scopeId) ||
      a.entity.id.localeCompare(b.entity.id),
  );
  const first = matches[0];
  return {
    structuredContent: {
      ...base,
      entity: first
        ? {
            id: first.entity.id,
            name: first.entity.name,
            type: first.entity.kind ?? "entity",
            aliases: [],
            mention_count: first.mentionCount,
            belief_ids: first.beliefIds,
            scope_id: first.scopeId,
          }
        : null,
      nodes: matches.map((match) => ({
        id: match.entity.id,
        type: "entity",
        label: match.entity.name,
        scope_id: match.scopeId,
      })),
      edges: [],
      truncated: false,
    },
  };
}

function graph(ctx: ToolContext, args: Args): ToolOutcome {
  const mode = args.mode as string;
  const limit = (args.limit as number | undefined) ?? 50;
  const depth = (args.depth as number | undefined) ?? 1;
  const filter = graphFilter(args);

  // `entity` and `stats` accept the full multi-scope read surface; `why`,
  // `neighborhood`, `contested` and `audit` stay strictly single-scope.
  const multiRead = mode === "entity" || mode === "stats";
  let scopeIds: string[];
  if (multiRead) {
    scopeIds = resolveMcpReadScopes(ctx, args).scopeIds;
  } else {
    if (args.scope_ids !== undefined) {
      throw new ToolError(
        "invalid_argument",
        `scope_ids is only supported for mode entity and mode stats, not mode ${mode}`,
        { details: { mode } },
      );
    }
    if (args.scope_id === ALL_SCOPES_WILDCARD) {
      throw new ToolError(
        "invalid_argument",
        `mode ${mode} is strictly single-scope; scope_id "*" is not allowed`,
        { details: { mode } },
      );
    }
    scopeIds = [scopeOf(ctx, args)];
  }
  const scopeId = scopeIds.length === 1 ? scopeIds[0] : undefined;

  // R3 — an authorized set that is empty gets an honest, zeroed answer.
  if (scopeIds.length === 0) {
    const base = {
      mode,
      scope: allScopesRef(),
      stats: {
        evidence: 0,
        beliefs: {} as Record<string, number>,
        entities: 0,
        relations: 0,
        tombstones: 0,
        contested_claims: 0,
        bytes: 0,
        index_bytes: 0,
      },
      scopes_queried: [] as string[],
      truncated: false,
    };
    if (mode === "entity") {
      return { structuredContent: { ...base, entity: null, nodes: [], edges: [] } };
    }
    return { structuredContent: { ...base, contested: [], nodes: [], edges: [] } };
  }

  const scope = scopeId ? ctx.engine.getScope(scopeId) : undefined;
  const scopeViewForResult = scopeId ? (scope ? scopeRef(scope) : allScopesRef()) : allScopesRef();

  // Multi-scope `stats` / `entity` — merged read projections, zero synthetic
  // cross-scope edges.
  if (scopeIds.length > 1) {
    const aggregate = aggregateGraphStats(ctx, scopeIds, filter);
    const base: Record<string, unknown> = {
      mode,
      scope: allScopesRef(),
      stats: aggregate.stats,
      scopes_queried: [...scopeIds],
      truncated: false,
    };
    if (mode === "entity") {
      return graphEntityAcrossScopes(ctx, args, scopeIds, filter, base);
    }
    const contested = contestedGroupsView(ctx, aggregate.contested);
    return {
      structuredContent: {
        ...base,
        contested,
        nodes: [],
        edges: [],
        truncated: contested.length > limit,
      },
    };
  }

  if (!scope || !scopeId) {
    throw new ToolError("scope_unknown", "scope does not exist");
  }

  let inspected;
  try {
    if (mode === "audit") {
      const audit = ctx.engine.verifyAuditChain();
      return {
        structuredContent: {
          mode,
          scope: scopeRef(scope),
          audit: {
            ok: audit.ok,
            audit_entries: audit.auditEntries,
            head_hash: audit.headHash,
            failures: audit.failures,
          },
          truncated: false,
        },
      };
    }
    if (mode === "why") {
      inspected = ctx.engine.graphInspect(scopeId, {
        beliefId: requireString(args, "belief_id"),
        depth,
      });
    } else if (mode === "neighborhood" || mode === "entity") {
      inspected = ctx.engine.graphInspect(scopeId, {
        entity: requireString(args, "entity"),
        depth,
      });
    } else {
      inspected = ctx.engine.graphInspect(scopeId);
    }
  } catch (error) {
    throw toToolError(error);
  }

  // Filters narrow the belief view — `contested_claims` and `contested` follow
  // the filter — while the raw counters stay scope totals, so the caller can
  // tell "nothing matched the filter" from "nothing exists".
  const visibleContested = filter
    ? inspected.contested.filter((belief) => beliefPassesFilter(belief, filter))
    : inspected.contested;

  const base: Record<string, unknown> = {
    mode,
    scope: scopeViewForResult,
    stats: {
      evidence: inspected.stats.evidence,
      beliefs: beliefStandingCounts(ctx.engine.listBeliefs(scopeId, true)),
      entities: inspected.stats.entities,
      relations: inspected.stats.relations,
      tombstones: inspected.stats.tombstones,
      contested_claims: visibleContested.length,
      bytes: databaseBytes(ctx),
      index_bytes: 0,
    },
    ...(multiRead ? { scopes_queried: [...scopeIds] } : {}),
    truncated: false,
  };

  if (mode === "paths") {
    const from = requireString(args, "from");
    const to = requireString(args, "to");
    let result;
    try {
      result = ctx.engine.findEvidencePaths(scopeId, {
        from,
        to,
        ...(typeof args.max_hops === "number" ? { maxHops: args.max_hops } : {}),
        ...(typeof args.max_fanout === "number" ? { maxFanout: args.max_fanout } : {}),
        ...(typeof args.max_paths === "number" ? { maxPaths: args.max_paths } : {}),
        ...(typeof args.deadline_ms === "number" ? { deadlineMs: args.deadline_ms } : {}),
        ...(typeof args.include_weak === "boolean"
          ? { includeWeakCooccurrence: args.include_weak }
          : {}),
        ...(typeof args.damping === "number" ? { damping: args.damping } : {}),
        ...(typeof args.min_graph_nodes === "number"
          ? { minGraphNodes: args.min_graph_nodes }
          : {}),
        ...(typeof args.min_mention_coverage === "number"
          ? { minMentionCoverage: args.min_mention_coverage }
          : {}),
      });
    } catch (error) {
      throw toToolError(error);
    }
    const serializePath = (path: {
      nodes: string[];
      edges: ReadonlyArray<unknown>;
      hops: number;
      supportScore: number;
      minEdgeWeight: number;
      weakestEdgeClass: string | null;
      evidenceIds: string[];
      grantsAuthority: boolean;
      authorityBasis: string;
      authorityEvidenceIds: string[];
    }) => ({
      nodes: [...path.nodes],
      edges: path.edges.map((edge) => ({ ...(edge as Record<string, unknown>) })),
      hops: path.hops,
      supportScore: path.supportScore,
      minEdgeWeight: path.minEdgeWeight,
      weakestEdgeClass: path.weakestEdgeClass,
      evidenceIds: [...path.evidenceIds],
      grantsAuthority: path.grantsAuthority,
      authorityBasis: path.authorityBasis,
      authorityEvidenceIds: [...path.authorityEvidenceIds],
    });
    return {
      structuredContent: {
        ...base,
        mode: "paths",
        path_from: [...result.resolvedFrom],
        path_to: [...result.resolvedTo],
        paths: result.highestSupportPaths.map(serializePath),
        shortest_path: result.shortestPath ? serializePath(result.shortestPath) : null,
        shortest_paths: result.shortestPaths.map(serializePath),
        highest_support_paths: result.highestSupportPaths.map(serializePath),
        ppr: {
          ranked: result.ppr.ranked,
          iterations: result.ppr.iterations,
          converged: result.ppr.converged,
          damping: result.ppr.damping,
          tolerance: result.ppr.tolerance,
          maxIterations: result.ppr.maxIterations,
          nodeCount: result.ppr.nodeCount,
          mentionCoverage: result.ppr.mentionCoverage,
          graphStarved: result.ppr.graphStarved,
          ...(result.ppr.pprSkipped !== undefined ? { pprSkipped: result.ppr.pprSkipped } : {}),
          starvedReasons: [...result.ppr.starvedReasons],
          grantsAuthority: result.ppr.grantsAuthority,
          tieBreak: result.ppr.tieBreak,
        },
        ...(result.pprSkipped !== undefined ? { ppr_skipped: result.pprSkipped } : {}),
        graph_starved: result.graphStarved,
        damping: result.damping,
        tolerance: result.tolerance,
        max_iterations: result.maxIterations,
        path_stats: result.stats,
        truncated: result.stats.truncated,
      },
    };
  }

  if (mode === "entity") {
    const needle = requireString(args, "entity").trim().toLowerCase();
    const entity = inspected.entities.find((candidate) =>
      candidate.normalizedName.includes(needle),
    );
    if (!entity) {
      return {
        structuredContent: { ...base, entity: null, nodes: [], edges: [], truncated: false },
      };
    }
    const links = ctx.engine.writeGateway.all<{ subject_id: string }>(
      "SELECT subject_id FROM entity_links WHERE entity_id = ? AND scope_id = ?",
      [entity.id, scopeId],
    );
    const beliefIds = filterBeliefIds(
      ctx.engine,
      links.map((link) => link.subject_id),
      filter,
    );
    return {
      structuredContent: {
        ...base,
        entity: {
          id: entity.id,
          name: entity.name,
          type: entity.kind ?? "entity",
          aliases: [],
          mention_count: links.length,
          belief_ids: beliefIds,
          scope_id: scopeId,
        },
        nodes: [
          {
            id: entity.id,
            type: "entity",
            label: entity.name,
            scope_id: scopeId,
          },
        ],
        edges: [],
      },
    };
  }

  if (mode === "neighborhood") {
    const neighborhood = inspected.neighborhood;
    if (!neighborhood) {
      return { structuredContent: { ...base, nodes: [], edges: [], truncated: false } };
    }
    const entityIds = new Set(neighborhood.entityIds.slice(0, limit));
    const nodes: Array<{ id: string; type: "entity" | "belief"; label: string; scope_id: string }> =
      inspected.entities
        .filter((entity) => entityIds.has(entity.id))
        .map((entity) => ({
          id: entity.id,
          type: "entity" as const,
          label: entity.name,
          scope_id: scopeId,
        }));
    const beliefIds = filterBeliefIds(ctx.engine, neighborhood.beliefIds, filter);
    for (const beliefId of beliefIds) {
      const belief = ctx.engine.getBelief(beliefId);
      nodes.push({
        id: beliefId,
        type: "belief",
        label: belief?.claimKey ?? beliefId,
        scope_id: scopeId,
      });
    }
    const relationIds = new Set(neighborhood.relationIds);
    const relations = ctx.engine.writeGateway.all<{
      id: string;
      from_entity_id: string;
      to_entity_id: string;
      predicate: string;
    }>("SELECT id, from_entity_id, to_entity_id, predicate FROM relations WHERE scope_id = ?", [
      scopeId,
    ]);
    const edges = relations
      .filter((relation) => relationIds.has(relation.id))
      .map((relation) => ({
        from: relation.from_entity_id,
        to: relation.to_entity_id,
        rel: "relation" as const,
        rel_type: relation.predicate,
      }));
    return {
      structuredContent: {
        ...base,
        nodes,
        edges,
        truncated: neighborhood.entityIds.length > entityIds.size,
      },
    };
  }

  if (mode === "why") {
    const why = inspected.why ?? null;
    const fullChain = why ? flattenWhy(ctx.engine, why) : [];
    // Evidence hops are the roots of the tree and stay; belief hops honour the
    // same kind / standing / as_of filters as every other mode.
    const chain = filter
      ? fullChain.filter((hop) => {
          if (hop.type !== "belief") return true;
          const belief = ctx.engine.getBelief(hop.id as string);
          return !belief || beliefPassesFilter(belief, filter);
        })
      : fullChain;
    return {
      structuredContent: {
        ...base,
        why: why
          ? {
              belief_id: why.beliefId,
              standing: why.standing,
              integrity_level: ctx.engine.getBelief(why.beliefId)?.integrity ?? "agent_derived",
              chain: chain.slice(0, limit),
            }
          : null,
        nodes: chain.slice(0, limit).map((hop) => ({
          id: hop.id,
          type: hop.type,
          label: hop.id,
          scope_id: scopeId,
        })),
        edges: [],
        truncated: chain.length > limit,
      },
    };
  }

  const contested = contestedGroupsView(ctx, visibleContested);
  return {
    structuredContent: {
      ...base,
      ...(mode === "contested" ? { contested: contested.slice(0, limit) } : { contested }),
      nodes: [],
      edges: [],
      truncated: contested.length > limit,
    },
  };
}

// ---------------------------------------------------------------------------
// cortex_forget
// ---------------------------------------------------------------------------

const ROLLBACK = Symbol("cortex-dry-run");

type ForgetResult = ReturnType<CortexEngine["forget"]>;

/** The four mutually exclusive forget targets; exactly one must be given. */
const FORGET_TARGET_KEYS = ["evidence_id", "belief_id", "value", "claim_key"] as const;

function forgetTargets(args: Args): Array<(typeof FORGET_TARGET_KEYS)[number]> {
  return FORGET_TARGET_KEYS.filter(
    (key) => typeof args[key] === "string" && (args[key] as string).length > 0,
  );
}

/**
 * Runs one engine `forget()`; a dry run executes the identical path inside a
 * transaction that is rolled back, so the accounting is exact.
 */
function runForget(
  ctx: ToolContext,
  input: Parameters<CortexEngine["forget"]>[0],
  dryRun: boolean,
): ForgetResult {
  if (!dryRun) return ctx.engine.forget(input, ctx.signer);
  let result: ForgetResult | undefined;
  try {
    ctx.engine.writeGateway.transaction(() => {
      result = ctx.engine.forget(input, ctx.signer);
      throw ROLLBACK;
    });
  } catch (rollback) {
    if (rollback !== ROLLBACK) throw rollback;
  }
  if (!result) throw new ToolError("internal_error", "dry-run forget produced no result");
  return result;
}

function pushUnique(target: string[], values: readonly string[]): void {
  for (const value of values) if (!target.includes(value)) target.push(value);
}

/**
 * Merges the per-belief results of a `claim_key` forget into one accounting
 * block. A single matching belief is returned unchanged.
 */
function mergeForgetResults(results: ForgetResult[], claimKey: string): ForgetResult {
  const first = results[0];
  if (results.length === 1 && first) return first;
  const merged: ForgetResult = {
    scopeId: first?.scopeId ?? "",
    tombstoneIds: [],
    retractedEvidenceIds: [],
    retractedBeliefIds: [],
    survivingIndependentIds: [],
    rebuildWorkOrderIds: [],
    cryptoShredded: false,
    auditHash: "",
    signature: first?.signature ?? "",
  };
  for (const result of results) {
    pushUnique(merged.tombstoneIds, result.tombstoneIds);
    pushUnique(merged.retractedEvidenceIds, result.retractedEvidenceIds);
    pushUnique(merged.retractedBeliefIds, result.retractedBeliefIds);
    pushUnique(merged.survivingIndependentIds, result.survivingIndependentIds);
    pushUnique(merged.rebuildWorkOrderIds, result.rebuildWorkOrderIds);
    merged.cryptoShredded = merged.cryptoShredded || result.cryptoShredded;
  }
  const tombstoneId = merged.tombstoneIds[0];
  if (tombstoneId) merged.tombstoneId = tombstoneId;
  // The merged block covers several audit entries, so its hash commits to all
  // of them instead of pretending to be the last single-entry hash.
  merged.auditHash = digest({
    claim_key: claimKey,
    tombstone_ids: merged.tombstoneIds,
    retracted_belief_ids: merged.retractedBeliefIds,
    audit_hashes: results.map((result) => result.auditHash),
  });
  return merged;
}

function forget(ctx: ToolContext, args: Args): ToolOutcome {
  const targets = forgetTargets(args);
  if (targets.length !== 1) {
    throw new ToolError(
      "invalid_argument",
      "exactly one of evidence_id, belief_id, value or claim_key is required",
      { details: { targets: targets.length } },
    );
  }
  const scopeId = scopeOf(ctx, args);
  const replayed = findReplay(ctx, "cortex_forget", scopeId, args);
  if (replayed) return { structuredContent: replayed };

  const claimKey = typeof args.claim_key === "string" ? args.claim_key : undefined;
  const dryRun = Boolean(args.dry_run);
  const reason = requireString(args, "reason");
  const cryptoShred = args.crypto_shred as boolean | undefined;

  let result: ForgetResult;
  try {
    if (claimKey) {
      // `claim_key` retracts the whole `<entity>#<attribute>` group: every
      // belief active on that key in this scope, one engine forget per belief.
      const group = ctx.engine
        .listBeliefs(scopeId)
        .filter((belief) => belief.claimKey === claimKey);
      if (group.length === 0) {
        throw new ToolError("not_found", `no active belief with claim_key ${claimKey}`, {
          details: { claim_key: claimKey, scope_id: scopeId },
        });
      }
      const results = group.map((belief) =>
        runForget(
          ctx,
          {
            scopeId,
            beliefId: belief.id,
            reason,
            ...(cryptoShred !== undefined ? { cryptoShred } : {}),
          },
          dryRun,
        ),
      );
      result = mergeForgetResults(results, claimKey);
    } else {
      result = runForget(
        ctx,
        {
          scopeId,
          evidenceId: args.evidence_id as string | undefined,
          beliefId: args.belief_id as string | undefined,
          value: args.value as string | undefined,
          reason,
          cryptoShred,
        },
        dryRun,
      );
    }
  } catch (error) {
    throw toToolError(error);
  }

  if (!dryRun) {
    invalidateScopeProjectionCaches(ctx.engine.db, result.scopeId || scopeId);
  }
  const structuredContent = {
    tombstone_id: result.tombstoneId ?? result.tombstoneIds[0] ?? "",
    normalized_key:
      typeof args.value === "string"
        ? normalizeValueKey(args.value)
        : claimKey
          ? normalizeValueKey(claimKey)
          : "",
    retracted_evidence_ids: result.retractedEvidenceIds,
    retracted_belief_ids: result.retractedBeliefIds,
    surviving_independent_ids: result.survivingIndependentIds,
    rebuild_work_order_ids: result.rebuildWorkOrderIds,
    crypto_shredded: result.cryptoShredded,
    dry_run: dryRun,
    audit_hash: result.auditHash,
    signature: result.signature,
  };
  rememberReplay(ctx, "cortex_forget", scopeId, args, structuredContent);
  return { structuredContent };
}

// ---------------------------------------------------------------------------
// cortex_work
// ---------------------------------------------------------------------------

/** Durable fencing/generation fields added to `WorkOrder` by spec 27 §90. */
type FencingWorkOrder = WorkOrder & { generation?: number };

/**
 * Engine surface with the spec 27 §90 generation-guarded work transitions.
 * Declared structurally so this module compiles before the core engine lands.
 */
type FencedWorkEngine = CortexEngine & {
  submitWorkOrder(
    workOrderId: string,
    signer: PrincipalKeypair,
    result?: Record<string, unknown>,
    generation?: number,
  ): WorkOrder;
  releaseWorkOrder(
    workOrderId: string,
    signer: PrincipalKeypair,
    generation?: number,
  ): WorkOrder;
  cancelWorkOrder(
    workOrderId: string,
    signer: PrincipalKeypair,
    generation?: number,
  ): WorkOrder;
  failWorkOrder(
    workOrderId: string,
    signer: PrincipalKeypair,
    code: string,
    retryable: boolean,
    generation?: number,
  ): WorkOrder;
  retryWorkOrder(workOrderId: string, signer: PrincipalKeypair): WorkOrder;
};

function fencedWorkEngine(engine: CortexEngine): FencedWorkEngine {
  return engine as FencedWorkEngine;
}

function workOrderGeneration(order: WorkOrder): number {
  return (order as FencingWorkOrder).generation ?? 0;
}

/** Optional generation argument: absent stays legacy, present must be a non-negative integer. */
function optionalGeneration(args: Args): number | undefined {
  const raw = args.generation;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
    throw new ToolError("invalid_argument", "generation must be a non-negative integer", {
      details: { field: "generation" },
    });
  }
  return raw;
}

function workOrderView(order: WorkOrder): Record<string, unknown> {
  const operation = order.operation ?? {};
  const title = typeof operation.title === "string" ? operation.title : undefined;
  const attempt = typeof order.attempt === "number" ? order.attempt : 0;
  const failureCode = order.failureCode ?? null;
  const retryOf = typeof operation.retryOf === "string" ? operation.retryOf : null;
  const retryable =
    order.status === "failed" ? false : failureCode !== null ? true : null;
  return {
    id: order.id,
    kind: order.kind,
    ...(title ? { title } : {}),
    status: STORE_TO_WIRE_STATUS[order.status],
    scope_id: order.scopeId,
    created_at: iso(order.createdAt),
    claimed_by: order.leaseOwner ?? null,
    lease_expires_at: iso(order.leaseExpiresAt),
    generation: workOrderGeneration(order),
    attempt,
    next_eligible_at: iso(order.nextEligibleAt ?? null),
    failure_code: failureCode,
    retryable,
    retry_of: retryOf,
    cites: Array.isArray(operation.cites) ? (operation.cites as string[]) : [],
    operation,
    result: order.result ?? null,
    attempts: attempt,
  };
}

/**
 * Defence in depth for by-id work-order actions.
 *
 * `scopeOf` authorizes the *requested* scope, but a work-order id is global.
 * A concrete `scope_id` must therefore match the order's own scope, and a
 * caller with an allowlist may only reach orders inside it — so a decoy
 * `scope_id` on `get`/`claim`/`release`/`submit` cannot read or mutate another
 * scope's order. Omitting `scope_id` keeps the historical default-scope
 * behaviour, minus anything outside the caller's allowlist.
 */
function assertWorkOrderScope(
  ctx: ToolContext,
  order: WorkOrder,
  scopeId: string,
  args: Args,
): void {
  // Fail closed before naming anything: an order outside the caller's
  // allowlist must not leak its scope through the message or details.
  if (!callerAllowsScope(ctx, order.scopeId)) {
    throw new ToolError("scope_violation", "work order is outside the caller's allowed scopes", {
      details: { work_order_id: order.id },
    });
  }
  const concreteScope = typeof args.scope_id === "string" && args.scope_id.length > 0;
  if (!concreteScope || order.scopeId === scopeId) return;
  throw new ToolError(
    "scope_violation",
    `work order ${order.id} belongs to scope ${order.scopeId}, not ${scopeId}`,
    {
      details: {
        work_order_id: order.id,
        scope_id: order.scopeId,
        requested_scope_id: scopeId,
      },
    },
  );
}

function work(ctx: ToolContext, args: Args): ToolOutcome {
  const scopeId = scopeOf(ctx, args);
  const replayed = findReplay(ctx, "cortex_work", scopeId, args);
  if (replayed) return { structuredContent: replayed };
  try {
    const outcome = workAction(ctx, args, scopeId);
    rememberReplay(ctx, "cortex_work", scopeId, args, outcome.structuredContent);
    return outcome;
  } catch (error) {
    throw toToolError(error);
  }
}

function workAction(ctx: ToolContext, args: Args, scopeId: string): ToolOutcome {
  const action = args.action as string;

  if (action === "create") {
    const order = ctx.engine.createWorkOrder(
      {
        scopeId,
        kind: requireString(args, "kind"),
        operation: {
          ...((args.operation as Record<string, unknown> | undefined) ?? {}),
          ...(args.title ? { title: args.title } : {}),
          ...(args.cites ? { cites: args.cites } : {}),
        },
      },
      ctx.signer,
    );
    return {
      structuredContent: { work_orders: [workOrderView(order)], claimed: null, submission: null },
    };
  }

  if (action === "list") {
    const filter: { status?: WorkOrderStatus; kind?: string } = {};
    if (args.status) {
      filter.status = WIRE_TO_STORE_STATUS[args.status as string] ?? "open";
    }
    if (args.kind) filter.kind = args.kind as string;
    const limit = (args.limit as number | undefined) ?? 20;
    const orders = ctx.engine
      .listWorkOrders(scopeId, filter)
      .slice(0, limit)
      .map(workOrderView);
    return { structuredContent: { work_orders: orders, claimed: null, submission: null } };
  }

  if (action === "get") {
    const order = ctx.engine.getWorkOrder(requireString(args, "id"));
    if (!order) throw new ToolError("not_found", "work order not found");
    assertWorkOrderScope(ctx, order, scopeId, args);
    return {
      structuredContent: { work_orders: [workOrderView(order)], claimed: null, submission: null },
    };
  }

  if (action === "claim") {
    const seconds = (args.lease_seconds as number | undefined) ?? 900;
    const id = requireString(args, "id");
    const existing = ctx.engine.getWorkOrder(id);
    if (!existing) throw new ToolError("not_found", "work order not found");
    assertWorkOrderScope(ctx, existing, scopeId, args);
    const order = ctx.engine.claimWorkOrder(id, ctx.signer, Math.max(30, seconds) * 1000);
    const generation = workOrderGeneration(order);
    return {
      structuredContent: {
        work_orders: [workOrderView(order)],
        claimed: {
          id: order.id,
          lease_until: iso(order.leaseExpiresAt),
          generation,
          attempt: order.attempt ?? 0,
          claim_token: digest({
            work_order_id: order.id,
            lease_owner: order.leaseOwner,
            generation,
          }),
        },
        submission: null,
      },
    };
  }

  if (action === "release" || action === "cancel") {
    const id = requireString(args, "id");
    const order = ctx.engine.getWorkOrder(id);
    if (!order) throw new ToolError("not_found", "work order not found");
    assertWorkOrderScope(ctx, order, scopeId, args);
    const generation = optionalGeneration(args);
    const transitioned =
      action === "release"
        ? fencedWorkEngine(ctx.engine).releaseWorkOrder(id, ctx.signer, generation)
        : fencedWorkEngine(ctx.engine).cancelWorkOrder(id, ctx.signer, generation);
    return {
      structuredContent: {
        work_orders: [workOrderView(transitioned)],
        claimed: null,
        submission: null,
      },
    };
  }

  if (action === "fail") {
    const id = requireString(args, "id");
    const existing = ctx.engine.getWorkOrder(id);
    if (!existing) throw new ToolError("not_found", "work order not found");
    assertWorkOrderScope(ctx, existing, scopeId, args);
    const rawCode = requireString(args, "code");
    const code = rawCode.trim();
    if (code.length === 0) {
      throw new ToolError("invalid_argument", "code must be a non-empty failure code", {
        details: { field: "code" },
      });
    }
    if (args.retryable !== undefined && typeof args.retryable !== "boolean") {
      throw new ToolError("invalid_argument", "retryable must be a boolean", {
        details: { field: "retryable" },
      });
    }
    const retryable = args.retryable === true;
    const generation = optionalGeneration(args);
    const transitioned = fencedWorkEngine(ctx.engine).failWorkOrder(
      id,
      ctx.signer,
      code,
      retryable,
      generation,
    );
    return {
      structuredContent: {
        work_orders: [workOrderView(transitioned)],
        claimed: null,
        submission: null,
        failure: {
          work_order_id: id,
          code,
          retryable,
          generation: workOrderGeneration(transitioned),
          attempt: transitioned.attempt ?? 0,
          terminal: transitioned.status === "failed",
          next_eligible_at: iso(transitioned.nextEligibleAt ?? null),
        },
      },
    };
  }

  if (action === "retry") {
    const id = requireString(args, "id");
    const existing = ctx.engine.getWorkOrder(id);
    if (!existing) throw new ToolError("not_found", "work order not found");
    assertWorkOrderScope(ctx, existing, scopeId, args);
    const successor = fencedWorkEngine(ctx.engine).retryWorkOrder(id, ctx.signer);
    return {
      structuredContent: {
        work_orders: [workOrderView(successor)],
        claimed: null,
        submission: null,
        retry: {
          parent_id: id,
          successor_id: successor.id,
          retry_of: id,
          generation: workOrderGeneration(successor),
          attempt: successor.attempt ?? 0,
        },
      },
    };
  }

  const id = requireString(args, "id");
  const result = (args.result as Record<string, unknown> | undefined) ?? {};
  const existing = ctx.engine.getWorkOrder(id);
  if (!existing) throw new ToolError("not_found", "work order not found");
  assertWorkOrderScope(ctx, existing, scopeId, args);
  const generation = optionalGeneration(args);
  const order = fencedWorkEngine(ctx.engine).submitWorkOrder(id, ctx.signer, result, generation);
  const beliefIds = Array.isArray(result.belief_ids) ? (result.belief_ids as string[]) : [];
  return {
    structuredContent: {
      work_orders: [workOrderView(order)],
      claimed: null,
      submission: { accepted: order.status === "done", belief_ids: beliefIds, reasons: [] },
    },
  };
}

// ---------------------------------------------------------------------------
// cortex_watch
// ---------------------------------------------------------------------------

function watchView(watch: ReturnType<CortexEngine["listWatches"]>[number]) {
  return {
    id: watch.id,
    scope_id: watch.scopeId,
    query: watch.query,
    created_at: iso(watch.createdAt),
    last_seen_seq: watch.lastSeenSeq,
  };
}

async function watch(ctx: ToolContext, args: Args): Promise<ToolOutcome> {
  const scopeId = scopeOf(ctx, args);
  const action = args.action as string;

  try {
    if (action === "create") {
      const query =
        (args.query as string | undefined) ??
        (args.claim_key as string | undefined) ??
        (args.entity as string | undefined);
      if (!query) {
        throw new ToolError("invalid_argument", "query, claim_key or entity is required");
      }
      const created = ctx.engine.createWatch({ scopeId, query }, ctx.signer);
      return {
        structuredContent: {
          watches: [{ ...watchView(created), ...(args.claim_key ? { claim_key: args.claim_key } : {}) }],
          deltas: [],
          cursor: `w:${created.lastSeenSeq}`,
          truncated: false,
        },
      };
    }

    if (action === "list") {
      const watches = ctx.engine.listWatches(scopeId).map(watchView);
      const cursor = (args.cursor as string | undefined) ??
        `w:${watches.reduce((max, watch) => Math.max(max, watch.last_seen_seq), 0)}`;
      return { structuredContent: { watches, deltas: [], cursor, truncated: false } };
    }

    if (action === "poll") {
      const limit = (args.limit as number | undefined) ?? 50;
      const watches = ctx.engine
        .listWatches(scopeId)
        .filter((candidate) => !args.id || candidate.id === args.id);
      const deltas: Array<Record<string, unknown>> = [];
      let maxSeq = 0;
      for (const candidate of watches) {
        const recalled = await ctx.engine.recall({
          scopeId,
          query: candidate.query,
          k: 1,
        });
        for (const delta of recalled.watchDeltas) {
          maxSeq = Math.max(maxSeq, delta.seq);
          deltas.push({
            watch_id: delta.watchId,
            changed_at: iso(delta.createdAt) ?? iso(ctx.engine.now()),
            change: CHANGE_OF_EVENT[delta.eventType] ?? "added",
            item_id: delta.targetId,
            summary: delta.summary.slice(0, 400),
          });
        }
      }
      const limited = deltas.slice(0, limit);
      return {
        structuredContent: {
          watches: watches.map(watchView),
          deltas: limited,
          cursor: `w:${maxSeq}`,
          truncated: deltas.length > limited.length,
        },
      };
    }

    if (action === "cancel") {
      const id = requireString(args, "id");
      ctx.engine.writeGateway.run("UPDATE watches SET active = 0 WHERE id = ? AND scope_id = ?", [
        id,
        scopeId,
      ]);
      return {
        structuredContent: {
          watches: ctx.engine.listWatches(scopeId).map(watchView),
          deltas: [],
          cursor: `w:${ctx.engine
            .listWatches(scopeId)
            .reduce((max, watch) => Math.max(max, watch.lastSeenSeq), 0)}`,
          truncated: false,
        },
      };
    }

    if (action === "create_intent") {
      const intent = ctx.engine.createIntent(
        {
          scopeId,
          subject: requireString(args, "subject"),
          content: requireString(args, "content"),
          ttlMs: ((args.ttl_seconds as number | undefined) ?? 86_400) * 1000,
        },
        ctx.signer,
      );
      return {
        structuredContent: {
          watches: [],
          deltas: [],
          cursor: "w:0",
          truncated: false,
          intents: [
            {
              id: intent.id,
              scope_id: intent.scopeId,
              subject: intent.subject,
              content: intent.content,
              created_at: iso(intent.createdAt),
              expires_at: iso(intent.expiresAt),
              active: intent.active,
            },
          ],
        },
      };
    }

    if (action === "list_intents") {
      return {
        structuredContent: {
          watches: [],
          deltas: [],
          cursor: "w:0",
          truncated: false,
          intents: ctx.engine.listIntents(scopeId).map((intent) => ({
            id: intent.id,
            scope_id: intent.scopeId,
            subject: intent.subject,
            content: intent.content,
            created_at: iso(intent.createdAt),
            expires_at: iso(intent.expiresAt),
            active: intent.active,
          })),
        },
      };
    }

    if (action === "create_handoff") {
      const beliefIds = args.belief_ids as string[] | undefined;
      if (!beliefIds || beliefIds.length === 0) {
        throw new ToolError("invalid_argument", "belief_ids is required for a handoff");
      }
      const handoff = ctx.engine.createHandoff(
        {
          scopeId,
          toPrincipal: requireString(args, "to_principal"),
          beliefIds,
          note: args.note as string | undefined,
        },
        ctx.signer,
      );
      return {
        structuredContent: {
          watches: [],
          deltas: [],
          cursor: "w:0",
          truncated: false,
          handoffs: [
            {
              id: handoff.id,
              scope_id: handoff.scopeId,
              from_principal: handoff.fromPrincipal,
              to_principal: handoff.toPrincipal,
              belief_ids: handoff.beliefIds,
              ...(handoff.note ? { note: handoff.note } : {}),
              created_at: iso(handoff.createdAt),
            },
          ],
        },
      };
    }

    return {
      structuredContent: {
        watches: [],
        deltas: [],
        cursor: "w:0",
        truncated: false,
        handoffs: ctx.engine.listHandoffs(scopeId).map((handoff) => ({
          id: handoff.id,
          scope_id: handoff.scopeId,
          from_principal: handoff.fromPrincipal,
          to_principal: handoff.toPrincipal,
          belief_ids: handoff.beliefIds,
          ...(handoff.note ? { note: handoff.note } : {}),
          created_at: iso(handoff.createdAt),
        })),
      },
    };
  } catch (error) {
    throw toToolError(error);
  }
}

// ---------------------------------------------------------------------------
// cortex_scopes
// ---------------------------------------------------------------------------

/** Scope discovery is clipped to the caller's allowlist (R4). */
function visibleScopes(ctx: ToolContext): ScopeRecord[] {
  const all = ctx.engine.listScopes();
  if (ctx.allowedScopes === undefined) return all;
  return all.filter((scope) => callerAllowsScope(ctx, scope.id));
}

function scopes(ctx: ToolContext, args: Args): ToolOutcome {
  const action = args.action as string;

  try {
    if (action === "list" || action === "stats") {
      const countsByScope = new Map(
        ctx.engine.scopeStats().map((stats) => [stats.id, stats.counts] as const),
      );
      const all = visibleScopes(ctx).map((scope) =>
        scopeView(ctx.engine, scope, countsByScope.get(scope.id)),
      );
      const principals = ctx.engine.listPrincipals().map((principal) => ({
        principal_id: principal.principalId,
        kind: principal.kind,
        key_id: principal.keyId,
        machine_id: principal.machineId ?? null,
        owner_principal_id: principal.ownerPrincipalId ?? null,
        display_name: null,
      }));
      if (action === "stats") {
        const totals = all.reduce<{ evidence: number; beliefs: number; tombstones: number }>(
          (sum, scope) => {
            const counts = (scope.counts ?? {}) as Record<string, number | undefined>;
            return {
              evidence: sum.evidence + (counts.evidence ?? 0),
              beliefs: sum.beliefs + (counts.beliefs ?? 0),
              tombstones: sum.tombstones + (counts.tombstones ?? 0),
            };
          },
          { evidence: 0, beliefs: 0, tombstones: 0 },
        );
        return {
          structuredContent: {
            scopes: all,
            principals,
            stats: { ...totals, scopes: all.length, principals: principals.length },
          },
        };
      }
      return { structuredContent: { scopes: all, principals } };
    }

    if (action === "get") {
      const id = requireString(args, "id");
      if (!callerAllowsScope(ctx, id)) {
        throw new ToolError("scope_violation", `scope ${id} is outside the caller's allowed scopes`, {
          details: { scope_id: id, allowed_scopes: [...(ctx.allowedScopes ?? [])] },
        });
      }
      const scope = ctx.engine.getScope(id);
      if (!scope) throw new ToolError("not_found", "scope not found");
      return {
        structuredContent: {
          scopes: [scopeView(ctx.engine, scope)],
          principals: ctx.engine.listPrincipals().map((principal) => ({
            principal_id: principal.principalId,
            kind: principal.kind,
            key_id: principal.keyId,
            machine_id: principal.machineId ?? null,
            owner_principal_id: principal.ownerPrincipalId ?? null,
          })),
        },
      };
    }

    if (action === "create") {
      const policy = (args.policy as Record<string, unknown> | undefined) ?? {};
      const scope = ctx.engine.createScope(
        {
          id: args.id as string | undefined,
          name: requireString(args, "name"),
          kind: (args.kind as ScopeKind | undefined) ?? "private",
          minDistinctPrincipals: policy.min_distinct_principals as number | undefined,
          minDistinctEvidenceRoots: policy.min_distinct_evidence_roots as number | undefined,
          requireHumanApproval: policy.require_human_approval as boolean | undefined,
          allowedModels: policy.allowed_models as string[] | undefined,
          allowedEndpoints: policy.allowed_endpoints as string[] | undefined,
        },
        ctx.signer,
      );
      return {
        structuredContent: {
          scopes: [
            {
              ...scopeView(ctx.engine, scope),
              policy: scopePolicy(scope, policy as Record<string, unknown>),
            },
          ],
          principals: [],
        },
      };
    }

    if (action === "set_policy") {
      const id = requireString(args, "id");
      if (!callerAllowsScope(ctx, id)) {
        throw new ToolError("scope_violation", `scope ${id} is outside the caller's allowed scopes`, {
          details: { scope_id: id, allowed_scopes: [...(ctx.allowedScopes ?? [])] },
        });
      }
      const scope = ctx.engine.getScope(id);
      if (!scope) throw new ToolError("not_found", "scope not found");
      const policy = (args.policy as Record<string, unknown> | undefined) ?? {};
      const updated = ctx.engine.updateScope(
        id,
        {
          ...(policy.min_distinct_principals !== undefined
            ? { minDistinctPrincipals: policy.min_distinct_principals as number }
            : {}),
          ...(policy.min_distinct_evidence_roots !== undefined
            ? { minDistinctEvidenceRoots: policy.min_distinct_evidence_roots as number }
            : {}),
          ...(policy.require_human_approval !== undefined
            ? { requireHumanApproval: policy.require_human_approval as boolean }
            : {}),
          ...(policy.allowed_models
            ? { allowedModels: policy.allowed_models as string[] }
            : {}),
          ...(policy.allowed_endpoints
            ? { allowedEndpoints: policy.allowed_endpoints as string[] }
            : {}),
        },
        ctx.signer,
      );
      return {
        structuredContent: {
          scopes: [
            { ...scopeView(ctx.engine, updated), policy: scopePolicy(updated, policy) },
          ],
          principals: [],
        },
      };
    }

    if (action === "register_principal") {
      const principal = args.principal as Record<string, unknown> | undefined;
      if (!principal || typeof principal.public_key_pem !== "string") {
        throw new ToolError("invalid_argument", "principal.public_key_pem is required");
      }
      const keyId = `ed25519:${sha256Hex(principal.public_key_pem).slice(0, 16)}`;
      const registered = ctx.engine.registerPrincipal({
        principalId:
          (principal.principal_id as string | undefined) ?? `pr_${sha256Hex(keyId).slice(0, 16)}`,
        kind: (principal.kind as PrincipalKeypair["kind"] | undefined) ?? "agent",
        publicKeyPem: principal.public_key_pem,
        privateKeyPem: "",
        keyId,
        machineId: principal.machine_id as string | undefined,
        ownerPrincipalId: principal.owner_principal_id as string | undefined,
      });
      return {
        structuredContent: {
          scopes: [],
          principals: [
            {
              principal_id: registered.principalId,
              kind: registered.kind,
              key_id: registered.keyId,
              machine_id: registered.machineId ?? null,
              owner_principal_id: registered.ownerPrincipalId ?? null,
              display_name:
                (principal.display_name as string | undefined) ?? null,
            },
          ],
        },
      };
    }

    if (action === "whoami") {
      return {
        structuredContent: {
          scopes: [],
          whoami: {
            principal_id: ctx.signer.principalId,
            kind: ctx.signer.kind,
            default_scope_id: ctx.defaultScopeId ?? DEFAULT_PRIVATE_SCOPE_ID,
            allowed_scopes: visibleScopes(ctx).map((scope) => scope.id),
            can_approve: ctx.signer.kind !== "agent",
          },
        },
      };
    }

    // pending_approvals
    const pending: Array<Record<string, unknown>> = [];
    for (const scope of visibleScopes(ctx)) {
      if (!scope.requireHumanApproval) continue;
      for (const belief of ctx.engine.listBeliefs(scope.id)) {
        if (belief.standing !== "proposed" && belief.standing !== "corroborated") continue;
        pending.push({
          belief_id: belief.id,
          scope_id: belief.scopeId,
          standing: belief.standing,
          claim_key: belief.claimKey,
          content: belief.content,
        });
      }
    }
    return { structuredContent: { scopes: [], pending_approvals: pending } };
  } catch (error) {
    throw toToolError(error);
  }
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------

export async function runTool(
  name: string,
  args: Args,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  switch (name) {
    case "cortex_record":
      return record(ctx, args);
    case "cortex_assert":
      return assert(ctx, args);
    case "cortex_recall":
      return recall(ctx, args);
    case "cortex_graph":
      return graph(ctx, args);
    case "cortex_forget":
      return forget(ctx, args);
    case "cortex_work":
      return work(ctx, args);
    case "cortex_watch":
      return watch(ctx, args);
    case "cortex_scopes":
      return scopes(ctx, args);
    default:
      throw new ToolError("unsupported_action", `unknown tool ${name}`, {
        details: { tool: name },
      });
  }
}
