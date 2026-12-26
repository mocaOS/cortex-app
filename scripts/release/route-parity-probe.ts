#!/usr/bin/env bun
/**
 * Black-box installed route parity probe (Spec 24 §3.1).
 *
 * Runs the same synthetic token through the five installed surfaces in
 * disposable homes and two distinct project working directories:
 *
 *   cli           `cortex` one-shot commands (`--local`, explicit/ambient paths)
 *   daemon-http   `cortex serve` REST `/v1/record` + `/v1/recall` + `/health`
 *   daemon-mcp    `cortex serve` Streamable HTTP `/mcp` (`cortex_record`/`cortex_recall`)
 *   standalone-mcp `packages/mcp/src/cli.ts --transport stdio` (the eight verbs)
 *   embedded      `CortexEngine` opened directly from `@mocaos/cortex-core`
 *
 * Every subprocess receives an `env -i`-style allowlist (`HOME`, `TMPDIR`,
 * `PATH`, `LANG`, `TZ`, `NO_COLOR`) plus explicit `CORTEX_*` overrides, so no
 * ambient store, key, daemon URL or user database can leak into the probe.
 *
 * The report schema is `cortex/route-parity-probe@1`. It is intentionally
 * content-free: it records resolved store paths, observed scope ids, active
 * embedder/reranker ids, `stats.reranked`, `rerank_ms`, status, item count and
 * content-free visibility booleans. Neither raw user text, the synthetic
 * token, query strings nor secrets appear in the report.
 *
 * Positive control: with one explicit shared store and `scope:private`, every
 * surface records a unique synthetic token and every reader sees every write,
 * while default and calibrated recall find the control token.
 *
 * Negative/diagnostic controls detect:
 *   - store divergence across the two project working directories and defaults
 *   - literal `private` vs canonical `scope:private` scope-spelling drift
 *   - a silent rerank no-op when a reranker is configured (`stats.reranked` false)
 *
 * No product repairs live here.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CortexEngine,
  CpuCrossFeatureReranker,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type Reranker,
} from "@mocaos/cortex-core";

export const ROUTE_PARITY_PROBE_SCHEMA = "cortex/route-parity-probe@1";

export const PROBE_SURFACES = [
  "cli",
  "daemon-http",
  "daemon-mcp",
  "standalone-mcp",
  "embedded",
] as const;

export const PROBE_CWDS = ["a", "b"] as const;

export const PROBE_SCOPE_ID = DEFAULT_PRIVATE_SCOPE_ID;
export const PROBE_SOURCE_URI = "probe://route-parity";
export const DEFAULT_CALIBRATED_MIN_RELEVANCE = 0.02;
export const PROBE_RECALL_K = 20;

export const PROBE_ENV_ALLOWLIST = [
  "HOME",
  "TMPDIR",
  "PATH",
  "LANG",
  "TZ",
  "NO_COLOR",
] as const;

export type ProbeSurface = (typeof PROBE_SURFACES)[number];
export type ProbeCwd = (typeof PROBE_CWDS)[number];
export type ProbeScenario = "positive" | "default-cwd" | "scope-drift";
export type RecallMode = "default" | "calibrated";

type JsonObject = Record<string, unknown>;

export interface ProbeCommand {
  command: string;
  args?: readonly string[];
}

export interface ProbeDiagnostic {
  code:
    | "store_divergence"
    | "cwd_store_divergence"
    | "scope_spelling_drift"
    | "scope_mismatch"
    | "rerank_inactive"
    | "embedder_mismatch"
    | "reranker_mismatch"
    | "calibrated_threshold_unapplied"
    | "write_not_visible"
    | "surface_error"
    | "env_not_isolated"
    | "content_leak"
    | "positive_control_failed"
    | "target_mismatch";
  severity: "info" | "warning" | "error";
  message: string;
  scenario?: ProbeScenario;
  surface?: ProbeSurface;
  cwd?: ProbeCwd;
  mode?: RecallMode;
  details?: Record<string, string | number | boolean | null | string[]>;
}

export interface SurfaceTarget {
  scenario: ProbeScenario;
  surface: ProbeSurface;
  cwd: ProbeCwd;
  cwdPath: string;
  resolvedDbPath: string | null;
  dbPathSource: "observed" | "configured" | "derived" | "unknown";
  scopeIds: string[];
  embedderId: string | null;
  rerankerId: string | null;
  rerankConfigured: boolean;
  error?: string;
}

export interface WriteDiagnostics {
  scenario: ProbeScenario;
  surface: ProbeSurface;
  cwd: ProbeCwd;
  resolvedDbPath: string | null;
  scopeIdsObserved: string[];
  recorded: boolean;
  error?: string;
}

export interface RecallStatsDiagnostics {
  reranked: boolean;
  rerankMs: number;
  fusedCandidates: number;
  abstained: boolean;
  elapsedMs: number;
}

export interface RecallDiagnostics {
  scenario: ProbeScenario;
  surface: ProbeSurface;
  cwd: ProbeCwd;
  mode: RecallMode;
  resolvedDbPath: string | null;
  scopeIdsObserved: string[];
  embedderId: string | null;
  rerankerId: string | null;
  rerankConfigured: boolean;
  requestedRerank: boolean;
  calibratedThresholdRequested: number | null;
  calibratedThresholdSent: boolean;
  status: string | null;
  itemCount: number;
  tokenPresent: boolean;
  stats: RecallStatsDiagnostics;
  error?: string;
}

export interface VisibilityPair {
  scenario: ProbeScenario;
  writer: { surface: ProbeSurface; cwd: ProbeCwd };
  reader: { surface: ProbeSurface; cwd: ProbeCwd };
  writerDbPath: string | null;
  readerDbPath: string | null;
  sameStore: boolean;
  visible: boolean;
  readerStatus: string | null;
  readerItemCount: number;
  error?: string;
}

export interface ProbeCheck {
  id: string;
  pass: boolean;
  detail?: string;
}

export interface ScopeSpellingResult {
  detected: boolean;
  observed: string[];
  literalPrivate: string[];
  canonicalPrivate: string[];
}

export interface RerankInactiveFinding {
  scenario: ProbeScenario;
  surface: ProbeSurface;
  cwd: ProbeCwd;
  mode: RecallMode;
  status: string | null;
  itemCount: number;
  fusedCandidates: number;
  rerankerId: string | null;
  requestedRerank: boolean;
  rerankConfigured: boolean;
  reranked: boolean;
  rerankMs: number;
}

export interface RerankActivityResult {
  configured: boolean;
  considered: number;
  inactive: RerankInactiveFinding[];
  detected: boolean;
}

export interface SurfaceTargetComparison {
  resolvedDbPaths: string[];
  storeDivergent: boolean;
  expectedStoreMismatch: boolean;
  divergentCwds: boolean;
  scopeIds: string[];
  literalPrivate: string[];
  canonicalPrivate: string[];
  scopeSpellingDrift: boolean;
  expectedScopeMissing: boolean;
  embedderIds: string[];
  embedderMismatch: boolean;
  rerankerIds: string[];
  rerankerMismatch: boolean;
  rerankInactive: RerankActivityResult;
  diagnostics: ProbeDiagnostic[];
}

export interface CompareSurfaceTargetsOptions {
  expectedDbPath?: string;
  expectedScopeId?: string;
  recalls?: readonly RecallDiagnostics[];
  configuredReranker?: boolean;
}

export interface PositiveControlResult {
  pass: boolean;
  tokenDigest: string;
  checks: ProbeCheck[];
  comparison: SurfaceTargetComparison;
}

export interface StoreDivergenceControl {
  detected: boolean;
  comparison: SurfaceTargetComparison;
  targets: SurfaceTarget[];
  visibility: VisibilityPair[];
}

export interface ScopeSpellingDriftControl {
  detected: boolean;
  observedScopeIds: string[];
  literalPrivatePresent: boolean;
  canonicalPrivatePresent: boolean;
  target: SurfaceTarget | null;
  writeOk: boolean;
  visibleLiteral: boolean;
  visibleCanonical: boolean;
  checks: ProbeCheck[];
}

export interface RerankActivityControl {
  detected: boolean;
  configured: boolean;
  observations: Array<{
    scenario: ProbeScenario;
    surface: ProbeSurface;
    cwd: ProbeCwd;
    mode: RecallMode;
    requestedRerank: boolean;
    rerankConfigured: boolean;
    reranked: boolean;
    rerankMs: number;
    status: string | null;
    itemCount: number;
  }>;
  inactive: RerankInactiveFinding[];
}

export interface NegativeControlResult {
  storeDivergence: StoreDivergenceControl;
  scopeSpellingDrift: ScopeSpellingDriftControl;
  rerankInactive: RerankActivityControl;
  checks: ProbeCheck[];
  passed: boolean;
}

export interface ContentFreeValidation {
  pass: boolean;
  violations: string[];
}

export interface RouteParityProbeIsolation {
  root: string;
  home: string;
  tmpDir: string;
  cwds: Record<ProbeCwd, string>;
  envKeys: string[];
  allowlistedEnv: boolean;
  zeroRealUserDb: boolean;
}

export interface ProbeReport {
  schema: typeof ROUTE_PARITY_PROBE_SCHEMA;
  probeId: string;
  generatedAt: string;
  isolated: RouteParityProbeIsolation;
  settings: {
    surfaces: ProbeSurface[];
    cwds: ProbeCwd[];
    expectedScopeId: string;
    calibratedMinRelevance: number;
    configuredReranker: boolean;
    rerankEnv: string | null;
  };
  tokenDigest: string;
  targets: SurfaceTarget[];
  writes: WriteDiagnostics[];
  recall: RecallDiagnostics[];
  visibility: VisibilityPair[];
  controls: {
    positive: PositiveControlResult;
    negative: NegativeControlResult;
  };
  diagnostics: ProbeDiagnostic[];
  checks: ProbeCheck[];
  contentFree: boolean;
  contentFreeValidation: ContentFreeValidation;
  measurementValid: boolean;
  ok: boolean;
}

// ---------------------------------------------------------------------------
// Driver seam (default = real processes; tests inject a memory driver)
// ---------------------------------------------------------------------------

export interface ProbeDriverOpenSpec {
  scenario: ProbeScenario;
  surface: ProbeSurface;
  cwd: ProbeCwd;
  cwdPath: string;
  home: string;
  tmpDir: string;
  env: Record<string, string>;
  dataDir?: string;
  dbPath?: string;
  scopeId?: string;
  rerankConfigured: boolean;
  timeoutMs: number;
}

export interface ProbeRecordRequest {
  token: string;
  scopeId: string;
}

export interface ProbeRecallRequest {
  query: string;
  token: string;
  scopeId: string;
  mode: RecallMode;
  calibratedMinRelevance: number;
  k: number;
  requestedRerank: boolean;
}

export interface ProbeRecordResult {
  ok: boolean;
  resolvedDbPath: string | null;
  scopeIdsObserved: string[];
  error?: string;
}

export interface ProbeRecallResult {
  resolvedDbPath: string | null;
  status: string | null;
  itemCount: number;
  tokenPresent: boolean;
  reranked: boolean;
  rerankMs: number;
  fusedCandidates: number;
  abstained: boolean;
  elapsedMs: number;
  embedderId: string | null;
  scopeIdsObserved: string[];
  calibratedThresholdSent: boolean;
  error?: string;
}

export interface ProbeSession {
  target(): Promise<SurfaceTarget>;
  record(request: ProbeRecordRequest): Promise<ProbeRecordResult>;
  recall(request: ProbeRecallRequest): Promise<ProbeRecallResult>;
  close?(): Promise<void>;
}

export interface ProbeDriver {
  open(spec: ProbeDriverOpenSpec): Promise<ProbeSession>;
  cleanup?(): Promise<void>;
}

export interface RunRouteParityProbeOptions {
  tmpRoot?: string;
  cli?: ProbeCommand;
  mcp?: ProbeCommand;
  envOverrides?: Record<string, string>;
  configuredReranker?: boolean;
  calibratedMinRelevance?: number;
  surfaces?: readonly ProbeSurface[];
  timeoutMs?: number;
  token?: string;
  probeId?: string;
  keepTemp?: boolean;
  driver?: ProbeDriver;
}

// ---------------------------------------------------------------------------
// Small content-free helpers
// ---------------------------------------------------------------------------

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function uniqueStrings(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizePathValue(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (trimmed === ":memory:") return ":memory:";
  return resolve(trimmed);
}

function parseJsonValue(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function parseLastJsonRecord(stdout: string): JsonObject | undefined {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = parseJsonValue(lines[index] as string);
    if (isObject(parsed)) return parsed;
  }
  return undefined;
}

function commandArgs(command: ProbeCommand, extra: readonly string[]): string[] {
  return [...(command.args ?? []), ...extra];
}

function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function defaultBunBinary(): string {
  const bun = (globalThis as { Bun?: unknown }).Bun;
  if (bun !== undefined) return process.execPath;
  const envBun = process.env.CORTEX_BUN?.trim();
  if (envBun) return envBun;
  return "bun";
}

function defaultCliCommand(): ProbeCommand {
  return {
    command: defaultBunBinary(),
    args: [join(repoRoot(), "packages", "cli", "src", "bin.ts")],
  };
}

function defaultMcpCommand(): ProbeCommand {
  return {
    command: defaultBunBinary(),
    args: [join(repoRoot(), "packages", "mcp", "src", "cli.ts")],
  };
}

/** `env -i`-style environment allowlist; ambient CORTEX_* never leaks. */
export function sanitizedProbeEnv(input: {
  home: string;
  tmpDir: string;
  path?: string;
  overrides?: Record<string, string | undefined>;
}): Record<string, string> {
  const env: Record<string, string> = {
    HOME: input.home,
    TMPDIR: input.tmpDir,
    PATH: input.path ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
  };
  for (const [key, value] of Object.entries(input.overrides ?? {})) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function isSecretKeyName(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/gu, "");
  return (
    normalized === "privatekey" ||
    normalized === "privatekeypem" ||
    normalized === "secret" ||
    normalized === "password" ||
    normalized === "passphrase" ||
    normalized === "apikey"
  );
}

function secretEnvValues(overrides: Record<string, string | undefined> | undefined): string[] {
  const values: string[] = [];
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (typeof value !== "string" || value.length < 4) continue;
    const lower = key.toLowerCase();
    if (
      lower.includes("api_key") ||
      lower.includes("apikey") ||
      lower.includes("secret") ||
      lower.includes("password") ||
      lower.includes("passphrase") ||
      lower.includes("token")
    ) {
      values.push(value);
    }
  }
  return values;
}

/** Redact forbidden probe values, PEM blocks and API-key-like tokens. */
export function sanitizeDiagnosticText(
  value: string | undefined,
  forbidden: readonly string[] = [],
): string | undefined {
  if (value === undefined) return undefined;
  let output = value
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/gu,
      "[redacted-private-key]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/giu, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gu, "[redacted-key]");
  for (const raw of forbidden) {
    if (raw.length >= 4) output = output.split(raw).join("[redacted]");
  }
  output = output.replace(/\s+/gu, " ").trim();
  if (output.length === 0) return undefined;
  return output.length > 240 ? `${output.slice(0, 237)}...` : output;
}

function collectScopeValue(target: Set<string>, raw: unknown): void {
  if (typeof raw === "string" && raw.trim().length > 0) {
    target.add(raw.trim());
    return;
  }
  if (isObject(raw)) {
    collectScopeValue(target, raw.id ?? raw.scopeId ?? raw.scope_id);
  }
}

function collectScopeIds(body: JsonObject | undefined): string[] {
  const ids = new Set<string>();
  if (!body) return [];
  collectScopeValue(ids, body.scope);
  collectScopeValue(ids, body.scopeId);
  collectScopeValue(ids, body.scope_id);
  if (isObject(body.stats)) {
    collectScopeValue(ids, body.stats.scopeId);
    collectScopeValue(ids, body.stats.scope_id);
    const statsScopes = body.stats.scopesQueried ?? body.stats.scopes_queried;
    if (Array.isArray(statsScopes)) for (const entry of statsScopes) collectScopeValue(ids, entry);
  }
  const scopesQueried = body.scopesQueried ?? body.scopes_queried;
  if (Array.isArray(scopesQueried)) {
    for (const entry of scopesQueried) collectScopeValue(ids, entry);
  }
  const facets = body.scopeFacets ?? body.scope_facets;
  if (Array.isArray(facets)) {
    for (const entry of facets) {
      if (isObject(entry)) collectScopeValue(ids, entry.scopeId ?? entry.scope_id);
    }
  }
  if (Array.isArray(body.items)) {
    for (const item of body.items) {
      if (!isObject(item)) continue;
      collectScopeValue(ids, item.scopeId ?? item.scope_id ?? item.scope);
    }
  }
  return [...ids];
}

function collectScopeListIds(body: JsonObject | undefined): string[] {
  if (!body || !Array.isArray(body.scopes)) return [];
  const ids: string[] = [];
  for (const scope of body.scopes) {
    if (isObject(scope) && typeof scope.id === "string") ids.push(scope.id);
    else if (typeof scope === "string") ids.push(scope);
  }
  return uniqueStrings(ids);
}

function itemTexts(body: JsonObject): string[] {
  const texts: string[] = [];
  const items = Array.isArray(body.items) ? body.items : [];
  for (const item of items) {
    if (!isObject(item)) continue;
    for (const key of ["content", "text", "excerpt", "summary"] as const) {
      const value = item[key];
      if (typeof value === "string") texts.push(value);
    }
  }
  for (const key of ["fencedContext", "fenced_context"] as const) {
    const value = body[key];
    if (typeof value === "string") texts.push(value);
  }
  return texts;
}

function parseRecallBody(
  body: JsonObject | undefined,
  input: {
    token: string;
    fallbackScopeId?: string;
    calibratedThresholdSent: boolean;
    embedderIdFallback?: string | null;
  },
): Omit<ProbeRecallResult, "resolvedDbPath" | "error"> {
  if (!body) {
    return {
      status: null,
      itemCount: 0,
      tokenPresent: false,
      reranked: false,
      rerankMs: 0,
      fusedCandidates: 0,
      abstained: false,
      elapsedMs: 0,
      embedderId: input.embedderIdFallback ?? null,
      scopeIdsObserved: input.fallbackScopeId ? [input.fallbackScopeId] : [],
      calibratedThresholdSent: input.calibratedThresholdSent,
    };
  }
  const stats = isObject(body.stats) ? body.stats : {};
  const items = Array.isArray(body.items) ? body.items.filter(isObject) : [];
  const status = typeof body.status === "string" ? body.status : null;
  const reranked = stats.reranked === true;
  const rerankMs = num(stats.rerankMs) ?? num(stats.rerank_ms) ?? 0;
  const fusedCandidates =
    num(stats.fusedCandidates) ??
    num(stats.fused_candidates) ??
    num(stats.fused) ??
    num(stats.candidates) ??
    items.length;
  const abstained = stats.abstained === true || status === "nothing_known";
  const elapsedMs = num(stats.elapsedMs) ?? num(stats.latency_ms) ?? num(stats.elapsed_ms) ?? 0;
  const embedderId =
    str(stats.embedder_id) ?? str(stats.embedderId) ?? input.embedderIdFallback ?? null;
  const scopeIdsObserved = collectScopeIds(body);
  if (scopeIdsObserved.length === 0 && input.fallbackScopeId) {
    scopeIdsObserved.push(input.fallbackScopeId);
  }
  const tokenPresent = itemTexts(body).some((text) => text.includes(input.token));
  return {
    status,
    itemCount: items.length,
    tokenPresent,
    reranked,
    rerankMs,
    fusedCandidates,
    abstained,
    elapsedMs,
    embedderId,
    scopeIdsObserved,
    calibratedThresholdSent: input.calibratedThresholdSent,
  };
}

// ---------------------------------------------------------------------------
// Pure comparisons and diagnostic detectors
// ---------------------------------------------------------------------------

export function detectScopeSpellingDrift(scopeIds: readonly string[]): ScopeSpellingResult {
  const observed = uniqueStrings(scopeIds);
  const literalPrivate = observed.filter((id) => id === "private");
  const canonicalPrivate = observed.filter((id) => id === PROBE_SCOPE_ID);
  return {
    detected: literalPrivate.length > 0,
    observed,
    literalPrivate,
    canonicalPrivate,
  };
}

export function detectRerankInactive(
  observations: readonly RecallDiagnostics[],
  options: { configuredReranker?: boolean } = {},
): RerankActivityResult {
  const inactive: RerankInactiveFinding[] = [];
  let considered = 0;
  for (const observation of observations) {
    const configured =
      observation.rerankConfigured ||
      options.configuredReranker === true ||
      observation.rerankerId !== null;
    const hadCandidates =
      observation.itemCount > 0 || observation.stats.fusedCandidates > 0;
    if (
      observation.requestedRerank &&
      configured &&
      observation.status !== "nothing_known" &&
      hadCandidates
    ) {
      considered += 1;
      if (observation.stats.reranked !== true) {
        inactive.push({
          scenario: observation.scenario,
          surface: observation.surface,
          cwd: observation.cwd,
          mode: observation.mode,
          status: observation.status,
          itemCount: observation.itemCount,
          fusedCandidates: observation.stats.fusedCandidates,
          rerankerId: observation.rerankerId,
          requestedRerank: observation.requestedRerank,
          rerankConfigured: configured,
          reranked: observation.stats.reranked,
          rerankMs: observation.stats.rerankMs,
        });
      }
    }
  }
  return {
    configured:
      options.configuredReranker === true ||
      observations.some(
        (observation) => observation.rerankConfigured || observation.rerankerId !== null,
      ),
    considered,
    inactive,
    detected: inactive.length > 0,
  };
}

export function compareSurfaceTargets(
  targets: readonly SurfaceTarget[],
  options: CompareSurfaceTargetsOptions = {},
): SurfaceTargetComparison {
  const diagnostics: ProbeDiagnostic[] = [];

  const normalizedDbPaths = uniqueStrings(
    targets
      .map((target) => normalizePathValue(target.resolvedDbPath))
      .filter((path): path is string => path !== null),
  );
  const expectedDbPath = normalizePathValue(options.expectedDbPath);
  const expectedStoreMismatch =
    expectedDbPath !== null &&
    targets.some((target) => {
      const observed = normalizePathValue(target.resolvedDbPath);
      return observed === null || observed !== expectedDbPath;
    });
  const storeDivergent = normalizedDbPaths.length > 1;
  if (storeDivergent) {
    diagnostics.push({
      code: "store_divergence",
      severity: "warning",
      message: `surfaces resolved to ${normalizedDbPaths.length} distinct stores`,
      details: { resolvedDbPaths: normalizedDbPaths },
    });
  }
  if (expectedStoreMismatch) {
    diagnostics.push({
      code: "store_divergence",
      severity: "warning",
      message: "a surface did not resolve the expected explicit store",
      details: {
        reason: "expected_store_mismatch",
        expectedDbPath,
        resolvedDbPaths: normalizedDbPaths,
      },
    });
  }

  const bySurfaceAndCwd = new Map<string, Map<ProbeCwd, string>>();
  for (const target of targets) {
    const path = normalizePathValue(target.resolvedDbPath);
    if (path === null) continue;
    const group = `${target.scenario}:${target.surface}`;
    const byCwd = bySurfaceAndCwd.get(group) ?? new Map<ProbeCwd, string>();
    byCwd.set(target.cwd, path);
    bySurfaceAndCwd.set(group, byCwd);
  }
  let divergentCwds = false;
  for (const [group, byCwd] of bySurfaceAndCwd) {
    const a = byCwd.get("a");
    const b = byCwd.get("b");
    if (a !== undefined && b !== undefined && a !== b) {
      divergentCwds = true;
      diagnostics.push({
        code: "cwd_store_divergence",
        severity: "warning",
        message: "same surface resolved different stores from the two project working directories",
        details: { group, cwdA: a, cwdB: b },
      });
    }
  }

  const scopeIds = uniqueStrings([
    ...targets.flatMap((target) => target.scopeIds),
    ...(options.recalls ?? []).flatMap((recall) => recall.scopeIdsObserved),
  ]);
  const scopeSpelling = detectScopeSpellingDrift(scopeIds);
  const expectedScopeMissing =
    options.expectedScopeId !== undefined &&
    targets.some(
      (target) =>
        target.scopeIds.length > 0 && !target.scopeIds.includes(options.expectedScopeId as string),
    );
  if (scopeSpelling.detected) {
    diagnostics.push({
      code: "scope_spelling_drift",
      severity: "warning",
      message: "literal `private` scope observed alongside or instead of `scope:private`",
      details: {
        literalPrivate: scopeSpelling.literalPrivate,
        canonicalPrivate: scopeSpelling.canonicalPrivate,
      },
    });
  }
  if (expectedScopeMissing) {
    diagnostics.push({
      code: "scope_mismatch",
      severity: "warning",
      message: "a surface did not observe the expected canonical scope id",
      details: {
        expectedScopeId: options.expectedScopeId ?? null,
        observedScopeIds: scopeIds,
      },
    });
  }

  const allEmbedderMarkers = targets.map((target) => target.embedderId).concat(
    (options.recalls ?? []).map((recall) => recall.embedderId),
  );
  const embedderIds = uniqueStrings(
    allEmbedderMarkers.filter((value): value is string => value !== null),
  );
  const anyEmbedderMissing = allEmbedderMarkers.some((value) => value === null);
  const embedderMismatch =
    embedderIds.length > 1 || (embedderIds.length === 1 && anyEmbedderMissing);
  if (embedderMismatch) {
    diagnostics.push({
      code: "embedder_mismatch",
      severity: "warning",
      message: "active embedder identity differs across surfaces",
      details: { embedderIds, missingObserved: anyEmbedderMissing },
    });
  }

  const rerankerMarkers = targets.map((target) => target.rerankerId).concat(
    (options.recalls ?? []).map((recall) => recall.rerankerId),
  );
  const rerankerIds = uniqueStrings(
    rerankerMarkers.filter((value): value is string => value !== null),
  );
  const anyRerankerMissing = rerankerMarkers.some((value) => value === null);
  const rerankerMismatch =
    rerankerIds.length > 1 || (rerankerIds.length === 1 && anyRerankerMissing);
  if (rerankerMismatch) {
    diagnostics.push({
      code: "reranker_mismatch",
      severity: "warning",
      message: "active reranker identity differs across surfaces",
      details: { rerankerIds, missingObserved: anyRerankerMissing },
    });
  }

  const rerankInactive = detectRerankInactive(options.recalls ?? [], {
    ...(options.configuredReranker !== undefined
      ? { configuredReranker: options.configuredReranker }
      : {}),
  });
  for (const finding of rerankInactive.inactive) {
    diagnostics.push({
      code: "rerank_inactive",
      severity: "warning",
      message: "rerank requested with a configured reranker but stats.reranked was false",
      scenario: finding.scenario,
      surface: finding.surface,
      cwd: finding.cwd,
      mode: finding.mode,
      details: {
        rerankerId: finding.rerankerId,
        reranked: finding.reranked,
        rerankMs: finding.rerankMs,
        status: finding.status,
        itemCount: finding.itemCount,
        fusedCandidates: finding.fusedCandidates,
      },
    });
  }

  return {
    resolvedDbPaths: normalizedDbPaths,
    storeDivergent,
    expectedStoreMismatch,
    divergentCwds,
    scopeIds,
    literalPrivate: scopeSpelling.literalPrivate,
    canonicalPrivate: scopeSpelling.canonicalPrivate,
    scopeSpellingDrift: scopeSpelling.detected,
    expectedScopeMissing,
    embedderIds,
    embedderMismatch,
    rerankerIds,
    rerankerMismatch,
    rerankInactive,
    diagnostics,
  };
}

/**
 * Validate that a report is content-free: no forbidden raw text (synthetic
 * tokens, queries, secrets), no PEM private keys, no secret-named fields.
 */
export function validateContentFreeReport(
  value: unknown,
  forbiddenTexts: readonly string[] = [],
): ContentFreeValidation {
  const violations = new Set<string>();
  const serialized = JSON.stringify(value);
  for (const raw of forbiddenTexts) {
    if (raw.length >= 4 && serialized.includes(raw)) {
      violations.add("forbidden_text_present");
    }
  }
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u.test(serialized)) {
    violations.add("private_key_pem");
  }
  if (/"privateKeyPem"\s*:/u.test(serialized)) {
    violations.add("private_key_field");
  }
  if (/"apiKey"\s*:|"api_key"\s*:|"secret"\s*:|"password"\s*:/u.test(serialized)) {
    violations.add("secret_field");
  }
  const walk = (entry: unknown, path: string): void => {
    if (Array.isArray(entry)) {
      entry.forEach((child, index) => walk(child, `${path}[${index}]`));
      return;
    }
    if (!isObject(entry)) return;
    for (const [key, child] of Object.entries(entry)) {
      if (isSecretKeyName(key)) violations.add(`secret_key_at:${path}.${key}`);
      walk(child, `${path}.${key}`);
    }
  };
  walk(value, "$");
  return { pass: violations.size === 0, violations: [...violations].sort() };
}

// ---------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------

export interface ProbeCommandInvocation {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdin?: string;
  timeoutMs: number;
}

export interface ProbeCommandOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export function spawnProbeCommand(invocation: ProbeCommandInvocation): ProbeCommandOutput {
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: invocation.env as NodeJS.ProcessEnv,
    input: invocation.stdin ?? "",
    encoding: "utf8",
    timeout: invocation.timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
  });
  const stdout = result.stdout ?? "";
  const baseStderr = result.stderr ?? "";
  const stderr = result.error
    ? `${baseStderr}${baseStderr.length > 0 ? "\n" : ""}${result.error.message}`
    : baseStderr;
  return { code: result.status ?? -1, stdout, stderr };
}

function commandError(output: ProbeCommandOutput, label: string): string {
  const detail = output.stderr.trim() || output.stdout.trim();
  const tail = detail.length > 0 ? `: ${detail.slice(0, 200)}` : "";
  return `${label}_exit_${output.code}${tail}`;
}

interface DriverRuntime {
  cli: ProbeCommand;
  mcp: ProbeCommand;
  env: Record<string, string>;
  timeoutMs: number;
  sharedDataDir: string;
  sharedDbPath: string;
  cwdA: string;
}

class ProbeCpuReranker implements Reranker {
  readonly id = "rerank:cpu-local";
  readonly mode = "cpu" as const;
  private readonly delegate = new CpuCrossFeatureReranker();

  async rerank(query: string, documents: string[], topN?: number) {
    return this.delegate.rerank(query, documents, topN);
  }
}

function baseTarget(spec: ProbeDriverOpenSpec): SurfaceTarget {
  return {
    scenario: spec.scenario,
    surface: spec.surface,
    cwd: spec.cwd,
    cwdPath: spec.cwdPath,
    resolvedDbPath: null,
    dbPathSource: "unknown",
    scopeIds: [],
    embedderId: null,
    rerankerId: null,
    rerankConfigured: spec.rerankConfigured,
  };
}

class FailedProbeSession implements ProbeSession {
  constructor(
    private readonly spec: ProbeDriverOpenSpec,
    private readonly failure: string,
  ) {}

  async target(): Promise<SurfaceTarget> {
    return {
      ...baseTarget(this.spec),
      error: this.failure,
    };
  }

  async record(): Promise<ProbeRecordResult> {
    return {
      ok: false,
      resolvedDbPath: null,
      scopeIdsObserved: [],
      error: this.failure,
    };
  }

  async recall(): Promise<ProbeRecallResult> {
    return {
      resolvedDbPath: null,
      status: null,
      itemCount: 0,
      tokenPresent: false,
      reranked: false,
      rerankMs: 0,
      fusedCandidates: 0,
      abstained: false,
      elapsedMs: 0,
      embedderId: null,
      scopeIdsObserved: [],
      calibratedThresholdSent: false,
      error: this.failure,
    };
  }
}

class CliSession implements ProbeSession {
  private targetCache?: SurfaceTarget;

  constructor(
    private readonly spec: ProbeDriverOpenSpec,
    private readonly runtime: DriverRuntime,
  ) {}

  private baseArgs(): string[] {
    const args: string[] = ["--local"];
    if (this.spec.dataDir) args.push("--dir", this.spec.dataDir);
    if (this.spec.dbPath) args.push("--db", this.spec.dbPath);
    if (this.spec.scopeId) args.push("--scope", this.spec.scopeId);
    return args;
  }

  private run(argv: string[], stdin = ""): ProbeCommandOutput {
    return spawnProbeCommand({
      command: this.runtime.cli.command,
      args: commandArgs(this.runtime.cli, argv),
      cwd: this.spec.cwdPath,
      env: this.spec.env,
      stdin,
      timeoutMs: this.spec.timeoutMs,
    });
  }

  async target(): Promise<SurfaceTarget> {
    if (this.targetCache) return this.targetCache;
    const target = baseTarget(this.spec);
    const healthCall = this.run(["health", "--json", ...this.baseArgs()]);
    const health = parseLastJsonRecord(healthCall.stdout);
    const scopesCall = this.run(["scopes", "list", "--json", ...this.baseArgs()]);
    const scopesBody = parseLastJsonRecord(scopesCall.stdout);
    const scopeIds = new Set<string>(collectScopeListIds(scopesBody));
    const healthScope = health ? str(health.scope) : undefined;
    if (healthScope) scopeIds.add(healthScope);
    const models = health && isObject(health.models) ? health.models : undefined;
    const storePath =
      str(health?.storePath) ??
      str(health?.dbPath) ??
      str(health?.store_path) ??
      null;
    const resolvedDbPath = normalizePathValue(storePath ?? this.spec.dbPath ?? null);
    target.resolvedDbPath = resolvedDbPath;
    target.dbPathSource = storePath
      ? "observed"
      : this.spec.dbPath
        ? "configured"
        : resolvedDbPath
          ? "derived"
          : "unknown";
    target.scopeIds = uniqueStrings(scopeIds);
    target.embedderId = models ? (str(models.embedder) ?? null) : null;
    target.rerankerId = models ? (str(models.reranker) ?? null) : null;
    if (!health && healthCall.code !== 0) {
      target.error = commandError(healthCall, "cli_health");
    } else if (!health) {
      target.error = "cli_health_invalid_json";
    } else if (!scopesBody && scopesCall.code !== 0) {
      target.error = commandError(scopesCall, "cli_scopes");
    }
    this.targetCache = target;
    return target;
  }

  async record(request: ProbeRecordRequest): Promise<ProbeRecordResult> {
    const output = this.run(
      [
        "record",
        request.token,
        "--source-uri",
        PROBE_SOURCE_URI,
        "--source-class",
        "operator_note",
        "--scope",
        request.scopeId,
        "--json",
        ...this.baseArgs(),
      ],
      "",
    );
    const body = parseLastJsonRecord(output.stdout);
    const ok =
      output.code === 0 &&
      body?.success === true &&
      (typeof body.evidenceId === "string" || typeof body.evidence_id === "string");
    const scopeIdsObserved = collectScopeIds(body);
    const target = await this.target();
    return {
      ok,
      resolvedDbPath: target.resolvedDbPath,
      scopeIdsObserved:
        scopeIdsObserved.length > 0 ? scopeIdsObserved : [request.scopeId],
      ...(ok ? {} : { error: commandError(output, "cli_record") }),
    };
  }

  async recall(request: ProbeRecallRequest): Promise<ProbeRecallResult> {
    const target = await this.target();
    const calibrated = request.mode === "calibrated";
    const stdin = calibrated
      ? JSON.stringify({
          rerank: true,
          minRelevance: request.calibratedMinRelevance,
        })
      : "";
    const output = this.run(
      [
        "recall",
        request.query,
        "--k",
        String(request.k),
        "--scope",
        request.scopeId,
        "--json",
        ...this.baseArgs(),
      ],
      stdin,
    );
    const body = parseLastJsonRecord(output.stdout);
    const parsed = parseRecallBody(body, {
      token: request.token,
      fallbackScopeId: request.scopeId,
      calibratedThresholdSent: calibrated,
      embedderIdFallback: target.embedderId,
    });
    return {
      ...parsed,
      resolvedDbPath: target.resolvedDbPath,
      ...(output.code === 0 && body
        ? {}
        : { error: commandError(output, "cli_recall") }),
    };
  }
}

function daemonModelsModels(body: JsonObject | undefined): {
  embedderId: string | null;
  rerankerId: string | null;
} {
  const models = body && isObject(body.models) ? body.models : undefined;
  return {
    embedderId: models ? (str(models.embedder) ?? null) : null,
    rerankerId: models ? (str(models.reranker) ?? null) : null,
  };
}

function daemonTargetFromHealth(
  spec: ProbeDriverOpenSpec,
  health: JsonObject | undefined,
  scopesBody: JsonObject | undefined,
): SurfaceTarget {
  const target = baseTarget(spec);
  const storePath = str(health?.storePath) ?? str(health?.dbPath) ?? str(health?.store_path);
  target.resolvedDbPath = normalizePathValue(storePath ?? spec.dbPath ?? null);
  target.dbPathSource = storePath ? "observed" : spec.dbPath ? "configured" : "unknown";
  const scopeIds = new Set<string>(collectScopeListIds(scopesBody));
  const healthScope = health ? str(health.scope) : undefined;
  if (healthScope) scopeIds.add(healthScope);
  target.scopeIds = uniqueStrings(scopeIds);
  const models = daemonModelsModels(health);
  target.embedderId = models.embedderId;
  target.rerankerId = models.rerankerId;
  return target;
}

async function fetchJson(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<{ status: number; body?: JsonObject; error?: string }> {
  try {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const parsed = text.trim().length > 0 ? parseJsonValue(text) : undefined;
    const body = isObject(parsed) ? parsed : undefined;
    if (!response.ok) {
      return {
        status: response.status,
        ...(body ? { body } : {}),
        error: `http_${response.status}`,
      };
    }
    return { status: response.status, ...(body ? { body } : {}) };
  } catch (error) {
    return {
      status: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function toolErrorText(body: JsonObject): string {
  return (
    str(body.error) ??
    str(body.reason) ??
    str(body.code) ??
    str(body.message) ??
    "tool_error"
  );
}

function unwrapMcpResult(result: JsonObject): { body?: JsonObject; error?: string } {
  if (isObject(result.structuredContent)) {
    if (result.isError === true) {
      return { body: result.structuredContent, error: toolErrorText(result.structuredContent) };
    }
    return { body: result.structuredContent };
  }
  const content = Array.isArray(result.content) ? result.content : [];
  const first = content.find(isObject);
  const text = first && typeof first.text === "string" ? first.text : undefined;
  if (text !== undefined) {
    const parsed = parseJsonValue(text);
    if (isObject(parsed)) {
      if (result.isError === true) return { body: parsed, error: toolErrorText(parsed) };
      return { body: parsed };
    }
    if (result.isError === true) return { error: text };
  }
  if (result.isError === true) return { error: "tool_error" };
  return { body: result };
}

interface DaemonHandle {
  url: string;
  child: ChildProcess;
  stop(): Promise<void>;
}

function startDaemon(runtime: DriverRuntime): Promise<DaemonHandle> {
  const args = commandArgs(runtime.cli, [
    "serve",
    "--dir",
    runtime.sharedDataDir,
    "--db",
    runtime.sharedDbPath,
    "--scope",
    PROBE_SCOPE_ID,
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--quiet",
    "--json",
  ]);
  const child = spawn(runtime.cli.command, args, {
    cwd: runtime.cwdA,
    env: runtime.env as NodeJS.ProcessEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return new Promise<DaemonHandle>((resolveDaemon, rejectDaemon) => {
    let settled = false;
    let stderr = "";
    let buffer = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      rejectDaemon(new Error("daemon_start_timeout"));
    }, runtime.timeoutMs);
    const stop = async (): Promise<void> => {
      if (child.exitCode !== null) return;
      await new Promise<void>((resolveStop) => {
        let done = false;
        let stopTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
          if (done) return;
          done = true;
          if (stopTimer) clearTimeout(stopTimer);
          resolveStop();
        };
        stopTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
          finish();
        }, 2500);
        child.once("exit", finish);
        try {
          child.kill("SIGINT");
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            /* already gone */
          }
        }
      });
    };
    const considerLine = (line: string): void => {
      if (settled) return;
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      const parsed = parseJsonValue(trimmed);
      if (isObject(parsed) && parsed.command === "serve" && typeof parsed.url === "string") {
        settled = true;
        clearTimeout(timer);
        resolveDaemon({ url: parsed.url, child, stop });
      }
    };
    child.stdout?.on("data", (chunk: Buffer | string) => {
      buffer += chunk.toString();
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        considerLine(line);
        newline = buffer.indexOf("\n");
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectDaemon(error);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const detail = stderr.trim().slice(0, 200);
      rejectDaemon(
        new Error(`daemon_exit_${code ?? "null"}${detail.length > 0 ? `: ${detail}` : ""}`),
      );
    });
  });
}

class DaemonHttpSession implements ProbeSession {
  private targetCache?: SurfaceTarget;

  constructor(
    private readonly spec: ProbeDriverOpenSpec,
    private readonly runtime: DriverRuntime,
    private readonly getDaemon: () => Promise<DaemonHandle>,
  ) {}

  async target(): Promise<SurfaceTarget> {
    if (this.targetCache) return this.targetCache;
    try {
      const daemon = await this.getDaemon();
      const health = await fetchJson(
        `${daemon.url}/health`,
        { method: "GET" },
        this.spec.timeoutMs,
      );
      const scopes = await fetchJson(
        `${daemon.url}/v1/scopes`,
        { method: "GET" },
        this.spec.timeoutMs,
      );
      const target = daemonTargetFromHealth(this.spec, health.body, scopes.body);
      if (health.error) target.error = health.error;
      else if (scopes.error) target.error = scopes.error;
      this.targetCache = target;
      return target;
    } catch (error) {
      const target = baseTarget(this.spec);
      target.error = error instanceof Error ? error.message : String(error);
      this.targetCache = target;
      return target;
    }
  }

  async record(request: ProbeRecordRequest): Promise<ProbeRecordResult> {
    const target = await this.target();
    try {
      const daemon = await this.getDaemon();
      const response = await fetchJson(
        `${daemon.url}/v1/record`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            content: request.token,
            scope: request.scopeId,
            source_uri: PROBE_SOURCE_URI,
            source_class: "operator_note",
          }),
        },
        this.spec.timeoutMs,
      );
      if (response.error || !response.body) {
        return {
          ok: false,
          resolvedDbPath: target.resolvedDbPath,
          scopeIdsObserved: [],
          error: response.error ?? "daemon_http_record_empty",
        };
      }
      return {
        ok: response.body.success === true && typeof response.body.evidenceId === "string",
        resolvedDbPath: target.resolvedDbPath,
        scopeIdsObserved:
          collectScopeIds(response.body).length > 0
            ? collectScopeIds(response.body)
            : [request.scopeId],
      };
    } catch (error) {
      return {
        ok: false,
        resolvedDbPath: target.resolvedDbPath,
        scopeIdsObserved: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async recall(request: ProbeRecallRequest): Promise<ProbeRecallResult> {
    const target = await this.target();
    try {
      const daemon = await this.getDaemon();
      const calibrated = request.mode === "calibrated";
      const payload: JsonObject = {
        query: request.query,
        scope: request.scopeId,
        k: request.k,
        ...(calibrated
          ? { rerank: true, minRelevance: request.calibratedMinRelevance }
          : {}),
      };
      const response = await fetchJson(
        `${daemon.url}/v1/recall`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        },
        this.spec.timeoutMs,
      );
      const parsed = parseRecallBody(response.body, {
        token: request.token,
        fallbackScopeId: request.scopeId,
        calibratedThresholdSent: calibrated,
        embedderIdFallback: target.embedderId,
      });
      if (response.error) {
        return {
          ...parsed,
          resolvedDbPath: target.resolvedDbPath,
          error: response.error,
        };
      }
      return { ...parsed, resolvedDbPath: target.resolvedDbPath };
    } catch (error) {
      const parsed = parseRecallBody(undefined, {
        token: request.token,
        fallbackScopeId: request.scopeId,
        calibratedThresholdSent: request.mode === "calibrated",
        embedderIdFallback: target.embedderId,
      });
      return {
        ...parsed,
        resolvedDbPath: target.resolvedDbPath,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

class DaemonMcpSession implements ProbeSession {
  private targetCache?: SurfaceTarget;
  private counter = 0;

  constructor(
    private readonly spec: ProbeDriverOpenSpec,
    private readonly runtime: DriverRuntime,
    private readonly getDaemon: () => Promise<DaemonHandle>,
  ) {}

  private async callTool(
    name: string,
    args: JsonObject,
  ): Promise<{ body?: JsonObject; error?: string }> {
    try {
      const daemon = await this.getDaemon();
      this.counter += 1;
      const response = await fetchJson(
        `${daemon.url}/mcp`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: `rp-${this.counter}`,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        },
        this.spec.timeoutMs,
      );
      if (response.error || !response.body) {
        return { error: response.error ?? "daemon_mcp_empty" };
      }
      const parsed = response.body;
      if (isObject(parsed.error)) {
        return {
          error:
            str(parsed.error.message) ?? str(parsed.error.code) ?? "daemon_mcp_jsonrpc_error",
        };
      }
      if (!isObject(parsed.result)) return { error: "daemon_mcp_missing_result" };
      return unwrapMcpResult(parsed.result);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  async target(): Promise<SurfaceTarget> {
    if (this.targetCache) return this.targetCache;
    const health = await this.callTool("cortex_health", {});
    let healthBody = health.body;
    let healthError = health.error;
    if (!healthBody) {
      try {
        const daemon = await this.getDaemon();
        const fallback = await fetchJson(
          `${daemon.url}/health`,
          { method: "GET" },
          this.spec.timeoutMs,
        );
        healthBody = fallback.body;
        healthError = fallback.error ?? healthError;
      } catch (error) {
        healthError = error instanceof Error ? error.message : String(error);
      }
    }
    let scopesBody: JsonObject | undefined;
    let scopesError: string | undefined;
    try {
      const daemon = await this.getDaemon();
      const scopes = await fetchJson(
        `${daemon.url}/v1/scopes`,
        { method: "GET" },
        this.spec.timeoutMs,
      );
      scopesBody = scopes.body;
      scopesError = scopes.error;
    } catch (error) {
      scopesError = error instanceof Error ? error.message : String(error);
    }
    const target = daemonTargetFromHealth(this.spec, healthBody, scopesBody);
    const targetError = healthError ?? scopesError;
    if (targetError) target.error = targetError;
    this.targetCache = target;
    return target;
  }

  async record(request: ProbeRecordRequest): Promise<ProbeRecordResult> {
    const target = await this.target();
    const response = await this.callTool("cortex_record", {
      content: request.token,
      scope: request.scopeId,
      source_uri: PROBE_SOURCE_URI,
      source_class: "operator_note",
    });
    if (response.error || !response.body) {
      return {
        ok: false,
        resolvedDbPath: target.resolvedDbPath,
        scopeIdsObserved: [],
        error: response.error ?? "daemon_mcp_record_empty",
      };
    }
    const scopeIds = collectScopeIds(response.body);
    return {
      ok:
        response.body.success === true &&
        (typeof response.body.evidenceId === "string" ||
          typeof response.body.evidence_id === "string"),
      resolvedDbPath: target.resolvedDbPath,
      scopeIdsObserved: scopeIds.length > 0 ? scopeIds : [request.scopeId],
    };
  }

  async recall(request: ProbeRecallRequest): Promise<ProbeRecallResult> {
    const target = await this.target();
    const calibrated = request.mode === "calibrated";
    const args: JsonObject = {
      query: request.query,
      scope: request.scopeId,
      k: request.k,
      ...(calibrated
        ? { rerank: true, minRelevance: request.calibratedMinRelevance }
        : {}),
    };
    const response = await this.callTool("cortex_recall", args);
    const parsed = parseRecallBody(response.body, {
      token: request.token,
      fallbackScopeId: request.scopeId,
      calibratedThresholdSent: calibrated,
      embedderIdFallback: target.embedderId,
    });
    return {
      ...parsed,
      resolvedDbPath: target.resolvedDbPath,
      ...(response.error ? { error: response.error } : {}),
    };
  }
}

class StandaloneMcpSession implements ProbeSession {
  private targetCache?: SurfaceTarget;
  private counter = 0;

  constructor(
    private readonly spec: ProbeDriverOpenSpec,
    private readonly runtime: DriverRuntime,
  ) {}

  private mcpFlags(): string[] {
    const args: string[] = ["--transport", "stdio"];
    if (this.spec.dbPath) args.push("--db", this.spec.dbPath);
    if (this.spec.scopeId) args.push("--scope", this.spec.scopeId);
    return args;
  }

  private callTool(name: string, args: JsonObject): { body?: JsonObject; error?: string } {
    this.counter += 1;
    const id = `rp-${this.counter}`;
    const request = {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    };
    const output = spawnProbeCommand({
      command: this.runtime.mcp.command,
      args: commandArgs(this.runtime.mcp, this.mcpFlags()),
      cwd: this.spec.cwdPath,
      env: this.spec.env,
      stdin: `${JSON.stringify(request)}\n`,
      timeoutMs: this.spec.timeoutMs,
    });
    const lines = output.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    for (const line of lines) {
      const parsed = parseJsonValue(line);
      if (!isObject(parsed) || parsed.id !== id) continue;
      if (isObject(parsed.error)) {
        return {
          error: str(parsed.error.message) ?? str(parsed.error.code) ?? "stdio_jsonrpc_error",
        };
      }
      if (!isObject(parsed.result)) return { error: "stdio_missing_result" };
      return unwrapMcpResult(parsed.result);
    }
    if (output.code !== 0) return { error: commandError(output, "standalone_mcp") };
    return { error: "standalone_mcp_no_jsonrpc_response" };
  }

  private observeDbPath(): { path: string | null; source: SurfaceTarget["dbPathSource"] } {
    if (this.spec.dbPath) {
      return { path: normalizePathValue(this.spec.dbPath), source: "configured" };
    }
    const cwdDb = normalizePathValue(join(this.spec.cwdPath, "cortex.db"));
    const homeDb = normalizePathValue(join(this.spec.home, ".cortex", "cortex.db"));
    if (cwdDb && existsSync(cwdDb)) return { path: cwdDb, source: "observed" };
    if (homeDb && existsSync(homeDb)) return { path: homeDb, source: "observed" };
    return { path: cwdDb, source: cwdDb ? "derived" : "unknown" };
  }

  async target(): Promise<SurfaceTarget> {
    if (this.targetCache) return this.targetCache;
    const target = baseTarget(this.spec);
    const scopes = this.callTool("cortex_scopes", { action: "list" });
    target.scopeIds = collectScopeListIds(scopes.body);
    const db = this.observeDbPath();
    target.resolvedDbPath = db.path;
    target.dbPathSource = db.source;
    if (scopes.error) target.error = scopes.error;
    this.targetCache = target;
    return target;
  }

  async record(request: ProbeRecordRequest): Promise<ProbeRecordResult> {
    const target = await this.target();
    // The standalone eight-verb schema requires a canonical `scope:...` id.
    // When the server was started with the literal alias `--scope private`,
    // omit `scope_id` so the write lands on the server-bound default scope.
    const useProcessDefault =
      request.scopeId === "private" && this.spec.scopeId === "private";
    const response = this.callTool("cortex_record", {
      content: request.token,
      source_class: "operator_note",
      source_uri: PROBE_SOURCE_URI,
      ...(useProcessDefault ? {} : { scope_id: request.scopeId }),
    });
    if (response.error || !response.body) {
      return {
        ok: false,
        resolvedDbPath: target.resolvedDbPath,
        scopeIdsObserved: [],
        error: response.error ?? "standalone_record_empty",
      };
    }
    const evidenceId = response.body.evidence_id ?? response.body.evidenceId;
    const scopeIds = collectScopeIds(response.body);
    const observedDb = this.observeDbPath();
    target.resolvedDbPath = observedDb.path ?? target.resolvedDbPath;
    target.dbPathSource = observedDb.source;
    return {
      ok: typeof evidenceId === "string",
      resolvedDbPath: target.resolvedDbPath,
      scopeIdsObserved: scopeIds.length > 0 ? scopeIds : [request.scopeId],
    };
  }

  async recall(request: ProbeRecallRequest): Promise<ProbeRecallResult> {
    const target = await this.target();
    const calibrated = request.mode === "calibrated";
    // The standalone eight-verb schema is strict and does not advertise
    // `minRelevance`; calibrated mode still requests `rerank: true` and records
    // whether the threshold was transported. A literal `--scope private`
    // process observes that scope through its server-bound default (omitted
    // `scope_id` wildcard), while canonical reads name `scope:private`.
    const useProcessDefault =
      request.scopeId === "private" && this.spec.scopeId === "private";
    const args: JsonObject = {
      query: request.query,
      ...(useProcessDefault ? {} : { scope_id: request.scopeId }),
      k: request.k,
      ...(calibrated ? { rerank: true } : {}),
    };
    const response = this.callTool("cortex_recall", args);
    const parsed = parseRecallBody(response.body, {
      token: request.token,
      fallbackScopeId: request.scopeId,
      calibratedThresholdSent: false,
      embedderIdFallback: target.embedderId,
    });
    if (parsed.embedderId !== null) target.embedderId = parsed.embedderId;
    const mergedScopes = uniqueStrings([...target.scopeIds, ...parsed.scopeIdsObserved]);
    target.scopeIds = mergedScopes;
    return {
      ...parsed,
      resolvedDbPath: target.resolvedDbPath,
      ...(response.error ? { error: response.error } : {}),
    };
  }
}

class EmbeddedSession implements ProbeSession {
  private engine?: CortexEngine;
  private principal?: ReturnType<typeof generateKeypair>;
  private targetCache?: SurfaceTarget;

  constructor(
    private readonly spec: ProbeDriverOpenSpec,
    private readonly runtime: DriverRuntime,
  ) {}

  private ensureEngine(): CortexEngine {
    if (this.engine) return this.engine;
    const dbPath =
      this.spec.dbPath ?? join(this.spec.cwdPath, "cortex.db");
    this.engine = new CortexEngine({
      dbPath,
      ...(this.spec.rerankConfigured ? { reranker: new ProbeCpuReranker() } : {}),
    });
    this.principal = generateKeypair(
      `probe:embedded:${this.spec.scenario}:${this.spec.cwd}`,
      "human",
    );
    this.engine.registerPrincipal(this.principal);
    return this.engine;
  }

  private ensureScope(scopeId: string): void {
    const engine = this.ensureEngine();
    if (engine.getScope(scopeId)) return;
    const principal = this.principal ?? generateKeypair("probe:embedded:scope", "human");
    engine.registerPrincipal(principal);
    engine.createScope({ id: scopeId, name: scopeId, kind: "private" }, principal);
  }

  async target(): Promise<SurfaceTarget> {
    if (this.targetCache) return this.targetCache;
    const target = baseTarget(this.spec);
    try {
      const engine = this.ensureEngine();
      target.resolvedDbPath = normalizePathValue(engine.db.path);
      target.dbPathSource = "observed";
      target.scopeIds = uniqueStrings(engine.listScopes().map((scope) => scope.id));
      target.embedderId = engine.embedder.id;
      target.rerankerId = engine.reranker?.id ?? null;
    } catch (error) {
      target.error = error instanceof Error ? error.message : String(error);
    }
    this.targetCache = target;
    return target;
  }

  async record(request: ProbeRecordRequest): Promise<ProbeRecordResult> {
    const target = await this.target();
    try {
      const engine = this.ensureEngine();
      this.ensureScope(request.scopeId);
      const principal =
        this.principal ?? generateKeypair("probe:embedded:record", "human");
      engine.registerPrincipal(principal);
      const stored = await engine.recordEvidence(
        {
          scopeId: request.scopeId,
          content: request.token,
          sourceClass: "operator_note",
          sourceUri: PROBE_SOURCE_URI,
        },
        principal,
      );
      return {
        ok: true,
        resolvedDbPath: target.resolvedDbPath,
        scopeIdsObserved: [stored.scopeId],
      };
    } catch (error) {
      return {
        ok: false,
        resolvedDbPath: target.resolvedDbPath,
        scopeIdsObserved: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async recall(request: ProbeRecallRequest): Promise<ProbeRecallResult> {
    const target = await this.target();
    try {
      const engine = this.ensureEngine();
      this.ensureScope(request.scopeId);
      const calibrated = request.mode === "calibrated";
      const response = await engine.recall({
        scopeId: request.scopeId,
        query: request.query,
        k: request.k,
        ...(calibrated
          ? { rerank: true, minRelevance: request.calibratedMinRelevance }
          : {}),
      });
      const body = response as unknown as JsonObject;
      const parsed = parseRecallBody(body, {
        token: request.token,
        fallbackScopeId: request.scopeId,
        calibratedThresholdSent: calibrated,
        embedderIdFallback: engine.embedder.id,
      });
      if (parsed.embedderId !== null) target.embedderId = parsed.embedderId;
      target.scopeIds = uniqueStrings([...target.scopeIds, ...parsed.scopeIdsObserved]);
      return { ...parsed, resolvedDbPath: target.resolvedDbPath };
    } catch (error) {
      const parsed = parseRecallBody(undefined, {
        token: request.token,
        fallbackScopeId: request.scopeId,
        calibratedThresholdSent: request.mode === "calibrated",
        embedderIdFallback: target.embedderId,
      });
      return {
        ...parsed,
        resolvedDbPath: target.resolvedDbPath,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async close(): Promise<void> {
    try {
      this.engine?.close();
    } catch {
      /* already closed */
    }
  }
}

function createDefaultDriver(runtime: DriverRuntime): ProbeDriver {
  let daemon: Promise<DaemonHandle> | undefined;
  const getDaemon = (): Promise<DaemonHandle> => {
    if (!daemon) daemon = startDaemon(runtime);
    return daemon;
  };
  return {
    async open(spec: ProbeDriverOpenSpec): Promise<ProbeSession> {
      switch (spec.surface) {
        case "cli":
          return new CliSession(spec, runtime);
        case "daemon-http":
          return new DaemonHttpSession(spec, runtime, getDaemon);
        case "daemon-mcp":
          return new DaemonMcpSession(spec, runtime, getDaemon);
        case "standalone-mcp":
          return new StandaloneMcpSession(spec, runtime);
        case "embedded":
          return new EmbeddedSession(spec, runtime);
      }
    },
    async cleanup(): Promise<void> {
      if (!daemon) return;
      const handle = await daemon.catch(() => undefined);
      if (handle) await handle.stop();
    },
  };
}

// ---------------------------------------------------------------------------
// Probe orchestration
// ---------------------------------------------------------------------------

function resolveRerankConfigured(env: Record<string, string>): boolean {
  const selector = env.CORTEX_RERANK?.trim().toLowerCase();
  if (
    selector === "off" ||
    selector === "false" ||
    selector === "0" ||
    selector === "none" ||
    selector === "disabled"
  ) {
    return false;
  }
  if (selector !== undefined && selector.length > 0) return true;
  return Boolean(
    env.CORTEX_RERANK_BASE_URL ||
      env.CORTEX_RERANK_MODEL ||
      env.CORTEX_RERANK_MODEL?.startsWith("onnx:"),
  );
}

function isDaemonSurface(surface: ProbeSurface): boolean {
  return surface === "daemon-http" || surface === "daemon-mcp";
}

function targetKey(spec: ProbeDriverOpenSpec): string {
  return `${spec.scenario}:${spec.surface}:${spec.cwd}`;
}

async function openSessionSafe(
  driver: ProbeDriver,
  spec: ProbeDriverOpenSpec,
): Promise<ProbeSession> {
  try {
    return await driver.open(spec);
  } catch (error) {
    return new FailedProbeSession(
      spec,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function targetSafe(
  session: ProbeSession,
  spec: ProbeDriverOpenSpec,
  forbidden: readonly string[],
): Promise<SurfaceTarget> {
  try {
    const target = await session.target();
    if (target.error !== undefined) {
      target.error = sanitizeDiagnosticText(target.error, forbidden);
    }
    return target;
  } catch (error) {
    return {
      ...baseTarget(spec),
      error: sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
        forbidden,
      ),
    };
  }
}

function enrichedScopeIds(target: SurfaceTarget, observed: readonly string[]): string[] {
  return uniqueStrings([...target.scopeIds, ...observed]);
}

function toRecallDiagnostics(input: {
  spec: ProbeDriverOpenSpec;
  target: SurfaceTarget;
  mode: RecallMode;
  request: ProbeRecallRequest;
  result: ProbeRecallResult;
  calibratedMinRelevance: number;
  forbidden: readonly string[];
}): RecallDiagnostics {
  const { spec, target, mode, request, result, calibratedMinRelevance, forbidden } = input;
  const calibrated = mode === "calibrated";
  return {
    scenario: spec.scenario,
    surface: spec.surface,
    cwd: spec.cwd,
    mode,
    resolvedDbPath: normalizePathValue(result.resolvedDbPath ?? target.resolvedDbPath),
    scopeIdsObserved: uniqueStrings([
      ...target.scopeIds,
      ...result.scopeIdsObserved,
    ]),
    embedderId: result.embedderId ?? target.embedderId,
    rerankerId: target.rerankerId,
    rerankConfigured: target.rerankConfigured,
    requestedRerank: request.requestedRerank,
    calibratedThresholdRequested: calibrated ? calibratedMinRelevance : null,
    calibratedThresholdSent: result.calibratedThresholdSent,
    status: result.status,
    itemCount: result.itemCount,
    tokenPresent: result.tokenPresent,
    stats: {
      reranked: result.reranked,
      rerankMs: result.rerankMs,
      fusedCandidates: result.fusedCandidates,
      abstained: result.abstained,
      elapsedMs: result.elapsedMs,
    },
    ...(result.error !== undefined
      ? { error: sanitizeDiagnosticText(result.error, forbidden) }
      : {}),
  };
}

export async function runRouteParityProbe(
  options: RunRouteParityProbeOptions = {},
): Promise<ProbeReport> {
  const defaultTmpRoot =
    process.env.TMPDIR?.trim() || (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
  const tmpRoot = options.tmpRoot ?? defaultTmpRoot;
  mkdirSync(tmpRoot, { recursive: true });
  const root = mkdtempSync(join(tmpRoot, "cortex-route-parity-"));
  const home = join(root, "home");
  const tmpDir = join(root, "tmp");
  const cwdA = join(root, "projects", "alpha");
  const cwdB = join(root, "projects", "beta");
  const sharedDataDir = join(root, "shared-data");
  const sharedDbPath = join(sharedDataDir, "cortex.db");
  const diagDataDir = join(root, "diagnostic-data");
  const diagDbPath = join(diagDataDir, "cortex.db");
  for (const dir of [home, tmpDir, cwdA, cwdB, sharedDataDir, diagDataDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  const overrides: Record<string, string> = { ...(options.envOverrides ?? {}) };
  if (!("CORTEX_RERANK" in overrides)) {
    overrides.CORTEX_RERANK = options.configuredReranker === false ? "off" : "cpu";
  }
  const env = sanitizedProbeEnv({ home, tmpDir, overrides });
  const rerankConfigured =
    options.configuredReranker ?? resolveRerankConfigured(env);
  const calibratedMinRelevance =
    options.calibratedMinRelevance ?? DEFAULT_CALIBRATED_MIN_RELEVANCE;
  const surfaces: ProbeSurface[] = [
    ...(options.surfaces ?? PROBE_SURFACES),
  ];
  const timeoutMs = options.timeoutMs ?? 120_000;
  const probeId =
    options.probeId ?? `rp-${process.pid.toString(36)}-${Date.now().toString(36)}`;
  const tokenSeed =
    options.token ??
    `rptk${process.pid.toString(36).slice(-2)}${Math.random().toString(36).slice(2, 9)}`;
  let tokenCounter = 0;
  const nextToken = (label: string): string => {
    tokenCounter += 1;
    const labelPart = label.replace(/[^a-z0-9]/giu, "").slice(0, 8) || "t";
    return `${tokenSeed}${labelPart}${tokenCounter.toString(36)}`;
  };

  const cliCommand = options.cli ?? defaultCliCommand();
  const mcpCommand = options.mcp ?? defaultMcpCommand();
  const runtime: DriverRuntime = {
    cli: cliCommand,
    mcp: mcpCommand,
    env,
    timeoutMs,
    sharedDataDir,
    sharedDbPath,
    cwdA,
  };
  const driver = options.driver ?? createDefaultDriver(runtime);
  const opened: ProbeSession[] = [];
  const allTokens: string[] = [];
  const forbiddenTexts: string[] = [...secretEnvValues(overrides)];
  if (options.token && options.token.length >= 4) forbiddenTexts.push(options.token);

  const targetPath = normalizePathValue(sharedDbPath);
  const allTargets: SurfaceTarget[] = [];
  const writes: WriteDiagnostics[] = [];
  const recallObs: RecallDiagnostics[] = [];
  const visibilityPairs: VisibilityPair[] = [];
  const diagnostics: ProbeDiagnostic[] = [];

  const makeSpec = (
    scenario: ProbeScenario,
    surface: ProbeSurface,
    cwd: ProbeCwd,
    fields: Partial<ProbeDriverOpenSpec> = {},
  ): ProbeDriverOpenSpec => ({
    scenario,
    surface,
    cwd,
    cwdPath: cwd === "a" ? cwdA : cwdB,
    home,
    tmpDir,
    env,
    rerankConfigured,
    timeoutMs,
    ...fields,
  });

  try {
    // ---- Positive scenario: explicit shared store + canonical scope ----
    const positiveEntries: Array<{
      spec: ProbeDriverOpenSpec;
      session: ProbeSession;
      target?: SurfaceTarget;
      token?: string;
    }> = [];
    for (const surface of surfaces) {
      for (const cwd of PROBE_CWDS) {
        const spec = makeSpec("positive", surface, cwd, {
          dataDir: sharedDataDir,
          dbPath: sharedDbPath,
          scopeId: PROBE_SCOPE_ID,
        });
        const session = await openSessionSafe(driver, spec);
        opened.push(session);
        positiveEntries.push({ spec, session });
      }
    }
    for (const entry of positiveEntries) {
      const target = await targetSafe(entry.session, entry.spec, forbiddenTexts);
      entry.target = target;
      allTargets.push(target);
    }
    for (const entry of positiveEntries) {
      const token = nextToken(`${entry.spec.surface}-${entry.spec.cwd}`);
      entry.token = token;
      allTokens.push(token);
      const target = entry.target as SurfaceTarget;
      const record = await entry.session
        .record({ token, scopeId: PROBE_SCOPE_ID })
        .catch((error: unknown) => ({
          ok: false,
          resolvedDbPath: null,
          scopeIdsObserved: [],
          error: error instanceof Error ? error.message : String(error),
        }));
      target.scopeIds = enrichedScopeIds(target, record.scopeIdsObserved);
      if (target.resolvedDbPath === null && record.resolvedDbPath !== null) {
        target.resolvedDbPath = normalizePathValue(record.resolvedDbPath);
      }
      writes.push({
        scenario: entry.spec.scenario,
        surface: entry.spec.surface,
        cwd: entry.spec.cwd,
        resolvedDbPath: target.resolvedDbPath,
        scopeIdsObserved: uniqueStrings([
          ...record.scopeIdsObserved,
          ...target.scopeIds,
        ]),
        recorded: record.ok,
        ...(record.error !== undefined
          ? { error: sanitizeDiagnosticText(record.error, forbiddenTexts) }
          : {}),
      });
    }

    const requestedRerankFor = (
      surface: ProbeSurface,
      target: SurfaceTarget,
      mode: RecallMode,
    ): boolean => {
      if (mode === "calibrated") return true;
      return isDaemonSurface(surface) && target.rerankerId !== null;
    };

    // Visibility: every surface/cwd writes; same-cwd readers and the same
    // surface in the other cwd read each write.
    for (const writer of positiveEntries) {
      const writerTarget = writer.target as SurfaceTarget;
      const token = writer.token as string;
      const readers = positiveEntries.filter(
        (candidate) =>
          candidate.spec.cwd === writer.spec.cwd ||
          candidate.spec.surface === writer.spec.surface,
      );
      for (const reader of readers) {
        const readerTarget = reader.target as SurfaceTarget;
        const result = await reader.session
          .recall({
            query: token,
            token,
            scopeId: PROBE_SCOPE_ID,
            mode: "default",
            calibratedMinRelevance,
            k: PROBE_RECALL_K,
            requestedRerank: requestedRerankFor(
              reader.spec.surface,
              readerTarget,
              "default",
            ),
          })
          .catch((error: unknown) => ({
            resolvedDbPath: null,
            status: null,
            itemCount: 0,
            tokenPresent: false,
            reranked: false,
            rerankMs: 0,
            fusedCandidates: 0,
            abstained: false,
            elapsedMs: 0,
            embedderId: null,
            scopeIdsObserved: [],
            calibratedThresholdSent: false,
            error: error instanceof Error ? error.message : String(error),
          }));
        readerTarget.scopeIds = enrichedScopeIds(readerTarget, result.scopeIdsObserved);
        if (readerTarget.embedderId === null && result.embedderId !== null) {
          readerTarget.embedderId = result.embedderId;
        }
        const writerDbPath = normalizePathValue(writerTarget.resolvedDbPath);
        const readerDbPath = normalizePathValue(readerTarget.resolvedDbPath);
        visibilityPairs.push({
          scenario: writer.spec.scenario,
          writer: { surface: writer.spec.surface, cwd: writer.spec.cwd },
          reader: { surface: reader.spec.surface, cwd: reader.spec.cwd },
          writerDbPath,
          readerDbPath,
          sameStore:
            writerDbPath !== null &&
            readerDbPath !== null &&
            writerDbPath === readerDbPath,
          visible: result.tokenPresent === true,
          readerStatus: result.status,
          readerItemCount: result.itemCount,
          ...(result.error !== undefined
            ? { error: sanitizeDiagnosticText(result.error, forbiddenTexts) }
            : {}),
        });
      }
    }

    // Default and calibrated recall on one control token across all surfaces.
    const controlEntry =
      positiveEntries.find(
        (entry) => entry.spec.surface === "cli" && entry.spec.cwd === "a",
      ) ?? positiveEntries[0];
    const controlToken =
      controlEntry?.token ?? (allTokens[0] as string) ?? nextToken("control");
    if (!allTokens.includes(controlToken)) allTokens.push(controlToken);
    const positiveRecallObs: RecallDiagnostics[] = [];
    for (const entry of positiveEntries) {
      const target = entry.target as SurfaceTarget;
      for (const mode of ["default", "calibrated"] as const) {
        const requestedRerank = requestedRerankFor(entry.spec.surface, target, mode);
        const request: ProbeRecallRequest = {
          query: controlToken,
          token: controlToken,
          scopeId: PROBE_SCOPE_ID,
          mode,
          calibratedMinRelevance,
          k: PROBE_RECALL_K,
          requestedRerank,
        };
        const result = await entry.session.recall(request).catch((error: unknown) => ({
          resolvedDbPath: null,
          status: null,
          itemCount: 0,
          tokenPresent: false,
          reranked: false,
          rerankMs: 0,
          fusedCandidates: 0,
          abstained: false,
          elapsedMs: 0,
          embedderId: null,
          scopeIdsObserved: [],
          calibratedThresholdSent: false,
          error: error instanceof Error ? error.message : String(error),
        }));
        target.scopeIds = enrichedScopeIds(target, result.scopeIdsObserved);
        if (target.embedderId === null && result.embedderId !== null) {
          target.embedderId = result.embedderId;
        }
        if (target.resolvedDbPath === null && result.resolvedDbPath !== null) {
          target.resolvedDbPath = normalizePathValue(result.resolvedDbPath);
        }
        const observation = toRecallDiagnostics({
          spec: entry.spec,
          target,
          mode,
          request,
          result,
          calibratedMinRelevance,
          forbidden: forbiddenTexts,
        });
        positiveRecallObs.push(observation);
        recallObs.push(observation);
      }
    }

    // ---- Diagnostic control 1: default-cwd store divergence ----
    const defaultSpecs: ProbeDriverOpenSpec[] = [
      makeSpec("default-cwd", "cli", "a", { scopeId: PROBE_SCOPE_ID }),
      makeSpec("default-cwd", "cli", "b", { scopeId: PROBE_SCOPE_ID }),
      makeSpec("default-cwd", "standalone-mcp", "a", { scopeId: PROBE_SCOPE_ID }),
      makeSpec("default-cwd", "standalone-mcp", "b", { scopeId: PROBE_SCOPE_ID }),
    ];
    const defaultEntries: Array<{
      spec: ProbeDriverOpenSpec;
      session: ProbeSession;
      target: SurfaceTarget;
    }> = [];
    for (const spec of defaultSpecs) {
      const session = await openSessionSafe(driver, spec);
      opened.push(session);
      const target = await targetSafe(session, spec, forbiddenTexts);
      allTargets.push(target);
      defaultEntries.push({ spec, session, target });
    }
    for (const entry of defaultEntries) {
      const token = nextToken(`default-${entry.spec.surface}-${entry.spec.cwd}`);
      allTokens.push(token);
      const record = await entry.session
        .record({ token, scopeId: PROBE_SCOPE_ID })
        .catch((error: unknown) => ({
          ok: false,
          resolvedDbPath: null,
          scopeIdsObserved: [],
          error: error instanceof Error ? error.message : String(error),
        }));
      entry.target.scopeIds = enrichedScopeIds(entry.target, record.scopeIdsObserved);
      if (entry.target.resolvedDbPath === null && record.resolvedDbPath !== null) {
        entry.target.resolvedDbPath = normalizePathValue(record.resolvedDbPath);
      }
      writes.push({
        scenario: entry.spec.scenario,
        surface: entry.spec.surface,
        cwd: entry.spec.cwd,
        resolvedDbPath: entry.target.resolvedDbPath,
        scopeIdsObserved: uniqueStrings([
          ...record.scopeIdsObserved,
          ...entry.target.scopeIds,
        ]),
        recorded: record.ok,
        ...(record.error !== undefined
          ? { error: sanitizeDiagnosticText(record.error, forbiddenTexts) }
          : {}),
      });
    }
    const defaultVisibility: VisibilityPair[] = [];
    // Each default writer's token was generated in exact entry order after the
    // positive tokens.
    const defaultWriterTokens: string[] = [];
    {
      let cursor = positiveEntries.length;
      for (let index = 0; index < defaultEntries.length; index += 1) {
        defaultWriterTokens.push(allTokens[cursor] as string);
        cursor += 1;
      }
    }
    for (let writerIndex = 0; writerIndex < defaultEntries.length; writerIndex += 1) {
      const writer = defaultEntries[writerIndex] as (typeof defaultEntries)[number];
      const token = defaultWriterTokens[writerIndex] as string;
      for (const reader of defaultEntries) {
        const result = await reader.session
          .recall({
            query: token,
            token,
            scopeId: PROBE_SCOPE_ID,
            mode: "default",
            calibratedMinRelevance,
            k: PROBE_RECALL_K,
            requestedRerank: requestedRerankFor(
              reader.spec.surface,
              reader.target,
              "default",
            ),
          })
          .catch((error: unknown) => ({
            resolvedDbPath: null,
            status: null,
            itemCount: 0,
            tokenPresent: false,
            reranked: false,
            rerankMs: 0,
            fusedCandidates: 0,
            abstained: false,
            elapsedMs: 0,
            embedderId: null,
            scopeIdsObserved: [],
            calibratedThresholdSent: false,
            error: error instanceof Error ? error.message : String(error),
          }));
        const writerDbPath = normalizePathValue(writer.target.resolvedDbPath);
        const readerDbPath = normalizePathValue(reader.target.resolvedDbPath);
        defaultVisibility.push({
          scenario: "default-cwd",
          writer: { surface: writer.spec.surface, cwd: writer.spec.cwd },
          reader: { surface: reader.spec.surface, cwd: reader.spec.cwd },
          writerDbPath,
          readerDbPath,
          sameStore:
            writerDbPath !== null &&
            readerDbPath !== null &&
            writerDbPath === readerDbPath,
          visible: result.tokenPresent === true,
          readerStatus: result.status,
          readerItemCount: result.itemCount,
          ...(result.error !== undefined
            ? { error: sanitizeDiagnosticText(result.error, forbiddenTexts) }
            : {}),
        });
      }
    }
    const defaultComparison = compareSurfaceTargets(
      defaultEntries.map((entry) => entry.target),
      { expectedScopeId: PROBE_SCOPE_ID },
    );
    const storeDivergenceDetected =
      defaultComparison.storeDivergent ||
      defaultComparison.divergentCwds ||
      defaultVisibility.some((pair) => !pair.visible);
    const storeDivergenceControl: StoreDivergenceControl = {
      detected: storeDivergenceDetected,
      comparison: defaultComparison,
      targets: defaultEntries.map((entry) => entry.target),
      visibility: defaultVisibility,
    };

    // ---- Diagnostic control 2: literal `private` vs `scope:private` ----
    const scopeSpec = makeSpec("scope-drift", "standalone-mcp", "a", {
      dataDir: diagDataDir,
      dbPath: diagDbPath,
      scopeId: "private",
    });
    const scopeSession = await openSessionSafe(driver, scopeSpec);
    opened.push(scopeSession);
    const scopeTarget = await targetSafe(scopeSession, scopeSpec, forbiddenTexts);
    allTargets.push(scopeTarget);
    const scopeToken = nextToken("scope-drift");
    allTokens.push(scopeToken);
    const scopeRecord = await scopeSession
      .record({ token: scopeToken, scopeId: "private" })
      .catch((error: unknown) => ({
        ok: false,
        resolvedDbPath: null,
        scopeIdsObserved: [],
        error: error instanceof Error ? error.message : String(error),
      }));
    scopeTarget.scopeIds = enrichedScopeIds(scopeTarget, scopeRecord.scopeIdsObserved);
    if (scopeTarget.resolvedDbPath === null && scopeRecord.resolvedDbPath !== null) {
      scopeTarget.resolvedDbPath = normalizePathValue(scopeRecord.resolvedDbPath);
    }
    writes.push({
      scenario: scopeSpec.scenario,
      surface: scopeSpec.surface,
      cwd: scopeSpec.cwd,
      resolvedDbPath: scopeTarget.resolvedDbPath,
      scopeIdsObserved: uniqueStrings([
        "private",
        ...scopeRecord.scopeIdsObserved,
        ...scopeTarget.scopeIds,
      ]),
      recorded: scopeRecord.ok,
      ...(scopeRecord.error !== undefined
        ? { error: sanitizeDiagnosticText(scopeRecord.error, forbiddenTexts) }
        : {}),
    });
    const literalScopeRequest: ProbeRecallRequest = {
      query: scopeToken,
      token: scopeToken,
      scopeId: "private",
      mode: "default",
      calibratedMinRelevance,
      k: PROBE_RECALL_K,
      requestedRerank: false,
    };
    const canonicalScopeRequest: ProbeRecallRequest = {
      query: scopeToken,
      token: scopeToken,
      scopeId: PROBE_SCOPE_ID,
      mode: "default",
      calibratedMinRelevance,
      k: PROBE_RECALL_K,
      requestedRerank: false,
    };
    const literalScopeResult = await scopeSession
      .recall(literalScopeRequest)
      .catch((error: unknown) => ({
        resolvedDbPath: null,
        status: null,
        itemCount: 0,
        tokenPresent: false,
        reranked: false,
        rerankMs: 0,
        fusedCandidates: 0,
        abstained: false,
        elapsedMs: 0,
        embedderId: null,
        scopeIdsObserved: [],
        calibratedThresholdSent: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    const canonicalScopeResult = await scopeSession
      .recall(canonicalScopeRequest)
      .catch((error: unknown) => ({
        resolvedDbPath: null,
        status: null,
        itemCount: 0,
        tokenPresent: false,
        reranked: false,
        rerankMs: 0,
        fusedCandidates: 0,
        abstained: false,
        elapsedMs: 0,
        embedderId: null,
        scopeIdsObserved: [],
        calibratedThresholdSent: false,
        error: error instanceof Error ? error.message : String(error),
      }));
    const literalScopeDiag = toRecallDiagnostics({
      spec: scopeSpec,
      target: scopeTarget,
      mode: "default",
      request: literalScopeRequest,
      result: literalScopeResult,
      calibratedMinRelevance,
      forbidden: forbiddenTexts,
    });
    const canonicalScopeDiag = toRecallDiagnostics({
      spec: scopeSpec,
      target: scopeTarget,
      mode: "default",
      request: canonicalScopeRequest,
      result: canonicalScopeResult,
      calibratedMinRelevance,
      forbidden: forbiddenTexts,
    });
    recallObs.push(literalScopeDiag, canonicalScopeDiag);
    scopeTarget.scopeIds = enrichedScopeIds(scopeTarget, [
      ...literalScopeDiag.scopeIdsObserved,
      ...canonicalScopeDiag.scopeIdsObserved,
    ]);
    const scopeObserved = uniqueStrings([
      ...scopeTarget.scopeIds,
      ...literalScopeDiag.scopeIdsObserved,
      ...canonicalScopeDiag.scopeIdsObserved,
    ]);
    const scopeDrift = detectScopeSpellingDrift(scopeObserved);
    const scopeDriftDetected =
      scopeDrift.detected ||
      (scopeRecord.ok &&
        literalScopeResult.tokenPresent &&
        !canonicalScopeResult.tokenPresent);
    const scopeSpellingControl: ScopeSpellingDriftControl = {
      detected: scopeDriftDetected,
      observedScopeIds: scopeObserved,
      literalPrivatePresent: scopeDrift.literalPrivate.length > 0,
      canonicalPrivatePresent: scopeDrift.canonicalPrivate.length > 0,
      target: scopeTarget,
      writeOk: scopeRecord.ok,
      visibleLiteral: literalScopeResult.tokenPresent,
      visibleCanonical: canonicalScopeResult.tokenPresent,
      checks: [
        {
          id: "negative.scope_spelling.target_scopes",
          pass: scopeTarget.scopeIds.length > 0,
          ...(scopeTarget.scopeIds.length > 0
            ? {}
            : { detail: "no scope ids observed for scope-drift target" }),
        },
        {
          id: "negative.scope_spelling.cross_spelling",
          pass:
            scopeRecord.ok &&
            literalScopeResult.tokenPresent &&
            !canonicalScopeResult.tokenPresent,
        },
      ],
    };

    // ---- Positive target comparison + checks ----
    const positiveTargets = positiveEntries.map(
      (entry) => entry.target as SurfaceTarget,
    );
    const positiveComparison = compareSurfaceTargets(positiveTargets, {
      ...(targetPath ? { expectedDbPath: targetPath } : {}),
      expectedScopeId: PROBE_SCOPE_ID,
      recalls: positiveRecallObs,
      configuredReranker: rerankConfigured,
    });

    const positiveChecks: ProbeCheck[] = [];
    for (const entry of positiveEntries) {
      const target = entry.target as SurfaceTarget;
      const key = `${entry.spec.surface}.${entry.spec.cwd}`;
      const expected = targetPath;
      const observed = normalizePathValue(target.resolvedDbPath);
      positiveChecks.push({
        id: `positive.store.${key}`,
        pass: expected !== null && observed !== null && observed === expected,
        ...(expected !== null && observed === expected
          ? {}
          : {
              detail: `expected explicit shared store, observed ${observed ?? "none"}`,
            }),
      });
      positiveChecks.push({
        id: `positive.scope.${key}`,
        pass: target.scopeIds.includes(PROBE_SCOPE_ID),
        ...(target.scopeIds.includes(PROBE_SCOPE_ID)
          ? {}
          : {
              detail: `expected ${PROBE_SCOPE_ID} among observed scope ids`,
            }),
      });
      const write = writes.find(
        (item) =>
          item.scenario === "positive" &&
          item.surface === entry.spec.surface &&
          item.cwd === entry.spec.cwd,
      );
      positiveChecks.push({
        id: `positive.write.${key}`,
        pass: write?.recorded === true,
        ...(write?.recorded === true
          ? {}
          : { detail: "synthetic token was not recorded through this surface" }),
      });
    }
    for (const pair of visibilityPairs.filter(
      (item) => item.scenario === "positive",
    )) {
      positiveChecks.push({
        id: `positive.visible.${pair.writer.surface}.${pair.writer.cwd}->${pair.reader.surface}.${pair.reader.cwd}`,
        pass: pair.visible,
        ...(pair.visible
          ? {}
          : {
              detail: `sameStore=${String(pair.sameStore)} status=${pair.readerStatus ?? "none"} items=${pair.readerItemCount}`,
            }),
      });
    }
    for (const observation of positiveRecallObs) {
      const ok =
        observation.error === undefined &&
        observation.tokenPresent &&
        observation.status === "ok" &&
        observation.itemCount > 0;
      positiveChecks.push({
        id: `positive.${observation.mode}.${observation.surface}.${observation.cwd}.recall`,
        pass: ok,
        ...(ok
          ? {}
          : {
              detail: `status=${observation.status ?? "none"} items=${observation.itemCount} tokenPresent=${String(observation.tokenPresent)}`,
            }),
      });
    }
    const positivePass = positiveChecks.every((check) => check.pass);
    const positiveControl: PositiveControlResult = {
      pass: positivePass,
      tokenDigest: sha256Hex(controlToken),
      checks: positiveChecks,
      comparison: positiveComparison,
    };

    // ---- Rerank-inactive control ----
    const rerankResult = detectRerankInactive(positiveRecallObs, {
      configuredReranker: rerankConfigured,
    });
    const rerankControl: RerankActivityControl = {
      detected: rerankResult.detected,
      configured: rerankResult.configured,
      observations: positiveRecallObs.map((observation) => ({
        scenario: observation.scenario,
        surface: observation.surface,
        cwd: observation.cwd,
        mode: observation.mode,
        requestedRerank: observation.requestedRerank,
        rerankConfigured: observation.rerankConfigured,
        reranked: observation.stats.reranked,
        rerankMs: observation.stats.rerankMs,
        status: observation.status,
        itemCount: observation.itemCount,
      })),
      inactive: rerankResult.inactive,
    };

    // ---- Assemble negative control ----
    const negativeChecks: ProbeCheck[] = [
      {
        id: "negative.store_divergence.evaluated",
        pass: defaultEntries.length > 0,
      },
      ...scopeSpellingControl.checks,
      {
        id: "negative.rerank_inactive.evaluated",
        pass: positiveRecallObs.some((observation) => observation.requestedRerank),
      },
    ];
    const negativeControl: NegativeControlResult = {
      storeDivergence: storeDivergenceControl,
      scopeSpellingDrift: scopeSpellingControl,
      rerankInactive: rerankControl,
      checks: negativeChecks,
      passed: negativeChecks.every((check) => check.pass),
    };

    // ---- Diagnostics + content-free envelope ----
    for (const diagnostic of positiveComparison.diagnostics) {
      diagnostics.push({ ...diagnostic, scenario: "positive" });
    }
    for (const diagnostic of defaultComparison.diagnostics) {
      diagnostics.push({ ...diagnostic, scenario: "default-cwd" });
    }
    if (scopeSpellingControl.detected) {
      diagnostics.push({
        code: "scope_spelling_drift",
        severity: "warning",
        message: "literal `private` and canonical `scope:private` observed as distinct scopes",
        scenario: "scope-drift",
        surface: scopeSpec.surface,
        cwd: scopeSpec.cwd,
        details: {
          observedScopeIds: scopeSpellingControl.observedScopeIds,
          literalPrivatePresent: scopeSpellingControl.literalPrivatePresent,
          canonicalPrivatePresent: scopeSpellingControl.canonicalPrivatePresent,
          visibleLiteral: scopeSpellingControl.visibleLiteral,
          visibleCanonical: scopeSpellingControl.visibleCanonical,
        },
      });
    }
    for (const finding of rerankResult.inactive) {
      diagnostics.push({
        code: "rerank_inactive",
        severity: "warning",
        message: "rerank requested with a configured reranker but stats.reranked was false",
        scenario: finding.scenario,
        surface: finding.surface,
        cwd: finding.cwd,
        mode: finding.mode,
        details: {
          rerankerId: finding.rerankerId,
          reranked: finding.reranked,
          rerankMs: finding.rerankMs,
          status: finding.status,
          itemCount: finding.itemCount,
          fusedCandidates: finding.fusedCandidates,
        },
      });
    }
    for (const observation of positiveRecallObs) {
      if (
        observation.mode === "calibrated" &&
        observation.calibratedThresholdRequested !== null &&
        !observation.calibratedThresholdSent
      ) {
        diagnostics.push({
          code: "calibrated_threshold_unapplied",
          severity: "info",
          message: "calibrated recall did not transport minRelevance on this surface",
          scenario: observation.scenario,
          surface: observation.surface,
          cwd: observation.cwd,
          mode: observation.mode,
          details: { calibratedThresholdRequested: observation.calibratedThresholdRequested },
        });
      }
    }
    for (const target of allTargets) {
      if (target.error !== undefined) {
        diagnostics.push({
          code: "surface_error",
          severity: "error",
          message: "surface target observation failed",
          scenario: target.scenario,
          surface: target.surface,
          cwd: target.cwd,
          details: { error: target.error },
        });
      }
    }
    for (const write of writes) {
      if (write.error !== undefined) {
        diagnostics.push({
          code: "surface_error",
          severity: "error",
          message: "surface record failed",
          scenario: write.scenario,
          surface: write.surface,
          cwd: write.cwd,
          details: { error: write.error },
        });
      }
    }
    for (const observation of recallObs) {
      if (observation.error !== undefined) {
        diagnostics.push({
          code: "surface_error",
          severity: "error",
          message: "surface recall failed",
          scenario: observation.scenario,
          surface: observation.surface,
          cwd: observation.cwd,
          mode: observation.mode,
          details: { error: observation.error },
        });
      }
    }
    if (!positiveControl.pass) {
      const failed = positiveChecks
        .filter((check) => !check.pass)
        .map((check) => check.id);
      diagnostics.push({
        code: "positive_control_failed",
        severity: "error",
        message: "positive parity control failed",
        scenario: "positive",
        details: { failedChecks: failed },
      });
    }

    const homeResolved = resolve(home);
    const rootResolved = resolve(root);
    const allowlistedKeys = new Set<string>([
      ...PROBE_ENV_ALLOWLIST,
      ...Object.keys(overrides),
    ]);
    const allowlistedEnv =
      Object.keys(env).every((key) => allowlistedKeys.has(key)) &&
      env.HOME === home &&
      env.TMPDIR === tmpDir &&
      (!Object.prototype.hasOwnProperty.call(env, "CORTEX_URL") ||
        Object.prototype.hasOwnProperty.call(overrides, "CORTEX_URL"));
    const zeroRealUserDb =
      homeResolved.startsWith(rootResolved) &&
      homeResolved !== resolve(process.env.HOME ?? homeResolved) &&
      resolve(cwdA).startsWith(rootResolved) &&
      resolve(cwdB).startsWith(rootResolved);
    const isolationChecks: ProbeCheck[] = [
      { id: "isolated.env_allowlist", pass: allowlistedEnv },
      { id: "isolated.zero_real_user_db", pass: zeroRealUserDb },
    ];
    if (!allowlistedEnv) {
      diagnostics.push({
        code: "env_not_isolated",
        severity: "error",
        message: "probe environment contains an unallowlisted key or path",
        details: { envKeys: Object.keys(env).sort() },
      });
    }
    if (!zeroRealUserDb) {
      diagnostics.push({
        code: "env_not_isolated",
        severity: "error",
        message: "probe home/cwd is not inside the disposable root",
      });
    }

    const isolated: RouteParityProbeIsolation = {
      root,
      home,
      tmpDir,
      cwds: { a: cwdA, b: cwdB },
      envKeys: Object.keys(env).sort(),
      allowlistedEnv,
      zeroRealUserDb,
    };
    const seenDiagnostics = new Set<string>();
    const uniqueDiagnostics = diagnostics.filter((diagnostic) => {
      const key = JSON.stringify(diagnostic);
      if (seenDiagnostics.has(key)) return false;
      seenDiagnostics.add(key);
      return true;
    });

    const report: ProbeReport = {
      schema: ROUTE_PARITY_PROBE_SCHEMA,
      probeId,
      generatedAt: new Date().toISOString(),
      isolated,
      settings: {
        surfaces,
        cwds: [...PROBE_CWDS],
        expectedScopeId: PROBE_SCOPE_ID,
        calibratedMinRelevance,
        configuredReranker: rerankConfigured,
        rerankEnv: env.CORTEX_RERANK ?? null,
      },
      tokenDigest: sha256Hex(tokenSeed),
      targets: allTargets,
      writes,
      recall: recallObs,
      visibility: visibilityPairs,
      controls: {
        positive: positiveControl,
        negative: negativeControl,
      },
      diagnostics: uniqueDiagnostics,
      checks: [],
      contentFree: true,
      contentFreeValidation: { pass: true, violations: [] },
      measurementValid: false,
      ok: false,
    };

    const contentValidation = validateContentFreeReport(report, forbiddenTexts);
    report.contentFree = contentValidation.pass;
    report.contentFreeValidation = contentValidation;
    if (!contentValidation.pass) {
      report.diagnostics.push({
        code: "content_leak",
        severity: "error",
        message: "report contained forbidden raw text, key material or a secret field",
        details: { violations: contentValidation.violations },
      });
    }
    const contentChecks: ProbeCheck[] = [
      { id: "content_free.report", pass: contentValidation.pass },
    ];
    const surfaceErrors = report.diagnostics.some(
      (diagnostic) =>
        diagnostic.code === "surface_error" &&
        (diagnostic.scenario === "positive" || diagnostic.scenario === "default-cwd"),
    );
    const measurementValid =
      !surfaceErrors &&
      contentValidation.pass &&
      isolationChecks.every((check) => check.pass);
    report.measurementValid = measurementValid;
    report.checks = [
      ...isolationChecks,
      ...positiveChecks,
      ...negativeChecks,
      ...contentChecks,
    ];
    report.ok = measurementValid && positiveControl.pass;
    return report;
  } finally {
    for (const session of opened) {
      try {
        await session.close?.();
      } catch {
        /* best effort */
      }
    }
    try {
      await driver.cleanup?.();
    } catch {
      /* best effort */
    }
    if (!options.keepTemp) {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// CLI entry point
// ---------------------------------------------------------------------------

interface CliProbeArgs {
  json: boolean;
  out?: string;
  keepTemp: boolean;
  options: RunRouteParityProbeOptions;
}

function parseProbeArgv(argv: readonly string[]): CliProbeArgs {
  let json = false;
  let out: string | undefined;
  let keepTemp = false;
  let token: string | undefined;
  let tmpRoot: string | undefined;
  let calibratedMinRelevance: number | undefined;
  let configuredReranker: boolean | undefined;
  let timeoutMs: number | undefined;
  let cliPath: string | undefined;
  let mcpPath: string | undefined;
  let surfaces: ProbeSurface[] | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    const next = (): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      index += 1;
      return value;
    };
    switch (arg) {
      case "--json":
        json = true;
        break;
      case "--out":
        out = next();
        break;
      case "--keep-temp":
        keepTemp = true;
        break;
      case "--token":
        token = next();
        break;
      case "--tmp-root":
        tmpRoot = next();
        break;
      case "--calibrated-min-relevance":
        calibratedMinRelevance = Number(next());
        break;
      case "--no-rerank":
        configuredReranker = false;
        break;
      case "--rerank":
        configuredReranker = true;
        break;
      case "--timeout-ms":
        timeoutMs = Number(next());
        break;
      case "--cli":
        cliPath = next();
        break;
      case "--mcp":
        mcpPath = next();
        break;
      case "--surfaces":
        surfaces = next()
          .split(",")
          .map((entry) => entry.trim())
          .filter((entry): entry is ProbeSurface =>
            (PROBE_SURFACES as readonly string[]).includes(entry),
          );
        break;
      default:
        throw new Error(`unknown argument ${arg}`);
    }
  }
  const bun = defaultBunBinary();
  const options: RunRouteParityProbeOptions = {
    keepTemp,
    ...(token !== undefined ? { token } : {}),
    ...(tmpRoot !== undefined ? { tmpRoot } : {}),
    ...(calibratedMinRelevance !== undefined ? { calibratedMinRelevance } : {}),
    ...(configuredReranker !== undefined ? { configuredReranker } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(cliPath !== undefined ? { cli: { command: bun, args: [resolve(cliPath)] } } : {}),
    ...(mcpPath !== undefined ? { mcp: { command: bun, args: [resolve(mcpPath)] } } : {}),
    ...(surfaces !== undefined && surfaces.length > 0 ? { surfaces } : {}),
  };
  return { json, out, keepTemp, options };
}

if (import.meta.main) {
  const parsed = parseProbeArgv(process.argv.slice(2));
  const report = await runRouteParityProbe(parsed.options);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (parsed.out) writeFileSync(parsed.out, serialized);
  if (parsed.json || !parsed.out) process.stdout.write(serialized);
  process.exitCode = report.ok ? 0 : 1;
}
