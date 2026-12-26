/**
 * Canonical Cortex target resolution (Wave 64, Spec 25 §4).
 *
 * One inward-facing contract shared by the CLI, the daemon, standalone MCP and
 * every harness adapter (Pi, Hermes, Claude Code, OpenCode). The module lives
 * in `packages/core` and imports nothing from `packages/cli` or `packages/mcp`.
 *
 * Store path precedence:
 *   explicit `--db` / `--dir`
 *     > env `CORTEX_DB` / `CORTEX_DB_PATH` / `CORTEX_DATA_DIR`
 *     > profile config (`dbPath` / `dataDir`, supplied as an object or JSON path)
 *     > active daemon lock (`<home>/.cortex/daemon.json`)
 *     > `$HOME/.cortex/cortex.db`
 *
 * The default store is always `$HOME/.cortex/cortex.db`; resolution never
 * silently falls back to a cwd-relative `<cwd>/.cortex/scope.db`.
 *
 * Invariants:
 *  - Bare scope `private` canonicalizes to `scope:private` on new or canonical
 *    stores. A legacy store containing only literal `private` keeps that row
 *    (non-destructive warning) so existing data is never stranded. If BOTH
 *    literal `private` and `scope:private` exist, resolution emits a typed
 *    `ambiguous_scope_split` diagnostic and fails closed without merging.
 *  - A configured daemon URL (flag, `CORTEX_URL`, or profile config) is probed
 *    over `/health`. An unreachable daemon returns `{ ok: false,
 *    code: "daemon_unreachable" }` and never creates or falls back to a stray
 *    local database.
 *  - `storeFingerprint` is content-free: canonical realpath + SQLite inode and
 *    SHA-256 of the 100-byte SQLite header, folded into a stable digest. Two
 *    harnesses (or two working directories) resolving the same store get the
 *    exact same fingerprint.
 *  - Zero new `CORTEX_*` environment variables are introduced; only existing
 *    documented variables are read from the injectable `env` map.
 *  - Diagnostics never include stored content.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  resolveModelStackFromEnv,
  type EmbedderDiagnostics,
  type RerankerDiagnostics,
} from "./model-stack-env.ts";

// ---------------------------------------------------------------------------
// public constants and types
// ---------------------------------------------------------------------------

export const UNIFIED_PRIVATE_SCOPE_LITERAL = "private";
export const UNIFIED_PRIVATE_SCOPE_CANONICAL = "scope:private";
export const UNIFIED_ALL_SCOPES_WILDCARD = "*" as const;
export const UNIFIED_DEFAULT_DATA_DIR_NAME = ".cortex";
export const UNIFIED_DEFAULT_DB_FILE = "cortex.db";

/** Existing documented env var names read through the injectable `env` map. */
export const UNIFIED_DOCUMENTED_ENV_VARS = [
  "CORTEX_DB",
  "CORTEX_DB_PATH",
  "CORTEX_DATA_DIR",
  "CORTEX_URL",
  "CORTEX_SCOPE",
  "CORTEX_SCOPE_ID",
  "CORTEX_API_KEY",
] as const;

export const UNIFIED_TARGET_DIAGNOSTIC_CODES = {
  DAEMON_UNREACHABLE: "daemon_unreachable",
  DAEMON_AUTH_REQUIRED: "daemon_auth_required",
  INVALID_DAEMON_URL: "invalid_daemon_url",
  TARGET_CONFLICT: "target_conflict",
  AMBIGUOUS_SCOPE_SPLIT: "ambiguous_scope_split",
  INVALID_TARGET: "invalid_target",
  PROFILE_CONFIG_INVALID: "profile_config_invalid",
  PROFILE_CONFIG_MISSING: "profile_config_missing",
  LEGACY_PRIVATE_SCOPE: "legacy_private_scope",
  SCOPE_NORMALIZED: "scope_normalized",
  SCOPE_INSPECTION_FAILED: "scope_inspection_failed",
  DAEMON_URL_IGNORED: "daemon_url_ignored",
  DAEMON_PREFERRED_OVER_LOCAL: "daemon_preferred_over_local",
  STALE_DAEMON_LOCK: "stale_daemon_lock",
  MODEL_ROLE_DEGRADED: "model_role_degraded",
  MODEL_ROLE_RESOLUTION_FAILED: "model_role_resolution_failed",
} as const;

export type UnifiedTargetErrorCode =
  | "daemon_unreachable"
  | "daemon_auth_required"
  | "invalid_daemon_url"
  | "target_conflict"
  | "ambiguous_scope_split"
  | "invalid_target"
  | "profile_config_invalid";

export type UnifiedTargetDiagnosticCode =
  | UnifiedTargetErrorCode
  | "profile_config_missing"
  | "legacy_private_scope"
  | "scope_normalized"
  | "scope_inspection_failed"
  | "daemon_url_ignored"
  | "daemon_preferred_over_local"
  | "stale_daemon_lock"
  | "model_role_degraded"
  | "model_role_resolution_failed";

export type UnifiedTargetDiagnosticSeverity = "error" | "warning" | "info";

export interface UnifiedTargetDiagnostic {
  code: UnifiedTargetDiagnosticCode;
  severity: UnifiedTargetDiagnosticSeverity;
  message: string;
  details?: Record<string, unknown>;
}

export type UnifiedCortexHarness =
  | "cli"
  | "daemon"
  | "mcp"
  | "pi"
  | "hermes"
  | "claude-code"
  | "opencode";

export type UnifiedTargetMode = "local" | "daemon";
export type UnifiedTargetSource = "flag" | "env" | "profile" | "home" | "daemon-lock";

/** Injectable profile config (for example a harness profile sidecar JSON). */
export interface UnifiedProfileConfig {
  dbPath?: string;
  db?: string;
  db_path?: string;
  storePath?: string;
  store_path?: string;
  dataDir?: string;
  data_dir?: string;
  dir?: string;
  scopeId?: string;
  scope_id?: string;
  scope?: string;
  daemonUrl?: string;
  daemon_url?: string;
  url?: string;
  baseUrl?: string;
  base_url?: string;
  apiKey?: string;
  api_key?: string;
  profiles?: Record<string, UnifiedProfileConfig>;
  activeProfile?: string;
  active_profile?: string;
  profile?: string;
  [key: string]: unknown;
}

export interface NormalizedProfileConfig {
  dbPath?: string;
  dataDir?: string;
  scopeId?: string;
  daemonUrl?: string;
  apiKey?: string;
}

export interface ResolveUnifiedCortexTargetOptions {
  /** Explicit `--db` flag. */
  dbPath?: string;
  /** Short alias for `dbPath`. */
  db?: string;
  /** Explicit `--dir` data-directory flag (`<dir>/cortex.db`). */
  dataDir?: string;
  /** Short alias for `dataDir`. */
  dir?: string;
  /** Explicit `--url` / `--daemon` flag. */
  daemonUrl?: string;
  /** Short alias for `daemonUrl`. */
  url?: string;
  /** Explicit `--scope` flag. */
  scopeId?: string;
  /** Short alias for `scopeId`. */
  scope?: string;
  /** `--local`: ignore configured daemon URLs and the daemon lock. */
  local?: boolean;
  /** Injectable environment; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Base directory for relative explicit/env paths; defaults to `process.cwd()`. */
  cwd?: string;
  /** Home directory override; defaults to env HOME/USERPROFILE or `os.homedir()`. */
  homeDir?: string;
  /**
   * Profile configuration object or path to a JSON profile config. Relative
   * database paths in a file are resolved against the config file directory.
   */
  profileConfig?: UnifiedProfileConfig | string;
  /** Explicit path to a JSON profile config file. */
  profileConfigPath?: string;
  /** Alias for `profileConfigPath`. */
  profileConfigFile?: string;
  /** Select one entry from a profile config's `profiles` map. */
  profileName?: string;
  /** Daemon credential; falls back to `CORTEX_API_KEY` in the injected env. */
  apiKey?: string;
  /** Injectable fetch for deterministic daemon health probes. */
  fetchImpl?: typeof fetch;
  /** Daemon `/health` probe budget in milliseconds. */
  healthTimeoutMs?: number;
  /** `false` keeps daemon mode without performing the network probe. */
  probe?: boolean;
  /** Existing scope ids when the caller already inspected the store. */
  existingScopes?: readonly string[];
  /** Override the daemon/MCP default CPU reranker for model-role reporting. */
  defaultCpuReranker?: boolean;
  /** Optional harness label echoed on the result. */
  harness?: UnifiedCortexHarness;
}

export interface StoreFingerprint {
  /** SHA-256 digest over canonical path + inode + size + SQLite header hash. */
  digest: string;
  /** Canonical realpath (or canonicalized target path when not yet created). */
  canonicalPath: string;
  /** Filesystem inode as a decimal string, or null when missing/unsupported. */
  inode: string | null;
  /** File size in bytes as a decimal string, or null when missing. */
  size: string | null;
  /** SHA-256 of the first 100 bytes (SQLite header) or null when missing/empty. */
  headerHash: string | null;
  /** True when the store file exists on disk. */
  exists: boolean;
  /** True when the header carries the SQLite magic prefix. */
  isSqlite: boolean;
}

export interface UnifiedScopeResolution {
  /** Trimmed requested scope before alias canonicalization. */
  requested: string;
  /** Resolved scope id (`scope:private` for the canonical private alias). */
  scopeId: string;
  /** True when a bare alias was rewritten. */
  normalized: boolean;
  /** True when literal `private` and `scope:private` both exist. */
  ambiguous: boolean;
  /** Existing scope ids observed in the store, sorted. */
  existingScopes: string[];
  /** Ambiguity candidates when ambiguous; otherwise the resolved scope id. */
  candidateIds: string[];
  /** The typed `ambiguous_scope_split` diagnostic when `ambiguous` is true. */
  diagnostic?: UnifiedTargetDiagnostic;
  warnings: UnifiedTargetDiagnostic[];
  errors: UnifiedTargetDiagnostic[];
}

export interface ResolveUnifiedScopeOptions {
  /** Requested scope (defaults to bare `private`). */
  requestedScope?: string;
  /** Existing SQLite store to inspect read-only for scope ambiguity. */
  dbPath?: string;
  /** Existing scope ids when the caller already listed them. */
  existingScopes?: readonly string[];
}

export interface UnifiedModelRolesSummary {
  embedder: EmbedderDiagnostics;
  reranker: RerankerDiagnostics;
  degraded: boolean;
  effectiveMode: string;
  reason?: string;
  egressHosts: string[];
  embedConcurrency: number;
}

export interface UnifiedTargetHealth {
  status: string;
  version?: string;
  apiKeyRequired?: boolean;
  scopeCount?: number;
}

export interface UnifiedCortexTargetBase {
  /** Always true: no stored content appears in any field. */
  contentFree: true;
  harness?: UnifiedCortexHarness;
  diagnostics: UnifiedTargetDiagnostic[];
  warnings: UnifiedTargetDiagnostic[];
  errors: UnifiedTargetDiagnostic[];
}

export interface UnifiedCortexTargetSuccess extends UnifiedCortexTargetBase {
  ok: true;
  mode: UnifiedTargetMode;
  source: UnifiedTargetSource;
  /** Absolute local SQLite path (local always; daemon when advertised). */
  dbPath?: string;
  /** Normalized daemon base URL when `mode === "daemon"`. */
  daemonUrl?: string;
  scopeId: string;
  requestedScope: string;
  scope: UnifiedScopeResolution;
  existingScopes: string[];
  storeFingerprint?: StoreFingerprint;
  effectiveModelRoles?: UnifiedModelRolesSummary;
  profileConfigUsed: boolean;
  health?: UnifiedTargetHealth;
}

export interface UnifiedCortexTargetFailure extends UnifiedCortexTargetBase {
  ok: false;
  code: UnifiedTargetErrorCode;
  message: string;
  mode?: UnifiedTargetMode;
  source?: UnifiedTargetSource;
  dbPath?: string;
  daemonUrl?: string;
  scopeId?: string;
  requestedScope?: string;
  scope?: UnifiedScopeResolution;
  existingScopes?: string[];
  storeFingerprint?: StoreFingerprint;
  effectiveModelRoles?: UnifiedModelRolesSummary;
  profileConfigUsed?: boolean;
}

export type UnifiedCortexTargetResolution =
  | UnifiedCortexTargetSuccess
  | UnifiedCortexTargetFailure;

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function firstNonEmpty(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = nonEmpty(value);
    if (text !== undefined) return text;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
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
  const optionHome = nonEmpty(explicitHome);
  if (optionHome !== undefined) {
    const base = firstNonEmpty(env.HOME, env.USERPROFILE) ?? homedir();
    return resolve(expandHome(optionHome, resolve(base)));
  }
  const envHome = firstNonEmpty(env.HOME, env.USERPROFILE);
  return envHome !== undefined ? resolve(envHome) : resolve(homedir());
}

function resolveUserPath(raw: string, baseDir: string, home: string): string {
  if (raw.trim() === ":memory:") return ":memory:";
  return resolve(baseDir, expandHome(raw, home));
}

function diagnostic(
  code: UnifiedTargetDiagnosticCode,
  severity: UnifiedTargetDiagnosticSeverity,
  message: string,
  details?: Record<string, unknown>,
): UnifiedTargetDiagnostic {
  return details === undefined ? { code, severity, message } : { code, severity, message, details };
}

function listsFromDiagnostics(diagnostics: UnifiedTargetDiagnostic[]): {
  diagnostics: UnifiedTargetDiagnostic[];
  warnings: UnifiedTargetDiagnostic[];
  errors: UnifiedTargetDiagnostic[];
} {
  return {
    diagnostics,
    warnings: diagnostics.filter((entry) => entry.severity === "warning"),
    errors: diagnostics.filter((entry) => entry.severity === "error"),
  };
}

// ---------------------------------------------------------------------------
// profile config loading
// ---------------------------------------------------------------------------

interface LoadedProfileConfig {
  config: NormalizedProfileConfig;
  baseDir: string;
  used: boolean;
  diagnostics: UnifiedTargetDiagnostic[];
  error?: UnifiedTargetDiagnostic;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeProfileObject(raw: Record<string, unknown>): NormalizedProfileConfig {
  const dbPath = firstNonEmpty(
    raw.dbPath,
    raw.db,
    raw.db_path,
    raw.storePath,
    raw.store_path,
  );
  const dataDir = firstNonEmpty(raw.dataDir, raw.data_dir, raw.dir);
  const scopeId = firstNonEmpty(raw.scopeId, raw.scope_id, raw.scope);
  const daemonUrl = firstNonEmpty(raw.daemonUrl, raw.daemon_url, raw.url, raw.baseUrl, raw.base_url);
  const apiKey = firstNonEmpty(raw.apiKey, raw.api_key);
  return {
    ...(dbPath !== undefined ? { dbPath } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(scopeId !== undefined ? { scopeId } : {}),
    ...(daemonUrl !== undefined ? { daemonUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
}

function selectProfileObject(
  raw: Record<string, unknown>,
  profileName: string | undefined,
): { selected?: Record<string, unknown>; error?: string } {
  const profiles = raw.profiles;
  if (!isPlainObject(profiles)) return { selected: raw };
  const name =
    profileName ??
    firstNonEmpty(raw.activeProfile, raw.active_profile, raw.profile);
  if (name === undefined) return { selected: raw };
  const entry = profiles[name];
  if (!isPlainObject(entry)) {
    if (profileName !== undefined) {
      return { error: `profile "${name}" was not found in profile config` };
    }
    return { selected: raw };
  }
  const { profiles: _profiles, ...root } = raw;
  return { selected: { ...root, ...entry } };
}

function loadProfileConfig(
  options: ResolveUnifiedCortexTargetOptions,
  context: { cwd: string; home: string },
): LoadedProfileConfig {
  const diagnostics: UnifiedTargetDiagnostic[] = [];
  const explicitPath = firstNonEmpty(options.profileConfigPath, options.profileConfigFile);
  const source = options.profileConfig;

  let raw: unknown;
  let baseDir = context.cwd;
  let used = false;
  let path: string | undefined;

  if (explicitPath !== undefined) {
    path = resolveUserPath(explicitPath, context.cwd, context.home);
  } else if (typeof source === "string") {
    const trimmed = source.trim();
    if (trimmed.startsWith("{")) {
      try {
        raw = JSON.parse(trimmed) as unknown;
      } catch (error) {
        const entry = diagnostic(
          "profile_config_invalid",
          "error",
          `profile config JSON is invalid: ${errorMessage(error)}`,
        );
        return { config: {}, baseDir, used: false, diagnostics, error: entry };
      }
      used = true;
    } else if (trimmed.length > 0) {
      path = resolveUserPath(trimmed, context.cwd, context.home);
    }
  } else if (isPlainObject(source)) {
    raw = source;
    used = true;
  }

  if (raw === undefined && path !== undefined) {
    baseDir = dirname(path);
    if (!existsSync(path)) {
      diagnostics.push(
        diagnostic(
          "profile_config_missing",
          "warning",
          `profile config ${path} does not exist; continuing without profile settings`,
          { path },
        ),
      );
    } else {
      try {
        raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
        used = true;
      } catch (error) {
        const entry = diagnostic(
          "profile_config_invalid",
          "error",
          `profile config ${path} is not valid JSON: ${errorMessage(error)}`,
          { path },
        );
        return { config: {}, baseDir, used: false, diagnostics, error: entry };
      }
    }
  }

  if (raw === undefined) return { config: {}, baseDir, used, diagnostics };
  if (!isPlainObject(raw)) {
    const entry = diagnostic(
      "profile_config_invalid",
      "error",
      "profile config must be a JSON object",
      path !== undefined ? { path } : {},
    );
    return { config: {}, baseDir, used, diagnostics, error: entry };
  }

  const selected = selectProfileObject(raw, nonEmpty(options.profileName));
  if (selected.error !== undefined) {
    const entry = diagnostic("profile_config_invalid", "error", selected.error, {
      profile: nonEmpty(options.profileName),
      ...(path !== undefined ? { path } : {}),
    });
    return { config: {}, baseDir, used, diagnostics, error: entry };
  }

  const config = normalizeProfileObject(selected.selected ?? raw);
  return { config, baseDir, used, diagnostics };
}

// ---------------------------------------------------------------------------
// read-only SQLite scope inspection + content-free store fingerprint
// ---------------------------------------------------------------------------

interface ReadOnlySqlite {
  all(sql: string): unknown[];
  close(): void;
}

function openReadOnlySqlite(dbPath: string): ReadOnlySqlite {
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
  if (bun !== undefined) {
    attempts.push(openBun, openNode);
  } else {
    attempts.push(openNode, openBun);
  }

  const failures: string[] = [];
  let raw: unknown;
  for (const attempt of attempts) {
    try {
      raw = attempt();
      break;
    } catch (error) {
      failures.push(errorMessage(error));
    }
  }
  if (raw === undefined) {
    throw new Error(`cannot open SQLite read-only: ${failures.join("; ")}`);
  }

  const db = raw as {
    prepare?: (sql: string) => { all: () => unknown[] };
    query?: (sql: string) => { all: () => unknown[] };
    exec?: (sql: string) => void;
    close?: () => void;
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
        db.close?.();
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

/** Read scope ids without creating or mutating the database file. */
function inspectScopesReadOnly(dbPath: string): ScopeInspection {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return { scopes: [], exists: false };
  let connection: ReadOnlySqlite | undefined;
  try {
    connection = openReadOnlySqlite(dbPath);
    const tables = connection.all(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'scopes'",
    ) as Array<{ name?: unknown }>;
    if (tables.length === 0) return { scopes: [], exists: true };
    const rows = connection.all("SELECT id FROM scopes") as Array<{ id?: unknown }>;
    const scopes = rows
      .map((row) => (typeof row.id === "string" && row.id.length > 0 ? row.id : undefined))
      .filter((id): id is string => id !== undefined)
      .sort();
    return { scopes, exists: true };
  } catch (error) {
    return { scopes: [], exists: true, error: errorMessage(error) };
  } finally {
    connection?.close();
  }
}

/**
 * Canonicalize a path even when the final file does not exist yet: resolve the
 * nearest existing ancestor with realpath and re-append the missing suffix.
 */
function canonicalizePath(target: string): string {
  if (target === ":memory:") return ":memory:";
  const absolute = resolve(target);
  if (existsSync(absolute)) {
    try {
      return realpathSync.native(absolute);
    } catch {
      /* fall through to ancestor walk */
    }
  }
  const suffix: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return suffix.length === 0 ? real : join(real, ...suffix.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

const SQLITE_HEADER_BYTES = 100;
const SQLITE_MAGIC = Buffer.from("SQLite format 3\0", "utf8");

function readHeaderHash(canonicalPath: string): { headerHash: string | null; isSqlite: boolean } {
  const buffer = Buffer.alloc(SQLITE_HEADER_BYTES);
  let fd: number | undefined;
  try {
    fd = openSync(canonicalPath, "r");
    let offset = 0;
    while (offset < SQLITE_HEADER_BYTES) {
      const read = readSync(fd, buffer, offset, SQLITE_HEADER_BYTES - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    if (offset === 0) return { headerHash: null, isSqlite: false };
    const header = buffer.subarray(0, offset);
    const isSqlite =
      header.length >= SQLITE_MAGIC.length &&
      header.subarray(0, SQLITE_MAGIC.length).equals(SQLITE_MAGIC);
    return {
      headerHash: createHash("sha256").update(header).digest("hex"),
      isSqlite,
    };
  } catch {
    return { headerHash: null, isSqlite: false };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * Compute a content-free store fingerprint: canonical realpath + SQLite inode
 * and header hash, folded into a stable SHA-256 digest. Works before the file
 * exists too (canonicalizing the nearest existing ancestor), so two harnesses
 * can prove they target the same store even on first run.
 */
export function computeStoreFingerprint(dbPath: string): StoreFingerprint {
  const canonicalPath = canonicalizePath(dbPath);
  if (canonicalPath === ":memory:") {
    const digest = createHash("sha256")
      .update(JSON.stringify({ v: 1, canonicalPath, inode: null, size: null, headerHash: null, exists: false }))
      .digest("hex");
    return {
      digest,
      canonicalPath,
      inode: null,
      size: null,
      headerHash: null,
      exists: false,
      isSqlite: false,
    };
  }

  let exists = false;
  let inode: string | null = null;
  let size: string | null = null;
  try {
    const stats = statSync(canonicalPath, { bigint: true });
    exists = true;
    inode = stats.ino.toString();
    size = stats.size.toString();
  } catch {
    exists = false;
  }

  const header = exists ? readHeaderHash(canonicalPath) : { headerHash: null, isSqlite: false };
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        canonicalPath,
        inode,
        size,
        headerHash: header.headerHash,
        exists,
      }),
    )
    .digest("hex");

  return {
    digest,
    canonicalPath,
    inode,
    size,
    headerHash: header.headerHash,
    exists,
    isSqlite: header.isSqlite,
  };
}

// ---------------------------------------------------------------------------
// canonical scope resolution
// ---------------------------------------------------------------------------

function ambiguityDiagnostic(
  requested: string,
  dbPath: string | undefined,
  existingScopes: readonly string[],
): UnifiedTargetDiagnostic {
  const where = dbPath !== undefined ? `store at ${dbPath}` : "store";
  return diagnostic(
    "ambiguous_scope_split",
    "error",
    `${where} contains both literal "${UNIFIED_PRIVATE_SCOPE_LITERAL}" and canonical ` +
      `"${UNIFIED_PRIVATE_SCOPE_CANONICAL}" scopes; scope "${requested}" is ambiguous. ` +
      "Refusing to guess or merge existing data — pass an explicit scope id or reconcile the two scopes first.",
    {
      requested,
      candidates: [UNIFIED_PRIVATE_SCOPE_LITERAL, UNIFIED_PRIVATE_SCOPE_CANONICAL],
      existingScopes: [...existingScopes],
      ...(dbPath !== undefined ? { dbPath } : {}),
    },
  );
}

/**
 * Resolve one requested scope against existing store scopes.
 *
 * Bare `private` canonicalizes to `scope:private`. A legacy store with only
 * literal `private` keeps literal `private` with a warning; a store with BOTH
 * literal `private` and `scope:private` yields the typed
 * `ambiguous_scope_split` error and never merges data.
 */
export function resolveUnifiedScope(
  options: ResolveUnifiedScopeOptions = {},
): UnifiedScopeResolution {
  const warnings: UnifiedTargetDiagnostic[] = [];
  const errors: UnifiedTargetDiagnostic[] = [];
  const requested = nonEmpty(options.requestedScope) ?? UNIFIED_PRIVATE_SCOPE_LITERAL;

  let existingScopes: string[];
  if (options.existingScopes !== undefined) {
    existingScopes = [...new Set(options.existingScopes)].sort();
  } else if (options.dbPath !== undefined) {
    const inspected = inspectScopesReadOnly(options.dbPath);
    existingScopes = inspected.scopes;
    if (inspected.error !== undefined) {
      warnings.push(
        diagnostic(
          "scope_inspection_failed",
          "warning",
          `could not inspect scopes in ${options.dbPath} (${inspected.error}); applying alias rules without store inspection`,
          { dbPath: options.dbPath },
        ),
      );
    }
  } else {
    existingScopes = [];
  }

  if (requested === UNIFIED_ALL_SCOPES_WILDCARD) {
    return {
      requested,
      scopeId: UNIFIED_ALL_SCOPES_WILDCARD,
      normalized: false,
      ambiguous: false,
      existingScopes,
      candidateIds: [UNIFIED_ALL_SCOPES_WILDCARD],
      warnings,
      errors,
    };
  }

  const hasLiteralPrivate = existingScopes.includes(UNIFIED_PRIVATE_SCOPE_LITERAL);
  const hasCanonicalPrivate = existingScopes.includes(UNIFIED_PRIVATE_SCOPE_CANONICAL);
  const isPrivateAlias =
    requested === UNIFIED_PRIVATE_SCOPE_LITERAL ||
    requested === UNIFIED_PRIVATE_SCOPE_CANONICAL;

  if (isPrivateAlias && hasLiteralPrivate && hasCanonicalPrivate) {
    const ambiguity = ambiguityDiagnostic(requested, options.dbPath, existingScopes);
    errors.push(ambiguity);
    return {
      requested,
      scopeId: UNIFIED_PRIVATE_SCOPE_CANONICAL,
      normalized: requested === UNIFIED_PRIVATE_SCOPE_LITERAL,
      ambiguous: true,
      existingScopes,
      candidateIds: [UNIFIED_PRIVATE_SCOPE_LITERAL, UNIFIED_PRIVATE_SCOPE_CANONICAL],
      diagnostic: ambiguity,
      warnings,
      errors,
    };
  }

  if (requested === UNIFIED_PRIVATE_SCOPE_LITERAL) {
    if (hasLiteralPrivate) {
      warnings.push(
        diagnostic(
          "legacy_private_scope",
          "warning",
          'store has a legacy literal "private" scope; keeping "private" to avoid stranding existing data',
          { scopeId: UNIFIED_PRIVATE_SCOPE_LITERAL },
        ),
      );
      return {
        requested,
        scopeId: UNIFIED_PRIVATE_SCOPE_LITERAL,
        normalized: false,
        ambiguous: false,
        existingScopes,
        candidateIds: [UNIFIED_PRIVATE_SCOPE_LITERAL],
        warnings,
        errors,
      };
    }
    warnings.push(
      diagnostic(
        "scope_normalized",
        "info",
        'normalized bare scope "private" to canonical "scope:private"',
        { from: UNIFIED_PRIVATE_SCOPE_LITERAL, to: UNIFIED_PRIVATE_SCOPE_CANONICAL },
      ),
    );
    return {
      requested,
      scopeId: UNIFIED_PRIVATE_SCOPE_CANONICAL,
      normalized: true,
      ambiguous: false,
      existingScopes,
      candidateIds: [UNIFIED_PRIVATE_SCOPE_CANONICAL],
      warnings,
      errors,
    };
  }

  if (requested === UNIFIED_PRIVATE_SCOPE_CANONICAL) {
    if (hasLiteralPrivate && !hasCanonicalPrivate) {
      warnings.push(
        diagnostic(
          "legacy_private_scope",
          "warning",
          'store has a legacy literal "private" scope; resolving "scope:private" to it to avoid stranding existing data',
          { scopeId: UNIFIED_PRIVATE_SCOPE_LITERAL },
        ),
      );
      return {
        requested,
        scopeId: UNIFIED_PRIVATE_SCOPE_LITERAL,
        normalized: false,
        ambiguous: false,
        existingScopes,
        candidateIds: [UNIFIED_PRIVATE_SCOPE_LITERAL],
        warnings,
        errors,
      };
    }
    return {
      requested,
      scopeId: UNIFIED_PRIVATE_SCOPE_CANONICAL,
      normalized: false,
      ambiguous: false,
      existingScopes,
      candidateIds: [UNIFIED_PRIVATE_SCOPE_CANONICAL],
      warnings,
      errors,
    };
  }

  if (existingScopes.includes(requested)) {
    return {
      requested,
      scopeId: requested,
      normalized: false,
      ambiguous: false,
      existingScopes,
      candidateIds: [requested],
      warnings,
      errors,
    };
  }
  if (!requested.startsWith("scope:") && existingScopes.includes(`scope:${requested}`)) {
    warnings.push(
      diagnostic(
        "scope_normalized",
        "info",
        `normalized "${requested}" to existing scope "scope:${requested}"`,
        { from: requested, to: `scope:${requested}` },
      ),
    );
    return {
      requested,
      scopeId: `scope:${requested}`,
      normalized: true,
      ambiguous: false,
      existingScopes,
      candidateIds: [`scope:${requested}`],
      warnings,
      errors,
    };
  }
  if (requested.startsWith("scope:") && existingScopes.includes(requested.slice("scope:".length))) {
    return {
      requested,
      scopeId: requested.slice("scope:".length),
      normalized: false,
      ambiguous: false,
      existingScopes,
      candidateIds: [requested.slice("scope:".length)],
      warnings,
      errors,
    };
  }
  return {
    requested,
    scopeId: requested,
    normalized: false,
    ambiguous: false,
    existingScopes,
    candidateIds: [requested],
    warnings,
    errors,
  };
}

// ---------------------------------------------------------------------------
// daemon URL normalization, health probe, daemon lock inspection
// ---------------------------------------------------------------------------

function normalizeDaemonBaseUrl(raw: string): { url?: string; error?: string } {
  const value = raw.trim();
  if (value.length === 0) return { error: "daemon URL is empty" };
  if (value.startsWith("//")) {
    return { error: `daemon URL ${value} must start with http:// or https://` };
  }
  let withScheme: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
    withScheme = value;
  } else if (/^[^/?#\s]+:\d+(?:[/?#].*)?$/u.test(value)) {
    withScheme = `http://${value}`;
  } else if (/^[a-z][a-z0-9+.-]*:/iu.test(value)) {
    const scheme = value.slice(0, value.indexOf(":"));
    return { error: `daemon URL uses unsupported scheme "${scheme}:" (expected http/https)` };
  } else {
    withScheme = `http://${value}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return { error: `daemon URL "${raw}" is not a valid URL` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { error: `daemon URL "${raw}" must use http:// or https://` };
  }
  if (parsed.hostname.length === 0) {
    return { error: `daemon URL "${raw}" is missing a host` };
  }
  let pathname = parsed.pathname.replace(/\/+$/u, "");
  if (pathname.endsWith("/mcp")) {
    pathname = pathname.slice(0, -"/mcp".length).replace(/\/+$/u, "");
  }
  parsed.pathname = pathname.length > 0 ? pathname : "/";
  parsed.search = "";
  parsed.hash = "";
  return { url: parsed.toString().replace(/\/+$/u, "") };
}

function daemonBaseUrl(host: string, port: number): string {
  let bare = nonEmpty(host) ?? "127.0.0.1";
  if (bare.startsWith("[") && bare.endsWith("]")) bare = bare.slice(1, -1);
  const lower = bare.toLowerCase();
  if (lower === "0.0.0.0") bare = "127.0.0.1";
  else if (lower === "::" || lower === "[::]") bare = "::1";
  const formatted = bare.includes(":") ? `[${bare}]` : bare;
  return `http://${formatted}:${port}`;
}

interface DaemonLockView {
  pid: number;
  host: string;
  port: number;
  dbPath: string;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function inspectDaemonLock(dataDir: string): {
  lock?: DaemonLockView;
  diagnostic?: UnifiedTargetDiagnostic;
} {
  const path = join(dataDir, "daemon.json");
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return {
      diagnostic: diagnostic(
        "stale_daemon_lock",
        "warning",
        `ignoring unreadable daemon lock at ${path}`,
        { path },
      ),
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      diagnostic: diagnostic(
        "stale_daemon_lock",
        "warning",
        `ignoring malformed daemon lock at ${path}`,
        { path },
      ),
    };
  }
  const host = nonEmpty(parsed.host);
  const dbPath = nonEmpty(parsed.dbPath);
  const pidRaw = typeof parsed.pid === "number" ? parsed.pid : Number(parsed.pid);
  const portRaw = typeof parsed.port === "number" ? parsed.port : Number(parsed.port);
  const validPort =
    Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65_535 ? Math.trunc(portRaw) : undefined;
  const validPid =
    Number.isInteger(pidRaw) && pidRaw > 0 ? Math.trunc(pidRaw) : undefined;
  if (host === undefined || dbPath === undefined || validPid === undefined || validPort === undefined) {
    return {
      diagnostic: diagnostic(
        "stale_daemon_lock",
        "warning",
        `ignoring malformed daemon lock at ${path}`,
        { path },
      ),
    };
  }
  if (!isProcessAlive(validPid)) {
    return {
      diagnostic: diagnostic(
        "stale_daemon_lock",
        "warning",
        `ignoring stale daemon lock at ${path} (pid ${validPid} is not alive)`,
        { path, pid: validPid },
      ),
    };
  }
  return { lock: { pid: validPid, host, port: validPort, dbPath } };
}

interface DaemonProbeResult {
  health?: Record<string, unknown>;
  diagnostic?: UnifiedTargetDiagnostic;
  failureCode?: UnifiedTargetErrorCode;
  message?: string;
}

async function probeDaemonHealth(
  url: string,
  options: {
    source: UnifiedTargetSource;
    fetchImpl?: typeof fetch;
    apiKey?: string;
    timeoutMs: number;
  },
): Promise<DaemonProbeResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    const message = `daemon at ${url} cannot be probed (fetch is unavailable); refusing to fall back to a local store`;
    return {
      failureCode: "daemon_unreachable",
      message,
      diagnostic: diagnostic("daemon_unreachable", "error", message, { url, source: options.source }),
    };
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.apiKey !== undefined) headers["x-api-key"] = options.apiKey;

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
        : errorMessage(error);
    const message =
      `daemon at ${url} is unreachable (${reason}); refusing to fall back to a local store. ` +
      "Start the daemon, fix CORTEX_URL/--url, or pass --local.";
    return {
      failureCode: "daemon_unreachable",
      message,
      diagnostic: diagnostic("daemon_unreachable", "error", message, {
        url,
        source: options.source,
        reason,
      }),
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
      if (isPlainObject(parsed)) body = parsed;
    } catch {
      /* reported below */
    }
  }

  if (response.status === 401 || response.status === 403) {
    const message =
      `daemon at ${url} requires an API key; pass --api-key, set CORTEX_API_KEY, or pass --local`;
    return {
      failureCode: "daemon_auth_required",
      message,
      diagnostic: diagnostic("daemon_auth_required", "error", message, {
        url,
        source: options.source,
        status: response.status,
      }),
    };
  }
  if (!response.ok) {
    const code = nonEmpty(body?.code);
    const message =
      `daemon at ${url} answered HTTP ${response.status} on /health` +
      `${code !== undefined ? ` (${code})` : ""}; refusing to fall back to a local store.`;
    return {
      failureCode: "daemon_unreachable",
      message,
      diagnostic: diagnostic("daemon_unreachable", "error", message, {
        url,
        source: options.source,
        status: response.status,
        ...(code !== undefined ? { code } : {}),
      }),
    };
  }
  if (body === undefined) {
    const message =
      `daemon at ${url} returned a non-JSON /health response; refusing to fall back to a local store`;
    return {
      failureCode: "daemon_unreachable",
      message,
      diagnostic: diagnostic("daemon_unreachable", "error", message, {
        url,
        source: options.source,
        status: response.status,
      }),
    };
  }
  const status = typeof body.status === "string" ? body.status : undefined;
  const ok = body.ok === true;
  if (!(status === "ok" || (status === undefined && ok))) {
    const message =
      `daemon at ${url} reported status ${String(status ?? body.ok)} instead of ok; ` +
      "refusing to fall back to a local store";
    return {
      failureCode: "daemon_unreachable",
      message,
      diagnostic: diagnostic("daemon_unreachable", "error", message, {
        url,
        source: options.source,
        status: response.status,
        daemonStatus: status ?? body.ok,
      }),
    };
  }
  return { health: body };
}

// ---------------------------------------------------------------------------
// effective model roles (reuses the existing inward-facing resolver)
// ---------------------------------------------------------------------------

function resolveEffectiveModelRoles(
  env: Record<string, string | undefined>,
  defaultCpuReranker: boolean,
  diagnostics: UnifiedTargetDiagnostic[],
): UnifiedModelRolesSummary | undefined {
  try {
    const stack = resolveModelStackFromEnv(env, { defaultCpuReranker });
    const view = stack.diagnostics;
    if (view.degraded) {
      diagnostics.push(
        diagnostic(
          "model_role_degraded",
          "warning",
          `model stack degraded (${view.reason ?? "configured role fell back"}); using effective ${view.effectiveMode}`,
          {
            effectiveMode: view.effectiveMode,
            embedderMode: view.embedder.effectiveMode,
            rerankerMode: view.reranker.effectiveMode,
          },
        ),
      );
    }
    return {
      embedder: view.embedder,
      reranker: view.reranker,
      degraded: view.degraded,
      effectiveMode: view.effectiveMode,
      ...(view.reason !== undefined ? { reason: view.reason } : {}),
      egressHosts: [...stack.egressHosts].sort(),
      embedConcurrency: stack.embedConcurrency,
    };
  } catch (error) {
    diagnostics.push(
      diagnostic(
        "model_role_resolution_failed",
        "warning",
        `could not resolve effective model roles: ${errorMessage(error)}`,
      ),
    );
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// canonical target resolution
// ---------------------------------------------------------------------------

interface FailureInput {
  code: UnifiedTargetErrorCode;
  message: string;
  diagnostics: UnifiedTargetDiagnostic[];
  harness?: UnifiedCortexHarness;
  mode?: UnifiedTargetMode;
  source?: UnifiedTargetSource;
  dbPath?: string;
  daemonUrl?: string;
  scope?: UnifiedScopeResolution;
  requestedScope?: string;
  storeFingerprint?: StoreFingerprint;
  effectiveModelRoles?: UnifiedModelRolesSummary;
  profileConfigUsed?: boolean;
}

function buildFailure(input: FailureInput): UnifiedCortexTargetFailure {
  const diagnostics = [...input.diagnostics];
  if (!diagnostics.some((entry) => entry.code === input.code && entry.severity === "error")) {
    diagnostics.push(diagnostic(input.code, "error", input.message));
  }
  return {
    ok: false,
    code: input.code,
    message: input.message,
    contentFree: true,
    ...(input.harness !== undefined ? { harness: input.harness } : {}),
    ...(input.mode !== undefined ? { mode: input.mode } : {}),
    ...(input.source !== undefined ? { source: input.source } : {}),
    ...(input.dbPath !== undefined ? { dbPath: input.dbPath } : {}),
    ...(input.daemonUrl !== undefined ? { daemonUrl: input.daemonUrl } : {}),
    ...(input.scope !== undefined
      ? {
          scope: input.scope,
          scopeId: input.scope.scopeId,
          requestedScope: input.scope.requested,
          existingScopes: [...input.scope.existingScopes],
        }
      : {}),
    ...(input.scope === undefined && input.requestedScope !== undefined
      ? { requestedScope: input.requestedScope }
      : {}),
    ...(input.storeFingerprint !== undefined ? { storeFingerprint: input.storeFingerprint } : {}),
    ...(input.effectiveModelRoles !== undefined
      ? { effectiveModelRoles: input.effectiveModelRoles }
      : {}),
    ...(input.profileConfigUsed !== undefined
      ? { profileConfigUsed: input.profileConfigUsed }
      : {}),
    ...listsFromDiagnostics(diagnostics),
  };
}

function scopeFailure(
  scope: UnifiedScopeResolution,
  base: Omit<FailureInput, "code" | "message">,
): UnifiedCortexTargetFailure {
  const first = scope.errors[0];
  const code: UnifiedTargetErrorCode =
    first?.code === "ambiguous_scope_split" ? "ambiguous_scope_split" : "invalid_target";
  const message =
    first?.message ?? "scope resolution failed without an explicit diagnostic";
  return buildFailure({ ...base, code, message, scope });
}

function localPathFor(
  options: {
    dbFlag?: string;
    dirFlag?: string;
    envDb?: string;
    envDir?: string;
    profileDb?: string;
    profileDir?: string;
  },
  context: { cwd: string; home: string; profileBaseDir: string },
): { dbPath: string; source: UnifiedTargetSource } {
  if (options.dbFlag !== undefined) {
    return {
      dbPath: resolveUserPath(options.dbFlag, context.cwd, context.home),
      source: "flag",
    };
  }
  if (options.dirFlag !== undefined) {
    const dir = resolveUserPath(options.dirFlag, context.cwd, context.home);
    return { dbPath: join(dir, UNIFIED_DEFAULT_DB_FILE), source: "flag" };
  }
  if (options.envDb !== undefined) {
    return {
      dbPath: resolveUserPath(options.envDb, context.cwd, context.home),
      source: "env",
    };
  }
  if (options.envDir !== undefined) {
    const dir = resolveUserPath(options.envDir, context.cwd, context.home);
    return { dbPath: join(dir, UNIFIED_DEFAULT_DB_FILE), source: "env" };
  }
  if (options.profileDb !== undefined) {
    return {
      dbPath: resolveUserPath(options.profileDb, context.profileBaseDir, context.home),
      source: "profile",
    };
  }
  if (options.profileDir !== undefined) {
    const dir = resolveUserPath(options.profileDir, context.profileBaseDir, context.home);
    return { dbPath: join(dir, UNIFIED_DEFAULT_DB_FILE), source: "profile" };
  }
  return {
    dbPath: join(context.home, UNIFIED_DEFAULT_DATA_DIR_NAME, UNIFIED_DEFAULT_DB_FILE),
    source: "home",
  };
}

/**
 * Resolve the one canonical Cortex target shared by every surface.
 *
 * Pure with respect to the local store: never creates a database, never merges
 * scopes and never writes files. The only I/O is read-only profile config /
 * daemon-lock / SQLite inspection plus the daemon `/health` probe.
 */
export async function resolveUnifiedCortexTarget(
  options: ResolveUnifiedCortexTargetOptions = {},
): Promise<UnifiedCortexTargetResolution> {
  const env = options.env ?? process.env;
  const cwd = resolve(nonEmpty(options.cwd) ?? process.cwd());
  const home = resolveHomeDir(options.homeDir, env);
  const harness = options.harness;
  const diagnostics: UnifiedTargetDiagnostic[] = [];

  const profileLoaded = loadProfileConfig(options, { cwd, home });
  diagnostics.push(...profileLoaded.diagnostics);
  if (profileLoaded.error !== undefined) {
    return buildFailure({
      code: "profile_config_invalid",
      message: profileLoaded.error.message,
      diagnostics,
      ...(harness !== undefined ? { harness } : {}),
      profileConfigUsed: profileLoaded.used,
    });
  }
  const profile = profileLoaded.config;
  const profileConfigUsed = profileLoaded.used;

  const dbFlag = firstNonEmpty(options.dbPath, options.db);
  const dirFlag = firstNonEmpty(options.dataDir, options.dir);
  const urlFlag = firstNonEmpty(options.daemonUrl, options.url);
  const scopeFlag = firstNonEmpty(options.scopeId, options.scope);
  const localFlag = options.local === true;

  const envDb = firstNonEmpty(env.CORTEX_DB, env.CORTEX_DB_PATH);
  const envDir = nonEmpty(env.CORTEX_DATA_DIR);
  const envUrl = nonEmpty(env.CORTEX_URL);
  const envScope = firstNonEmpty(env.CORTEX_SCOPE, env.CORTEX_SCOPE_ID);

  const profileDb = nonEmpty(profile.dbPath);
  const profileDir = nonEmpty(profile.dataDir);
  const profileUrl = nonEmpty(profile.daemonUrl);
  const profileScope = nonEmpty(profile.scopeId);

  const hasProfileLocal = profileDb !== undefined || profileDir !== undefined;
  const requestedScopeEarly = firstNonEmpty(scopeFlag, envScope, profileScope);

  if (urlFlag !== undefined && (dbFlag !== undefined || dirFlag !== undefined)) {
    const message =
      "both a local target (--db/--dir) and a remote daemon (--url) were specified; pass one target kind";
    diagnostics.push(
      diagnostic("target_conflict", "error", message, {
        url: urlFlag,
        ...(dbFlag !== undefined ? { db: dbFlag } : {}),
        ...(dirFlag !== undefined ? { dir: dirFlag } : {}),
      }),
    );
    return buildFailure({
      code: "target_conflict",
      message,
      diagnostics,
      ...(harness !== undefined ? { harness } : {}),
      mode: "daemon",
      source: "flag",
      daemonUrl: urlFlag,
      ...(requestedScopeEarly !== undefined ? { requestedScope: requestedScopeEarly } : {}),
      profileConfigUsed,
    });
  }
  if (urlFlag !== undefined && localFlag) {
    const message = "both --local and a remote daemon (--url) were specified; pass one target kind";
    diagnostics.push(
      diagnostic("target_conflict", "error", message, { url: urlFlag, local: true }),
    );
    return buildFailure({
      code: "target_conflict",
      message,
      diagnostics,
      ...(harness !== undefined ? { harness } : {}),
      mode: "daemon",
      source: "flag",
      daemonUrl: urlFlag,
      profileConfigUsed,
    });
  }

  let mode: UnifiedTargetMode;
  let source: UnifiedTargetSource;
  let daemonUrlRaw: string | undefined;
  let localDbPath: string | undefined;
  let localSource: UnifiedTargetSource = "home";
  let lockDbPath: string | undefined;

  const localContext = { cwd, home, profileBaseDir: profileLoaded.baseDir };
  const localCandidate = (): { dbPath: string; source: UnifiedTargetSource } =>
    localPathFor(
      {
        ...(dbFlag !== undefined ? { dbFlag } : {}),
        ...(dirFlag !== undefined ? { dirFlag } : {}),
        ...(envDb !== undefined ? { envDb } : {}),
        ...(envDir !== undefined ? { envDir } : {}),
        ...(profileDb !== undefined ? { profileDb } : {}),
        ...(profileDir !== undefined ? { profileDir } : {}),
      },
      localContext,
    );

  if (urlFlag !== undefined) {
    mode = "daemon";
    source = "flag";
    daemonUrlRaw = urlFlag;
  } else if (localFlag) {
    mode = "local";
    if (envUrl !== undefined) {
      diagnostics.push(
        diagnostic(
          "daemon_url_ignored",
          "warning",
          `--local bypasses configured daemon ${envUrl}`,
          { url: envUrl, source: "env" },
        ),
      );
    }
    if (profileUrl !== undefined) {
      diagnostics.push(
        diagnostic(
          "daemon_url_ignored",
          "warning",
          `--local bypasses profile daemon ${profileUrl}`,
          { url: profileUrl, source: "profile" },
        ),
      );
    }
    const chosen = localCandidate();
    localDbPath = chosen.dbPath;
    localSource = chosen.source;
    source = chosen.source;
  } else if (dbFlag !== undefined || dirFlag !== undefined) {
    mode = "local";
    if (envUrl !== undefined) {
      diagnostics.push(
        diagnostic(
          "daemon_url_ignored",
          "warning",
          `explicit local target overrides CORTEX_URL=${envUrl}`,
          { url: envUrl, source: "env" },
        ),
      );
    }
    if (profileUrl !== undefined) {
      diagnostics.push(
        diagnostic(
          "daemon_url_ignored",
          "warning",
          "explicit local target overrides the profile daemon URL",
          { url: profileUrl, source: "profile" },
        ),
      );
    }
    const chosen = localCandidate();
    localDbPath = chosen.dbPath;
    localSource = chosen.source;
    source = chosen.source;
  } else if (envUrl !== undefined) {
    mode = "daemon";
    source = "env";
    daemonUrlRaw = envUrl;
    if (envDb !== undefined || envDir !== undefined || hasProfileLocal) {
      diagnostics.push(
        diagnostic(
          "daemon_preferred_over_local",
          "warning",
          `CORTEX_URL=${envUrl} is configured; preferring the daemon over local store settings`,
          {
            url: envUrl,
            ...(envDb !== undefined ? { db: envDb } : {}),
            ...(envDir !== undefined ? { dir: envDir } : {}),
            ...(hasProfileLocal ? { profileLocal: true } : {}),
          },
        ),
      );
    }
  } else if (envDb !== undefined || envDir !== undefined) {
    mode = "local";
    if (profileUrl !== undefined) {
      diagnostics.push(
        diagnostic(
          "daemon_url_ignored",
          "warning",
          "environment local store settings override the profile daemon URL",
          { url: profileUrl, source: "profile" },
        ),
      );
    }
    const chosen = localCandidate();
    localDbPath = chosen.dbPath;
    localSource = chosen.source;
    source = chosen.source;
  } else if (profileUrl !== undefined) {
    mode = "daemon";
    source = "profile";
    daemonUrlRaw = profileUrl;
    if (hasProfileLocal) {
      diagnostics.push(
        diagnostic(
          "daemon_preferred_over_local",
          "warning",
          "profile config names a daemon URL; preferring the daemon over the profile local store",
          { url: profileUrl, source: "profile" },
        ),
      );
    }
  } else if (hasProfileLocal) {
    mode = "local";
    const chosen = localCandidate();
    localDbPath = chosen.dbPath;
    localSource = chosen.source;
    source = chosen.source;
  } else {
    const lockInspection = inspectDaemonLock(join(home, UNIFIED_DEFAULT_DATA_DIR_NAME));
    if (lockInspection.diagnostic !== undefined) diagnostics.push(lockInspection.diagnostic);
    if (lockInspection.lock !== undefined) {
      mode = "daemon";
      source = "daemon-lock";
      daemonUrlRaw = daemonBaseUrl(lockInspection.lock.host, lockInspection.lock.port);
      lockDbPath = resolveUserPath(lockInspection.lock.dbPath, cwd, home);
    } else {
      mode = "local";
      const chosen = localCandidate();
      localDbPath = chosen.dbPath;
      localSource = chosen.source;
      source = chosen.source;
    }
  }

  const effectiveModelRoles = resolveEffectiveModelRoles(
    env,
    options.defaultCpuReranker ?? mode === "daemon",
    diagnostics,
  );

  if (mode === "local") {
    const dbPath = localDbPath ?? join(home, UNIFIED_DEFAULT_DATA_DIR_NAME, UNIFIED_DEFAULT_DB_FILE);
    const storeFingerprint = computeStoreFingerprint(dbPath);
    const requestedScope =
      requestedScopeEarly ?? UNIFIED_PRIVATE_SCOPE_LITERAL;
    const scope = resolveUnifiedScope({
      requestedScope,
      ...(options.existingScopes !== undefined
        ? { existingScopes: options.existingScopes }
        : { dbPath }),
    });
    diagnostics.push(...scope.warnings, ...scope.errors);
    if (scope.errors.length > 0) {
      return scopeFailure(scope, {
        diagnostics,
        ...(harness !== undefined ? { harness } : {}),
        mode,
        source: source === "home" ? "home" : localSource,
        dbPath,
        storeFingerprint,
        ...(effectiveModelRoles !== undefined ? { effectiveModelRoles } : {}),
        profileConfigUsed,
      });
    }
    return {
      ok: true,
      mode,
      source: source === "home" ? "home" : localSource,
      dbPath,
      scopeId: scope.scopeId,
      requestedScope: scope.requested,
      scope,
      existingScopes: [...scope.existingScopes],
      storeFingerprint,
      ...(effectiveModelRoles !== undefined ? { effectiveModelRoles } : {}),
      profileConfigUsed,
      contentFree: true,
      ...(harness !== undefined ? { harness } : {}),
      ...listsFromDiagnostics(diagnostics),
    };
  }

  const normalizedUrl = normalizeDaemonBaseUrl(daemonUrlRaw ?? "");
  if (normalizedUrl.url === undefined) {
    const message = normalizedUrl.error ?? "daemon URL is invalid";
    diagnostics.push(
      diagnostic("invalid_daemon_url", "error", message, {
        ...(daemonUrlRaw !== undefined ? { rawUrl: daemonUrlRaw } : {}),
      }),
    );
    return buildFailure({
      code: "invalid_daemon_url",
      message,
      diagnostics,
      ...(harness !== undefined ? { harness } : {}),
      mode: "daemon",
      source,
      ...(daemonUrlRaw !== undefined ? { daemonUrl: daemonUrlRaw } : {}),
      ...(requestedScopeEarly !== undefined ? { requestedScope: requestedScopeEarly } : {}),
      ...(effectiveModelRoles !== undefined ? { effectiveModelRoles } : {}),
      profileConfigUsed,
    });
  }
  const daemonUrl = normalizedUrl.url;

  const apiKey =
    nonEmpty(options.apiKey) ??
    nonEmpty(env.CORTEX_API_KEY) ??
    nonEmpty(profile.apiKey);

  let health: Record<string, unknown> | undefined;
  if (options.probe !== false) {
    const timeoutMs =
      options.healthTimeoutMs ?? (source === "daemon-lock" ? 1500 : 1000);
    const probe = await probeDaemonHealth(daemonUrl, {
      source,
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(apiKey !== undefined ? { apiKey } : {}),
      timeoutMs,
    });
    if (probe.diagnostic !== undefined) diagnostics.push(probe.diagnostic);
    if (probe.failureCode !== undefined || probe.health === undefined) {
      const code = probe.failureCode ?? "daemon_unreachable";
      const message =
        probe.message ?? `daemon at ${daemonUrl} is unreachable; refusing to fall back to a local store`;
      return buildFailure({
        code,
        message,
        diagnostics,
        ...(harness !== undefined ? { harness } : {}),
        mode: "daemon",
        source,
        daemonUrl,
        ...(requestedScopeEarly !== undefined ? { requestedScope: requestedScopeEarly } : {}),
        ...(effectiveModelRoles !== undefined ? { effectiveModelRoles } : {}),
        profileConfigUsed,
      });
    }
    health = probe.health;
  }

  const advertisedStore = firstNonEmpty(health?.storePath, health?.dbPath);
  const dbPath =
    advertisedStore !== undefined
      ? resolveUserPath(advertisedStore, cwd, home)
      : lockDbPath;
  const storeFingerprint = dbPath !== undefined ? computeStoreFingerprint(dbPath) : undefined;
  const requestedScope =
    requestedScopeEarly ??
    nonEmpty(health?.scope) ??
    UNIFIED_PRIVATE_SCOPE_LITERAL;
  const scope = resolveUnifiedScope({
    requestedScope,
    ...(options.existingScopes !== undefined
      ? { existingScopes: options.existingScopes }
      : dbPath !== undefined
        ? { dbPath }
        : {}),
  });
  diagnostics.push(...scope.warnings, ...scope.errors);

  if (scope.errors.length > 0) {
    return scopeFailure(scope, {
      diagnostics,
      ...(harness !== undefined ? { harness } : {}),
      mode: "daemon",
      source,
      daemonUrl,
      ...(dbPath !== undefined ? { dbPath } : {}),
      ...(storeFingerprint !== undefined ? { storeFingerprint } : {}),
      ...(effectiveModelRoles !== undefined ? { effectiveModelRoles } : {}),
      profileConfigUsed,
    });
  }

  const healthSummary: UnifiedTargetHealth | undefined =
    health !== undefined
      ? {
          status: nonEmpty(health.status) ?? (health.ok === true ? "ok" : "unknown"),
          ...(nonEmpty(health.version) !== undefined
            ? { version: nonEmpty(health.version) as string }
            : {}),
          ...(typeof health.apiKeyRequired === "boolean"
            ? { apiKeyRequired: health.apiKeyRequired }
            : {}),
          ...(typeof health.scopes === "number" && Number.isFinite(health.scopes)
            ? { scopeCount: health.scopes }
            : {}),
        }
      : undefined;

  return {
    ok: true,
    mode: "daemon",
    source,
    ...(dbPath !== undefined ? { dbPath } : {}),
    daemonUrl,
    scopeId: scope.scopeId,
    requestedScope: scope.requested,
    scope,
    existingScopes: [...scope.existingScopes],
    ...(storeFingerprint !== undefined ? { storeFingerprint } : {}),
    ...(effectiveModelRoles !== undefined ? { effectiveModelRoles } : {}),
    ...(healthSummary !== undefined ? { health: healthSummary } : {}),
    profileConfigUsed,
    contentFree: true,
    ...(harness !== undefined ? { harness } : {}),
    ...listsFromDiagnostics(diagnostics),
  };
}

/**
 * Content-free single-line target summary for logs and doctor output. Accepts
 * a successful or failed resolution; never contains stored record content.
 */
export function formatUnifiedTargetDiagnostic(
  result: UnifiedCortexTargetResolution,
): string {
  const headings: string[] = [];
  if (result.mode !== undefined) headings.push(`mode=${result.mode}`);
  if (result.source !== undefined) headings.push(`source=${result.source}`);
  if (result.dbPath !== undefined) headings.push(`db=${result.dbPath}`);
  if (result.daemonUrl !== undefined) headings.push(`daemon=${result.daemonUrl}`);
  if (result.scopeId !== undefined) headings.push(`scope=${result.scopeId}`);
  if (result.storeFingerprint !== undefined) {
    headings.push(`fingerprint=${result.storeFingerprint.digest}`);
  }
  const lines = [`target: ${headings.join(" ")}`];
  for (const entry of result.diagnostics) {
    lines.push(`${entry.severity} ${entry.code}: ${entry.message}`);
  }
  lines.push(`result: ${result.ok ? "ok" : `fail(${result.code})`}`);
  return lines.join("\n");
}
