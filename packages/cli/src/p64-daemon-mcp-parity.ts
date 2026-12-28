/**
 * P64 daemon MCP parity.
 *
 * The daemon's historical `/mcp` surface exposed 23 hand-written tools whose
 * names and schemas drifted from the standalone `@mocaos/cortex-mcp` server.
 * This module makes the canonical eight-tool surface the default and keeps the
 * old 23-tool surface behind an explicit compatibility opt-in:
 *
 *   - default: exactly the eight canonical tools with standalone names,
 *     annotations, input/output schemas, canonical recall defaults
 *     (`k: 8`, `max_tokens: 2000`), the CPU rerank default, and
 *     `include_neighbors` parity;
 *   - opt-in: `legacyExtended: true` or request header
 *     `x-cortex-mcp-surface: legacy-extended` returns the legacy 23-tool surface
 *     and marks telemetry deprecated with an explicit notice;
 *   - principal binding: `bindAuthenticatedMcpPrincipal(apiKeyRecord,
 *     requestSigner)` binds the authenticated API key's principal identity,
 *     role and scope allowlist to mutation and human-approval signer checks,
 *     failing closed with HTTP 403 `signer_principal_mismatch` on a forged
 *     distinct human approver identity.
 *
 * Zero new environment variables are introduced; every input is an argument.
 */

import {
  API_KEY_ROLES,
  CortexError,
  roleSatisfies,
  type ApiKeyRecord,
  type ApiKeyRole,
} from "@mocaos/cortex-core";
import {
  TOOL_DEFINITIONS,
  TOOL_NAMES,
  type JsonSchema,
  type ToolAnnotations,
  type ToolDefinition,
} from "@mocaos/cortex-mcp";

export const DAEMON_MCP_SURFACE_SCHEMA = "cortex/mcp-surface@1";
export const CANONICAL_MCP_TOOL_COUNT = 8;
export const LEGACY_EXTENDED_MCP_TOOL_COUNT = 23;
export const CANONICAL_MCP_DEFAULT_K = 8;
export const CANONICAL_MCP_DEFAULT_MAX_TOKENS = 2000;
export const LEGACY_MCP_SURFACE_HEADER = "x-cortex-mcp-surface";
export const LEGACY_MCP_SURFACE_HEADER_VALUE = "legacy-extended";
export const LEGACY_MCP_SURFACE_DEPRECATION_CODE = "legacy_extended_mcp_surface";
export const SIGNER_PRINCIPAL_MISMATCH_CODE = "signer_principal_mismatch";
export const SIGNER_PRINCIPAL_MISMATCH_HTTP_STATUS = 403;

export const CANONICAL_MCP_TOOL_NAMES: readonly string[] = Object.freeze([...TOOL_NAMES]);

export type DaemonMcpSurfaceMode = "canonical" | "legacy-extended";

export interface DaemonMcpToolListing {
  readonly name: string;
  readonly title?: string;
  readonly description: string;
  readonly annotations?: ToolAnnotations;
  readonly inputSchema: JsonSchema;
  readonly outputSchema?: JsonSchema;
  readonly deprecated?: boolean;
}

export interface DaemonMcpSurfaceDefaults {
  readonly k: number;
  readonly max_tokens: number;
  readonly rerank: "cpu-default";
  readonly include_neighbors: boolean;
}

export interface DaemonMcpSurfaceDeprecation {
  readonly code: typeof LEGACY_MCP_SURFACE_DEPRECATION_CODE;
  readonly deprecated: true;
  readonly header: typeof LEGACY_MCP_SURFACE_HEADER;
  readonly value: typeof LEGACY_MCP_SURFACE_HEADER_VALUE;
  readonly notice: string;
}

export interface DaemonMcpSurfaceTelemetry {
  readonly schema: typeof DAEMON_MCP_SURFACE_SCHEMA;
  readonly surface: DaemonMcpSurfaceMode;
  readonly toolCount: number;
  readonly compact: boolean;
  readonly deprecated: boolean;
  readonly notice: string;
  readonly deprecationNotice?: string;
  readonly defaults: DaemonMcpSurfaceDefaults;
  readonly deprecation?: DaemonMcpSurfaceDeprecation;
}

export type DaemonMcpHeadersInput =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>
  | null
  | undefined;

export interface DaemonMcpToolSurfaceOptions {
  /** Explicit compatibility opt-in; default (`false`/omitted) is canonical 8. */
  legacyExtended?: boolean;
  /** Prune per-tool output `$defs` to the transitively reachable subset. */
  compact?: boolean;
  /** Raw value of the `x-cortex-mcp-surface` request header, when pre-parsed. */
  headerValue?: string | null;
  /** Request headers object or plain record carrying `x-cortex-mcp-surface`. */
  headers?: DaemonMcpHeadersInput;
}

export interface DaemonMcpToolSurface {
  readonly surface: DaemonMcpSurfaceMode;
  readonly legacyExtended: boolean;
  readonly compact: boolean;
  readonly tools: readonly DaemonMcpToolListing[];
  readonly toolNames: readonly string[];
  readonly toolCount: number;
  readonly defaults: DaemonMcpSurfaceDefaults;
  readonly telemetry: DaemonMcpSurfaceTelemetry;
  /** Canonical recall defaults + effective rerank/include_neighbors parity. */
  resolveRecallArgs(
    args?: Readonly<Record<string, unknown>>,
    options?: ResolveDaemonMcpRecallArgsOptions,
  ): ResolvedDaemonMcpRecallArgs;
}

export interface DaemonMcpRerankDefaultState {
  readonly active: boolean;
  readonly effectiveMode?: "cpu" | "gpu" | "onnx" | "off";
  readonly degraded?: boolean;
  readonly reason?: string;
}

export type DaemonMcpRerankDefault = boolean | DaemonMcpRerankDefaultState;

export interface DaemonMcpEffectiveRerank {
  readonly rerank: boolean;
  readonly requested: boolean | undefined;
  readonly defaulted: boolean;
  readonly available: boolean;
  readonly degraded: boolean;
  readonly effectiveMode?: "cpu" | "gpu" | "onnx" | "off";
  readonly reason?: string;
}

export interface ResolveDaemonMcpRecallArgsOptions {
  readonly rerankDefault?: DaemonMcpRerankDefault;
}

export interface ResolvedDaemonMcpRecallArgs {
  readonly k: number;
  readonly max_tokens: number;
  readonly include_neighbors: boolean;
  readonly includeNeighbors: boolean;
  readonly rerank: boolean;
  readonly rerankDecision: DaemonMcpEffectiveRerank;
  /** Copy of the recall arguments with canonical defaults materialized. */
  readonly arguments: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Legacy 23-tool daemon surface (opt-in compatibility only)
// ---------------------------------------------------------------------------

const LEGACY_EXTENDED_MCP_TOOLS = [
  {
    name: "cortex_health",
    description: "Local Cortex store liveness and size counters.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "cortex_record",
    description: "Record immutable evidence (supports idempotency_key retries).",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string" },
        scope: { type: "string" },
        source_class: { type: "string" },
        source_uri: { type: "string" },
        valid_at: { type: "string" },
        idempotency_key: { type: "string" },
        metadata: { type: "object" },
      },
      required: ["content"],
    },
  },
  {
    name: "cortex_recall",
    description:
      "Evidence-first, fenced recall with honest abstention. Optional `sourcePrefix` (or " +
      "`source_prefix`) narrows the answer to one document or repository — pass a URI " +
      "(`gitlab://org/repo-a`) for a path-boundary prefix match, or a bare path (`org/repo`) for a " +
      "path-segment match; sibling repos like `repo-ab` are never matched by `repo-a`. Beliefs " +
      "follow their citations. The response reports `sourceFacets` naming every distinct source " +
      "behind the returned items so sibling repositories stay distinguishable, and rebuilt fenced " +
      "blocks carry sanitized `source=` metadata on evidence lines. Scope: omit `scope` or pass " +
      '`"*"` to search every authorized scope, pass one concrete `scope`/`scope_id` for a focused ' +
      "answer, or pass `scopes`/`scopeIds`/`scope_ids` (array or `\"*\"`) for a subset. A scoped API " +
      "key is always clipped to its grant; an explicit unauthorized scope returns `403 scope_forbidden`.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        scope: { type: "string", description: 'Concrete scope id, or "*" for all authorized scopes.' },
        scope_id: { type: "string" },
        scopeId: { type: "string" },
        scopes: {
          type: ["array", "string"],
          items: { type: "string" },
          description: 'Array of scope ids, or "*" for all authorized scopes.',
        },
        scopeIds: { type: ["array", "string"], items: { type: "string" } },
        scope_ids: { type: ["array", "string"], items: { type: "string" } },
        k: { type: "number" },
        max_tokens: { type: "number" },
        min_standing: { type: "string" },
        include_history: { type: "boolean" },
        as_of: { type: "string" },
        as_of_valid: { type: "string" },
        as_of_recorded: { type: "string" },
        include_evidence: { type: "boolean" },
        include_beliefs: { type: "boolean" },
        rerank: { type: "boolean" },
        use_decomposer: { type: "boolean" },
        sourcePrefix: {
          type: "string",
          description:
            "Keep only items from this source. `gitlab://org/repo-a` is a path-boundary prefix " +
            "match (never `repo-ab`); a bare path `org/repo` is a path-segment match (never " +
            "`org/repo-old`). A value ending in `/` is a plain prefix.",
        },
        source_prefix: { type: "string", description: "snake_case alias of `sourcePrefix`." },
      },
      required: ["query"],
    },
  },
  {
    name: "cortex_assert",
    description: "Assert a belief derived from evidence or another belief.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string" },
        claim_key: { type: "string" },
        kind: {
          type: "string",
          enum: [
            "fact",
            "entity",
            "relation",
            "procedure",
            "summary",
            "community",
            "task",
            "instruction",
          ],
        },
        operation: { type: "string" },
        scope: { type: "string" },
        derived_from: { type: "array", items: { type: "string" } },
        quotes: { type: "array", items: { type: "string" } },
      },
      required: ["content", "claim_key", "derived_from"],
    },
  },
  {
    name: "cortex_forget",
    description: "Cascading retraction with a value-keyed tombstone.",
    inputSchema: {
      type: "object",
      properties: {
        evidence_id: { type: "string" },
        belief_id: { type: "string" },
        value: { type: "string" },
        reason: { type: "string" },
        scope: { type: "string" },
        crypto_shred: { type: "boolean" },
      },
      required: ["reason"],
    },
  },
  {
    name: "cortex_archive",
    description:
      "Archive or unarchive evidence without forgetting it. `action: \"archive\"` parks the " +
      "target (hidden from recall, FTS, vectors and document listings; still citable and " +
      "readable by id), `action: \"unarchive\"` restores it exactly. Target exactly one of " +
      "`evidenceId`/`evidence_id` or `sourcePrefix`/`source_prefix`. Strictly single-scope: " +
      "a value-tombstoned row is never resurrected (`tombstone_blocked`, HTTP 409).",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["archive", "unarchive"] },
        evidenceId: { type: "string" },
        evidence_id: { type: "string" },
        sourcePrefix: { type: "string" },
        source_prefix: { type: "string" },
        reason: { type: "string" },
        limit: { type: "number" },
        scope: { type: "string", description: "One concrete scope id (never `*`)." },
        scope_id: { type: "string" },
        scopeId: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "cortex_stats",
    description:
      "Read-only store statistics for one scope, a `scopes` list, or every authorized scope " +
      "(omit `scope` / pass `\"*\"`): watermarked evidence/belief/entity counts, the durable job " +
      "ledger's `busy`/`running`/`queued`/`interrupted` state and `recent` jobs, a bounded " +
      "per-scope and per-source breakdown. Writes nothing.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", description: 'Concrete scope id, or "*" for all authorized scopes.' },
        scope_id: { type: "string" },
        scopeId: { type: "string" },
        scopes: { type: ["array", "string"], items: { type: "string" } },
        scopeIds: { type: ["array", "string"], items: { type: "string" } },
        scope_ids: { type: ["array", "string"], items: { type: "string" } },
      },
    },
  },
  {
    name: "cortex_watch",
    description: "List recall-time change deltas for local watches.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        since_seq: { type: "number" },
      },
    },
  },
  {
    name: "cortex_graph",
    description:
      "Inspect entities, contested beliefs and `why` lineage. Pass `mode` to stay compact: " +
      "`why` (with belief_id) returns one belief's derivation lineage, `neighborhood`/" +
      "`entity` (with entity, optional depth) returns a bounded subgraph, `contested` pages open " +
      "disagreements, `stats` returns SQL counters only, `audit` verifies the Ed25519 audit chain, " +
      "and `full` returns bounded entity and contested pages with honest totals. Every mode is " +
      "capped by `limit` (default 50, max 200). `stats` and `entity` may span scopes: omit `scope` " +
      'or pass `"*"` for all authorized scopes, or pass `scopes`/`scopeIds` for a subset; `why`, ' +
      "`neighborhood`, `contested`, `audit` and `full` stay strictly single-scope.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["why", "neighborhood", "entity", "contested", "stats", "audit", "full"],
        },
        scope: { type: "string", description: 'Concrete scope id, or "*" for stats/entity.' },
        scope_id: { type: "string" },
        scopeId: { type: "string" },
        scopes: { type: ["array", "string"], items: { type: "string" } },
        scopeIds: { type: ["array", "string"], items: { type: "string" } },
        scope_ids: { type: ["array", "string"], items: { type: "string" } },
        entity: { type: "string" },
        belief_id: { type: "string" },
        beliefId: { type: "string" },
        depth: { type: "number" },
        limit: { type: "number" },
        offset: { type: "number" },
      },
    },
  },
  {
    name: "cortex_graph_build",
    description:
      "Promote Auto-KG entities and co-occurrence relations into the visible graph (idempotent).",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        max_entities: { type: "number" },
        max_relations: { type: "number" },
        min_cooccurrence: { type: "number" },
      },
    },
  },
  {
    name: "cortex_graph_core",
    description:
      "Fast core subgraph: highest-degree entities and the real edges between them. Omit `scope` " +
      'or pass `"*"` for all authorized scopes (no synthetic cross-scope edges), or pass ' +
      "`scopes`/`scopeIds` for a subset.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", description: 'Concrete scope id, or "*" for all authorized scopes.' },
        scope_id: { type: "string" },
        scopeId: { type: "string" },
        scopes: { type: ["array", "string"], items: { type: "string" } },
        scopeIds: { type: ["array", "string"], items: { type: "string" } },
        scope_ids: { type: ["array", "string"], items: { type: "string" } },
        limit: { type: "number" },
        connected_only: { type: "boolean" },
      },
    },
  },
  {
    name: "cortex_entity_lookup",
    description:
      "Indexed entity lookup returning connected neighbors and substantive evidence. Omit `scope` " +
      'or pass `"*"` to merge matches across every authorized scope, or pass `scopes`/`scopeIds`.',
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", description: 'Concrete scope id, or "*" for all authorized scopes.' },
        scope_id: { type: "string" },
        scopeId: { type: "string" },
        scopes: { type: ["array", "string"], items: { type: "string" } },
        scopeIds: { type: ["array", "string"], items: { type: "string" } },
        scope_ids: { type: ["array", "string"], items: { type: "string" } },
        query: { type: "string" },
        limit: { type: "number" },
        neighbor_limit: { type: "number" },
        evidence_limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "cortex_community_search",
    description:
      "Search detected thematic communities by label or member entity names. Omit `scope` or pass " +
      '`"*"` to merge across every authorized scope, or pass `scopes`/`scopeIds`.',
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", description: 'Concrete scope id, or "*" for all authorized scopes.' },
        scope_id: { type: "string" },
        scopeId: { type: "string" },
        scopes: { type: ["array", "string"], items: { type: "string" } },
        scopeIds: { type: ["array", "string"], items: { type: "string" } },
        scope_ids: { type: ["array", "string"], items: { type: "string" } },
        query: { type: "string" },
        limit: { type: "number" },
      },
    },
  },
  {
    name: "cortex_enrich",
    description:
      "Run LLM graph & belief enrichment for a scope in the background; returns a job id for polling.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string" },
        mode: { type: "string", enum: ["full", "communities"] },
        concurrency: { type: "number" },
      },
    },
  },
  {
    name: "cortex_sources",
    description:
      "Self-configuration for every knowledge source: `catalog` returns the live connectable-source menu " +
      "(Git forges with least-privilege scopes, connector plugins with their configSchema, local/import paths); " +
      "`git_verify`/`git_browse`/`git_list`/`git_connect`/`git_update`/`git_sync`/`git_abort`/`git_delete` manage Git " +
      "connections; `connector_verify`/`connector_list`/`connector_connect`/`connector_update`/`connector_sync`/" +
      "`connector_abort`/`connector_delete` manage connector sources. Tokens and secrets are encrypted at rest and " +
      "never returned.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "catalog",
            "git_verify",
            "git_browse",
            "git_list",
            "git_connect",
            "git_update",
            "git_sync",
            "git_abort",
            "git_delete",
            "connector_verify",
            "connector_list",
            "connector_connect",
            "connector_update",
            "connector_sync",
            "connector_abort",
            "connector_delete",
          ],
        },
        scopeId: { type: "string" },
        vendor: { type: "string", enum: ["github", "gitlab", "gitea"] },
        baseUrl: { type: "string" },
        token: { type: "string" },
        page: { type: "number" },
        name: { type: "string" },
        repoUrl: { type: "string" },
        branch: { type: "string" },
        globs: { type: "array", items: { type: "string" } },
        autoSyncMinutes: { type: "number" },
        wikiEnabled: { type: "boolean" },
        allowLocalRepo: { type: "boolean" },
        id: { type: "string" },
        purgeDocuments: { type: "boolean" },
        pluginId: { type: "string" },
        config: { type: "object" },
        secrets: { type: "object" },
      },
      required: ["action"],
    },
  },
  {
    name: "cortex_pages",
    description:
      "Living Knowledge Pages: `list`, `create`, `get`, `patch` (upsert_section / remove_section / rename_title) " +
      "and `freshness` (which cited sections went stale after a retraction).",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "create", "get", "patch", "freshness"],
        },
        scopeId: { type: "string" },
        slug: { type: "string" },
        title: { type: "string" },
        sections: { type: "array", items: { type: "object" } },
        ops: { type: "array", items: { type: "object" } },
        reason: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "cortex_compile_skill",
    description:
      "Compile a traceable `SKILL.md` artifact from a scope's verified beliefs, with per-rule provenance.",
    inputSchema: {
      type: "object",
      properties: {
        scopeId: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        version: { type: "string" },
        category: { type: "string" },
        claimKeys: { type: "array", items: { type: "string" } },
        standings: { type: "array", items: { type: "string" } },
        maxBeliefs: { type: "number" },
        includeContested: { type: "boolean" },
        compiledAt: { type: "number" },
      },
      required: ["name"],
    },
  },
  {
    name: "cortex_scope_ontology",
    description:
      "Read, attach, replace or clear a scope's `ScopeOntology`: `get`, `set` (payload `ontology`) or `clear`.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["get", "set", "clear"] },
        scopeId: { type: "string" },
        ontology: { type: "object" },
      },
      required: ["action"],
    },
  },
  {
    name: "cortex_conflicts",
    description:
      "Contradiction resolution: `list` pages open conflict groups in a scope (default 50, max 200) " +
      "with both sides' provenance, verbatim quotes and bi-temporal stamps, filterable by `claimKey` " +
      "or a case-insensitive `query`; `resolve` is a signed curator act — `accept_winner` retracts the " +
      "losers and promotes the winner, `retract_both` withdraws every side.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "resolve"] },
        scope: { type: "string" },
        scopeId: { type: "string" },
        claimKey: { type: "string" },
        claim_key: { type: "string" },
        query: { type: "string" },
        limit: { type: "number" },
        offset: { type: "number" },
        resolutionAction: { type: "string", enum: ["accept_winner", "retract_both"] },
        winnerBeliefId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "cortex_entity_timeline",
    description:
      "Bi-temporal timeline for one entity: every evidence mention, belief and relation in event-time " +
      "order, each with its ledger `recordedAt`, `hasExplicitValidAt` and `invalidAt`/`expiredAt` when " +
      "withdrawn. `datedOnly` keeps only explicitly dated events; `totalEvents`/`truncated` report " +
      "what the page left out.",
    inputSchema: {
      type: "object",
      properties: {
        entityIdOrName: { type: "string" },
        scopeId: { type: "string" },
        includeRetracted: { type: "boolean" },
        limit: { type: "number" },
        dated_only: { type: "boolean" },
      },
      required: ["entityIdOrName"],
    },
  },
  {
    name: "cortex_evidence",
    description:
      "Read full evidence text & metadata by evidence id (`id`), or page one document's chunks by " +
      "`sourceUri`. Reading by `sourceUri` is always paginated: `limit` defaults to 10 (max 200) and " +
      "each page stops before exceeding `maxBytes` serialized bytes (default 32000, clamped to " +
      "4096..100000, envelope included), always returning at least 1 chunk and setting " +
      "`truncatedByByteBudget: true` plus `pageBytes` when trimmed or oversized. The envelope also " +
      "reports `returned`, `hasMore` and `nextOffset`; resume with `offset: nextOffset` to walk every " +
      "chunk exactly once. An exact `sourceUri` pages unlimited chunks in SQL (a 600-chunk document " +
      "reaches its tail), while a bare-filename fallback is capped at 500 chunks and says so with " +
      "`totalCapped: true`.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        evidence_id: { type: "string" },
        sourceUri: { type: "string" },
        source_uri: { type: "string" },
        scope: { type: "string" },
        scopeId: { type: "string" },
        scope_id: { type: "string" },
        limit: {
          type: "number",
          description: "Chunks per page when reading by sourceUri (default 10, max 200).",
        },
        offset: { type: "number", description: "Row offset to resume at; use `nextOffset`." },
        maxBytes: {
          type: "number",
          description:
            "Serialized byte budget for the whole page, envelope included (default 32000, " +
            "clamped to 4096..100000). At least one chunk is always returned.",
        },
        max_bytes: {
          type: "number",
          description: "snake_case alias of `maxBytes`.",
        },
      },
    },
  },
  {
    name: "cortex_deletion_cert",
    description:
      "Signed deletion certificates: `issue` returns a portable, content-free receipt for a tombstone " +
      "plus its Markdown rendering; `verify` checks a certificate offline (optionally pinned to an " +
      "expected issuer public key) and returns every issue it finds.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["issue", "verify"] },
        tombstoneId: { type: "string" },
        certificate: { type: "object" },
        expectedPublicKeyPem: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "cortex_prune",
    description:
      "Accountable TTL/pin sweep: expires evidence with `metadata.staleAfter`/`ttlMs`, forgets expired " +
      "beliefs, exempts pinned records, and reports the exact decision set under `dryRun` without mutating.",
    inputSchema: {
      type: "object",
      properties: {
        scopeId: { type: "string" },
        dryRun: { type: "boolean" },
        taskTtlMs: { type: "number" },
        hardForget: { type: "boolean" },
        limit: { type: "number" },
      },
    },
  },
] as const;

// ---------------------------------------------------------------------------
// Canonical 8-tool surface (default) with standalone parity
// ---------------------------------------------------------------------------

export const CANONICAL_MCP_SURFACE_DEFAULTS: DaemonMcpSurfaceDefaults = Object.freeze({
  k: CANONICAL_MCP_DEFAULT_K,
  max_tokens: CANONICAL_MCP_DEFAULT_MAX_TOKENS,
  rerank: "cpu-default" as const,
  include_neighbors: false,
});

/** CPU reranker is the zero-key default: omitted `rerank` defaults ON. */
export const CANONICAL_MCP_CPU_RERANK_DEFAULT: DaemonMcpRerankDefaultState = Object.freeze({
  active: true,
  effectiveMode: "cpu" as const,
});

export const CANONICAL_MCP_CPU_RERANK_DEFAULT_OFF: DaemonMcpRerankDefaultState = Object.freeze({
  active: false,
  effectiveMode: "off" as const,
});

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Apply the canonical recall defaults on top of the standalone schema.
 *
 * Names, properties, constraints and output schemas still come verbatim from
 * `@mocaos/cortex-mcp`; only the two canonical agent defaults (`k: 8`,
 * `max_tokens: 2000`) are overlaid so schema and runtime agree. If the
 * standalone registry already ships 8/2000 the overlay is a no-op.
 */
function withCanonicalRecallDefaults(definition: ToolDefinition): ToolDefinition {
  if (definition.name !== "cortex_recall") return definition;
  const inputSchema = cloneJson(definition.inputSchema) as Record<string, unknown>;
  const properties = inputSchema["properties"];
  if (properties !== null && typeof properties === "object" && !Array.isArray(properties)) {
    const props = properties as Record<string, Record<string, unknown>>;
    const k = props["k"];
    if (k !== undefined) {
      k["default"] = CANONICAL_MCP_DEFAULT_K;
      if (typeof k["description"] === "string") {
        k["description"] = k["description"].replace(/default 10\b/g, "default 8");
      }
    }
    const maxTokens = props["max_tokens"];
    if (maxTokens !== undefined) {
      maxTokens["default"] = CANONICAL_MCP_DEFAULT_MAX_TOKENS;
      if (typeof maxTokens["description"] === "string") {
        maxTokens["description"] = maxTokens["description"].replace(
          /default 4000\b/g,
          "default 2000",
        );
      }
    }
    // `include_neighbors` is a canonical standalone schema field. Preserve it
    // verbatim when present; add the canonical definition defensively if a
    // future standalone registry renames it.
    if (props["include_neighbors"] === undefined) {
      props["include_neighbors"] = {
        type: "boolean",
        default: false,
        description:
          "Opt-in adjacent sibling passage expansion: attach immediate active in-scope sibling chunks (chunkIndex - 1, chunkIndex + 1) from the same multi-chunk sourceUri as clearly labelled neighbor_context with exact verified locators, packed atomically from leftover maxTokens budget.",
      };
    }
  }
  return { ...definition, inputSchema };
}

const CANONICAL_DEFINITIONS: readonly ToolDefinition[] = TOOL_DEFINITIONS.map(
  withCanonicalRecallDefaults,
);

/** Collect `#/$defs/<name>` references reachable anywhere in one schema. */
function collectDefRefs(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const entry of value) collectDefRefs(entry, out);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "$ref" && typeof entry === "string" && entry.startsWith("#/$defs/")) {
      const name = entry.slice("#/$defs/".length);
      if (name.length > 0) out.add(name);
    } else {
      collectDefRefs(entry, out);
    }
  }
}

/**
 * Transitive per-tool `$defs` pruner: keeps only definitions reachable from
 * that tool's own schema, preserving every `$ref` exactly. Semantics are
 * unchanged; the wire listing is smaller.
 */
export function pruneDaemonMcpSchemaDefs(schema: JsonSchema): JsonSchema {
  const defsValue = schema["$defs"];
  if (defsValue === null || typeof defsValue !== "object" || Array.isArray(defsValue)) {
    return schema;
  }
  const defs = defsValue as Record<string, unknown>;
  const { $defs: _ignored, ...rest } = schema;
  const needed = new Set<string>();
  const expand = (node: unknown): void => {
    const refs = new Set<string>();
    collectDefRefs(node, refs);
    for (const ref of refs) needed.add(ref);
  };
  expand(rest);
  let changed = true;
  while (changed) {
    changed = false;
    for (const name of [...needed]) {
      if (needed.has(name) && Object.prototype.hasOwnProperty.call(defs, name)) {
        const before = needed.size;
        expand(defs[name]);
        if (needed.size !== before) changed = true;
      }
    }
  }
  const pruned: Record<string, unknown> = {};
  for (const name of Object.keys(defs)) {
    if (needed.has(name)) pruned[name] = defs[name];
  }
  return {
    ...rest,
    ...(Object.keys(pruned).length > 0 ? { $defs: pruned } : {}),
  };
}

function compactListingDescription(description: string): string {
  const singleLine = description.replace(/\s+/g, " ").trim();
  const firstSentence = singleLine.split(/(?<=[.!?])\s+/u)[0] ?? singleLine;
  if (firstSentence.length <= 120) return firstSentence;
  const cut = firstSentence.slice(0, 117);
  const lastSpace = cut.lastIndexOf(" ");
  const bounded = lastSpace > 60 ? cut.slice(0, lastSpace) : cut;
  return `${bounded.replace(/[,;:\-]+$/u, "")}...`;
}

function listingFromDefinition(
  definition: ToolDefinition,
  compact: boolean,
): DaemonMcpToolListing {
  const inputSchema = compact
    ? pruneDaemonMcpSchemaDefs(cloneJson(definition.inputSchema))
    : definition.inputSchema;
  const outputSchema = definition.outputSchema
    ? compact
      ? pruneDaemonMcpSchemaDefs(cloneJson(definition.outputSchema))
      : definition.outputSchema
    : undefined;
  return {
    name: definition.name,
    title: definition.title,
    description: compact
      ? compactListingDescription(definition.description)
      : definition.description,
    annotations: definition.annotations,
    inputSchema,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
  };
}

const CANONICAL_TOOLS_FULL: readonly DaemonMcpToolListing[] = CANONICAL_DEFINITIONS.map(
  (definition) => listingFromDefinition(definition, false),
);
const CANONICAL_TOOLS_COMPACT: readonly DaemonMcpToolListing[] = CANONICAL_DEFINITIONS.map(
  (definition) => listingFromDefinition(definition, true),
);

export const LEGACY_EXTENDED_MCP_TOOL_NAMES: readonly string[] = Object.freeze(
  LEGACY_EXTENDED_MCP_TOOLS.map((tool) => tool.name),
);

const LEGACY_TOOLS_LISTING: readonly DaemonMcpToolListing[] = LEGACY_EXTENDED_MCP_TOOLS.map(
  (tool): DaemonMcpToolListing => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as unknown as JsonSchema,
  }),
);

function readSurfaceHeader(headers: DaemonMcpHeadersInput): string | undefined {
  if (headers === null || headers === undefined) return undefined;
  const maybeHeaders = headers as { get?: unknown };
  if (typeof maybeHeaders.get === "function") {
    const value = (maybeHeaders as Headers).get(LEGACY_MCP_SURFACE_HEADER);
    return typeof value === "string" ? value : undefined;
  }
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>;
  for (const [key, value] of Object.entries(record)) {
    if (key.toLowerCase() !== LEGACY_MCP_SURFACE_HEADER) continue;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
      return value.find((entry): entry is string => typeof entry === "string");
    }
  }
  return undefined;
}

/** True only for the explicit `x-cortex-mcp-surface: legacy-extended` value. */
export function legacyExtendedMcpSurfaceRequested(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  return value.trim().toLowerCase() === LEGACY_MCP_SURFACE_HEADER_VALUE;
}

/** Read the legacy-surface opt-in header from Headers or a plain record. */
export function daemonMcpSurfaceHeaderValue(headers: DaemonMcpHeadersInput): string | undefined {
  return readSurfaceHeader(headers);
}

export function resolveDaemonMcpSurfaceMode(
  options: DaemonMcpToolSurfaceOptions = {},
): DaemonMcpSurfaceMode {
  const headerValue =
    typeof options.headerValue === "string"
      ? options.headerValue
      : readSurfaceHeader(options.headers);
  const legacy = options.legacyExtended === true || legacyExtendedMcpSurfaceRequested(headerValue);
  return legacy ? "legacy-extended" : "canonical";
}

export const CANONICAL_MCP_SURFACE_NOTICE = "Canonical eight-tool MCP surface (default).";
export const LEGACY_MCP_SURFACE_DEPRECATION_NOTICE =
  "Legacy 23-tool daemon MCP surface is deprecated; opt in with " +
  `${LEGACY_MCP_SURFACE_HEADER}: ${LEGACY_MCP_SURFACE_HEADER_VALUE} and migrate to the canonical eight-tool surface.`;

function buildSurfaceTelemetry(
  mode: DaemonMcpSurfaceMode,
  compact: boolean,
  toolNames: readonly string[],
): DaemonMcpSurfaceTelemetry {
  const canonical = mode === "canonical";
  const deprecation: DaemonMcpSurfaceDeprecation | undefined = canonical
    ? undefined
    : {
        code: LEGACY_MCP_SURFACE_DEPRECATION_CODE,
        deprecated: true,
        header: LEGACY_MCP_SURFACE_HEADER,
        value: LEGACY_MCP_SURFACE_HEADER_VALUE,
        notice: LEGACY_MCP_SURFACE_DEPRECATION_NOTICE,
      };
  return {
    schema: DAEMON_MCP_SURFACE_SCHEMA,
    surface: mode,
    toolCount: toolNames.length,
    compact,
    deprecated: !canonical,
    notice: canonical ? CANONICAL_MCP_SURFACE_NOTICE : LEGACY_MCP_SURFACE_DEPRECATION_NOTICE,
    ...(canonical ? {} : { deprecationNotice: LEGACY_MCP_SURFACE_DEPRECATION_NOTICE }),
    defaults: CANONICAL_MCP_SURFACE_DEFAULTS,
    ...(deprecation !== undefined ? { deprecation } : {}),
  };
}

/**
 * Resolve the daemon `/mcp` tool surface for one request.
 *
 * Default (`{}`) is the exact eight-tool standalone `@mocaos/cortex-mcp`
 * surface. The historical 23-tool surface is returned only when the caller
 * explicitly opts in via `legacyExtended: true` or the request header
 * `x-cortex-mcp-surface: legacy-extended`; telemetry then carries the
 * deprecation notice.
 */
export function resolveDaemonMcpToolSurface(
  options: DaemonMcpToolSurfaceOptions = {},
): DaemonMcpToolSurface {
  const mode = resolveDaemonMcpSurfaceMode(options);
  const compact = options.compact === true;
  const tools =
    mode === "legacy-extended"
      ? LEGACY_TOOLS_LISTING
      : compact
        ? CANONICAL_TOOLS_COMPACT
        : CANONICAL_TOOLS_FULL;
  const toolNames = tools.map((tool) => tool.name);
  return {
    surface: mode,
    legacyExtended: mode === "legacy-extended",
    compact,
    tools,
    toolNames,
    toolCount: tools.length,
    defaults: CANONICAL_MCP_SURFACE_DEFAULTS,
    telemetry: buildSurfaceTelemetry(mode, compact, toolNames),
    resolveRecallArgs: (args = {}, recallOptions = {}) =>
      resolveDaemonMcpRecallArgs(args, recallOptions),
  };
}

// ---------------------------------------------------------------------------
// Canonical recall defaults + CPU rerank default parity
// ---------------------------------------------------------------------------

function normalizeRerankDefault(
  defaultRerank: DaemonMcpRerankDefault,
): DaemonMcpRerankDefaultState {
  if (typeof defaultRerank === "boolean") return { active: defaultRerank };
  const active = defaultRerank.active === true && defaultRerank.effectiveMode !== "off";
  return {
    active,
    ...(defaultRerank.effectiveMode !== undefined
      ? { effectiveMode: defaultRerank.effectiveMode }
      : {}),
    ...(defaultRerank.degraded !== undefined ? { degraded: defaultRerank.degraded } : {}),
    ...(defaultRerank.reason !== undefined ? { reason: defaultRerank.reason } : {}),
  };
}

/**
 * Resolve one canonical recall's effective `rerank` flag.
 *
 * Mirrors the standalone `@mocaos/cortex-mcp` default: omitted is ON when a
 * reranker is active (the daemon's zero-key CPU reranker), explicit `false`
 * always disables it, and explicit `true` without an active reranker degrades
 * honestly to `false` with a reason.
 */
export function resolveDaemonMcpEffectiveRerank(
  requested: unknown,
  rerankDefault: DaemonMcpRerankDefault = CANONICAL_MCP_CPU_RERANK_DEFAULT,
): DaemonMcpEffectiveRerank {
  const state = normalizeRerankDefault(rerankDefault);
  const req = typeof requested === "boolean" ? requested : undefined;
  const base = {
    requested: req,
    defaulted: req === undefined,
    available: state.active,
    degraded: state.degraded === true,
    ...(state.effectiveMode !== undefined ? { effectiveMode: state.effectiveMode } : {}),
  };
  if (req === false) return { ...base, rerank: false };
  if (req === true) {
    if (state.active) return { ...base, rerank: true };
    return {
      ...base,
      rerank: false,
      reason: state.reason ?? "reranker_unavailable",
    };
  }
  if (state.active) return { ...base, rerank: true };
  return {
    ...base,
    rerank: false,
    ...(state.reason !== undefined ? { reason: state.reason } : {}),
  };
}

function boundedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw =
    typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(min, Math.min(max, raw));
}

/**
 * Materialize the canonical recall defaults for one daemon MCP invocation:
 * `k: 8`, `max_tokens: 2000`, CPU rerank default ON when active, and
 * `include_neighbors` boolean parity with standalone.
 */
export function resolveDaemonMcpRecallArgs(
  args: Readonly<Record<string, unknown>> = {},
  options: ResolveDaemonMcpRecallArgsOptions = {},
): ResolvedDaemonMcpRecallArgs {
  const k = boundedInteger(args["k"], CANONICAL_MCP_DEFAULT_K, 1, 50);
  const rawMaxTokens = args["max_tokens"] ?? args["maxTokens"];
  const maxTokens = boundedInteger(
    rawMaxTokens,
    CANONICAL_MCP_DEFAULT_MAX_TOKENS,
    200,
    32_000,
  );
  const includeNeighbors =
    args["include_neighbors"] === true || args["includeNeighbors"] === true;
  const rerankDecision = resolveDaemonMcpEffectiveRerank(
    args["rerank"],
    options.rerankDefault ?? CANONICAL_MCP_CPU_RERANK_DEFAULT,
  );
  const normalized: Record<string, unknown> = {
    ...args,
    k,
    max_tokens: maxTokens,
    include_neighbors: includeNeighbors,
  };
  return {
    k,
    max_tokens: maxTokens,
    include_neighbors: includeNeighbors,
    includeNeighbors,
    rerank: rerankDecision.rerank,
    rerankDecision,
    arguments: normalized,
  };
}

// ---------------------------------------------------------------------------
// Authenticated API-key principal binding
// ---------------------------------------------------------------------------

export class SignerPrincipalMismatchError extends CortexError {
  readonly httpStatus = SIGNER_PRINCIPAL_MISMATCH_HTTP_STATUS;

  constructor(message: string, details?: Record<string, unknown>) {
    super(SIGNER_PRINCIPAL_MISMATCH_CODE, message, details);
    this.name = "SignerPrincipalMismatchError";
  }
}

export function isSignerPrincipalMismatch(error: unknown): boolean {
  return (
    error instanceof CortexError &&
    (error.code === SIGNER_PRINCIPAL_MISMATCH_CODE ||
      (error as { httpStatus?: unknown }).httpStatus === SIGNER_PRINCIPAL_MISMATCH_HTTP_STATUS)
  );
}

export interface RequestSignerLike {
  principalId: string;
  kind?: string;
  keyId?: string;
  publicKeyPem?: string;
  privateKeyPem?: string;
  machineId?: string;
  ownerPrincipalId?: string;
}

export type RequestSignerInput = RequestSignerLike | string | null | undefined;

export interface AuthenticatedApiKeyPrincipalInput {
  id?: string;
  name?: string;
  keyPrefix?: string;
  principalId?: string;
  role?: ApiKeyRole | string;
  scopes?: readonly string[] | null;
  isActive?: boolean;
  requestCount?: number;
  lastUsedAt?: number;
  createdAt?: number;
  revokedAt?: number;
}

export interface DaemonMcpMutationOptions {
  /** Minimum API-key role for this mutation (default: `ingest`). */
  readonly requiredRole?: ApiKeyRole;
  readonly toolName?: string;
}

export interface DaemonMcpPrincipalBinding {
  /** Authenticated API-key principal identity (or open/legacy signer). */
  readonly principalId: string;
  readonly role: ApiKeyRole;
  /** Normalized scope allowlist (`["*"]` = all scopes; `[]` = none). */
  readonly allowedScopes: readonly string[];
  readonly kind: string;
  readonly isHuman: boolean;
  readonly canApproveHuman: boolean;
  readonly authenticated: boolean;
  readonly keyId?: string;
  /** Request signer bound to this principal (preserves keypair fields). */
  readonly signer: Readonly<RequestSignerLike>;
  readonly signerPrincipalId: string;
  allowsScope(scopeId?: string): boolean;
  clipScopes(allScopeIds: readonly string[]): string[];
  assertScopeAllowed(scopeId: string): void;
  satisfiesRole(requiredRole: ApiKeyRole): boolean;
  assertRole(requiredRole: ApiKeyRole): void;
  assertMutationSigner(
    candidate?: RequestSignerInput,
    options?: { readonly requiredRole?: ApiKeyRole },
  ): void;
  assertHumanApproval(
    args?: Readonly<Record<string, unknown>> | null,
    candidate?: RequestSignerInput,
  ): void;
  assertApprovedByHuman(
    args?: Readonly<Record<string, unknown>> | null,
    candidate?: RequestSignerInput,
  ): void;
  assertMutation(
    args?: Readonly<Record<string, unknown>> | null,
    candidate?: RequestSignerInput,
    options?: DaemonMcpMutationOptions,
  ): void;
}

const HUMAN_APPROVER_KINDS = new Set(["human", "curator"]);
const KNOWN_PRINCIPAL_KINDS = new Set(["human", "agent", "curator", "service"]);

const APPROVER_IDENTITY_FIELDS = [
  "approved_by",
  "approvedBy",
  "approved_by_principal_id",
  "approvedByPrincipalId",
  "approver",
  "approver_principal_id",
  "approverPrincipalId",
  "human_approver",
  "humanApprover",
  "human_approver_principal_id",
  "humanApproverPrincipalId",
  "signer",
  "signer_principal_id",
  "signerPrincipalId",
  "principal_id",
  "principalId",
] as const;

interface NormalizedSigner {
  readonly principalId: string;
  readonly kind?: string;
  readonly keyId?: string;
}

function normalizeSigner(input: RequestSignerInput): NormalizedSigner | undefined {
  if (typeof input === "string") {
    const principalId = input.trim();
    return principalId.length > 0 ? { principalId } : undefined;
  }
  if (input === null || input === undefined || typeof input !== "object") return undefined;
  const principalId =
    typeof input.principalId === "string" ? input.principalId.trim() : "";
  if (principalId.length === 0) return undefined;
  const kind =
    typeof input.kind === "string" && input.kind.trim().length > 0
      ? input.kind.trim().toLowerCase()
      : undefined;
  return {
    principalId,
    ...(kind !== undefined ? { kind } : {}),
    ...(typeof input.keyId === "string" && input.keyId.length > 0
      ? { keyId: input.keyId }
      : {}),
  };
}

function inferPrincipalKind(principalId: string): string | undefined {
  const colon = principalId.indexOf(":");
  if (colon <= 0) return undefined;
  const prefix = principalId.slice(0, colon).trim().toLowerCase();
  return KNOWN_PRINCIPAL_KINDS.has(prefix) ? prefix : undefined;
}

function normalizeAllowedScopes(scopes: unknown): string[] {
  if (scopes === undefined || scopes === null) return ["*"];
  if (!Array.isArray(scopes)) return [];
  const out: string[] = [];
  for (const entry of scopes) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function scopeCandidates(scopeId: string): string[] {
  const trimmed = scopeId.trim();
  if (trimmed.startsWith("scope:")) {
    const bare = trimmed.slice("scope:".length);
    return bare.length > 0 ? [trimmed, bare] : [trimmed];
  }
  return [trimmed, `scope:${trimmed}`];
}

function withHttpStatus<T extends CortexError>(error: T, status: number): T {
  Object.defineProperty(error, "httpStatus", {
    value: status,
    enumerable: false,
    configurable: true,
  });
  return error;
}

function mismatchError(
  message: string,
  details: Record<string, unknown>,
): SignerPrincipalMismatchError {
  return new SignerPrincipalMismatchError(message, details);
}

interface ClaimedIdentity {
  readonly field: string;
  readonly principalId?: string;
  readonly kind?: string;
  readonly invalid?: boolean;
}

function extractClaimedIdentities(field: string, value: unknown): ClaimedIdentity[] {
  if (value === undefined || value === null || typeof value === "boolean") return [];
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return [];
    const kind = inferPrincipalKind(trimmed);
    return [{ field, principalId: trimmed, ...(kind !== undefined ? { kind } : {}) }];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) =>
      extractClaimedIdentities(`${field}[${index}]`, entry),
    );
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const rawPrincipal =
      record["principalId"] ?? record["principal_id"] ?? record["id"] ?? record["principal"];
    const kindRaw = record["kind"];
    const kind =
      typeof kindRaw === "string" && kindRaw.trim().length > 0
        ? kindRaw.trim().toLowerCase()
        : undefined;
    if (typeof rawPrincipal === "string" && rawPrincipal.trim().length > 0) {
      const principalId = rawPrincipal.trim();
      return [
        {
          field,
          principalId,
          ...(kind !== undefined ? { kind } : (inferPrincipalKind(principalId) !== undefined
            ? { kind: inferPrincipalKind(principalId) }
            : {})),
        },
      ];
    }
    if (rawPrincipal !== null && typeof rawPrincipal === "object") {
      const nested = extractClaimedIdentities(field, rawPrincipal);
      if (nested.length > 0) return nested;
    }
    if (kind !== undefined) return [{ field, kind }];
    return [{ field, invalid: true }];
  }
  return [{ field, invalid: true }];
}

function assertApproverIdentityFields(
  args: Readonly<Record<string, unknown>>,
  bound: {
    readonly principalId: string;
    readonly kind: string;
    readonly allowedScopes: readonly string[];
  },
  options: { readonly requireHuman: boolean },
): void {
  for (const field of APPROVER_IDENTITY_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(args, field)) continue;
    const claimedList = extractClaimedIdentities(field, args[field]);
    for (const claimed of claimedList) {
      if (claimed.invalid === true) {
        throw mismatchError(
          `malformed signer/approver identity in ${claimed.field}`,
          {
            reason: "malformed_approver_identity",
            field: claimed.field,
            expectedPrincipalId: bound.principalId,
          },
        );
      }
      if (
        claimed.principalId !== undefined &&
        claimed.principalId !== bound.principalId
      ) {
        throw mismatchError(
          `claimed approver ${claimed.principalId} in ${claimed.field} does not match authenticated principal ${bound.principalId}`,
          {
            reason: "approver_principal_mismatch",
            field: claimed.field,
            claimedPrincipalId: claimed.principalId,
            expectedPrincipalId: bound.principalId,
            boundKind: bound.kind,
            approvedByHuman: options.requireHuman,
          },
        );
      }
      if (claimed.kind !== undefined) {
        if (options.requireHuman && !HUMAN_APPROVER_KINDS.has(claimed.kind)) {
          throw mismatchError(
            `claimed approver kind ${claimed.kind} in ${claimed.field} is not human`,
            {
              reason: "approver_kind_mismatch",
              field: claimed.field,
              claimedKind: claimed.kind,
              expectedPrincipalId: bound.principalId,
              boundKind: bound.kind,
              approvedByHuman: true,
            },
          );
        }
        if (claimed.kind !== bound.kind) {
          const humanEquivalent =
            HUMAN_APPROVER_KINDS.has(claimed.kind) && HUMAN_APPROVER_KINDS.has(bound.kind);
          if (!humanEquivalent) {
            throw mismatchError(
              `claimed signer kind ${claimed.kind} in ${claimed.field} does not match bound kind ${bound.kind}`,
              {
                reason: "signer_kind_mismatch",
                field: claimed.field,
                claimedKind: claimed.kind,
                expectedPrincipalId: bound.principalId,
                boundKind: bound.kind,
                approvedByHuman: options.requireHuman,
              },
            );
          }
        }
      }
    }
  }
}

function approvedByHumanRequested(args: Readonly<Record<string, unknown>>): boolean {
  const raw = args["approved_by_human"] ?? args["approvedByHuman"];
  return raw === true || raw === "true";
}

/**
 * Bind one authenticated daemon `/mcp` API key to its request signer.
 *
 * The returned binding owns the key's `principalId`, `role`, `allowedScopes`
 * and effective principal `kind`/human-approval capability. Mutations and
 * `approved_by_human` calls checked through it fail closed with HTTP 403
 * `signer_principal_mismatch` whenever a distinct signer or human approver
 * identity is claimed.
 *
 * `apiKeyRecord` may be `null`/`undefined` for open/legacy daemon modes; the
 * request signer then becomes the bound principal. A scoped key with a blank
 * principal id, a mismatched signer principal id, or a forged kind fails
 * closed.
 */
export function bindAuthenticatedMcpPrincipal(
  apiKeyRecord: ApiKeyRecord | AuthenticatedApiKeyPrincipalInput | null | undefined,
  requestSigner: RequestSignerInput,
): DaemonMcpPrincipalBinding {
  const recordPresent = apiKeyRecord !== null && apiKeyRecord !== undefined;
  const recordPrincipalId =
    recordPresent && typeof apiKeyRecord.principalId === "string"
      ? apiKeyRecord.principalId.trim()
      : "";
  if (recordPresent && recordPrincipalId.length === 0) {
    throw mismatchError("authenticated API key has no bound principal identity", {
      reason: "missing_principal",
      keyId: apiKeyRecord.id ?? null,
    });
  }

  const normalizedSigner = normalizeSigner(requestSigner);
  if (!recordPresent && normalizedSigner === undefined) {
    throw mismatchError("request signer principal is required", {
      reason: "missing_signer",
    });
  }
  const principalId = recordPrincipalId || normalizedSigner!.principalId;

  if (normalizedSigner !== undefined && normalizedSigner.principalId !== principalId) {
    throw mismatchError(
      `request signer ${normalizedSigner.principalId} does not match authenticated principal ${principalId}`,
      {
        reason: "signer_principal_mismatch",
        expectedPrincipalId: principalId,
        signerPrincipalId: normalizedSigner.principalId,
        keyId: recordPresent ? (apiKeyRecord.id ?? null) : null,
      },
    );
  }

  const inferredKind = inferPrincipalKind(principalId);
  const claimedSignerKind = normalizedSigner?.kind;
  if (
    inferredKind !== undefined &&
    claimedSignerKind !== undefined &&
    claimedSignerKind !== inferredKind
  ) {
    throw mismatchError(
      `signer kind ${claimedSignerKind} does not match principal ${principalId} kind ${inferredKind}`,
      {
        reason: "signer_kind_mismatch",
        expectedPrincipalId: principalId,
        boundKind: inferredKind,
        claimedKind: claimedSignerKind,
      },
    );
  }
  // Unknown-prefix principals default to `agent` so human approval fails
  // closed unless the signer explicitly proves `human`/`curator`.
  const kind = inferredKind ?? claimedSignerKind ?? "agent";
  const isHuman = HUMAN_APPROVER_KINDS.has(kind);

  const rawRole: unknown = recordPresent ? apiKeyRecord.role : "admin";
  if (typeof rawRole !== "string" || !API_KEY_ROLES.includes(rawRole as ApiKeyRole)) {
    throw new CortexError("invalid_api_key", `api key role is invalid: ${String(rawRole)}`, {
      role: rawRole ?? null,
    });
  }
  const role = rawRole as ApiKeyRole;

  const allowedScopes = Object.freeze(
    recordPresent ? normalizeAllowedScopes(apiKeyRecord.scopes) : ["*"],
  );
  const signerObject: RequestSignerLike =
    requestSigner !== null && typeof requestSigner === "object"
      ? {
          ...requestSigner,
          principalId,
          kind,
        }
      : {
          principalId,
          kind,
        };
  const bound = Object.freeze({
    principalId,
    kind,
    allowedScopes,
  });

  const allowsScope = (scopeId?: string): boolean => {
    if (scopeId === undefined || scopeId === null) return true;
    const trimmed = scopeId.trim();
    if (trimmed.length === 0) return false;
    if (trimmed === "*") return allowedScopes.includes("*");
    if (allowedScopes.includes("*")) return true;
    const candidates = scopeCandidates(trimmed);
    return allowedScopes.some((entry) => candidates.includes(entry));
  };

  const assertScopeAllowed = (scopeId: string): void => {
    if (allowsScope(scopeId)) return;
    throw withHttpStatus(
      new CortexError("scope_forbidden", `key scopes do not include ${scopeId}`, {
        scopeId,
        allowedScopes: [...allowedScopes],
      }),
      403,
    );
  };

  const assertRole = (requiredRole: ApiKeyRole): void => {
    if (roleSatisfies(role, requiredRole)) return;
    throw withHttpStatus(
      new CortexError(
        "insufficient_role",
        `role ${role} cannot satisfy ${requiredRole}`,
        { role, requiredRole },
      ),
      403,
    );
  };

  const assertMutationSigner = (
    candidate: RequestSignerInput = signerObject,
    options: { readonly requiredRole?: ApiKeyRole } = {},
  ): void => {
    const resolved = normalizeSigner(candidate);
    if (resolved === undefined) {
      throw mismatchError("mutation signer principal is required", {
        reason: "missing_signer",
        expectedPrincipalId: principalId,
      });
    }
    if (resolved.principalId !== principalId) {
      throw mismatchError(
        `mutation signer ${resolved.principalId} does not match authenticated principal ${principalId}`,
        {
          reason: "mutation_signer_principal_mismatch",
          expectedPrincipalId: principalId,
          signerPrincipalId: resolved.principalId,
        },
      );
    }
    const candidateInferredKind = inferPrincipalKind(resolved.principalId);
    const candidateKind = resolved.kind ?? candidateInferredKind;
    if (candidateKind !== undefined && candidateKind !== kind) {
      throw mismatchError(
        `mutation signer kind ${candidateKind} does not match bound kind ${kind}`,
        {
          reason: "mutation_signer_kind_mismatch",
          expectedPrincipalId: principalId,
          boundKind: kind,
          signerKind: candidateKind,
        },
      );
    }
    if (options.requiredRole !== undefined) assertRole(options.requiredRole);
  };

  const assertApproverIdentityFieldsForBind = (
    args: Readonly<Record<string, unknown>>,
    requireHuman: boolean,
  ): void => assertApproverIdentityFields(args, bound, { requireHuman });

  const assertHumanApproval = (
    args: Readonly<Record<string, unknown>> | null = {},
    candidate: RequestSignerInput = signerObject,
  ): void => {
    const safeArgs = (args ?? {}) as Readonly<Record<string, unknown>>;
    if (!approvedByHumanRequested(safeArgs)) return;
    assertMutationSigner(candidate);
    assertApproverIdentityFieldsForBind(safeArgs, true);
    if (!isHuman) {
      throw mismatchError(
        `principal ${principalId} (${kind}) cannot claim human approval`,
        {
          reason: "principal_not_human",
          expectedPrincipalId: principalId,
          boundKind: kind,
          approvedByHuman: true,
        },
      );
    }
  };

  const assertMutation = (
    args: Readonly<Record<string, unknown>> | null = {},
    candidate: RequestSignerInput = signerObject,
    options: DaemonMcpMutationOptions = {},
  ): void => {
    const safeArgs = (args ?? {}) as Readonly<Record<string, unknown>>;
    const humanApproval = approvedByHumanRequested(safeArgs);
    assertMutationSigner(candidate);
    assertApproverIdentityFieldsForBind(safeArgs, humanApproval);
    assertHumanApproval(safeArgs, candidate);
    assertRole(options.requiredRole ?? "ingest");
  };

  return {
    principalId,
    role,
    allowedScopes,
    kind,
    isHuman,
    canApproveHuman: isHuman,
    authenticated: recordPresent,
    ...(recordPresent && typeof apiKeyRecord.id === "string" && apiKeyRecord.id.length > 0
      ? { keyId: apiKeyRecord.id }
      : {}),
    signer: Object.freeze(signerObject),
    signerPrincipalId: principalId,
    allowsScope,
    clipScopes: (allScopeIds: readonly string[]): string[] => {
      if (allowedScopes.includes("*")) return [...allScopeIds];
      return allScopeIds.filter((scopeId) => allowsScope(scopeId));
    },
    assertScopeAllowed,
    satisfiesRole: (requiredRole: ApiKeyRole): boolean => roleSatisfies(role, requiredRole),
    assertRole,
    assertMutationSigner,
    assertHumanApproval,
    assertApprovedByHuman: assertHumanApproval,
    assertMutation,
  };
}
