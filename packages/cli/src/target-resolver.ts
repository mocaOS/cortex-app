/**
 * Canonical Cortex target and installer configuration resolver (Spec 24 §4).
 *
 * CLI, daemon, standalone MCP and generated harness installs must agree on one
 * resolved project target. This module is the inward-facing source of truth:
 *
 *   target precedence:
 *     explicit --db / --dir / --url
 *       > env CORTEX_DB / CORTEX_URL / CORTEX_DATA_DIR
 *       > active daemon lock
 *       > $HOME/.cortex/cortex.db
 *
 * Invariants:
 *  - A daemon target is preferred when configured, and an unreachable/daemon
 *    auth failure is reported as a typed `daemon_unreachable` /
 *    `daemon_auth_required` error. It never falls back to a relative
 *    `./cortex.db` in the caller's cwd.
 *  - Bare `private` normalizes to `scope:private` for new or canonical stores.
 *    If an existing store contains BOTH literal `private` and `scope:private`,
 *    resolution reports `ambiguous_private_scope` without merging or mutating
 *    either scope.
 *  - Generated `cortex-local` stdio entries pin an absolute `--db` /
 *    `CORTEX_DB` and canonical `CORTEX_SCOPE`, and never emit the ignored
 *    `CORTEX_URL` for a stdio server.
 *  - Diagnostics are content-free and never include raw stored content.
 */

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import {
  ALL_SCOPES_WILDCARD,
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "@mocaos/cortex-core";

import {
  daemonBaseUrl,
  normalizeDaemonUrl,
  type DaemonHealth,
} from "./daemon-client.ts";
import { daemonLockPath, isProcessAlive, readDaemonLock } from "./daemon-lock.ts";
import { DEFAULT_DATA_DIR_NAME, DEFAULT_DB_FILE } from "./version.ts";

// ---------------------------------------------------------------------------
// public types
// ---------------------------------------------------------------------------

export type TargetMode = "daemon" | "local";
/** Which input layer selected the target. */
export type TargetSource = "flag" | "env" | "daemon-lock" | "home";

export interface TargetDiagnostic {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

export interface CortexTargetResolution {
  mode: TargetMode;
  /** Absolute local SQLite path (always present for local mode). */
  dbPath?: string;
  /** Normalized daemon base URL (always present for daemon mode). */
  daemonUrl?: string;
  /** Canonical scope id (`scope:private` for the default private scope). */
  scopeId: string;
  source: TargetSource;
  warnings: TargetDiagnostic[];
  errors: TargetDiagnostic[];
}

export interface ResolveCortexTargetOptions {
  /** Explicit `--db` flag. */
  dbPath?: string;
  /** Explicit `--dir` flag (data directory). */
  dataDir?: string;
  /** Explicit `--url` / `--daemon` flag. */
  daemonUrl?: string;
  /** Short aliases matching the CLI flag names. */
  db?: string;
  dir?: string;
  url?: string;
  /** Explicit `--scope` flag. */
  scopeId?: string;
  scope?: string;
  /** `--local`: bypass configured/env daemon targets and the daemon lock. */
  local?: boolean;
  /** Injected environment (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Base directory for relative explicit/env paths (defaults to `process.cwd()`). */
  cwd?: string;
  /** Override home directory (defaults to env HOME/USERPROFILE or `os.homedir()`). */
  homeDir?: string;
  /** Credential sent on the daemon `/health` probe. */
  apiKey?: string;
  /** Injectable `fetch` for tests and offline probes. */
  fetchImpl?: typeof fetch;
  /** Daemon health probe budget in milliseconds. */
  healthTimeoutMs?: number;
  /** Set `false` to skip the network probe while keeping daemon mode. */
  probe?: boolean;
  /** Existing scope ids when the caller already inspected the store. */
  existingScopes?: readonly string[];
}

export const TARGET_ERROR_CODES = {
  AMBIGUOUS_PRIVATE_SCOPE: "ambiguous_private_scope",
  DAEMON_UNREACHABLE: "daemon_unreachable",
  DAEMON_AUTH_REQUIRED: "daemon_auth_required",
  DAEMON_INVALID_URL: "invalid_daemon_url",
  TARGET_CONFLICT: "target_conflict",
  LOCAL_STORE_UNREADABLE: "local_store_unreadable",
  INVALID_TARGET: "invalid_target",
  DISPOSABLE_WRITE_FAILED: "disposable_write_failed",
  DISPOSABLE_RECALL_FAILED: "disposable_recall_failed",
  DISPOSABLE_FORGET_FAILED: "disposable_forget_failed",
} as const;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function failMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

function expandHome(raw: string, home: string): string {
  const value = raw.trim();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
  return value;
}

function resolveHomeDir(
  explicitHome: string | undefined,
  env: Record<string, string | undefined>,
): string {
  const fromOption = nonEmpty(explicitHome);
  if (fromOption) {
    const base = nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE) ?? homedir();
    return resolve(expandHome(fromOption, resolve(base)));
  }
  const fromEnv = nonEmpty(env.HOME) ?? nonEmpty(env.USERPROFILE);
  return fromEnv ? resolve(fromEnv) : homedir();
}

function resolveLocalPath(raw: string, cwd: string, home: string): string {
  return resolve(cwd, expandHome(raw, home));
}

function diagnostic(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): TargetDiagnostic {
  return details === undefined ? { code, message } : { code, message, details };
}

function pushUniqueDiagnostic(list: TargetDiagnostic[], entry: TargetDiagnostic): void {
  if (list.some((existing) => existing.code === entry.code && existing.message === entry.message)) {
    return;
  }
  list.push(entry);
}

/** Strip the disposable marker from error text so reports stay content-free. */
function redactMarker(message: string, marker: string): string {
  return marker.length > 0 ? message.replaceAll(marker, "<diagnostic-marker>") : message;
}

// ---------------------------------------------------------------------------
// read-only scope inspection
// ---------------------------------------------------------------------------

interface ReadOnlySqlite {
  all(sql: string): unknown[];
  close(): void;
}

function openReadOnlySqlite(dbPath: string): ReadOnlySqlite {
  const requireFromHere = createRequire(import.meta.url);
  const failures: string[] = [];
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
  if (bun !== undefined) {
    attempts.push(openBun, openNode);
  } else {
    attempts.push(openNode, openBun);
  }
  let raw: unknown;
  for (const attempt of attempts) {
    try {
      raw = attempt();
      break;
    } catch (error) {
      failures.push(failMessage(error));
    }
  }
  if (raw === undefined) {
    throw new Error(`cannot open SQLite read-only: ${failures.join("; ")}`);
  }
  const db = raw as {
    prepare?: (sql: string) => { all: () => unknown[] };
    query?: (sql: string) => { all: () => unknown[] };
    exec?: (sql: string) => void;
    close: () => void;
  };
  try {
    db.exec?.("PRAGMA query_only = ON");
    db.exec?.("PRAGMA busy_timeout = 5000");
  } catch {
    /* read-only pragmas are advisory */
  }
  return {
    all(sql: string): unknown[] {
      if (typeof db.prepare === "function") return db.prepare(sql).all();
      if (typeof db.query === "function") return db.query(sql).all();
      throw new Error("SQLite driver exposes neither prepare() nor query()");
    },
    close(): void {
      try {
        db.close();
      } catch {
        /* best effort */
      }
    },
  };
}

interface ScopeInspection {
  scopes: string[];
  exists: boolean;
  error?: string;
}

/** Read scope ids from an existing database without creating or mutating it. */
function inspectScopesReadOnly(dbPath: string): ScopeInspection {
  if (!existsSync(dbPath)) return { scopes: [], exists: false };
  let connection: ReadOnlySqlite | undefined;
  try {
    connection = openReadOnlySqlite(dbPath);
    const tables = connection.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scopes'",
    ) as Array<{ name?: unknown }>;
    if (tables.length === 0) return { scopes: [], exists: true };
    const rows = connection.all("SELECT id FROM scopes") as Array<{ id?: unknown }>;
    const scopes = rows
      .map((row) => (typeof row.id === "string" ? row.id : undefined))
      .filter((id): id is string => id !== undefined && id.length > 0)
      .sort();
    return { scopes, exists: true };
  } catch (error) {
    return { scopes: [], exists: true, error: failMessage(error) };
  } finally {
    connection?.close();
  }
}

// ---------------------------------------------------------------------------
// canonical scope resolution
// ---------------------------------------------------------------------------

export interface ResolveCanonicalScopeOptions {
  /** Existing database to inspect read-only for scope ambiguity. */
  dbPath?: string;
  /** Existing scope ids when the caller already listed them. */
  existingScopes?: readonly string[];
  /** Alias for `existingScopes`. */
  scopes?: readonly string[];
}

export interface CanonicalScopeResolution {
  /** Canonical scope id; `scope:private` for the default/private alias. */
  scopeId: string;
  /** The trimmed raw request before normalization. */
  requested: string;
  /** True when a bare alias was rewritten (for example `private` → `scope:private`). */
  normalized: boolean;
  /** True when both literal `private` and `scope:private` exist for a private request. */
  ambiguous: boolean;
  /** Existing scope ids observed in the supplied store, sorted. */
  existingScopes: string[];
  /** Convenience reference to the ambiguity diagnostic when `ambiguous` is true. */
  diagnostic?: TargetDiagnostic;
  warnings: TargetDiagnostic[];
  errors: TargetDiagnostic[];
}

const PRIVATE_SCOPE_LITERAL = "private";
const PRIVATE_SCOPE_CANONICAL = "scope:private";

function isPrivateScopeAlias(value: string): boolean {
  return value === PRIVATE_SCOPE_LITERAL || value === PRIVATE_SCOPE_CANONICAL;
}

function ambiguityDiagnostic(
  requested: string,
  dbPath: string | undefined,
): TargetDiagnostic {
  const where = dbPath ? `store at ${dbPath}` : "store";
  return diagnostic(
    TARGET_ERROR_CODES.AMBIGUOUS_PRIVATE_SCOPE,
    `${where} contains both literal "${PRIVATE_SCOPE_LITERAL}" and canonical ` +
      `"${PRIVATE_SCOPE_CANONICAL}" scopes; scope "${requested}" is ambiguous. ` +
      "Refusing to guess or merge existing data — pass an explicit scope id or reconcile the two scopes first.",
    {
      requested,
      candidates: [PRIVATE_SCOPE_LITERAL, PRIVATE_SCOPE_CANONICAL],
      ...(dbPath ? { dbPath } : {}),
    },
  );
}

/**
 * Normalize a caller-supplied scope against an existing (or new) store.
 *
 * Rules:
 *  - New stores and stores with only `scope:private` map bare `private` to
 *    `scope:private`.
 *  - A legacy store with only literal `private` keeps `private` (with a
 *    non-destructive warning) so data is never stranded.
 *  - A store containing BOTH literal `private` and `scope:private` returns an
 *    `ambiguous_private_scope` error (and `ambiguous: true`) for private-alias
 *    requests. Nothing is merged or written.
 */
export function resolveCanonicalScope(
  requestedRaw: string | undefined,
  options: ResolveCanonicalScopeOptions = {},
): CanonicalScopeResolution {
  const warnings: TargetDiagnostic[] = [];
  const errors: TargetDiagnostic[] = [];
  const requested = nonEmpty(requestedRaw) ?? PRIVATE_SCOPE_LITERAL;

  let existingScopes: string[];
  if (options.existingScopes !== undefined) {
    existingScopes = [...new Set(options.existingScopes)].sort();
  } else if (options.scopes !== undefined) {
    existingScopes = [...new Set(options.scopes)].sort();
  } else if (options.dbPath !== undefined) {
    const inspected = inspectScopesReadOnly(options.dbPath);
    existingScopes = inspected.scopes;
    if (inspected.error !== undefined) {
      warnings.push(
        diagnostic(
          "scope_inspection_failed",
          `could not inspect scopes in ${options.dbPath} (${inspected.error}); applying alias rules without store inspection`,
          { dbPath: options.dbPath },
        ),
      );
    }
  } else {
    existingScopes = [];
  }

  if (requested === ALL_SCOPES_WILDCARD) {
    return {
      scopeId: ALL_SCOPES_WILDCARD,
      requested,
      normalized: false,
      ambiguous: false,
      existingScopes,
      warnings,
      errors,
    };
  }

  const hasLiteralPrivate = existingScopes.includes(PRIVATE_SCOPE_LITERAL);
  const hasCanonicalPrivate = existingScopes.includes(PRIVATE_SCOPE_CANONICAL);

  if (isPrivateScopeAlias(requested) && hasLiteralPrivate && hasCanonicalPrivate) {
    const ambiguity = ambiguityDiagnostic(requested, options.dbPath);
    errors.push(ambiguity);
    return {
      scopeId: PRIVATE_SCOPE_CANONICAL,
      requested,
      normalized: requested === PRIVATE_SCOPE_LITERAL,
      ambiguous: true,
      existingScopes,
      diagnostic: ambiguity,
      warnings,
      errors,
    };
  }

  // Private alias handling (bare `private` and canonical `scope:private`).
  if (requested === PRIVATE_SCOPE_LITERAL) {
    if (hasLiteralPrivate) {
      // Legacy single-scope store: keep the literal id so existing rows survive.
      if (!hasCanonicalPrivate) {
        warnings.push(
          diagnostic(
            "legacy_private_scope",
            'store has a legacy literal "private" scope; keeping "private" to avoid stranding existing data',
            { scopeId: PRIVATE_SCOPE_LITERAL },
          ),
        );
      }
      return {
        scopeId: PRIVATE_SCOPE_LITERAL,
        requested,
        normalized: false,
        ambiguous: false,
        existingScopes,
        warnings,
        errors,
      };
    }
    return {
      scopeId: PRIVATE_SCOPE_CANONICAL,
      requested,
      normalized: true,
      ambiguous: false,
      existingScopes,
      warnings,
      errors,
    };
  }

  if (requested === PRIVATE_SCOPE_CANONICAL) {
    if (hasCanonicalPrivate) {
      return {
        scopeId: PRIVATE_SCOPE_CANONICAL,
        requested,
        normalized: false,
        ambiguous: false,
        existingScopes,
        warnings,
        errors,
      };
    }
    if (hasLiteralPrivate) {
      warnings.push(
        diagnostic(
          "legacy_private_scope",
          'store has a legacy literal "private" scope; resolving "scope:private" to it to avoid stranding existing data',
          { scopeId: PRIVATE_SCOPE_LITERAL },
        ),
      );
      return {
        scopeId: PRIVATE_SCOPE_LITERAL,
        requested,
        normalized: false,
        ambiguous: false,
        existingScopes,
        warnings,
        errors,
      };
    }
    return {
      scopeId: PRIVATE_SCOPE_CANONICAL,
      requested,
      normalized: false,
      ambiguous: false,
      existingScopes,
      warnings,
      errors,
    };
  }

  // Non-private scopes: preserve existing exact/alias forms, otherwise keep raw.
  if (existingScopes.includes(requested)) {
    return {
      scopeId: requested,
      requested,
      normalized: false,
      ambiguous: false,
      existingScopes,
      warnings,
      errors,
    };
  }
  if (!requested.startsWith("scope:") && existingScopes.includes(`scope:${requested}`)) {
    return {
      scopeId: `scope:${requested}`,
      requested,
      normalized: true,
      ambiguous: false,
      existingScopes,
      warnings,
      errors,
    };
  }
  if (requested.startsWith("scope:") && existingScopes.includes(requested.slice("scope:".length))) {
    return {
      scopeId: requested.slice("scope:".length),
      requested,
      normalized: false,
      ambiguous: false,
      existingScopes,
      warnings,
      errors,
    };
  }
  return {
    scopeId: requested,
    requested,
    normalized: false,
    ambiguous: false,
    existingScopes,
    warnings,
    errors,
  };
}

// ---------------------------------------------------------------------------
// daemon health probe + target resolution
// ---------------------------------------------------------------------------

const DEFAULT_FLAG_HEALTH_TIMEOUT_MS = 500;
const DEFAULT_LOCK_HEALTH_TIMEOUT_MS = 1500;

interface DaemonProbeResult {
  health?: DaemonHealth;
  error?: TargetDiagnostic;
}

async function probeDaemonHealth(
  url: string,
  options: {
    fetchImpl?: typeof fetch;
    apiKey?: string;
    timeoutMs: number;
    source: TargetSource;
  },
): Promise<DaemonProbeResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.apiKey) headers["x-api-key"] = options.apiKey;
  let response: Response;
  try {
    response = await fetchImpl(`${url}/health`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    const name = (error as { name?: string } | undefined)?.name;
    const reason =
      name === "TimeoutError" || name === "AbortError"
        ? `no answer within ${options.timeoutMs}ms`
        : failMessage(error);
    return {
      error: diagnostic(
        TARGET_ERROR_CODES.DAEMON_UNREACHABLE,
        `daemon at ${url} is unreachable (${reason}); refusing to fall back to a local store. ` +
          "Start the daemon, fix CORTEX_URL/--url, or pass --local.",
        { url, source: options.source, reason },
      ),
    };
  }
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  let body: Record<string, unknown> | undefined;
  if (text.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      /* non-JSON body reported below */
    }
  }
  if (response.status === 401 || response.status === 403) {
    return {
      error: diagnostic(
        TARGET_ERROR_CODES.DAEMON_AUTH_REQUIRED,
        `daemon at ${url} requires an API key; pass --api-key, set CORTEX_API_KEY, or pass --local`,
        { url, source: options.source, status: response.status },
      ),
    };
  }
  if (!response.ok) {
    const code = nonEmpty(body?.code);
    return {
      error: diagnostic(
        TARGET_ERROR_CODES.DAEMON_UNREACHABLE,
        `daemon at ${url} answered HTTP ${response.status} on /health` +
          `${code ? ` (${code})` : ""}; refusing to fall back to a local store.`,
        { url, source: options.source, status: response.status, ...(code ? { code } : {}) },
      ),
    };
  }
  if (!body) {
    return {
      error: diagnostic(
        TARGET_ERROR_CODES.DAEMON_UNREACHABLE,
        `daemon at ${url} returned a non-JSON /health response; refusing to fall back to a local store`,
        { url, source: options.source, status: response.status },
      ),
    };
  }
  const status = typeof body.status === "string" ? body.status : undefined;
  const ok = body.ok === true;
  if (!(status === "ok" || (status === undefined && ok))) {
    return {
      error: diagnostic(
        TARGET_ERROR_CODES.DAEMON_UNREACHABLE,
        `daemon at ${url} reported status ${String(status ?? body.ok)} instead of ok; ` +
          "refusing to fall back to a local store",
        { url, source: options.source, status: response.status, daemonStatus: status ?? body.ok },
      ),
    };
  }
  return { health: body as DaemonHealth };
}

function normalizeUrl(raw: string): { url?: string; error?: TargetDiagnostic } {
  try {
    return { url: normalizeDaemonUrl(raw) };
  } catch (error) {
    const code =
      error instanceof CortexError && nonEmpty(error.code) ? error.code : "invalid_request";
    return {
      error: diagnostic(
        TARGET_ERROR_CODES.DAEMON_INVALID_URL,
        `daemon URL "${raw}" is invalid: ${failMessage(error)}`,
        { rawUrl: raw, causeCode: code },
      ),
    };
  }
}

async function resolveDaemonResolution(
  rawUrl: string,
  source: TargetSource,
  options: ResolveCortexTargetOptions,
  base: {
    env: Record<string, string | undefined>;
    cwd: string;
    scopeRaw: string | undefined;
    warnings: TargetDiagnostic[];
    errors: TargetDiagnostic[];
    dbPath?: string;
  },
): Promise<CortexTargetResolution> {
  const normalized = normalizeUrl(rawUrl);
  if (normalized.error) base.errors.push(normalized.error);
  const daemonUrl = normalized.url ?? rawUrl;
  let dbPath = base.dbPath;
  let health: DaemonHealth | undefined;

  if (normalized.error === undefined && options.probe !== false) {
    const apiKey = nonEmpty(options.apiKey) ?? nonEmpty(base.env.CORTEX_API_KEY);
    const timeoutMs =
      options.healthTimeoutMs ??
      (source === "daemon-lock" ? DEFAULT_LOCK_HEALTH_TIMEOUT_MS : DEFAULT_FLAG_HEALTH_TIMEOUT_MS);
    const probe = await probeDaemonHealth(daemonUrl, {
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(apiKey ? { apiKey } : {}),
      timeoutMs,
      source,
    });
    if (probe.error) {
      base.errors.push(probe.error);
    } else {
      health = probe.health;
      if (dbPath === undefined) {
        const advertised = nonEmpty(health?.storePath) ?? nonEmpty(health?.dbPath);
        if (advertised) dbPath = resolveLocalPath(advertised, base.cwd, resolveHomeDir(options.homeDir, base.env));
      }
    }
  }

  const requestedScope =
    base.scopeRaw ?? nonEmpty(health?.scope) ?? PRIVATE_SCOPE_LITERAL;
  const scope = resolveCanonicalScope(requestedScope, {
    ...(options.existingScopes ? { existingScopes: options.existingScopes } : {}),
  });
  base.warnings.push(...scope.warnings);
  base.errors.push(...scope.errors);

  const result: CortexTargetResolution = {
    mode: "daemon",
    ...(dbPath !== undefined ? { dbPath } : {}),
    daemonUrl,
    scopeId: scope.scopeId,
    source,
    warnings: base.warnings,
    errors: base.errors,
  };
  return result;
}

function resolveLocalResolution(
  dbPath: string,
  source: TargetSource,
  options: ResolveCortexTargetOptions,
  base: {
    scopeRaw: string | undefined;
    warnings: TargetDiagnostic[];
    errors: TargetDiagnostic[];
  },
): CortexTargetResolution {
  const scope = resolveCanonicalScope(base.scopeRaw ?? PRIVATE_SCOPE_LITERAL, {
    ...(options.existingScopes
      ? { existingScopes: options.existingScopes }
      : { dbPath }),
  });
  base.warnings.push(...scope.warnings);
  base.errors.push(...scope.errors);
  return {
    mode: "local",
    dbPath,
    scopeId: scope.scopeId,
    source,
    warnings: base.warnings,
    errors: base.errors,
  };
}

/**
 * Resolve the one canonical target all Cortex surfaces should share.
 *
 * Precedence: explicit `--db` / `--dir` / `--url` > environment
 * (`CORTEX_DB` / `CORTEX_URL` / `CORTEX_DATA_DIR`) >
 * active daemon lock > `$HOME/.cortex/cortex.db`.
 *
 * The function is pure with respect to the local store (it never creates a
 * database or merges scopes) and only performs the daemon `/health` probe.
 */
export async function resolveCortexTarget(
  options: ResolveCortexTargetOptions = {},
): Promise<CortexTargetResolution> {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? process.cwd());
  const home = resolveHomeDir(options.homeDir, env);
  const warnings: TargetDiagnostic[] = [];
  const errors: TargetDiagnostic[] = [];

  const scopeRaw =
    nonEmpty(options.scopeId) ??
    nonEmpty(options.scope) ??
    nonEmpty(env.CORTEX_SCOPE) ??
    nonEmpty(env.CORTEX_SCOPE_ID);

  const urlFlag = nonEmpty(options.daemonUrl) ?? nonEmpty(options.url);
  const dbFlag = nonEmpty(options.dbPath) ?? nonEmpty(options.db);
  const dirFlag = nonEmpty(options.dataDir) ?? nonEmpty(options.dir);

  const envUrl = nonEmpty(env.CORTEX_URL);
  const envDb = nonEmpty(env.CORTEX_DB) ?? nonEmpty(env.CORTEX_DB_PATH);
  const envDir = nonEmpty(env.CORTEX_DATA_DIR);

  const defaultDataDir = join(home, DEFAULT_DATA_DIR_NAME);
  const defaultDbPath = join(defaultDataDir, DEFAULT_DB_FILE);

  const localDbFromDir = (rawDir: string): string =>
    join(resolveLocalPath(rawDir, cwd, home), DEFAULT_DB_FILE);

  // 1. Explicit remote flag.
  if (urlFlag) {
    if (dbFlag || dirFlag) {
      errors.push(
        diagnostic(
          TARGET_ERROR_CODES.TARGET_CONFLICT,
          "both a local target (--db/--dir) and a remote daemon (--url) were specified; pass one target kind",
          {
            url: urlFlag,
            ...(dbFlag ? { db: dbFlag } : {}),
            ...(dirFlag ? { dir: dirFlag } : {}),
          },
        ),
      );
      const normalized = normalizeUrl(urlFlag);
      if (normalized.error) errors.push(normalized.error);
      const scope = resolveCanonicalScope(scopeRaw ?? PRIVATE_SCOPE_LITERAL, {
        ...(options.existingScopes ? { existingScopes: options.existingScopes } : {}),
      });
      warnings.push(...scope.warnings);
      errors.push(...scope.errors);
      return {
        mode: "daemon",
        daemonUrl: normalized.url ?? urlFlag,
        scopeId: scope.scopeId,
        source: "flag",
        warnings,
        errors,
      };
    }
    return resolveDaemonResolution(urlFlag, "flag", options, {
      env,
      cwd,
      scopeRaw,
      warnings,
      errors,
    });
  }

  // 2. Explicit standalone local flag (--local) beats env daemon/lock.
  if (options.local === true) {
    if (envUrl) {
      warnings.push(
        diagnostic(
          "daemon_url_ignored",
          `--local bypasses configured daemon ${envUrl}`,
          { url: envUrl },
        ),
      );
    }
    if (dbFlag) {
      return resolveLocalResolution(resolveLocalPath(dbFlag, cwd, home), "flag", options, {
        scopeRaw,
        warnings,
        errors,
      });
    }
    if (dirFlag) {
      return resolveLocalResolution(localDbFromDir(dirFlag), "flag", options, {
        scopeRaw,
        warnings,
        errors,
      });
    }
    if (envDb) {
      return resolveLocalResolution(resolveLocalPath(envDb, cwd, home), "env", options, {
        scopeRaw,
        warnings,
        errors,
      });
    }
    if (envDir) {
      return resolveLocalResolution(localDbFromDir(envDir), "env", options, {
        scopeRaw,
        warnings,
        errors,
      });
    }
    return resolveLocalResolution(defaultDbPath, "home", options, {
      scopeRaw,
      warnings,
      errors,
    });
  }

  // 3. Explicit local flags beat env (including CORTEX_URL/env local paths).
  if (dbFlag || dirFlag) {
    if (envUrl) {
      warnings.push(
        diagnostic(
          "daemon_url_ignored",
          `explicit local target overrides CORTEX_URL=${envUrl}`,
          { url: envUrl },
        ),
      );
    }
    const dbPath = dbFlag
      ? resolveLocalPath(dbFlag, cwd, home)
      : localDbFromDir(dirFlag as string);
    return resolveLocalResolution(dbPath, "flag", options, {
      scopeRaw,
      warnings,
      errors,
    });
  }

  // 4. Configured daemon env wins over local env (prefer a configured daemon).
  if (envUrl) {
    if (envDb || envDir) {
      warnings.push(
        diagnostic(
          "daemon_preferred_over_local_env",
          `CORTEX_URL=${envUrl} is configured; preferring the daemon over local CORTEX_DB/CORTEX_DATA_DIR`,
          { url: envUrl, ...(envDb ? { db: envDb } : {}), ...(envDir ? { dir: envDir } : {}) },
        ),
      );
    }
    return resolveDaemonResolution(envUrl, "env", options, {
      env,
      cwd,
      scopeRaw,
      warnings,
      errors,
    });
  }

  // 5. Local environment.
  if (envDb || envDir) {
    const dbPath = envDb
      ? resolveLocalPath(envDb, cwd, home)
      : localDbFromDir(envDir as string);
    return resolveLocalResolution(dbPath, "env", options, {
      scopeRaw,
      warnings,
      errors,
    });
  }

  // 6. Active daemon lock in the default data dir.
  const lock = readDaemonLock(defaultDataDir);
  if (lock) {
    if (!isProcessAlive(lock.pid)) {
      warnings.push(
        diagnostic(
          "stale_daemon_lock",
          `ignoring stale daemon lock at ${daemonLockPath(defaultDataDir)} (pid ${lock.pid} is not alive)`,
          { path: daemonLockPath(defaultDataDir), pid: lock.pid },
        ),
      );
    } else {
      return resolveDaemonResolution(daemonBaseUrl(lock.host, lock.port), "daemon-lock", options, {
        env,
        cwd,
        scopeRaw,
        warnings,
        errors,
        dbPath: resolveLocalPath(lock.dbPath, cwd, home),
      });
    }
  }

  // 7. Home default (never cwd-relative).
  return resolveLocalResolution(defaultDbPath, "home", options, {
    scopeRaw,
    warnings,
    errors,
  });
}

// ---------------------------------------------------------------------------
// generated harness stdio configs
// ---------------------------------------------------------------------------

export const CORTEX_LOCAL_SERVER_NAME = "cortex-local";
/** Same default invocation the installer uses for `npx`-based stdio clients. */
export const CORTEX_MCP_PACKAGE_ARGS = ["-y", "@mocaos/cortex-mcp"] as const;

export type HarnessMcpTargetHarness = "claude-code" | "opencode" | "openclaw" | "pi";

export interface HarnessMcpTargetOptions {
  /** Absolute or cwd-relative SQLite path; pinned as both `--db` and `CORTEX_DB`. */
  dbPath?: string;
  /** Resolved target to derive `dbPath` / `scopeId` from. */
  target?: Pick<CortexTargetResolution, "dbPath" | "scopeId" | "mode">;
  /** Scope id; bare `private` normalizes to `scope:private`. */
  scopeId?: string;
  /** API key literal; defaults to each harness's environment placeholder. */
  apiKey?: string;
  /** Base directory for relative paths (defaults to `process.cwd()`). */
  cwd?: string;
  /** Override home for `~` expansion and fallback local target resolution. */
  homeDir?: string;
  /** Environment used for fallback path/scope resolution. */
  env?: Record<string, string | undefined>;
}

export interface StdioCortexLocalConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface OpenCodeCortexLocalConfig {
  type: "local";
  command: string[];
  environment: Record<string, string>;
  codemode: false;
  timeout: number;
}

export interface OpenClawCortexLocalConfig extends StdioCortexLocalConfig {
  requestTimeoutMs: number;
  connectionTimeoutMs: number;
}

export interface PiCortexLocalConfig extends StdioCortexLocalConfig {
  exposure: "direct";
  timeout: number;
}

export function buildHarnessMcpTargetConfig(
  harness: "claude-code",
  options?: HarnessMcpTargetOptions,
): StdioCortexLocalConfig;
export function buildHarnessMcpTargetConfig(
  harness: "opencode",
  options?: HarnessMcpTargetOptions,
): OpenCodeCortexLocalConfig;
export function buildHarnessMcpTargetConfig(
  harness: "pi",
  options?: HarnessMcpTargetOptions,
): PiCortexLocalConfig;
export function buildHarnessMcpTargetConfig(
  harness: "openclaw",
  options?: HarnessMcpTargetOptions,
): OpenClawCortexLocalConfig;
export function buildHarnessMcpTargetConfig(
  harness: HarnessMcpTargetHarness,
  options?: HarnessMcpTargetOptions,
): StdioCortexLocalConfig | OpenCodeCortexLocalConfig | OpenClawCortexLocalConfig | PiCortexLocalConfig;
export function buildHarnessMcpTargetConfig(
  harness: HarnessMcpTargetHarness,
  options: HarnessMcpTargetOptions = {},
): StdioCortexLocalConfig | OpenCodeCortexLocalConfig | OpenClawCortexLocalConfig | PiCortexLocalConfig {
  const env = options.env ?? process.env;
  const cwd = resolve(options.cwd ?? process.cwd());
  const home = resolveHomeDir(options.homeDir, env);
  const rawDb =
    nonEmpty(options.dbPath) ??
    nonEmpty(options.target?.dbPath) ??
    nonEmpty(env.CORTEX_DB) ??
    nonEmpty(env.CORTEX_DB_PATH);
  if (rawDb === undefined && options.target?.mode === "daemon") {
    // A daemon target without a store path cannot pin a local stdio store.
    const fallbackEnvDir = nonEmpty(env.CORTEX_DATA_DIR);
    const fallback = fallbackEnvDir
      ? join(resolveLocalPath(fallbackEnvDir, cwd, home), DEFAULT_DB_FILE)
      : join(home, DEFAULT_DATA_DIR_NAME, DEFAULT_DB_FILE);
    return formatHarnessConfig(harness, fallback, canonicalHarnessScope(
      options.scopeId ??
        options.target?.scopeId ??
        nonEmpty(env.CORTEX_SCOPE) ??
        nonEmpty(env.CORTEX_SCOPE_ID) ??
        PRIVATE_SCOPE_LITERAL,
      fallback,
      options,
    ), options);
  }
  const dbPath =
    rawDb !== undefined
      ? resolveLocalPath(rawDb, cwd, home)
      : nonEmpty(env.CORTEX_DATA_DIR)
        ? join(
            resolveLocalPath(
              nonEmpty(env.CORTEX_DATA_DIR) as string,
              cwd,
              home,
            ),
            DEFAULT_DB_FILE,
          )
        : join(home, DEFAULT_DATA_DIR_NAME, DEFAULT_DB_FILE);
  const requestedScope =
    options.scopeId ??
    options.target?.scopeId ??
    nonEmpty(env.CORTEX_SCOPE) ??
    nonEmpty(env.CORTEX_SCOPE_ID) ??
    PRIVATE_SCOPE_LITERAL;
  const scopeId = canonicalHarnessScope(requestedScope, dbPath, options);
  return formatHarnessConfig(harness, dbPath, scopeId, options);
}

function canonicalHarnessScope(
  requestedRaw: string,
  dbPath: string,
  options: HarnessMcpTargetOptions,
): string {
  const resolution = resolveCanonicalScope(requestedRaw, {
    dbPath,
  });
  if (resolution.errors.length > 0) {
    const first = resolution.errors[0] as TargetDiagnostic;
    throw new CortexError(first.code, first.message, first.details);
  }
  // A generated standalone config must always pin a concrete scope, never "*".
  if (resolution.scopeId === ALL_SCOPES_WILDCARD) return DEFAULT_PRIVATE_SCOPE_ID;
  return resolution.scopeId;
}

function formatHarnessConfig(
  harness: HarnessMcpTargetHarness,
  dbPath: string,
  scopeId: string,
  options: HarnessMcpTargetOptions,
): StdioCortexLocalConfig | OpenCodeCortexLocalConfig | OpenClawCortexLocalConfig | PiCortexLocalConfig {
  const args = [...CORTEX_MCP_PACKAGE_ARGS, "--db", dbPath, "--scope", scopeId];
  const command = "npx";
  const apiKeyPlaceholder =
    harness === "opencode" ? "{env:CORTEX_API_KEY}" : "${CORTEX_API_KEY}";
  const apiKey = options.apiKey ?? apiKeyPlaceholder;
  const stdioEnv: Record<string, string> = {
    CORTEX_DB: dbPath,
    CORTEX_SCOPE: scopeId,
    CORTEX_API_KEY: apiKey,
  };

  switch (harness) {
    case "claude-code":
      return { command, args, env: stdioEnv };
    case "opencode":
      return {
        type: "local",
        command: [command, ...args],
        environment: stdioEnv,
        codemode: false,
        timeout: 60_000,
      };
    case "pi":
      return {
        command,
        args,
        env: stdioEnv,
        exposure: "direct",
        timeout: 60,
      };
    case "openclaw":
      return {
        command,
        args,
        env: stdioEnv,
        requestTimeoutMs: 60_000,
        connectionTimeoutMs: 15_000,
      };
  }
}

// ---------------------------------------------------------------------------
// content-free diagnostics: health + disposable write → recall → forget
// ---------------------------------------------------------------------------

export interface TargetCheckStep {
  ok: boolean;
  status?: string;
  count?: number;
  error?: TargetDiagnostic;
}

export interface TargetHealthCheck extends TargetCheckStep {
  version?: string;
  apiKeyRequired?: boolean;
  scopeCount?: number;
  dbExists?: boolean;
}

export interface TargetDisposableCheck {
  attempted: boolean;
  ok: boolean;
  write: TargetCheckStep;
  recall: TargetCheckStep;
  forget: TargetCheckStep;
}

export interface TargetDiagnosticReport {
  /** Always true: no raw stored content is present in any field. */
  contentFree: true;
  ok: boolean;
  mode: TargetMode;
  source: TargetSource;
  dbPath?: string;
  daemonUrl?: string;
  scopeId: string;
  health: TargetHealthCheck;
  disposable?: TargetDisposableCheck;
  warnings: TargetDiagnostic[];
  errors: TargetDiagnostic[];
}

export interface DiagnoseCortexTargetOptions {
  /** Credential for daemon probes and disposable HTTP calls. */
  apiKey?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  /** Per-request timeout in milliseconds. */
  timeoutMs?: number;
  /** Run the explicit disposable write → recall → forget check. */
  disposable?: boolean;
  /** Stable principal id for a local disposable check. */
  principalId?: string;
}

async function postDaemonJson(
  daemonUrl: string,
  path: string,
  payload: Record<string, unknown>,
  options: { fetchImpl?: typeof fetch; apiKey?: string; timeoutMs: number },
): Promise<{ body?: Record<string, unknown>; error?: TargetDiagnostic }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
  };
  if (options.apiKey) headers["x-api-key"] = options.apiKey;
  let response: Response;
  try {
    response = await fetchImpl(`${daemonUrl}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    const name = (error as { name?: string } | undefined)?.name;
    const reason =
      name === "TimeoutError" || name === "AbortError"
        ? `no answer within ${options.timeoutMs}ms`
        : failMessage(error);
    return {
      error: diagnostic(
        TARGET_ERROR_CODES.DAEMON_UNREACHABLE,
        `daemon at ${daemonUrl} did not answer POST ${path} (${reason})`,
        { url: daemonUrl, path, reason },
      ),
    };
  }
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  let body: Record<string, unknown> | undefined;
  if (text.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      body = undefined;
    }
  }
  if (!response.ok) {
    const code = nonEmpty(body?.code);
    return {
      error: diagnostic(
        "daemon_request_failed",
        `daemon at ${daemonUrl} answered HTTP ${response.status} for POST ${path}` +
          `${code ? ` (${code})` : ""}`,
        { url: daemonUrl, path, status: response.status, ...(code ? { code } : {}) },
      ),
    };
  }
  if (!body) {
    return {
      error: diagnostic(
        "daemon_invalid_response",
        `daemon at ${daemonUrl} returned a non-JSON body for POST ${path}`,
        { url: daemonUrl, path, status: response.status },
      ),
    };
  }
  return { body };
}

function failedStep(error?: TargetDiagnostic): TargetCheckStep {
  return error ? { ok: false, error } : { ok: false };
}

async function disposableDaemonCheck(
  target: CortexTargetResolution,
  daemonUrl: string,
  options: DiagnoseCortexTargetOptions,
  errors: TargetDiagnostic[],
): Promise<TargetDisposableCheck> {
  const apiKey = nonEmpty(options.apiKey) ?? nonEmpty((options.env ?? process.env).CORTEX_API_KEY);
  const timeoutMs = options.timeoutMs ?? 30_000;
  const callOptions = {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    ...(apiKey ? { apiKey } : {}),
    timeoutMs,
  };
  const marker = `cortex target check ${randomUUID()}`;
  const write: TargetCheckStep = { ok: false };
  const recall: TargetCheckStep = { ok: false };
  const forget: TargetCheckStep = { ok: false };
  let evidenceId: string | undefined;

  try {
    const written = await postDaemonJson(
      daemonUrl,
      "/v1/record",
      {
        content: marker,
        scope: target.scopeId,
        source_class: "diagnostic",
        source_uri: "cortex-target-check:disposable",
        idempotency_key: `cortex-target-check:${randomUUID()}`,
        metadata: { diagnostic: true },
        crypto_shred: true,
      },
      callOptions,
    );
    if (written.error || !written.body) {
      write.error =
        written.error ??
        diagnostic(TARGET_ERROR_CODES.DISPOSABLE_WRITE_FAILED, "daemon write returned no body");
      pushUniqueDiagnostic(errors, write.error);
    } else {
      evidenceId =
        nonEmpty(written.body.evidenceId) ??
        nonEmpty(written.body.evidence_id) ??
        nonEmpty(written.body.id);
      if (!evidenceId) {
        write.error = diagnostic(
          TARGET_ERROR_CODES.DISPOSABLE_WRITE_FAILED,
          "daemon write response did not name an evidence id",
        );
        pushUniqueDiagnostic(errors, write.error);
      } else {
        write.ok = true;
        write.status = "recorded";
        write.count = 1;
      }
    }
  } catch (error) {
    write.error = diagnostic(
      TARGET_ERROR_CODES.DISPOSABLE_WRITE_FAILED,
      `disposable write failed: ${redactMarker(failMessage(error), marker)}`,
    );
    pushUniqueDiagnostic(errors, write.error);
  }

  if (evidenceId !== undefined) {
    try {
      const recalled = await postDaemonJson(
        daemonUrl,
        "/v1/recall",
        { query: marker, scope: target.scopeId, k: 5 },
        callOptions,
      );
      if (recalled.error || !recalled.body) {
        recall.error =
          recalled.error ??
          diagnostic(TARGET_ERROR_CODES.DISPOSABLE_RECALL_FAILED, "daemon recall returned no body");
        errors.push(recall.error);
      } else {
        const items = Array.isArray(recalled.body.items)
          ? (recalled.body.items as Array<Record<string, unknown>>)
          : [];
        const found = items.some((item) => {
          if (nonEmpty(item.id) === evidenceId) return true;
          return typeof item.content === "string" && item.content.includes(marker);
        });
        if (found) {
          recall.ok = true;
          recall.status = "found";
          recall.count = items.length;
        } else {
          recall.error = diagnostic(
            TARGET_ERROR_CODES.DISPOSABLE_RECALL_FAILED,
            "disposable recall did not return the record just written",
          );
          errors.push(recall.error);
        }
      }
    } catch (error) {
      recall.error = diagnostic(
        TARGET_ERROR_CODES.DISPOSABLE_RECALL_FAILED,
        `disposable recall failed: ${failMessage(error)}`,
      );
      errors.push(recall.error);
    }

    try {
      const forgotten = await postDaemonJson(
        daemonUrl,
        "/v1/forget",
        {
          evidence_id: evidenceId,
          scope: target.scopeId,
          reason: "disposable target verification",
          crypto_shred: true,
        },
        callOptions,
      );
      if (forgotten.error || !forgotten.body) {
        forget.error =
          forgotten.error ??
          diagnostic(TARGET_ERROR_CODES.DISPOSABLE_FORGET_FAILED, "daemon forget returned no body");
        errors.push(forget.error);
      } else {
        const retracted = Array.isArray(forgotten.body.retractedEvidenceIds)
          ? (forgotten.body.retractedEvidenceIds as unknown[])
          : undefined;
        const removed =
          retracted !== undefined
            ? retracted.includes(evidenceId)
            : forgotten.body.success === true;
        if (removed) {
          forget.ok = true;
          forget.status = "retracted";
          forget.count = retracted?.length ?? 1;
        } else {
          forget.error = diagnostic(
            TARGET_ERROR_CODES.DISPOSABLE_FORGET_FAILED,
            "disposable forget did not confirm retraction of the written record",
          );
          errors.push(forget.error);
        }
      }
    } catch (error) {
      forget.error = diagnostic(
        TARGET_ERROR_CODES.DISPOSABLE_FORGET_FAILED,
        `disposable forget failed: ${failMessage(error)}`,
      );
      errors.push(forget.error);
    }
  } else {
    forget.ok = false;
    forget.error = diagnostic(
      TARGET_ERROR_CODES.DISPOSABLE_FORGET_FAILED,
      "disposable forget skipped because the write did not produce an evidence id",
    );
  }

  const ok = write.ok && recall.ok && forget.ok;
  return { attempted: true, ok, write, recall, forget };
}

async function disposableLocalCheck(
  target: CortexTargetResolution,
  dbPath: string,
  options: DiagnoseCortexTargetOptions,
  errors: TargetDiagnostic[],
): Promise<TargetDisposableCheck> {
  const write: TargetCheckStep = { ok: false };
  const recall: TargetCheckStep = { ok: false };
  const forget: TargetCheckStep = { ok: false };
  const marker = `cortex target check ${randomUUID()}`;
  let engine: CortexEngine | undefined;
  let signer: ReturnType<typeof generateKeypair> | undefined;
  let evidenceId: string | undefined;

  try {
    engine = new CortexEngine({ dbPath });
    signer = generateKeypair(options.principalId ?? "human:target-diagnostic", "human");
    engine.registerPrincipal(signer);
    if (!engine.getScope(target.scopeId)) {
      engine.createScope(
        { id: target.scopeId, name: target.scopeId, kind: "private" },
        signer,
      );
    }
  } catch (error) {
    write.error = diagnostic(
      TARGET_ERROR_CODES.DISPOSABLE_WRITE_FAILED,
      `disposable local open failed: ${redactMarker(failMessage(error), marker)}`,
    );
    pushUniqueDiagnostic(errors, write.error);
    engine?.close();
    return {
      attempted: true,
      ok: false,
      write,
      recall: failedStep(
        diagnostic(
          TARGET_ERROR_CODES.DISPOSABLE_RECALL_FAILED,
          "disposable recall skipped because the local store could not open",
        ),
      ),
      forget: failedStep(
        diagnostic(
          TARGET_ERROR_CODES.DISPOSABLE_FORGET_FAILED,
          "disposable forget skipped because the local store could not open",
        ),
      ),
    };
  }

  if (engine && signer) {
    try {
      const record = await engine.recordEvidence(
        {
          scopeId: target.scopeId,
          content: marker,
          sourceUri: "cortex-target-check:disposable",
          sourceClass: "diagnostic",
          metadata: { diagnostic: true },
          cryptoShred: true,
        },
        signer,
      );
      evidenceId = record.id;
      write.ok = true;
      write.status = "recorded";
      write.count = 1;
    } catch (error) {
      write.error = diagnostic(
        TARGET_ERROR_CODES.DISPOSABLE_WRITE_FAILED,
        `disposable local write failed: ${redactMarker(failMessage(error), marker)}`,
      );
      pushUniqueDiagnostic(errors, write.error);
    }

    if (evidenceId !== undefined) {
      try {
        const response = await engine.recall({
          scopeId: target.scopeId,
          query: marker,
          k: 5,
        });
        const found = response.items.some(
          (item) =>
            item.id === evidenceId ||
            (typeof item.content === "string" && item.content.includes(marker)),
        );
        if (found) {
          recall.ok = true;
          recall.status = "found";
          recall.count = response.items.length;
        } else {
          recall.error = diagnostic(
            TARGET_ERROR_CODES.DISPOSABLE_RECALL_FAILED,
            "disposable local recall did not return the record just written",
          );
          pushUniqueDiagnostic(errors, recall.error);
        }
      } catch (error) {
        recall.error = diagnostic(
          TARGET_ERROR_CODES.DISPOSABLE_RECALL_FAILED,
          `disposable local recall failed: ${redactMarker(failMessage(error), marker)}`,
        );
        pushUniqueDiagnostic(errors, recall.error);
      }

      try {
        const result = engine.forget(
          {
            scopeId: target.scopeId,
            evidenceId,
            reason: "disposable target verification",
            cryptoShred: true,
          },
          signer,
        );
        const removed =
          result.retractedEvidenceIds.includes(evidenceId) || result.tombstoneIds.length > 0;
        if (removed) {
          forget.ok = true;
          forget.status = "retracted";
          forget.count = result.retractedEvidenceIds.length || result.tombstoneIds.length;
        } else {
          forget.error = diagnostic(
            TARGET_ERROR_CODES.DISPOSABLE_FORGET_FAILED,
            "disposable local forget did not confirm retraction of the written record",
          );
          pushUniqueDiagnostic(errors, forget.error);
        }
      } catch (error) {
        forget.error = diagnostic(
          TARGET_ERROR_CODES.DISPOSABLE_FORGET_FAILED,
          `disposable local forget failed: ${redactMarker(failMessage(error), marker)}`,
        );
        pushUniqueDiagnostic(errors, forget.error);
      }
    } else {
      recall.error = diagnostic(
        TARGET_ERROR_CODES.DISPOSABLE_RECALL_FAILED,
        "disposable recall skipped because the write did not produce an evidence id",
      );
      forget.error = diagnostic(
        TARGET_ERROR_CODES.DISPOSABLE_FORGET_FAILED,
        "disposable forget skipped because the write did not produce an evidence id",
      );
    }
  }

  engine?.close();
  const ok = write.ok && recall.ok && forget.ok;
  return { attempted: true, ok, write, recall, forget };
}

/**
 * Content-free health check, optionally running the explicit disposable
 * write → recall → forget probe in the resolved scope.
 */
export async function diagnoseCortexTarget(
  target: CortexTargetResolution,
  options: DiagnoseCortexTargetOptions = {},
): Promise<TargetDiagnosticReport> {
  const warnings = [...target.warnings];
  const errors = [...target.errors];
  const health: TargetHealthCheck = { ok: false };

  if (target.mode === "daemon") {
    if (!target.daemonUrl) {
      const error = diagnostic(
        TARGET_ERROR_CODES.DAEMON_UNREACHABLE,
        "daemon target has no daemon URL",
      );
      errors.push(error);
      health.error = error;
    } else {
      const apiKey =
        nonEmpty(options.apiKey) ?? nonEmpty((options.env ?? process.env).CORTEX_API_KEY);
      const probe = await probeDaemonHealth(target.daemonUrl, {
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        ...(apiKey ? { apiKey } : {}),
        timeoutMs: options.timeoutMs ?? 1000,
        source: target.source,
      });
      if (probe.error) {
        pushUniqueDiagnostic(errors, probe.error);
        health.error = probe.error;
      } else if (probe.health) {
        health.ok = true;
        health.status = "ok";
        if (nonEmpty(probe.health.version)) health.version = nonEmpty(probe.health.version);
        if (typeof probe.health.apiKeyRequired === "boolean") {
          health.apiKeyRequired = probe.health.apiKeyRequired;
        }
        if (typeof probe.health.scopes === "number") health.scopeCount = probe.health.scopes;
      }
    }
  } else if (!target.dbPath) {
    const error = diagnostic(
      TARGET_ERROR_CODES.INVALID_TARGET,
      "local target has no database path",
    );
    errors.push(error);
    health.error = error;
  } else {
    const inspected = inspectScopesReadOnly(target.dbPath);
    if (inspected.error !== undefined) {
      const error = diagnostic(
        TARGET_ERROR_CODES.LOCAL_STORE_UNREADABLE,
        `local store ${target.dbPath} is unreadable: ${inspected.error}`,
        { dbPath: target.dbPath },
      );
      errors.push(error);
      health.error = error;
    } else {
      health.ok = true;
      health.status = "ok";
      health.scopeCount = inspected.scopes.length;
      health.dbExists = inspected.exists;
    }
  }

  let disposable: TargetDisposableCheck | undefined;
  if (options.disposable === true) {
    if (errors.length > 0) {
      disposable = {
        attempted: false,
        ok: false,
        write: failedStep(errors[0]),
        recall: failedStep(),
        forget: failedStep(),
      };
    } else if (target.mode === "daemon" && target.daemonUrl) {
      disposable = await disposableDaemonCheck(target, target.daemonUrl, options, errors);
    } else if (target.dbPath) {
      disposable = await disposableLocalCheck(target, target.dbPath, options, errors);
    } else {
      disposable = {
        attempted: false,
        ok: false,
        write: failedStep(
          diagnostic(TARGET_ERROR_CODES.INVALID_TARGET, "local target has no database path"),
        ),
        recall: failedStep(),
        forget: failedStep(),
      };
    }
  }

  const ok =
    errors.length === 0 &&
    health.ok &&
    (disposable === undefined || (disposable.attempted && disposable.ok));
  return {
    contentFree: true,
    ok,
    mode: target.mode,
    source: target.source,
    ...(target.dbPath !== undefined ? { dbPath: target.dbPath } : {}),
    ...(target.daemonUrl !== undefined ? { daemonUrl: target.daemonUrl } : {}),
    scopeId: target.scopeId,
    health,
    ...(disposable !== undefined ? { disposable } : {}),
    warnings,
    errors,
  };
}

/** Run the health check plus the explicit disposable write → recall → forget probe. */
export async function verifyCortexTarget(
  target: CortexTargetResolution,
  options: DiagnoseCortexTargetOptions = {},
): Promise<TargetDiagnosticReport> {
  return diagnoseCortexTarget(target, { ...options, disposable: true });
}

/**
 * Format a content-free target diagnostic for operators and logs.
 * Accepts either a resolution or a full diagnostic report.
 */
export function formatTargetDiagnostic(
  input: CortexTargetResolution | TargetDiagnosticReport,
): string {
  const lines: string[] = [];
  const location =
    input.mode === "daemon"
      ? `daemon=${input.daemonUrl ?? "(missing)"}`
      : `db=${input.dbPath ?? "(missing)"}`;
  lines.push(
    `target: mode=${input.mode} source=${input.source} scope=${input.scopeId} ${location}`,
  );
  if ("health" in input) {
    const healthLine: string[] = [`health: ${input.health.ok ? "ok" : "fail"}`];
    if (input.health.status) healthLine.push(`status=${input.health.status}`);
    if (input.health.version) healthLine.push(`version=${input.health.version}`);
    if (input.health.apiKeyRequired !== undefined) {
      healthLine.push(`auth=${input.health.apiKeyRequired ? "required" : "optional"}`);
    }
    if (input.health.scopeCount !== undefined) {
      healthLine.push(`scopes=${input.health.scopeCount}`);
    }
    if (input.health.dbExists !== undefined) {
      healthLine.push(`dbExists=${input.health.dbExists ? "yes" : "no"}`);
    }
    if (input.health.error) healthLine.push(`error=${input.health.error.code}`);
    lines.push(healthLine.join(" "));
    if (input.disposable) {
      const step = (label: string, value: TargetCheckStep): string =>
        `${label}=${value.ok ? "ok" : "fail"}${value.error ? `(${value.error.code})` : ""}`;
      lines.push(
        `disposable: ${
          input.disposable.attempted ? (input.disposable.ok ? "ok" : "fail") : "skipped"
        } ${step("write", input.disposable.write)} ${step("recall", input.disposable.recall)} ` +
          `${step("forget", input.disposable.forget)}`,
      );
    }
  }
  for (const warning of input.warnings) {
    lines.push(`warning ${warning.code}: ${warning.message}`);
  }
  for (const error of input.errors) {
    lines.push(`error ${error.code}: ${error.message}`);
  }
  if ("health" in input) {
    lines.push(`result: ${input.ok ? "ok" : "fail"}`);
  }
  return lines.join("\n");
}
