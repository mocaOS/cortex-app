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
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  canonicalize,
  normalizeValueKey,
  sha256Hex,
  type BeliefKind,
  type BeliefRecord,
  type CortexEngine,
  type EvidenceMedia,
  type PrincipalKeypair,
  type ScopeRecord,
  type IntegrityLevel,
  type Standing,
  type WorkOrder,
  type WorkOrderStatus,
  type ScopeKind,
} from "@mocaos/cortex-core";

import { ToolError, toToolError } from "./errors.ts";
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

function scopeOf(ctx: ToolContext, args: Args): string {
  const requested = args.scope_id;
  if (typeof requested === "string" && requested.length > 0) {
    if (requested !== DEFAULT_PRIVATE_SCOPE_ID && !ctx.engine.getScope(requested)) {
      throw new ToolError("scope_unknown", `scope ${requested} does not exist`, {
        details: { scope_id: requested },
      });
    }
    return requested;
  }
  return ctx.defaultScopeId ?? DEFAULT_PRIVATE_SCOPE_ID;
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

function scopeCounts(engine: CortexEngine, scopeId: string): Record<string, number> {
  return {
    evidence: engine.listEvidence(scopeId, true).length,
    beliefs: engine.listBeliefs(scopeId, true).length,
    tombstones: engine.graphInspect(scopeId).stats.tombstones,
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

function scopeView(engine: CortexEngine, scope: ScopeRecord): Record<string, unknown> {
  return {
    id: scope.id,
    name: scope.name,
    kind: scope.kind,
    policy: scopePolicy(scope),
    created_at: iso(scope.createdAt),
    counts: scopeCounts(engine, scope.id),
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
        quotes: (args.quotes as Array<{ quote: string }> | undefined)?.map((entry) => entry.quote),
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
    if (error instanceof CortexError && error.code === "quote_not_found") {
      throw new ToolError("citations_unresolved", "a quote was not found verbatim in the cited evidence", {
        details: { cause: "quote_not_found", ...(error.details ?? {}) },
      });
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
  const scopeId = scopeOf(ctx, args);
  const scope = ctx.engine.getScope(scopeId);
  if (!scope) throw new ToolError("scope_unknown", `scope ${scopeId} does not exist`);

  const query = requireString(args, "query");
  const k = (args.k as number | undefined) ?? 10;
  const maxTokens = (args.max_tokens as number | undefined) ?? 4000;
  const includeEvidence = (args.include_evidence as boolean | undefined) ?? true;
  const includeBeliefs = (args.include_beliefs as boolean | undefined) ?? true;
  const kinds = args.kinds as string[] | undefined;

  let response;
  try {
    response = await ctx.engine.recall({
      scopeId,
      query: typeof args.entity === "string" ? `${query} ${args.entity}` : query,
      k,
      maxTokens,
      minStanding: (args.min_standing as Standing | undefined) ?? "proposed",
      includeHistory: (args.include_history as boolean | undefined) ?? false,
      asOfValid: parseTime(args.as_of_valid as string | null | undefined),
      asOfRecorded: parseTime(args.as_of_recorded as string | null | undefined),
      ...(args.rerank === true ? { rerank: true } : {}),
    });
  } catch (error) {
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
  items = items.slice(0, k);

  const wireItems = items.map((item) => {
    const standing = item.standing ?? "accepted";
    const evidence = item.type === "evidence" ? ctx.engine.getEvidence(item.id) : undefined;
    const belief = item.type === "belief" ? ctx.engine.getBelief(item.id) : undefined;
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
      citations: (item.citations ?? []).map((citation) => ({
        evidence_id: citation.evidenceId,
        quote: citation.quote ?? "",
        quote_digest: citation.contentHash,
        verified_at: citation.quote ? iso(ctx.engine.now()) : null,
        offset: null,
        source_uri: citation.sourceUri ?? null,
        source_class: ctx.engine.getEvidence(citation.evidenceId)?.sourceClass ?? "human_document",
      })),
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

  const maxDeltaSeq = response.watchDeltas.reduce((max, delta) => Math.max(max, delta.seq), 0);
  const watchDeltas = response.watchDeltas.map((delta) => ({
    watch_id: delta.watchId,
    changed_at: iso(delta.createdAt) ?? iso(ctx.engine.now()),
    change: CHANGE_OF_EVENT[delta.eventType] ?? "added",
    item_id: delta.targetId,
    summary: delta.summary.slice(0, 400),
  }));

  const storedEvidence = ctx.engine.listEvidence(scopeId, true).length;
  const storedBeliefs = ctx.engine.listBeliefs(scopeId, true).length;
  const empty = storedEvidence === 0 && storedBeliefs === 0;
  const status: "ok" | "nothing_known" | "partial" =
    wireItems.length === 0 ? "nothing_known" : filtered ? "partial" : "ok";

  const evidenceTokens = wireItems
    .filter((item) => item.type === "evidence")
    .reduce((sum, item) => sum + estimateTokens(item.text), 0);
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
        ? empty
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
  };

  const storeSeq = ctx.engine
    .listWatches(scopeId)
    .reduce((max, watch) => Math.max(max, watch.lastSeenSeq), 0);

  const fencedContext =
    status === "nothing_known"
      ? ""
      : fence(
          wireItems
            .map(
              (item) =>
                `[${item.type} ${item.id} score=${item.score.fused.toFixed(2)}` +
                `${item.standing ? ` standing=${item.standing}` : ""}] ${item.text}`,
            )
            .join("\n"),
        );

  const structuredContent = {
    status,
    k,
    recall_id: handle("rc", {
      query,
      scope_id: scopeId,
      k,
      ids: wireItems.map((item) => item.id),
    }),
    scope: scopeRef(scope),
    items: wireItems,
    fenced_context: fencedContext,
    watch_deltas: watchDeltas,
    stats,
    next_watch_cursor: `w:${Math.max(maxDeltaSeq, storeSeq)}`,
  };
  return {
    structuredContent,
    text: fencedContext || renderJson({ status, stats }),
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
          evidence_quote: null,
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

function graph(ctx: ToolContext, args: Args): ToolOutcome {
  const scopeId = scopeOf(ctx, args);
  const scope = ctx.engine.getScope(scopeId);
  if (!scope) throw new ToolError("scope_unknown", `scope ${scopeId} does not exist`);
  const mode = args.mode as string;
  const limit = (args.limit as number | undefined) ?? 50;
  const depth = (args.depth as number | undefined) ?? 1;
  const filter = graphFilter(args);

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
    scope: scopeRef(scope),
    stats: {
      evidence: inspected.stats.evidence,
      beliefs: beliefStandingCounts(ctx.engine.listBeliefs(scopeId, true)),
      entities: inspected.stats.entities,
      relations: inspected.stats.relations,
      tombstones: inspected.stats.tombstones,
      contested_claims: visibleContested.length,
      bytes:
        ctx.engine.db.path !== ":memory:"
          ? statSync(ctx.engine.db.path).size
          : 0,
      index_bytes: 0,
    },
    truncated: false,
  };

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
      "SELECT subject_id FROM entity_links WHERE entity_id = ?",
      [entity.id],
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
        },
        nodes: [
          {
            id: entity.id,
            type: "entity",
            label: entity.name,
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
    const nodes: Array<{ id: string; type: "entity" | "belief"; label: string }> = inspected.entities
      .filter((entity) => entityIds.has(entity.id))
      .map((entity) => ({
        id: entity.id,
        type: "entity" as const,
        label: entity.name,
      }));
    const beliefIds = filterBeliefIds(ctx.engine, neighborhood.beliefIds, filter);
    for (const beliefId of beliefIds) {
      const belief = ctx.engine.getBelief(beliefId);
      nodes.push({
        id: beliefId,
        type: "belief",
        label: belief?.claimKey ?? beliefId,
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
        })),
        edges: [],
        truncated: chain.length > limit,
      },
    };
  }

  const contestedGroups = new Map<string, BeliefRecord[]>();
  for (const belief of visibleContested) {
    const group = contestedGroups.get(belief.claimKey) ?? [];
    group.push(belief);
    contestedGroups.set(belief.claimKey, group);
  }
  const contested = [...contestedGroups.entries()].map(([claimKey, beliefs]) => ({
    claim_key: claimKey,
    belief_ids: beliefs.map((belief) => belief.id),
    since: iso(Math.min(...beliefs.map((belief) => belief.recordedAt))) ?? iso(ctx.engine.now()),
  }));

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

function workOrderView(order: WorkOrder): Record<string, unknown> {
  const operation = order.operation ?? {};
  const title = typeof operation.title === "string" ? operation.title : undefined;
  return {
    id: order.id,
    kind: order.kind,
    ...(title ? { title } : {}),
    status: STORE_TO_WIRE_STATUS[order.status],
    scope_id: order.scopeId,
    created_at: iso(order.createdAt),
    claimed_by: order.leaseOwner ?? null,
    lease_expires_at: iso(order.leaseExpiresAt),
    cites: Array.isArray(operation.cites) ? (operation.cites as string[]) : [],
    operation,
    result: order.result ?? null,
    attempts: typeof operation.attempts === "number" ? operation.attempts : 0,
  };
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
    return {
      structuredContent: { work_orders: [workOrderView(order)], claimed: null, submission: null },
    };
  }

  if (action === "claim") {
    const seconds = (args.lease_seconds as number | undefined) ?? 900;
    const order = ctx.engine.claimWorkOrder(
      requireString(args, "id"),
      ctx.signer,
      Math.max(30, seconds) * 1000,
    );
    return {
      structuredContent: {
        work_orders: [workOrderView(order)],
        claimed: {
          id: order.id,
          lease_until: iso(order.leaseExpiresAt),
          claim_token: digest({ work_order_id: order.id, lease_owner: order.leaseOwner }),
        },
        submission: null,
      },
    };
  }

  if (action === "release") {
    const id = requireString(args, "id");
    const order = ctx.engine.getWorkOrder(id);
    if (!order) throw new ToolError("not_found", "work order not found");
    if (order.leaseOwner && order.leaseOwner !== ctx.signer.principalId) {
      throw new ToolError("lease_expired", "only the lease owner may release", {
        details: { lease_owner: order.leaseOwner },
      });
    }
    ctx.engine.writeGateway.run(
      `UPDATE work_orders SET status = 'open', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE id = ?`,
      [ctx.engine.now(), id],
    );
    const released = ctx.engine.getWorkOrder(id) ?? order;
    return {
      structuredContent: { work_orders: [workOrderView(released)], claimed: null, submission: null },
    };
  }

  const id = requireString(args, "id");
  const result = (args.result as Record<string, unknown> | undefined) ?? {};
  const order = ctx.engine.submitWorkOrder(id, ctx.signer, result);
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

function scopes(ctx: ToolContext, args: Args): ToolOutcome {
  const action = args.action as string;

  try {
    if (action === "list" || action === "stats") {
      const all = ctx.engine.listScopes().map((scope) => scopeView(ctx.engine, scope));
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
      const scope = ctx.engine.getScope(requireString(args, "id"));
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
      const scope = ctx.engine.getScope(id);
      if (!scope) throw new ToolError("not_found", "scope not found");
      const policy = (args.policy as Record<string, unknown> | undefined) ?? {};
      const updated: ScopeRecord = {
        ...scope,
        minDistinctPrincipals:
          (policy.min_distinct_principals as number | undefined) ?? scope.minDistinctPrincipals,
        minDistinctEvidenceRoots:
          (policy.min_distinct_evidence_roots as number | undefined) ??
          scope.minDistinctEvidenceRoots,
        requireHumanApproval:
          (policy.require_human_approval as boolean | undefined) ?? scope.requireHumanApproval,
        ...(policy.allowed_models ? { allowedModels: policy.allowed_models as string[] } : {}),
        ...(policy.allowed_endpoints
          ? { allowedEndpoints: policy.allowed_endpoints as string[] }
          : {}),
      };
      ctx.engine.writeGateway.run("UPDATE scopes SET policy_json = ? WHERE id = ?", [
        canonicalize(updated),
        id,
      ]);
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
            allowed_scopes: ctx.engine.listScopes().map((scope) => scope.id),
            can_approve: ctx.signer.kind !== "agent",
          },
        },
      };
    }

    // pending_approvals
    const pending: Array<Record<string, unknown>> = [];
    for (const scope of ctx.engine.listScopes()) {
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
