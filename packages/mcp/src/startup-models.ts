/**
 * Standalone MCP startup helpers.
 *
 * This package is a leaf surface: it depends inward on core and never imports
 * from the CLI package. Model resolution therefore comes from the core
 * `resolveModelStackFromEnv`, giving standalone `cortex-mcp` the exact same
 * embedder/reranker resolution and omitted-rerank default as `cortex serve`:
 *
 * - zero-key default: deterministic embedder + built-in CPU reranker
 * - `CORTEX_RERANK=off`: reranker disabled honestly
 * - omitted `rerank`: ON when a reranker is active, OFF otherwise
 * - explicit `rerank: false`: always disables reranking
 * - explicit `rerank: true` without an active reranker: honest `reranked:false`
 *   plus a diagnostic reason
 */

import { existsSync } from "node:fs";
import { createRequire } from "node:module";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  resolveModelStackFromEnv,
  type ModelStackDiagnostics,
  type ModelStackEnv,
  type ModelStackRerankerMode as RerankerMode,
  type RerankerDiagnostics,
  type ResolvedModelStack,
} from "@mocaos/cortex-core";

const LITERAL_PRIVATE_SCOPE_ID = "private";
const SCOPE_PREFIX = "scope:";

/** Read scope ids from an existing SQLite store without creating or mutating it. */
function inspectExistingScopes(dbPath: string): string[] {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return [];
  const requireFromHere = createRequire(import.meta.url);
  const attempts: Array<() => unknown> = [];
  const bun = (globalThis as { Bun?: unknown }).Bun;
  const openBun = () => {
    const mod = requireFromHere("bun:sqlite") as {
      Database: new (path: string, options?: { readonly?: boolean }) => unknown;
    };
    return new mod.Database(dbPath, { readonly: true });
  };
  const openNode = () => {
    const mod = requireFromHere("node:sqlite") as {
      DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => unknown;
    };
    return new mod.DatabaseSync(dbPath, { readOnly: true });
  };
  if (bun !== undefined) attempts.push(openBun, openNode);
  else attempts.push(openNode, openBun);
  let raw: unknown;
  for (const attempt of attempts) {
    try {
      raw = attempt();
      break;
    } catch {
      /* try the next driver */
    }
  }
  if (raw === undefined) return [];
  const db = raw as {
    prepare?: (sql: string) => { all: () => unknown[] };
    query?: (sql: string) => { all: () => unknown[] };
    exec?: (sql: string) => void;
    close?: () => void;
  };
  try {
    db.exec?.("PRAGMA query_only = ON");
    const all = (sql: string): unknown[] => {
      if (typeof db.prepare === "function") return db.prepare(sql).all();
      if (typeof db.query === "function") return db.query(sql).all();
      return [];
    };
    const table = all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scopes'",
    );
    if (table.length === 0) return [];
    return all("SELECT id FROM scopes")
      .map((row) => {
        if (typeof row !== "object" || row === null) return undefined;
        const id = (row as { id?: unknown }).id;
        return typeof id === "string" && id.length > 0 ? id : undefined;
      })
      .filter((id): id is string => id !== undefined)
      .sort();
  } catch {
    return [];
  } finally {
    try {
      db.close?.();
    } catch {
      /* best effort */
    }
  }
}

function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

// ---------------------------------------------------------------------------
// Scope normalization (private -> scope:private, ambiguity diagnosed)
// ---------------------------------------------------------------------------

export interface McpScopeResolution {
  /** Raw requested scope id (defaults to the canonical private scope). */
  requested: string;
  /** Scope id the caller should use for default reads/writes. */
  scopeId: string;
  /** True when alias resolution rewrote the requested id. */
  normalized: boolean;
  /** True when the resolved scope already exists in the store. */
  exists: boolean;
  /** True when literal and canonical candidates both exist; nothing is merged. */
  ambiguous: boolean;
  /** Existing candidate scope ids considered during resolution (sorted). */
  candidates: string[];
  /** Concise diagnostic when ambiguous, normalized or mapped to a legacy row. */
  reason?: string;
}

export class McpScopeAmbiguityError extends Error {
  readonly code = "scope_ambiguous" as const;
  readonly requested: string;
  readonly candidates: readonly string[];

  constructor(resolution: McpScopeResolution) {
    const listed = resolution.candidates.map((id) => `"${id}"`).join(" and ");
    super(
      `ambiguous scope "${resolution.requested}": both ${listed} exist; ` +
        "choose an explicit scope or resolve the legacy duplicate without merging data",
    );
    this.name = "McpScopeAmbiguityError";
    this.requested = resolution.requested;
    this.candidates = resolution.candidates;
  }
}

/**
 * Resolve a caller-supplied scope id against the store without merging data.
 *
 * Bare `private` normalizes onto the canonical `scope:private` id. If both
 * `private` and `scope:private` exist, resolution reports `ambiguous: true`
 * with both candidates instead of silently picking one. Other ids also check
 * their prefixed/unprefixed counterpart for the same ambiguity.
 */
export function resolveMcpScope(
  engine: Pick<CortexEngine, "getScope">,
  rawScopeId?: string,
): McpScopeResolution {
  const trimmed = typeof rawScopeId === "string" ? rawScopeId.trim() : "";
  const requested = trimmed.length > 0 ? trimmed : DEFAULT_PRIVATE_SCOPE_ID;
  const has = (id: string): boolean => engine.getScope(id) !== undefined;

  if (requested === LITERAL_PRIVATE_SCOPE_ID || requested === DEFAULT_PRIVATE_SCOPE_ID) {
    const literalExists = has(LITERAL_PRIVATE_SCOPE_ID);
    const canonicalExists = has(DEFAULT_PRIVATE_SCOPE_ID);
    if (literalExists && canonicalExists) {
      return {
        requested,
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        normalized: requested !== DEFAULT_PRIVATE_SCOPE_ID,
        exists: true,
        ambiguous: true,
        candidates: [LITERAL_PRIVATE_SCOPE_ID, DEFAULT_PRIVATE_SCOPE_ID],
        reason:
          'scope ambiguity: both "private" and "scope:private" exist; refusing to guess or merge data',
      };
    }
    if (canonicalExists) {
      return {
        requested,
        scopeId: DEFAULT_PRIVATE_SCOPE_ID,
        normalized: requested !== DEFAULT_PRIVATE_SCOPE_ID,
        exists: true,
        ambiguous: false,
        candidates: [DEFAULT_PRIVATE_SCOPE_ID],
        ...(requested === LITERAL_PRIVATE_SCOPE_ID
          ? { reason: 'normalized "private" to existing scope "scope:private"' }
          : {}),
      };
    }
    if (literalExists) {
      // Legacy store with only the literal row: preserve it rather than
      // silently pointing at a second private store.
      return {
        requested,
        scopeId: LITERAL_PRIVATE_SCOPE_ID,
        normalized: false,
        exists: true,
        ambiguous: false,
        candidates: [LITERAL_PRIVATE_SCOPE_ID],
        reason: 'legacy literal "private" scope used because "scope:private" does not exist',
      };
    }
    return {
      requested,
      scopeId: DEFAULT_PRIVATE_SCOPE_ID,
      normalized: requested !== DEFAULT_PRIVATE_SCOPE_ID,
      exists: false,
      ambiguous: false,
      candidates: [DEFAULT_PRIVATE_SCOPE_ID],
      ...(requested === LITERAL_PRIVATE_SCOPE_ID
        ? { reason: 'normalized "private" to "scope:private"' }
        : {}),
    };
  }

  const exactExists = has(requested);
  const counterpart = requested.startsWith(SCOPE_PREFIX)
    ? requested.slice(SCOPE_PREFIX.length)
    : `${SCOPE_PREFIX}${requested}`;
  const validCounterpart = counterpart.length > 0 && counterpart !== requested;
  const counterpartExists = validCounterpart && has(counterpart);

  if (exactExists && counterpartExists) {
    const candidates = [requested, counterpart].sort();
    return {
      requested,
      scopeId: requested,
      normalized: false,
      exists: true,
      ambiguous: true,
      candidates,
      reason: `scope ambiguity: both "${requested}" and "${counterpart}" exist; refusing to guess or merge data`,
    };
  }
  if (exactExists) {
    return {
      requested,
      scopeId: requested,
      normalized: false,
      exists: true,
      ambiguous: false,
      candidates: [requested],
    };
  }
  if (validCounterpart && counterpartExists) {
    return {
      requested,
      scopeId: counterpart,
      normalized: true,
      exists: true,
      ambiguous: false,
      candidates: [counterpart],
      reason: `normalized "${requested}" to existing scope "${counterpart}"`,
    };
  }
  return {
    requested,
    scopeId: requested,
    normalized: false,
    exists: false,
    ambiguous: false,
    candidates: [requested],
  };
}

/** Normalize a scope id to a usable string, throwing on detected ambiguity. */
export function normalizeMcpScopeId(
  engine: Pick<CortexEngine, "getScope">,
  rawScopeId?: string,
): string {
  const resolution = resolveMcpScope(engine, rawScopeId);
  if (resolution.ambiguous) throw new McpScopeAmbiguityError(resolution);
  return resolution.scopeId;
}

// ---------------------------------------------------------------------------
// Effective rerank resolution for tool calls
// ---------------------------------------------------------------------------

export interface McpRerankDefaultState {
  /** True when a reranker can execute and omitted `rerank` therefore defaults ON. */
  active: boolean;
  /** Live effective mode from the model stack resolver, when available. */
  effectiveMode?: RerankerMode;
  /** True when a configured neural reranker degraded to CPU. */
  degraded?: boolean;
  /** Concise truthful reason when inactive or degraded (e.g. CORTEX_RERANK=off). */
  reason?: string;
}

export type McpRerankDefault = boolean | McpRerankDefaultState;

export interface EffectiveMcpRerank {
  /** Value to pass as `RecallRequest.rerank` (or to gate the request field). */
  rerank: boolean;
  /** Explicit caller argument; `undefined` when omitted. */
  requested: boolean | undefined;
  /** True when the decision came from the startup default. */
  defaulted: boolean;
  /** True when an active reranker is available to execute. */
  available: boolean;
  /** True when the active/default reranker is in a degraded fallback state. */
  degraded: boolean;
  /** Live effective mode when full default state was supplied. */
  effectiveMode?: RerankerMode;
  /** Honest reason when an explicit `true` cannot execute (or default is off). */
  reason?: string;
}

function normalizeRerankDefault(defaultRerank: McpRerankDefault): McpRerankDefaultState {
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
 * Resolve one MCP recall's effective `rerank` flag.
 *
 * - omitted (`undefined`): ON when a reranker is active (same default as
 *   `cortex serve`), OFF otherwise
 * - explicit `false`: always OFF (cancels the startup default)
 * - explicit `true`: ON when available; when no reranker is active (for example
 *   `CORTEX_RERANK=off`) the result is `rerank: false` with a diagnostic reason,
 *   so the surface reports honest `reranked: false` instead of pretending
 */
export function resolveEffectiveMcpRerank(
  argsRerank: boolean | undefined,
  defaultRerank: McpRerankDefault,
): EffectiveMcpRerank {
  const state = normalizeRerankDefault(defaultRerank);
  const requested = typeof argsRerank === "boolean" ? argsRerank : undefined;
  const base = {
    requested,
    defaulted: requested === undefined,
    available: state.active,
    degraded: state.degraded === true,
    ...(state.effectiveMode !== undefined ? { effectiveMode: state.effectiveMode } : {}),
  };

  if (requested === false) return { ...base, rerank: false };

  if (requested === true) {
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

function rerankDefaultFromModels(models: ResolvedModelStack): McpRerankDefaultState {
  const diagnostics = models.diagnostics.reranker;
  const active = models.rerankActive && diagnostics.effectiveMode !== "off";
  return {
    active,
    effectiveMode: diagnostics.effectiveMode,
    degraded: diagnostics.degraded,
    ...(diagnostics.reason !== undefined ? { reason: diagnostics.reason } : {}),
  };
}

// ---------------------------------------------------------------------------
// Standalone MCP engine construction
// ---------------------------------------------------------------------------

export interface CreateMcpEngineFromEnvOptions {
  /** SQLite database path; defaults to CORTEX_DB, else `:memory:`. */
  dbPath?: string;
  /** Requested scope id (`private` normalizes to `scope:private`). */
  scopeId?: string;
  /** Environment map; defaults to `process.env`. */
  env?: ModelStackEnv;
}

export interface McpEngineFromEnv extends CortexEngine {
  /** Self-reference so callers may treat the result as a startup bundle. */
  readonly engine: McpEngineFromEnv;
  /** Normalized default scope id (never a legacy duplicate when ambiguous). */
  readonly scopeId: string;
  /** Full scope resolution with ambiguity diagnostics. */
  readonly scope: McpScopeResolution;
  /** Resolved model stack used to construct the engine. */
  readonly models: ResolvedModelStack;
  /** True when omitted `rerank` defaults ON (a reranker is active). */
  readonly defaultRerank: boolean;
  /** Ready-to-pass state for {@link resolveEffectiveMcpRerank}. */
  readonly rerankDefault: McpRerankDefaultState;
  /** Live model-stack diagnostics (read after recall to see runtime fallback). */
  readonly diagnostics: ModelStackDiagnostics;
  /** Convenience alias for `diagnostics.reranker`. */
  readonly rerankerDiagnostics: RerankerDiagnostics;
}

/**
 * Construct a `CortexEngine` for standalone MCP with the same model-stack
 * resolution and omitted-rerank default as `cortex serve`.
 *
 * The returned instance is the engine itself (with startup metadata attached)
 * and also exposes `.engine` for bundle-style callers. Scope ambiguity closes
 * the newly opened engine and throws {@link McpScopeAmbiguityError}.
 */
export function createMcpEngineFromEnv(
  options: CreateMcpEngineFromEnvOptions = {},
): McpEngineFromEnv {
  const env = options.env ?? process.env;
  const dbPath = text(options.dbPath) ?? text(env.CORTEX_DB) ?? ":memory:";
  const requestedScope =
    text(options.scopeId) ?? text(env.CORTEX_SCOPE) ?? LITERAL_PRIVATE_SCOPE_ID;
  const existingScopes = inspectExistingScopes(dbPath);
  const preResolution = resolveMcpScope(
    {
      getScope: (id: string) =>
        existingScopes.includes(id) ? ({ id } as unknown as never) : undefined,
    },
    requestedScope,
  );
  if (preResolution.ambiguous) throw new McpScopeAmbiguityError(preResolution);
  const legacyLiteralOnly =
    existingScopes.includes(LITERAL_PRIVATE_SCOPE_ID) &&
    !existingScopes.includes(DEFAULT_PRIVATE_SCOPE_ID);
  const models = resolveModelStackFromEnv(env, { defaultCpuReranker: true });
  const engine = new CortexEngine({
    dbPath,
    embedder: models.embedder,
    ...(models.reranker ? { reranker: models.reranker } : {}),
    embedConcurrency: models.embedConcurrency,
    ...(legacyLiteralOnly ? { ensureDefaultScope: false } : {}),
  });

  let scope: McpScopeResolution;
  try {
    scope = resolveMcpScope(engine, requestedScope);
    if (scope.ambiguous) throw new McpScopeAmbiguityError(scope);
  } catch (error) {
    engine.close();
    throw error;
  }

  Object.defineProperties(engine, {
    engine: { value: engine, enumerable: false },
    scopeId: { value: scope.scopeId, enumerable: true },
    scope: { value: scope, enumerable: true },
    models: { value: models, enumerable: true },
    defaultRerank: {
      get: () => rerankDefaultFromModels(models).active,
      enumerable: true,
    },
    rerankDefault: {
      get: () => rerankDefaultFromModels(models),
      enumerable: true,
    },
    diagnostics: {
      get: () => models.diagnostics,
      enumerable: true,
    },
    rerankerDiagnostics: {
      get: () => models.diagnostics.reranker,
      enumerable: true,
    },
  });

  return engine as McpEngineFromEnv;
}
