/**
 * Wave 64 — universal activation doctor and cross-platform service detection.
 *
 * This module is deliberately additive and owns two responsibilities:
 *
 *  1. `runCortexDoctor()` — a content-free health and activation diagnostic
 *     emitted under the `cortex/doctor-report@1` schema. It verifies one
 *     canonical target across CLI/MCP/adapter surfaces, reports the effective
 *     embedder/reranker stack with zero silent fallbacks, optionally runs an
 *     isolated temp-scope disposable roundtrip (`record -> recall ->
 *     correct/withdraw -> forget`) on a temporary SQLite store, and optionally
 *     proves zero external network egress in `--offline` mode. Required check
 *     failure maps to exit code 1 plus plain-language recovery commands.
 *
 *  2. `resolveServiceBackend()` — cross-platform supervisor selection, fixing
 *     the historical `win32 -> systemd` fallback: Linux gets `systemd-user`,
 *     macOS gets `launchd-user`, and Windows gets `windows-task-scheduler`,
 *     each with deterministic dry-run definition builders (unit / plist /
 *     Task Scheduler XML).
 *
 * The doctor never introduces a new `CORTEX_*` environment variable. It reads
 * only the existing target and model-stack variables through their canonical
 * owners (`target-resolver.ts`, `model-config.ts`).
 */

import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  CORTEX_CORE_VERSION,
  CortexEngine,
  CortexError,
  generateKeypair,
  ONNX_EMBEDDER_PRESETS,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { normalizeDaemonUrl } from "./daemon-client.ts";
import { smokeCheckHermesPlugin } from "./installer.ts";
import {
  observeLearningReadinessFromPath,
  readLearningReadinessFromPath,
  type LearningReadiness,
  type LearningReadinessPathObservation,
} from "./p97-learning-readiness.ts";
import { createModelsFromEnv, type ModelStack } from "./model-config.ts";
import {
  resolveDaemonMemoryBudget,
  smallHostMemoryWarnings,
  type ConcurrencySummary,
  type DaemonMemoryBudget,
} from "./memory-budget.ts";
import { resolveOcrConfig } from "./ocr-config.ts";
import { resolveVisionConfig } from "./vision-config.ts";
import {
  defaultCliEntrypoint,
  normalizeServiceName,
  renderLaunchdPlist,
  renderSystemdUserUnit,
  type LaunchdPlistOptions,
  type ServiceUnitOptions,
} from "./service.ts";
import {
  buildHarnessMcpTargetConfig,
  resolveCortexTarget,
  type CortexTargetResolution,
  type TargetDiagnostic,
} from "./target-resolver.ts";
import { CORTEX_VERSION } from "./version.ts";
import {
  scanHostInstalls,
  type HostInstallReport,
} from "./host-install/inspect.ts";

// ---------------------------------------------------------------------------
// public constants and types
// ---------------------------------------------------------------------------

export const DOCTOR_REPORT_SCHEMA = "cortex/doctor-report@1";
export const DOCTOR_PROBE_PREFIX = "cortex-doctor-probe-";

export type DoctorCheckId =
  | "target-resolution"
  | "config-consistency"
  | "model-stack"
  | "disposable-roundtrip"
  | "offline-zero-egress"
  | "service-backend"
  | "memory-budget"
  | "harness-hermes"
  | "host-install";

export type DoctorHarnessFilter = "hermes" | "all";

export type DoctorCheckStatus = "pass" | "fail" | "skipped";

export interface DoctorCheck {
  id: DoctorCheckId;
  required: boolean;
  ok: boolean;
  status: DoctorCheckStatus;
  summary: string;
  recovery: string[];
  details?: Record<string, unknown>;
}

export interface DoctorOptions {
  /** Run the isolated temp-store record -> recall -> correct -> forget probe. */
  disposable?: boolean;
  /** Enforce zero external network egress for the whole diagnostic. */
  offline?: boolean;
  /** Explicit local SQLite target (same precedence as `--db`). */
  dbPath?: string;
  /** Explicit local data directory (`<dir>/cortex.db`, same as `--dir`). */
  dataDir?: string;
  /** Force local mode, ignoring configured daemon URLs and lock (`--local`). */
  local?: boolean;
  /** Explicit daemon target (same precedence as `--url`). */
  daemonUrl?: string;
  /** Override home directory for target/config resolution. */
  homeDir?: string;
  /** Platform override so every OS service path is testable on Linux. */
  platform?: NodeJS.Platform;
  /** Injected environment (defaults to `process.env`). */
  env?: Record<string, string | undefined>;
  /** Base directory for project-scope config scanning (defaults to cwd). */
  cwd?: string;
  /** Explicit scope override for the resolved target. */
  scopeId?: string;
  /** Credential for daemon target resolution probes. */
  apiKey?: string;
  /** Injectable fetch for tests/offline verification. */
  fetchImpl?: typeof fetch;
  /** Daemon probe timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional harness preflight selector (`--harness hermes` or `all`). */
  harness?: DoctorHarnessFilter;
}

export interface DoctorConfigSourceHint {
  kind: "local" | "daemon";
  dbPath?: string;
  daemonUrl?: string;
  fingerprint?: string;
  consistent: boolean;
  reason?: string;
}

export interface DoctorConfigSource {
  name: string;
  kind: "cli" | "mcp" | "adapter" | "resolver";
  path?: string;
  hints: DoctorConfigSourceHint[];
  consistent: boolean;
  reason?: string;
}

export interface DoctorConfigMismatch {
  source: string;
  expected: string;
  actual: string;
  reason: string;
}

export interface DoctorConfigConsistencyReport {
  ok: boolean;
  expectedDbPath: string | null;
  expectedDaemonUrl: string | null;
  expectedFingerprint: string | null;
  sources: DoctorConfigSource[];
  mismatches: DoctorConfigMismatch[];
  recovery: string[];
}

export interface DoctorEffectiveRole {
  role: "embedder" | "reranker";
  active: boolean;
  configured: boolean;
  mode: string;
  model: string | null;
  source: "env" | "default";
  silentFallback: boolean;
  degraded?: boolean;
  degradedReason?: string;
}

export interface DoctorModelStackReport {
  ok: boolean;
  zeroSilentFallback: boolean;
  silentFallback: boolean;
  fallbacks: string[];
  tier: string | null;
  tierLabel: string | null;
  roles: string[];
  egressHosts: string[];
  embedder: DoctorEffectiveRole;
  reranker: DoctorEffectiveRole;
  summary?: {
    mode: string;
    roles: string[];
    egressHosts: string[];
    embedder: string | null;
    reranker: string | null;
    decisionModel: string | null;
    builder: string | null;
    queryDecomposer: string | null;
  };
  error?: string;
  recovery: string[];
}

export interface DoctorProbeStep {
  ok: boolean;
  status: string;
  count?: number;
  error?: string;
}

export interface DoctorQuoteRetrievalStep {
  ok: boolean;
  status: "verified" | "missing" | "unverified" | "error" | "skipped" | "not_run";
  durationMs: number | null;
  verifiedCitations: number;
  error?: string;
}

export interface DoctorDisposableReport {
  attempted: boolean;
  ok: boolean;
  scopeIsolated: boolean;
  tempStoreCleaned: boolean;
  quoteRetrieval?: DoctorQuoteRetrievalStep;
  quote?: string;
  verifiedQuote?: string;
  quoteVerified?: boolean;
  quoteStatus?: string;
  record: DoctorProbeStep;
  recall: DoctorProbeStep;
  correct: DoctorProbeStep;
  freshness: DoctorProbeStep;
  forget: DoctorProbeStep;
  zeroLeak: DoctorProbeStep;
  cleanup: DoctorProbeStep;
  steps: {
    record: DoctorProbeStep;
    recall: DoctorProbeStep;
    correct: DoctorProbeStep;
    freshness: DoctorProbeStep;
    forget: DoctorProbeStep;
    zeroLeak: DoctorProbeStep;
    cleanup: DoctorProbeStep;
  };
  error?: string;
  recovery: string[];
}

export interface DoctorOfflineReport {
  requested: boolean;
  ok: boolean;
  externalEgressAttempts: number;
  attemptedHosts: string[];
  configuredEgressHosts: string[];
  externalConfiguredEgressHosts: string[];
  daemonLoopbackOnly: boolean;
  modelRolesLocalOnly: boolean;
  recovery: string[];
  error?: string;
}

export interface DoctorServiceReport {
  platform: NodeJS.Platform;
  backend: DoctorServiceBackend;
  supported: boolean;
  templateKind: "systemd-unit" | "launchd-plist" | "windows-task-xml";
  description: string;
}

export interface DoctorTargetReport {
  mode: CortexTargetResolution["mode"];
  source: CortexTargetResolution["source"];
  scopeId: string;
  dbPath?: string;
  daemonUrl?: string;
  storeFingerprint: string | null;
  warnings: TargetDiagnostic[];
  errors: TargetDiagnostic[];
}

export interface DoctorVersionReport {
  cli: string;
  core: string;
  corePath: string | null;
  prefixCoreVersion: string | null;
  versionDrift: boolean;
}

export interface DoctorHermesSidecarStatus {
  path: string;
  exists: boolean;
  validJson: boolean;
  hasPromptNote: boolean;
  hasRecallToolNote: boolean;
  hasToolNotes: boolean;
}

export interface DoctorHermesHarnessReport {
  installed: boolean;
  compiles: boolean;
  imports: boolean;
  version: string | null;
  pluginDir: string;
  sidecar: DoctorHermesSidecarStatus;
  detail: string;
  error?: string;
}

export interface DoctorHarnessesReport {
  hermes?: DoctorHermesHarnessReport;
}

export const DOCTOR_CAPABILITIES_SCHEMA = "cortex/doctor-capabilities@1" as const;

export type DoctorCapabilityId =
  | "embedder"
  | "reranker"
  | "decision-model"
  | "builder-llm"
  | "local-store"
  | "local-lifecycle"
  | "learning-queue"
  | "quote-retrieval"
  | "hermes"
  | "opencode"
  | "pi";

export interface DoctorConfiguredCapability {
  id: DoctorCapabilityId;
  configured: boolean;
  state: "configured" | "default" | "disabled" | "not_configured" | "unavailable";
  mode: string;
  source: "env" | "default" | "target" | "none";
  model: string | null;
  reason?: string;
}
export interface DoctorLoadObservation {
  id: DoctorCapabilityId;
  status: "resolved" | "builtin" | "missing" | "not_attempted" | "disabled" | "unavailable" | "not_configured";
  observed: boolean | null;
  kind: "onnx-package" | "onnx-runtime" | "onnx-weights" | "builtin" | "sqlite-driver" | "sqlite-file" | "learning-queue" | "module" | "remote-endpoint" | "none";
  path?: string;
  assets?: { packagePath?: string; runtimePath?: string; weightsPath?: string };
  reason?: string;
}
export interface DoctorUsableObservation {
  id: DoctorCapabilityId;
  status: "usable" | "degraded" | "failed" | "unverified" | "unknown" | "unavailable" | "disabled" | "skipped";
  usable: boolean | null;
  configured?: boolean;
  loadObserved?: boolean;
  durationMs: number | null;
  reason?: string;
  details?: Record<string, unknown>;
}
export interface DoctorCapabilityRecord {
  id: string;
  configured: boolean;
  loadObserved: boolean;
  usable: boolean;
  status: string;
  reason?: string;
  durationMs?: number | null;
}
export interface DoctorCapabilitiesReport {
  schema: typeof DOCTOR_CAPABILITIES_SCHEMA;
  configured: DoctorConfiguredCapability[];
  loadObserved: DoctorLoadObservation[];
  usable: DoctorUsableObservation[];
  offline: boolean;
  disposable: boolean;
  parity: DoctorCapabilityRecord;
  embedder: DoctorCapabilityRecord;
  reranker: DoctorCapabilityRecord;
  decision_model: DoctorCapabilityRecord;
  builder_llm: DoctorCapabilityRecord;
  local_store: DoctorCapabilityRecord;
  local_lifecycle: DoctorCapabilityRecord;
  learning_queue: DoctorCapabilityRecord;
  learning_worker: DoctorCapabilityRecord;
  quote_retrieval: DoctorCapabilityRecord;
  hermes: DoctorCapabilityRecord;
  opencode: DoctorCapabilityRecord;
  pi: DoctorCapabilityRecord;
}

export interface DoctorQueueReadinessReceipt {
  source: "local-sqlite";
  readOnly: true;
  mutated: false;
  writes: 0;
  observedAtMs: number;
  storeFingerprint: string;
  scopeId: string;
  readiness: LearningReadiness;
}

export interface DoctorMemoryReport {
  process: {
    rssBytes: number;
    heapUsedBytes: number;
  };
  budget: DaemonMemoryBudget;
  concurrency: ConcurrencySummary;
  advisories: string[];
}

export interface DoctorReport {
  schema: typeof DOCTOR_REPORT_SCHEMA;
  capabilities?: DoctorCapabilitiesReport;
  queueReceipt?: DoctorQueueReadinessReceipt;
  durationMs?: number;
  contentFree: true;
  ok: boolean;
  exitCode: 0 | 1;
  platform: NodeJS.Platform;
  serviceBackend: DoctorServiceBackend;
  versions: DoctorVersionReport;
  target: DoctorTargetReport;
  checks: DoctorCheck[];
  recovery: string[];
  hostInstall?: HostInstallReport;
  warnings: TargetDiagnostic[];
  configConsistency: DoctorConfigConsistencyReport;
  modelStack: DoctorModelStackReport;
  service: DoctorServiceReport;
  harnesses?: DoctorHarnessesReport;
  disposable?: DoctorDisposableReport;
  offline?: DoctorOfflineReport;
  /** Scope-clipped, content-free learning readiness when a local store is readable. */
  learningReadiness?: LearningReadiness;
  readiness?: LearningReadiness;
  /** Cgroup-aware daemon memory budget, process RSS, effective concurrency & advisories. */
  memory?: DoctorMemoryReport;
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function failMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) return error.message;
  return String(error);
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values.filter((value) => value.length > 0))];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expandHome(raw: string, homeDir: string): string {
  const value = raw.trim();
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(homeDir, value.slice(2));
  return value;
}

function isWindowsAbsolutePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/u.test(value) || value.startsWith("\\\\");
}

/** Lexical canonicalization for path comparisons; never touches the filesystem. */
function canonicalPathKey(raw: string, platform: NodeJS.Platform): string {
  const value = expandHome(raw, homedir());
  if (platform === "win32" && isWindowsAbsolutePath(value)) {
    const slashed = value.replace(/\//gu, "\\").replace(/\\+$/u, "");
    const drive = slashed.slice(0, 1).toUpperCase();
    return `${drive}${slashed.slice(1).toLowerCase()}`;
  }
  if (isWindowsAbsolutePath(value)) {
    const slashed = value.replace(/\//gu, "\\").replace(/\\+$/u, "");
    return `${slashed.slice(0, 1).toUpperCase()}${slashed.slice(1).toLowerCase()}`;
  }
  return resolve(value);
}

function resolveConfigPath(raw: string, baseDir: string, homeDir: string): string {
  const expanded = expandHome(raw, homeDir);
  if (isWindowsAbsolutePath(expanded) || isAbsolute(expanded)) return expanded;
  return resolve(baseDir, expanded);
}

function canonicalUrlOrUndefined(raw: string): string | undefined {
  const value = nonEmpty(raw);
  if (!value) return undefined;
  if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/u.test(value)) return undefined;
  if (!/^(?:https?:\/\/|\[?[A-Za-z0-9._:-]+\]?:\d+)/u.test(value)) return undefined;
  try {
    return normalizeDaemonUrl(value);
  } catch {
    return undefined;
  }
}

function safeOrigin(raw: string): string {
  try {
    const url = new URL(raw);
    return `${url.protocol}//${url.host}`;
  } catch {
    return raw.replace(/[?#].*$/u, "");
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, "");
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0.0.0.0" ||
    /^127(?:\.\d{1,3}){3}$/u.test(host)
  );
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

function redactProbeText(message: string, probes: readonly string[]): string {
  let out = message;
  for (const probe of probes) {
    if (probe.length > 0) out = out.replaceAll(probe, "<redacted-probe>");
  }
  return out;
}

// ---------------------------------------------------------------------------
// cross-platform service backend + dry-run template builders
// ---------------------------------------------------------------------------

export type DoctorServiceBackend = "systemd-user" | "launchd-user" | "windows-task-scheduler";

export const DOCTOR_SERVICE_BACKENDS: readonly DoctorServiceBackend[] = [
  "systemd-user",
  "launchd-user",
  "windows-task-scheduler",
];

/**
 * Resolve the per-user supervisor for a platform.
 *
 * `win32` is checked explicitly before the systemd fallback so Windows can
 * never be mis-detected as `systemd` (the historical `serviceBackendFor` bug).
 */
export function resolveServiceBackend(
  platform: NodeJS.Platform = process.platform,
): DoctorServiceBackend {
  if (platform === "darwin") return "launchd-user";
  if (platform === "win32") return "windows-task-scheduler";
  return "systemd-user";
}

export interface ServiceTemplateOptions {
  runtimePath?: string;
  cliEntrypoint?: string;
  dataDir?: string;
  host?: string;
  port?: number;
  serviceName?: string;
  envFilePath?: string;
  envVars?: Record<string, string>;
  homeDir?: string;
  /** Windows Task Scheduler principal identity (defaults to the current user). */
  userId?: string;
}

interface ResolvedServiceTemplateOptions {
  runtimePath: string;
  cliEntrypoint: string;
  dataDir: string;
  host: string;
  port: number;
  serviceName: string;
  envFilePath?: string;
  envVars?: Record<string, string>;
  homeDir: string;
  userId: string;
}

const TEMPLATE_CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;

function assertTemplateNoControls(value: string, field: string, target: string): void {
  if (TEMPLATE_CONTROL_CHARACTERS.test(value)) {
    throw new CortexError(
      "invalid_request",
      `invalid ${field}: control characters (newlines, tabs, DEL) are not allowed in ${target}`,
    );
  }
}

function resolveTemplateOptions(
  options: ServiceTemplateOptions,
): ResolvedServiceTemplateOptions {
  const home = resolve(options.homeDir ?? homedir());
  const rawRuntimePath = options.runtimePath ?? process.execPath;
  const rawCliEntrypoint = options.cliEntrypoint ?? defaultCliEntrypoint();
  const rawDataDir = options.dataDir ?? join(home, ".cortex");
  const rawHost = options.host ?? "127.0.0.1";
  const rawEnvFilePath = options.envFilePath;
  const rawUserId = options.userId ?? "%USERNAME%";
  const rawServiceName = options.serviceName ?? "cortex";

  assertTemplateNoControls(rawRuntimePath, "runtimePath", "a service definition");
  assertTemplateNoControls(rawCliEntrypoint, "cliEntrypoint", "a service definition");
  assertTemplateNoControls(rawDataDir, "dataDir", "a service definition");
  assertTemplateNoControls(rawHost, "host", "a service definition");
  assertTemplateNoControls(rawUserId, "userId", "a service definition");
  assertTemplateNoControls(rawServiceName, "serviceName", "a service definition");
  if (rawEnvFilePath !== undefined) {
    assertTemplateNoControls(rawEnvFilePath, "envFilePath", "a service definition");
  }

  const runtimePath = nonEmpty(rawRuntimePath) ?? process.execPath;
  const cliEntrypoint = nonEmpty(rawCliEntrypoint) ?? defaultCliEntrypoint();
  const dataDir = nonEmpty(rawDataDir) ?? join(home, ".cortex");
  const host = nonEmpty(rawHost) ?? "127.0.0.1";
  const port = options.port ?? 8787;
  const serviceName = normalizeServiceName(rawServiceName);
  const envFilePath = nonEmpty(rawEnvFilePath);
  const userId = nonEmpty(rawUserId) ?? "%USERNAME%";
  if (host.length === 0 || /\s/u.test(host)) {
    throw new CortexError("invalid_request", `invalid host "${host}": no whitespace allowed`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new CortexError(
      "invalid_request",
      `invalid port ${String(port)}: expected an integer between 0 and 65535`,
    );
  }
  if (options.envVars !== undefined) {
    for (const [key, value] of Object.entries(options.envVars)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
        throw new CortexError(
          "invalid_request",
          `invalid environment variable name "${key}": expected [A-Za-z_][A-Za-z0-9_]*`,
        );
      }
      assertTemplateNoControls(value, `environment variable ${key}`, "a service definition");
    }
  }
  return {
    runtimePath,
    cliEntrypoint,
    dataDir,
    host,
    port,
    serviceName,
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    ...(options.envVars !== undefined ? { envVars: options.envVars } : {}),
    homeDir: home,
    userId,
  };
}

function toServiceUnitOptions(resolved: ResolvedServiceTemplateOptions): ServiceUnitOptions {
  return {
    runtimePath: resolved.runtimePath,
    cliEntrypoint: resolved.cliEntrypoint,
    dataDir: resolved.dataDir,
    host: resolved.host,
    port: resolved.port,
    serviceName: resolved.serviceName,
    ...(resolved.envFilePath !== undefined ? { envFilePath: resolved.envFilePath } : {}),
  };
}

/** Deterministic dry-run `systemd --user` unit for the Linux backend. */
export function renderSystemdUserUnitTemplate(options: ServiceTemplateOptions = {}): string {
  return renderSystemdUserUnit(toServiceUnitOptions(resolveTemplateOptions(options)));
}

/** Deterministic dry-run LaunchAgent plist for the macOS backend. */
export function renderLaunchdPlistTemplate(options: ServiceTemplateOptions = {}): string {
  const resolved = resolveTemplateOptions(options);
  const plistOptions: LaunchdPlistOptions = {
    ...toServiceUnitOptions(resolved),
    ...(resolved.envVars !== undefined ? { envVars: resolved.envVars, redactEnvValues: true } : {}),
  };
  return renderLaunchdPlist(plistOptions);
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;")
    .replace(/\r/gu, "&#13;");
}

function escapeTaskArgument(value: string): string {
  if (value.length === 0 || /[\s"]/u.test(value)) {
    return `"${value.replace(/"/gu, '\\"')}"`;
  }
  return value;
}

/**
 * Deterministic dry-run Windows Task Scheduler XML for the `win32` backend.
 *
 * The task runs `cortex serve` at logon with the absolute interpreter, data
 * directory, host and port pinned exactly like the systemd/launchd templates,
 * restarts on failure, and carries no shell indirection (`cmd /c`).
 */
export function renderWindowsTaskTemplate(options: ServiceTemplateOptions = {}): string {
  const resolved = resolveTemplateOptions(options);
  const serveArgs = [
    escapeTaskArgument(resolved.cliEntrypoint),
    "serve",
    "--dir",
    escapeTaskArgument(resolved.dataDir),
    "--host",
    escapeTaskArgument(resolved.host),
    "--port",
    String(resolved.port),
  ].join(" ");
  const taskUri = `\\Cortex\\${resolved.serviceName}`;
  const description = `Cortex knowledge graph daemon (${resolved.serviceName})`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<Task version="1.4" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${escapeXmlText(description)}</Description>`,
    `    <URI>${escapeXmlText(taskUri)}</URI>`,
    "  </RegistrationInfo>",
    "  <Triggers>",
    "    <LogonTrigger>",
    "      <Enabled>true</Enabled>",
    `      <UserId>${escapeXmlText(resolved.userId)}</UserId>`,
    "    </LogonTrigger>",
    "  </Triggers>",
    "  <Principals>",
    '    <Principal id="Author">',
    `      <UserId>${escapeXmlText(resolved.userId)}</UserId>`,
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>false</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>7</Priority>",
    "    <RestartOnFailure>",
    "      <Interval>PT1M</Interval>",
    "      <Count>3</Count>",
    "    </RestartOnFailure>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXmlText(resolved.runtimePath)}</Command>`,
    `      <Arguments>${escapeXmlText(serveArgs)}</Arguments>`,
    `      <WorkingDirectory>${escapeXmlText(resolved.dataDir)}</WorkingDirectory>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\n");
}

/** Render the dry-run definition for an explicit service backend. */
export function renderServiceDryRunTemplate(
  backend: DoctorServiceBackend,
  options: ServiceTemplateOptions = {},
): string {
  switch (backend) {
    case "systemd-user":
      return renderSystemdUserUnitTemplate(options);
    case "launchd-user":
      return renderLaunchdPlistTemplate(options);
    case "windows-task-scheduler":
      return renderWindowsTaskTemplate(options);
  }
}

/** Resolve the backend from the platform, then render its dry-run definition. */
export function renderServiceDryRunTemplateForPlatform(
  platform: NodeJS.Platform = process.platform,
  options: ServiceTemplateOptions = {},
): string {
  return renderServiceDryRunTemplate(resolveServiceBackend(platform), options);
}

// Common aliases so callers can name the operation "build/render ... dry run"
// without depending on one rendering vocabulary.
export const buildSystemdUnitDryRun = renderSystemdUserUnitTemplate;
export const buildLaunchdPlistDryRun = renderLaunchdPlistTemplate;
export const buildWindowsTaskXmlDryRun = renderWindowsTaskTemplate;
export const buildServiceDryRunTemplate = renderServiceDryRunTemplate;
export const renderSystemdUserUnitDryRun = renderSystemdUserUnitTemplate;
export const renderLaunchdPlistDryRun = renderLaunchdPlistTemplate;
export const renderWindowsTaskXmlDryRun = renderWindowsTaskTemplate;

function serviceTemplateKind(
  backend: DoctorServiceBackend,
): DoctorServiceReport["templateKind"] {
  switch (backend) {
    case "systemd-user":
      return "systemd-unit";
    case "launchd-user":
      return "launchd-plist";
    case "windows-task-scheduler":
      return "windows-task-xml";
  }
}

function serviceDescription(backend: DoctorServiceBackend): string {
  switch (backend) {
    case "systemd-user":
      return "Linux systemd --user unit";
    case "launchd-user":
      return "macOS launchd LaunchAgent plist";
    case "windows-task-scheduler":
      return "Windows Task Scheduler logon task XML";
  }
}

// ---------------------------------------------------------------------------
// store fingerprint
// ---------------------------------------------------------------------------

/**
 * Content-free identity fingerprint for a local store.
 *
 * Path is canonicalized for the target platform and, when the file exists,
 * mixed with device/inode so two configs pinning the same store agree while a
 * copied or replaced database does not. Size/mtime are intentionally omitted
 * so a fingerprint stays stable across ordinary writes and WAL activity.
 */
export function storeFingerprint(
  dbPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const key = canonicalPathKey(dbPath, platform);
  let statPart = "missing";
  try {
    if (existsSync(dbPath)) {
      const stats = statSync(dbPath);
      statPart = `dev=${stats.dev};ino=${stats.ino}`;
    }
  } catch {
    statPart = "unreadable";
  }
  return `sha256:${createHash("sha256").update(`${key}\u0000${statPart}`).digest("hex")}`;
}

// ---------------------------------------------------------------------------
// config consistency
// ---------------------------------------------------------------------------

interface RawHint {
  kind: "local" | "daemon";
  value: string;
}

function parseEnvFileHints(raw: string): RawHint[] {
  const hints: RawHint[] = [];
  for (const rawLine of raw.split(/\r?\n/u)) {
    let line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    if (value.length === 0) continue;
    if (key === "CORTEX_DB" || key === "CORTEX_DB_PATH") {
      hints.push({ kind: "local", value });
    } else if (key === "CORTEX_DATA_DIR") {
      hints.push({ kind: "local", value: join(value, "cortex.db") });
    } else if (key === "CORTEX_URL") {
      hints.push({ kind: "daemon", value });
    }
  }
  return hints;
}

function extractJsonHints(
  node: unknown,
  context: {
    cortexFile: boolean;
    baseDir: string;
    homeDir: string;
    hints: Array<{ kind: "local" | "daemon"; value: string; raw: string }>;
  },
): void {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const item = node[i];
      if (typeof item === "string" && item.startsWith("--")) {
        const next = node[i + 1];
        if (typeof next === "string") {
          if (item === "--db") {
            context.hints.push({ kind: "local", value: next, raw: next });
            i += 1;
            continue;
          }
          if (item === "--url" || item === "--daemon") {
            const url = canonicalUrlOrUndefined(next);
            if (url) context.hints.push({ kind: "daemon", value: url, raw: next });
            i += 1;
            continue;
          }
        }
      }
      extractJsonHints(item, context);
    }
    return;
  }
  if (!isRecord(node)) return;
  for (const [key, value] of Object.entries(node)) {
    const childCortex = context.cortexFile || /cortex/iu.test(key);
    if (childCortex && typeof value === "string") {
      if (
        key === "CORTEX_DB" ||
        key === "CORTEX_DB_PATH" ||
        key === "dbPath" ||
        key === "db_path" ||
        key === "db"
      ) {
        if (!/\$\{?[A-Za-z_]/u.test(value)) {
          context.hints.push({ kind: "local", value, raw: value });
        }
      } else if (key === "CORTEX_DATA_DIR" || key === "dataDir" || key === "data_dir") {
        if (!/\$\{?[A-Za-z_]/u.test(value)) {
          context.hints.push({
            kind: "local",
            value: join(resolveConfigPath(value, context.baseDir, context.homeDir), "cortex.db"),
            raw: value,
          });
        }
      } else if (
        key === "CORTEX_URL" ||
        key === "daemonUrl" ||
        key === "baseUrl" ||
        key === "base_url" ||
        key === "url"
      ) {
        const url = canonicalUrlOrUndefined(value);
        if (url) context.hints.push({ kind: "daemon", value: url, raw: value });
      }
    }
    if (Array.isArray(value)) {
      extractJsonHints(value, { ...context, cortexFile: childCortex });
    } else if (isRecord(value)) {
      extractJsonHints(value, { ...context, cortexFile: childCortex });
    }
  }
}

interface ConfigCandidate {
  name: string;
  path: string;
  kind: "cli" | "mcp" | "adapter";
  format: "json" | "env" | "daemon-lock";
  baseDir: string;
  cortexOnly: boolean;
}

function collectConfigCandidates(homeDir: string, cwd: string): ConfigCandidate[] {
  return [
    {
      name: "cli:cortex.env",
      path: join(homeDir, ".config", "cortex", "cortex.env"),
      kind: "cli",
      format: "env",
      baseDir: homeDir,
      cortexOnly: true,
    },
    {
      name: "cli:daemon.json",
      path: join(homeDir, ".cortex", "daemon.json"),
      kind: "cli",
      format: "daemon-lock",
      baseDir: homeDir,
      cortexOnly: true,
    },
    {
      name: "cli:cortex-config.json",
      path: join(homeDir, ".cortex", "config.json"),
      kind: "cli",
      format: "json",
      baseDir: homeDir,
      cortexOnly: true,
    },
    {
      name: "mcp:claude-code:.mcp.json",
      path: join(cwd, ".mcp.json"),
      kind: "mcp",
      format: "json",
      baseDir: cwd,
      cortexOnly: false,
    },
    {
      name: "mcp:claude-code:user",
      path: join(homeDir, ".claude.json"),
      kind: "mcp",
      format: "json",
      baseDir: homeDir,
      cortexOnly: false,
    },
    {
      name: "mcp:cortex-mcp.json",
      path: join(homeDir, ".cortex", "mcp.json"),
      kind: "mcp",
      format: "json",
      baseDir: homeDir,
      cortexOnly: true,
    },
    {
      name: "mcp:opencode:project",
      path: join(cwd, "opencode.json"),
      kind: "mcp",
      format: "json",
      baseDir: cwd,
      cortexOnly: false,
    },
    {
      name: "mcp:opencode:user",
      path: join(homeDir, ".config", "opencode", "opencode.json"),
      kind: "mcp",
      format: "json",
      baseDir: homeDir,
      cortexOnly: false,
    },
    {
      name: "mcp:openclaw",
      path: join(homeDir, ".openclaw", "openclaw.json"),
      kind: "mcp",
      format: "json",
      baseDir: homeDir,
      cortexOnly: false,
    },
    {
      name: "mcp:pi",
      path: join(cwd, ".pi", "mcp.json"),
      kind: "mcp",
      format: "json",
      baseDir: cwd,
      cortexOnly: false,
    },
    {
      name: "mcp:pi-home",
      path: join(homeDir, ".pi", "mcp.json"),
      kind: "mcp",
      format: "json",
      baseDir: homeDir,
      cortexOnly: false,
    },
    {
      name: "adapter:pi-continuity",
      path: join(homeDir, ".cortex", "pi-continuity.json"),
      kind: "adapter",
      format: "json",
      baseDir: homeDir,
      cortexOnly: true,
    },
    {
      name: "adapter:hermes",
      path: join(homeDir, ".hermes", "cortex.json"),
      kind: "adapter",
      format: "json",
      baseDir: homeDir,
      cortexOnly: true,
    },
  ];
}

interface ConsistencyContext {
  target: CortexTargetResolution;
  targetFingerprint: string | null;
  env: Record<string, string | undefined>;
  homeDir: string;
  cwd: string;
  platform: NodeJS.Platform;
}

function compareLocalHint(
  dbPath: string,
  ctx: ConsistencyContext,
): { fingerprint: string; consistent: boolean; reason?: string } {
  const fingerprint = storeFingerprint(dbPath, ctx.platform);
  if (ctx.target.dbPath === undefined) {
    return { fingerprint, consistent: true, reason: "target advertises no local db path" };
  }
  const expectedKey = canonicalPathKey(ctx.target.dbPath, ctx.platform);
  const actualKey = canonicalPathKey(dbPath, ctx.platform);
  const consistent =
    expectedKey === actualKey ||
    (ctx.targetFingerprint !== null && fingerprint === ctx.targetFingerprint);
  return consistent
    ? { fingerprint, consistent: true }
    : {
        fingerprint,
        consistent: false,
        reason: `local db ${dbPath} does not match canonical target ${ctx.target.dbPath}`,
      };
}

function compareDaemonHint(
  daemonUrl: string,
  ctx: ConsistencyContext,
): { consistent: boolean; reason?: string } {
  if (ctx.target.mode !== "daemon" || ctx.target.daemonUrl === undefined) {
    // Installed MCP files legitimately carry both `cortex` (daemon) and
    // `cortex-local` entries; a local target ignores the daemon entry.
    return { consistent: true, reason: "target is local; daemon entry is not conflicting" };
  }
  let expected: string;
  try {
    expected = normalizeDaemonUrl(ctx.target.daemonUrl);
  } catch {
    expected = ctx.target.daemonUrl;
  }
  const consistent = expected === daemonUrl;
  return consistent
    ? { consistent: true }
    : {
        consistent: false,
        reason: `daemon URL ${daemonUrl} does not match canonical target ${expected}`,
      };
}

function addSourceHints(
  source: DoctorConfigSource,
  rawHints: RawHint[],
  ctx: ConsistencyContext,
  baseDir: string,
): void {
  for (const hint of rawHints) {
    if (hint.kind === "local") {
      const resolved = resolveConfigPath(hint.value, baseDir, ctx.homeDir);
      const compared = compareLocalHint(resolved, ctx);
      source.hints.push({
        kind: "local",
        dbPath: resolved,
        fingerprint: compared.fingerprint,
        consistent: compared.consistent,
        ...(compared.reason !== undefined ? { reason: compared.reason } : {}),
      });
    } else {
      const canonical = canonicalUrlOrUndefined(hint.value);
      if (canonical === undefined) continue;
      const compared = compareDaemonHint(canonical, ctx);
      source.hints.push({
        kind: "daemon",
        daemonUrl: canonical,
        consistent: compared.consistent,
        ...(compared.reason !== undefined ? { reason: compared.reason } : {}),
      });
    }
  }
}

function checkConfigConsistency(ctx: ConsistencyContext): DoctorConfigConsistencyReport {
  const sources: DoctorConfigSource[] = [];
  const mismatches: DoctorConfigMismatch[] = [];

  // 1. Generated harness configs (CLI/MCP/adapter resolver parity).
  const generatedDbPaths: string[] = [];
  for (const harness of ["claude-code", "opencode", "pi", "openclaw"] as const) {
    const name = `resolver:${harness}`;
    const source: DoctorConfigSource = { name, kind: "resolver", hints: [], consistent: true };
    try {
      const config = buildHarnessMcpTargetConfig(harness, {
        target: ctx.target,
        scopeId: ctx.target.scopeId,
        homeDir: ctx.homeDir,
        cwd: ctx.cwd,
        env: ctx.env,
      });
      const record = config as {
        env?: Record<string, string>;
        environment?: Record<string, string>;
        args?: string[];
        command?: string[];
      };
      const envDb = record.env?.CORTEX_DB ?? record.environment?.CORTEX_DB;
      const argv = record.args ?? record.command ?? [];
      let argDb: string | undefined;
      for (let i = 0; i < argv.length - 1; i += 1) {
        if (argv[i] === "--db") {
          argDb = argv[i + 1];
          break;
        }
      }
      const dbPathRaw = envDb ?? argDb;
      if (dbPathRaw === undefined) {
        source.consistent = false;
        source.reason = "generated harness config did not pin CORTEX_DB/--db";
        mismatches.push({
          source: name,
          expected: ctx.target.dbPath ?? "(local store path)",
          actual: "(missing)",
          reason: source.reason,
        });
      } else {
        const dbPath = resolveConfigPath(dbPathRaw, ctx.cwd, ctx.homeDir);
        generatedDbPaths.push(dbPath);
        const compared = compareLocalHint(dbPath, ctx);
        source.hints.push({
          kind: "local",
          dbPath,
          fingerprint: compared.fingerprint,
          consistent: compared.consistent,
          ...(compared.reason !== undefined ? { reason: compared.reason } : {}),
        });
        if (!compared.consistent) {
          const reason = compared.reason ?? "generated db pin mismatch";
          source.consistent = false;
          source.reason = reason;
          mismatches.push({
            source: name,
            expected: ctx.target.dbPath ?? "(target db)",
            actual: dbPath,
            reason,
          });
        }
      }
    } catch (error) {
      const reason = `generated harness config failed: ${redactProbeText(failMessage(error), [])}`;
      source.consistent = false;
      source.reason = reason;
      mismatches.push({
        source: name,
        expected: ctx.target.dbPath ?? "(local store path)",
        actual: "(error)",
        reason,
      });
    }
    sources.push(source);
  }

  // If the target is a daemon with no advertised db path, at least prove the
  // generated harness pins agree with each other.
  if (ctx.target.dbPath === undefined && generatedDbPaths.length > 1) {
    const first = generatedDbPaths[0] as string;
    const firstKey = canonicalPathKey(first, ctx.platform);
    for (const other of generatedDbPaths.slice(1)) {
      if (canonicalPathKey(other, ctx.platform) !== firstKey) {
        const reason = `generated harness pin ${other} differs from ${first}`;
        mismatches.push({
          source: "resolver:consistency",
          expected: first,
          actual: other,
          reason,
        });
      }
    }
  }

  // 2. Environment-provided CLI/adapter pins.
  const envSources: Array<{
    name: string;
    kind: "cli" | "adapter";
    rawHints: RawHint[];
  }> = [];
  const envDb = nonEmpty(ctx.env.CORTEX_DB);
  const envDbPath = nonEmpty(ctx.env.CORTEX_DB_PATH);
  const envDataDir = nonEmpty(ctx.env.CORTEX_DATA_DIR);
  const envUrl = nonEmpty(ctx.env.CORTEX_URL);
  const cliHints: RawHint[] = [];
  if (envDb) cliHints.push({ kind: "local", value: envDb });
  if (envDataDir) cliHints.push({ kind: "local", value: join(envDataDir, "cortex.db") });
  if (envUrl) {
    const url = canonicalUrlOrUndefined(envUrl);
    if (url) cliHints.push({ kind: "daemon", value: url });
  }
  if (cliHints.length > 0) envSources.push({ name: "cli:env", kind: "cli", rawHints: cliHints });
  if (envDbPath) {
    envSources.push({
      name: "adapter:env:CORTEX_DB_PATH",
      kind: "adapter",
      rawHints: [{ kind: "local", value: envDbPath }],
    });
  }
  for (const entry of envSources) {
    const source: DoctorConfigSource = {
      name: entry.name,
      kind: entry.kind,
      hints: [],
      consistent: true,
    };
    addSourceHints(source, entry.rawHints, ctx, ctx.cwd);
    for (const hint of source.hints) {
      if (!hint.consistent) {
        source.consistent = false;
        source.reason = hint.reason;
        mismatches.push({
          source: source.name,
          expected:
            hint.kind === "local"
              ? ctx.target.dbPath ?? "(target db)"
              : ctx.target.daemonUrl ?? "(target daemon url)",
          actual: hint.dbPath ?? hint.daemonUrl ?? "(unknown)",
          reason: hint.reason ?? "fingerprint mismatch",
        });
      }
    }
    sources.push(source);
  }

  // 3. On-disk CLI/MCP/adapter config files.
  for (const candidate of collectConfigCandidates(ctx.homeDir, ctx.cwd)) {
    if (!existsSync(candidate.path)) continue;
    const source: DoctorConfigSource = {
      name: candidate.name,
      kind: candidate.kind,
      path: candidate.path,
      hints: [],
      consistent: true,
    };
    let rawHints: RawHint[] = [];
    try {
      if (candidate.format === "env") {
        rawHints = parseEnvFileHints(readFileSync(candidate.path, "utf8"));
      } else {
        const parsed: unknown = JSON.parse(readFileSync(candidate.path, "utf8"));
        if (candidate.format === "daemon-lock") {
          if (isRecord(parsed) && typeof parsed.dbPath === "string") {
            rawHints.push({ kind: "local", value: parsed.dbPath });
          }
        } else {
          const hints: Array<{ kind: "local" | "daemon"; value: string; raw: string }> = [];
          extractJsonHints(parsed, {
            cortexFile: candidate.cortexOnly,
            baseDir: candidate.baseDir,
            homeDir: ctx.homeDir,
            hints,
          });
          rawHints = hints.map((hint) => ({ kind: hint.kind, value: hint.value }));
        }
      }
    } catch (error) {
      const reason =
        error instanceof SyntaxError
          ? "invalid config: malformed JSON"
          : `invalid config: ${failMessage(error)}`;
      source.consistent = false;
      source.reason = reason;
      mismatches.push({
        source: source.name,
        expected: ctx.target.dbPath ?? ctx.target.daemonUrl ?? "(canonical target)",
        actual: candidate.path,
        reason,
      });
      sources.push(source);
      continue;
    }
    addSourceHints(source, rawHints, ctx, candidate.baseDir);
    for (const hint of source.hints) {
      if (!hint.consistent) {
        source.consistent = false;
        source.reason = source.reason ?? hint.reason;
        mismatches.push({
          source: source.name,
          expected:
            hint.kind === "local"
              ? ctx.target.dbPath ?? "(target db)"
              : ctx.target.daemonUrl ?? "(target daemon url)",
          actual: hint.dbPath ?? hint.daemonUrl ?? "(unknown)",
          reason: hint.reason ?? "fingerprint mismatch",
        });
      }
    }
    sources.push(source);
  }

  const ok = mismatches.length === 0;
  const recovery: string[] = [];
  if (!ok) {
    const targetLabel = ctx.target.dbPath ?? ctx.target.daemonUrl ?? "(resolved target)";
    recovery.push(
      `Update the listed CLI/MCP/adapter config entries (or remove stale Cortex entries) so every surface uses ${targetLabel}.`,
    );
    if (ctx.target.mode === "local" && ctx.target.dbPath) {
      recovery.push(
        `Re-run \`cortex install all --home ${ctx.homeDir} --project ${ctx.cwd} --scope ${ctx.target.scopeId}\` to regenerate harness pins, then point CORTEX_DB at ${ctx.target.dbPath}.`,
      );
    } else if (ctx.target.daemonUrl) {
      recovery.push(
        `Re-run \`cortex install all --cortex-url ${ctx.target.daemonUrl} --scope ${ctx.target.scopeId}\` so adapters and MCP configs agree on the daemon target.`,
      );
    }
  }

  return {
    ok,
    expectedDbPath: ctx.target.dbPath ?? null,
    expectedDaemonUrl: ctx.target.daemonUrl ?? null,
    expectedFingerprint: ctx.targetFingerprint,
    sources,
    mismatches,
    recovery,
  };
}

// ---------------------------------------------------------------------------
// model stack effective roles (zero silent fallback)
// ---------------------------------------------------------------------------

function envHasValue(env: Record<string, string | undefined>, keys: readonly string[]): boolean {
  return keys.some((key) => nonEmpty(env[key]) !== undefined);
}

function emptyEffectiveRole(
  role: "embedder" | "reranker",
  mode: string,
): DoctorEffectiveRole {
  return {
    role,
    active: role === "embedder",
    configured: false,
    mode,
    model: role === "embedder" ? "cortex-ngram-hash-v2@256" : null,
    source: "default",
    silentFallback: false,
  };
}

function checkModelStack(
  env: Record<string, string | undefined>,
): DoctorModelStackReport {
  const recovery: string[] = [];
  let stack: ModelStack;
  try {
    stack = createModelsFromEnv(env, { defaultCpuReranker: true });
  } catch (error) {
    const message = failMessage(error);
    recovery.push(
      "Fix the configured model role variables (CORTEX_EMBEDDING_*, CORTEX_RERANK_*, CORTEX_DECISION_*, CORTEX_LLM_*), or unset them for offline Tier 0 (deterministic embedder + local CPU reranker).",
    );
    recovery.push("Run `cortex doctor --local --json` after correcting the variables to confirm the effective stack.");
    return {
      ok: false,
      zeroSilentFallback: false,
      silentFallback: false,
      fallbacks: [],
      tier: null,
      tierLabel: null,
      roles: [],
      egressHosts: [],
      embedder: emptyEffectiveRole("embedder", "unknown"),
      reranker: emptyEffectiveRole("reranker", "unknown"),
      error: message,
      recovery,
    };
  }

  const summary = stack.summary;
  const caps = summary.capabilities;
  const fallbacks: string[] = [];

  const embedderRequested = envHasValue(env, [
    "CORTEX_EMBEDDING_BASE_URL",
    "CORTEX_EMBEDDING_MODEL",
    "CORTEX_EMBEDDING_ONNX_PRESET",
  ]);
  const embedderConfigured = summary.roles.includes("embedder");
  const requestedEmbeddingPreset = nonEmpty(env.CORTEX_EMBEDDING_ONNX_PRESET);
  const requestedEmbeddingModel = nonEmpty(env.CORTEX_EMBEDDING_MODEL);
  const localEmbeddingAliases = new Set<string>(["cpu", ...Object.keys(ONNX_EMBEDDER_PRESETS)]);
  const requestedRemoteEmbedder =
    requestedEmbeddingModel !== undefined &&
    (nonEmpty(env.CORTEX_EMBEDDING_BASE_URL) !== undefined ||
      nonEmpty(env.CORTEX_LLM_BASE_URL) !== undefined) &&
    requestedEmbeddingPreset === undefined &&
    !localEmbeddingAliases.has(requestedEmbeddingModel);
  const embedderMode = caps.embeddings.mode;
  const embedderModel = stack.embedder?.id ?? "cortex-ngram-hash-v2@256";
  let embedderSilentFallback = false;
  if (embedderRequested && !embedderConfigured) {
    fallbacks.push("configured embedder silently fell back to deterministic hash (cortex-ngram-hash-v2@256)");
    embedderSilentFallback = true;
  }
  if (requestedRemoteEmbedder && embedderMode !== "remote") {
    fallbacks.push(`remote embedder reported ${embedderMode} instead of remote`);
    embedderSilentFallback = true;
  }
  if (
    (requestedEmbeddingPreset !== undefined ||
      (requestedEmbeddingModel !== undefined &&
        localEmbeddingAliases.has(requestedEmbeddingModel))) &&
    embedderMode !== "onnx"
  ) {
    fallbacks.push(`ONNX embedder reported ${embedderMode} instead of onnx`);
    embedderSilentFallback = true;
  }

  const rerankRaw = nonEmpty(env.CORTEX_RERANK)?.toLowerCase();
  const rerankDisabled =
    rerankRaw !== undefined && ["0", "false", "no", "off", "none", "disabled"].includes(rerankRaw);
  const rerankRequested =
    !rerankDisabled &&
    (envHasValue(env, ["CORTEX_RERANK_BASE_URL", "CORTEX_RERANK_MODEL"]) ||
      (rerankRaw !== undefined && ["1", "true", "yes", "on", "cpu"].includes(rerankRaw)));
  const rerankerConfigured = summary.roles.includes("reranker");
  const rerankModel = nonEmpty(env.CORTEX_RERANK_MODEL);
  const explicitCpu = rerankRaw === "cpu" || rerankModel === "cpu";
  const explicitOnnx = rerankModel?.startsWith("onnx:") === true;
  const explicitGpu =
    !explicitCpu &&
    !explicitOnnx &&
    rerankModel !== undefined &&
    (nonEmpty(env.CORTEX_RERANK_BASE_URL) !== undefined ||
      nonEmpty(env.CORTEX_LLM_BASE_URL) !== undefined);
  const rerankerDegraded = caps.reranker.degraded === true;
  const rerankerMode = caps.reranker.mode;
  const rerankerModel = caps.reranker.model;
  let rerankerSilentFallback = false;
  if (rerankRequested && !rerankerConfigured) {
    fallbacks.push("configured reranker silently fell back to off");
    rerankerSilentFallback = true;
  }
  if (rerankerDegraded) {
    fallbacks.push(
      `ONNX reranker degraded to CPU at runtime${caps.reranker.degradedReason ? ` (${caps.reranker.degradedReason})` : ""}`,
    );
    rerankerSilentFallback = true;
  }
  if (explicitOnnx && rerankerMode !== "onnx") {
    fallbacks.push(`explicit ONNX reranker reported ${rerankerMode} instead of onnx`);
    rerankerSilentFallback = true;
  }
  if (explicitGpu && rerankerMode !== "gpu") {
    fallbacks.push(`explicit GPU reranker reported ${rerankerMode} instead of gpu`);
    rerankerSilentFallback = true;
  }

  const embedder: DoctorEffectiveRole = {
    role: "embedder",
    active: true,
    configured: embedderRequested || embedderConfigured,
    mode: embedderMode,
    model: embedderModel,
    source: embedderConfigured || embedderRequested ? "env" : "default",
    silentFallback: embedderSilentFallback,
  };
  const reranker: DoctorEffectiveRole = {
    role: "reranker",
    active: caps.reranker.active,
    configured: rerankRequested,
    mode: rerankerMode,
    model: rerankerModel,
    source: rerankRequested ? "env" : "default",
    silentFallback: rerankerSilentFallback,
    ...(rerankerDegraded
      ? {
          degraded: true,
          ...(caps.reranker.degradedReason !== undefined
            ? { degradedReason: caps.reranker.degradedReason }
            : {}),
        }
      : {}),
  };

  const ok = fallbacks.length === 0;
  if (!ok) {
    const envHasRemote = summary.egressHosts.some((host) => !isLoopbackUrl(host));
    recovery.push(
      "Remove or correct the model role settings that triggered the fallback, then re-run `cortex doctor --json`.",
    );
    recovery.push(
      envHasRemote
        ? "For a zero-network Tier 0 stack unset CORTEX_LLM_BASE_URL, CORTEX_EMBEDDING_BASE_URL, CORTEX_EMBEDDING_MODEL, CORTEX_RERANK_BASE_URL and CORTEX_RERANK_MODEL (or use CORTEX_EMBEDDING_ONNX_PRESET and CORTEX_RERANK_MODEL=onnx:hs-rerank-1)."
        : "Use an explicit local preset (CORTEX_EMBEDDING_ONNX_PRESET=granite-97m, CORTEX_RERANK_MODEL=onnx:hs-rerank-1) or CORTEX_RERANK=cpu.",
    );
  }

  return {
    ok,
    zeroSilentFallback: ok,
    silentFallback: !ok,
    fallbacks,
    tier: caps.tier,
    tierLabel: caps.tierLabel,
    roles: [...summary.roles],
    egressHosts: [...summary.egressHosts],
    embedder,
    reranker,
    summary: {
      mode: summary.mode,
      roles: [...summary.roles],
      egressHosts: [...summary.egressHosts],
      embedder: summary.embedder,
      reranker: summary.reranker,
      decisionModel: summary.decisionModel,
      builder: summary.builder,
      queryDecomposer: summary.queryDecomposer ?? null,
    },
    recovery,
  };
}

// ---------------------------------------------------------------------------
// disposable temp-scope roundtrip
// ---------------------------------------------------------------------------

function probeStep(
  ok: boolean,
  status: string,
  extra: { count?: number; error?: string } = {},
): DoctorProbeStep {
  return {
    ok,
    status,
    ...(extra.count !== undefined ? { count: extra.count } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
  };
}

function emptyDisposableReport(
  probes: readonly string[],
  error: string,
): DoctorDisposableReport {
  const failed = (status: string): DoctorProbeStep =>
    probeStep(false, status, { error: redactProbeText(error, probes) });
  const cleanup = failed("not_run");
  const zeroLeak = failed("not_run");
  const forget = failed("not_run");
  const freshness = failed("not_run");
  const correct = failed("not_run");
  const recall = failed("not_run");
  const record = failed("not_run");
  return {
    attempted: true,
    ok: false,
    scopeIsolated: true,
    tempStoreCleaned: false,
    quoteRetrieval: { ok: false, status: "not_run", durationMs: null, verifiedCitations: 0 },
    quoteStatus: "not_run",
    record,
    recall,
    correct,
    freshness,
    forget,
    zeroLeak,
    cleanup,
    steps: { record, recall, correct, freshness, forget, zeroLeak, cleanup },
    error: redactProbeText(error, probes),
    recovery: [
      "Re-run `cortex doctor --disposable --json`; if the roundtrip still fails, initialize a fresh store with `cortex init --dir <dataDir>`.",
    ],
  };
}

/**
 * Execute the real disposable roundtrip on an isolated temporary SQLite store
 * and temporary scope. Every record uses `cryptoShred: true`; the temp scope is
 * corrected via `supersedeEvidence` + a fresh replacement, then forgotten with
 * tombstoning, and the whole temp directory is removed in `finally`.
 */
async function runDisposableRoundtrip(platform: NodeJS.Platform): Promise<DoctorDisposableReport> {
  const probeDir = mkdtempSync(join(tmpdir(), DOCTOR_PROBE_PREFIX));
  const probeDbPath = join(probeDir, "probe.db");
  const scopeId = `doctor:probe:${randomUUID()}`;
  const nonce = randomUUID();
  const marker = `cortex doctor probe ${nonce}`;
  const correctedMarker = `cortex doctor probe corrected ${randomUUID()}`;
  const initialContent = `Initial disposable verification record. ${marker}`;
  const correctedContent = `Corrected disposable verification record. ${correctedMarker}`;
  const quoteClaim = "Disposable probe quote retrieval verification claim.";
  const probes = [marker, correctedMarker, initialContent, correctedContent, quoteClaim];

  const record: DoctorProbeStep = probeStep(false, "not_run");
  const recall: DoctorProbeStep = probeStep(false, "not_run");
  const correct: DoctorProbeStep = probeStep(false, "not_run");
  const freshness: DoctorProbeStep = probeStep(false, "not_run");
  const forget: DoctorProbeStep = probeStep(false, "not_run");
  const zeroLeak: DoctorProbeStep = probeStep(false, "not_run");
  const cleanup: DoctorProbeStep = probeStep(false, "not_run");
  let quoteRetrieval: DoctorQuoteRetrievalStep = {
    ok: false,
    status: "not_run",
    durationMs: null,
    verifiedCitations: 0,
  };
  let verifiedQuote: string | undefined;
  let quoteVerified = false;
  let quoteStatus = "not_run";

  let engine: CortexEngine | undefined;
  let signer: PrincipalKeypair | undefined;
  let tempStoreCleaned = false;
  let fatalError: string | undefined;

  try {
    engine = new CortexEngine({ dbPath: probeDbPath });
    signer = generateKeypair("human:doctor-probe", "human");
    engine.registerPrincipal(signer);
    engine.createScope({ id: scopeId, name: "doctor-probe", kind: "private" }, signer);

    let initialId: string | undefined;
    try {
      const initial = await engine.recordEvidence(
        {
          scopeId,
          content: initialContent,
          sourceUri: "cortex:doctor:probe",
          sourceClass: "diagnostic",
          metadata: { diagnostic: true },
          cryptoShred: true,
        },
        signer,
      );
      initialId = initial.id;
      record.ok = true;
      record.status = "recorded";
      record.count = 1;
    } catch (error) {
      const message = redactProbeText(failMessage(error), probes);
      record.error = message;
      fatalError = message;
    }

    if (initialId !== undefined && signer !== undefined) {
      try {
        const firstRecall = await engine.recall({
          scopeId,
          query: marker,
          k: 5,
          evidenceOnly: true,
        });
        const found = firstRecall.items.some(
          (item) => item.id === initialId || item.content.includes(marker),
        );
        if (found) {
          recall.ok = true;
          recall.status = "found";
          recall.count = firstRecall.items.length;
        } else {
          recall.status = "missing";
          recall.count = firstRecall.items.length;
          recall.error = "disposable recall did not return the record just written";
        }
      } catch (error) {
        recall.status = "error";
        recall.error = redactProbeText(failMessage(error), probes);
      }

      let replacementId: string | undefined;
      if (recall.ok) {
        try {
          const superseded = engine.supersedeEvidence(
            { scopeId, evidenceId: initialId, reason: "disposable doctor correction" },
            signer,
          );
          const replacement = await engine.recordEvidence(
            {
              scopeId,
              content: correctedContent,
              sourceUri: "cortex:doctor:probe",
              sourceClass: "diagnostic",
              metadata: { diagnostic: true, correctionOf: initialId },
              cryptoShred: true,
            },
            signer,
          );
          replacementId = replacement.id;
          const retractedOld =
            superseded.supersededEvidenceId === initialId &&
            superseded.retractedBeliefIds.length >= 0;
          if (retractedOld) {
            correct.ok = true;
            correct.status = "corrected";
            correct.count = 2;
          } else {
            correct.status = "not_withdrawn";
            correct.error = "supersedeEvidence did not confirm withdrawal of the original record";
          }
        } catch (error) {
          correct.status = "error";
          correct.error = redactProbeText(failMessage(error), probes);
        }
      } else {
        correct.status = "skipped";
        correct.error = "correction skipped because initial recall failed";
      }

      if (replacementId !== undefined) {
        try {
          const staleRecall = await engine.recall({
            scopeId,
            query: marker,
            k: 5,
            evidenceOnly: true,
          });
          const oldGone = !staleRecall.items.some(
            (item) =>
              item.id === initialId ||
              item.content.includes(initialContent) ||
              (item.content.includes(marker) && !item.content.includes(correctedMarker)),
          );
          const freshRecall = await engine.recall({
            scopeId,
            query: correctedMarker,
            k: 5,
            evidenceOnly: true,
          });
          const freshFound = freshRecall.items.some(
            (item) => item.id === replacementId || item.content.includes(correctedMarker),
          );
          if (oldGone && freshFound) {
            freshness.ok = true;
            freshness.status = "fresh";
            freshness.count = freshRecall.items.length;
          } else {
            freshness.status = "stale";
            freshness.error = oldGone
              ? "immediate post-correction recall did not return the corrected record"
              : "withdrawn record remained visible immediately after correction";
          }
        } catch (error) {
          freshness.status = "error";
          freshness.error = redactProbeText(failMessage(error), probes);
        }
      } else {
        freshness.status = "skipped";
        freshness.error = "freshness skipped because correction produced no replacement";
      }

      if (replacementId !== undefined && freshness.ok && signer !== undefined) {
        const quoteStarted = performance.now();
        try {
          const quoteBelief = await engine.assertBelief(
            {
              scopeId,
              kind: "fact",
              claimKey: `doctor.quote.probe.${nonce}`,
              content: quoteClaim,
              derivedFrom: [replacementId],
              quotes: [correctedMarker],
            },
            signer,
          );
          const quoteRecall = await engine.recall({
            scopeId,
            query: quoteClaim,
            k: 5,
          });
          const elapsed = Math.round((performance.now() - quoteStarted) * 1000) / 1000;
          const expectedDigest = createHash("sha256").update(correctedMarker).digest("hex");
          const item = quoteRecall.items.find((entry) => entry.id === quoteBelief.id);
          const citation = item?.citations?.find((entry) => entry.evidenceId === replacementId);
          if (
            citation !== undefined &&
            citation.quoteStatus === "verified" &&
            citation.quote === correctedMarker &&
            citation.quoteDigest === expectedDigest
          ) {
            quoteRetrieval = {
              ok: true,
              status: "verified",
              durationMs: elapsed,
              verifiedCitations: 1,
            };
            verifiedQuote = quoteClaim;
            quoteVerified = true;
            quoteStatus = "verified";
          } else if (item === undefined || citation === undefined) {
            quoteRetrieval = {
              ok: false,
              status: "missing",
              durationMs: elapsed,
              verifiedCitations: 0,
              error: "quote recall did not return the probe belief citation",
            };
            quoteStatus = "missing";
          } else {
            quoteRetrieval = {
              ok: false,
              status: "unverified",
              durationMs: elapsed,
              verifiedCitations: 0,
              error: `quote status ${String(citation.quoteStatus)}`,
            };
            quoteStatus = "unverified";
          }
        } catch (error) {
          const elapsed = Math.round((performance.now() - quoteStarted) * 1000) / 1000;
          quoteRetrieval = {
            ok: false,
            status: "error",
            durationMs: elapsed,
            verifiedCitations: 0,
            error: redactProbeText(failMessage(error), probes),
          };
          quoteStatus = "error";
        }
      }

      if (replacementId !== undefined) {
        try {
          const forgotten = engine.forget(
            {
              scopeId,
              evidenceId: replacementId,
              reason: "disposable doctor forget",
              cryptoShred: true,
            },
            signer,
          );
          const retracted = forgotten.retractedEvidenceIds.includes(replacementId);
          if (retracted && forgotten.tombstoneIds.length > 0) {
            forget.ok = true;
            forget.status = "tombstoned";
            forget.count = forgotten.tombstoneIds.length;
          } else {
            forget.status = "not_tombstoned";
            forget.error = "forget did not confirm retraction and tombstone creation";
          }
        } catch (error) {
          forget.status = "error";
          forget.error = redactProbeText(failMessage(error), probes);
        }

        if (forget.ok) {
          try {
            const postForget = await engine.recall({
              scopeId,
              query: correctedMarker,
              k: 5,
            });
            const leaked = postForget.items.some(
              (item) =>
                item.id === replacementId ||
                item.id === initialId ||
                item.content.includes(correctedMarker) ||
                item.content.includes(marker),
            );
            const generalizedRecall = await engine.recall({
              scopeId,
              query: "disposable verification record",
              k: 5,
            });
            const generalizedLeak = generalizedRecall.items.some(
              (item) =>
                item.content.includes(correctedMarker) ||
                item.content.includes(marker) ||
                item.content.includes("disposable verification record"),
            );
            let tombstoneBlocked = false;
            try {
              await engine.recordEvidence(
                {
                  scopeId,
                  content: correctedContent,
                  sourceUri: "cortex:doctor:probe",
                  sourceClass: "diagnostic",
                  cryptoShred: true,
                },
                signer,
              );
            } catch (error) {
              tombstoneBlocked =
                (error instanceof CortexError && error.code === "tombstone_blocked") ||
                /tombstone/iu.test(failMessage(error));
            }
            if (!leaked && !generalizedLeak && tombstoneBlocked) {
              zeroLeak.ok = true;
              zeroLeak.status = "zero_leak";
              zeroLeak.count = postForget.items.length + generalizedRecall.items.length;
            } else if (leaked || generalizedLeak) {
              zeroLeak.status = "leaked";
              zeroLeak.error = "post-forget recall still returned disposable content";
            } else {
              zeroLeak.status = "tombstone_missing";
              zeroLeak.error = "post-forget re-record was not blocked by the value tombstone";
            }
          } catch (error) {
            zeroLeak.status = "error";
            zeroLeak.error = redactProbeText(failMessage(error), probes);
          }
        } else {
          zeroLeak.status = "skipped";
          zeroLeak.error = "zero-leak check skipped because forget failed";
        }
      } else {
        forget.status = "skipped";
        forget.error = "forget skipped because correction produced no replacement";
        zeroLeak.status = "skipped";
        zeroLeak.error = "zero-leak check skipped because correction produced no replacement";
      }
    } else {
      recall.status = "skipped";
      recall.error = "recall skipped because initial record failed";
      correct.status = "skipped";
      freshness.status = "skipped";
      forget.status = "skipped";
      zeroLeak.status = "skipped";
    }
  } catch (error) {
    fatalError = redactProbeText(failMessage(error), probes);
    record.error = record.error ?? fatalError;
  } finally {
    try {
      engine?.close();
    } catch {
      /* best effort close before cleanup */
    }
    try {
      rmSync(probeDir, { recursive: true, force: true });
      tempStoreCleaned = !existsSync(probeDir) && !existsSync(probeDbPath);
      cleanup.ok = tempStoreCleaned;
      cleanup.status = tempStoreCleaned ? "cleaned" : "not_cleaned";
      if (!tempStoreCleaned) cleanup.error = "temporary probe directory still exists after cleanup";
    } catch (error) {
      cleanup.ok = false;
      cleanup.status = "cleanup_error";
      cleanup.error = failMessage(error);
      tempStoreCleaned = false;
    }
  }

  const stepValues = [record, recall, correct, freshness, forget, zeroLeak, cleanup];
  const ok = stepValues.every((step) => step.ok) && fatalError === undefined;
  const recovery: string[] = [];
  if (!ok) {
    recovery.push(
      "Re-run `cortex doctor --disposable --json`; if the roundtrip still fails, initialize a fresh store with `cortex init --dir <dataDir>`.",
    );
    recovery.push(
      "If recall returns stale records after correction or forgotten content reappears, verify the store with `cortex verify --local --db <dbPath>`.",
    );
  }
  return {
    attempted: true,
    ok,
    scopeIsolated: true,
    tempStoreCleaned,
    quoteRetrieval,
    ...(verifiedQuote !== undefined ? { quote: verifiedQuote, verifiedQuote, quoteVerified } : {}),
    quoteStatus,
    record,
    recall,
    correct,
    freshness,
    forget,
    zeroLeak,
    cleanup,
    steps: { record, recall, correct, freshness, forget, zeroLeak, cleanup },
    ...(fatalError !== undefined ? { error: fatalError } : {}),
    recovery,
  };
}

// ---------------------------------------------------------------------------
// doctor entry point
// ---------------------------------------------------------------------------

interface EgressGuard {
  attemptedHosts: string[];
  restore: () => void;
}

function installEgressGuard(
  offline: boolean,
  fetchImpl: typeof fetch | undefined,
): EgressGuard {
  const attemptedHosts: string[] = [];
  const originalFetch = globalThis.fetch;
  if (!offline) {
    return { attemptedHosts, restore: () => undefined };
  }
  const guarded = (async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : typeof input === "object" && input !== null && "url" in input
            ? String((input as { url: unknown }).url)
            : String(input);
    if (!isLoopbackUrl(url)) attemptedHosts.push(safeOrigin(url));
    const impl = fetchImpl ?? originalFetch;
    return impl(input, init);
  }) as typeof fetch;
  let restored = false;
  try {
    globalThis.fetch = guarded;
  } catch {
    /* global fetch may be non-writable on exotic runtimes; direct guards still apply */
  }
  return {
    attemptedHosts,
    restore: () => {
      if (restored) return;
      restored = true;
      try {
        globalThis.fetch = originalFetch;
      } catch {
        /* best effort restore */
      }
    },
  };
}

function targetDetails(
  target: CortexTargetResolution,
  platform: NodeJS.Platform,
): DoctorTargetReport {
  return {
    mode: target.mode,
    source: target.source,
    scopeId: target.scopeId,
    ...(target.dbPath !== undefined ? { dbPath: target.dbPath } : {}),
    ...(target.daemonUrl !== undefined ? { daemonUrl: target.daemonUrl } : {}),
    storeFingerprint: target.dbPath ? storeFingerprint(target.dbPath, platform) : null,
    warnings: target.warnings,
    errors: target.errors,
  };
}

function offlineReport(
  requested: boolean,
  target: CortexTargetResolution,
  env: Record<string, string | undefined>,
  options: DoctorOptions,
  attemptedHosts: readonly string[],
  modelEgressHosts: readonly string[],
): DoctorOfflineReport {
  const externalAttempts = uniqueStrings(
    attemptedHosts.filter((host) => !isLoopbackUrl(host)),
  );
  const externalConfigured: string[] = [];
  for (const host of modelEgressHosts) {
    if (!isLoopbackUrl(host)) externalConfigured.push(host);
  }
  for (const key of [
    "CORTEX_LLM_BASE_URL",
    "CORTEX_EMBEDDING_BASE_URL",
    "CORTEX_RERANK_BASE_URL",
    "CORTEX_DECISION_BASE_URL",
    "CORTEX_INGEST_BASE_URL",
    "CORTEX_BUILDER_BASE_URL",
  ]) {
    const raw = nonEmpty(env[key]);
    if (raw === undefined) continue;
    const url = canonicalUrlOrUndefined(raw) ?? safeOrigin(raw);
    if (!isLoopbackUrl(url)) externalConfigured.push(url);
  }
  const envUrl = canonicalUrlOrUndefined(env.CORTEX_URL ?? "");
  if (envUrl && !isLoopbackUrl(envUrl)) externalConfigured.push(envUrl);
  if (options.daemonUrl) {
    const daemon = canonicalUrlOrUndefined(options.daemonUrl);
    if (daemon && !isLoopbackUrl(daemon)) externalConfigured.push(daemon);
  }
  const daemonLoopbackOnly =
    target.mode !== "daemon" ||
    target.daemonUrl === undefined ||
    isLoopbackUrl(target.daemonUrl);
  const modelRolesLocalOnly = uniqueStrings(externalConfigured).length === 0;
  const ok =
    !requested ||
    (externalAttempts.length === 0 &&
      isLoopbackUrlList(modelEgressHosts) &&
      daemonLoopbackOnly &&
      uniqueStrings(externalConfigured).length === 0);
  const recovery: string[] = [];
  if (requested && !ok) {
    if (externalAttempts.length > 0) {
      recovery.push(
        "External network egress was attempted during an offline doctor run; re-run with no remote model/daemon endpoints after unsetting the remote endpoint variables.",
      );
    }
    if (!daemonLoopbackOnly) {
      recovery.push(
        "Point the offline target at loopback (`--url http://127.0.0.1:8787` or `--local`) and re-run `cortex doctor --offline --json`.",
      );
    }
    if (!modelRolesLocalOnly) {
      recovery.push(
        "Unset remote model endpoints (CORTEX_LLM_BASE_URL, CORTEX_EMBEDDING_BASE_URL, CORTEX_RERANK_BASE_URL, CORTEX_DECISION_BASE_URL, CORTEX_INGEST_BASE_URL) or use local ONNX/CPU presets for offline mode.",
      );
    }
  }
  return {
    requested,
    ok,
    externalEgressAttempts: externalAttempts.length,
    attemptedHosts: externalAttempts,
    configuredEgressHosts: uniqueStrings([...modelEgressHosts, ...externalConfigured]),
    externalConfiguredEgressHosts: uniqueStrings(externalConfigured),
    daemonLoopbackOnly,
    modelRolesLocalOnly,
    recovery,
    ...(requested && !ok
      ? { error: "offline diagnostic observed external egress or external endpoint configuration" }
      : {}),
  };
}

function isLoopbackUrlList(hosts: readonly string[]): boolean {
  return hosts.every((host) => isLoopbackUrl(host));
}

function readPackageVersion(pkgPath: string, expectedName: string): string | null {
  try {
    if (!existsSync(pkgPath)) return null;
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as unknown;
    if (!isRecord(parsed)) return null;
    if (parsed.name !== expectedName) return null;
    return typeof parsed.version === "string" && parsed.version.trim().length > 0
      ? parsed.version.trim()
      : null;
  } catch {
    return null;
  }
}

function locateCorePackageJson(): string | null {
  try {
    const req = createRequire(import.meta.url);
    const entry = req.resolve("@mocaos/cortex-core");
    let cursor = dirname(entry);
    for (let depth = 0; depth < 5; depth += 1) {
      const candidate = join(cursor, "package.json");
      if (readPackageVersion(candidate, "@mocaos/cortex-core") !== null) {
        return candidate;
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  } catch {
    // Non-fatal: bundled or unusual runtimes still report CORTEX_CORE_VERSION.
  }
  return null;
}

/**
 * Report resolved CLI and `@mocaos/cortex-core` versions and detect when a
 * nested `@mocaos/cortex/node_modules/@mocaos/cortex-core` shadows an older
 * top-level `@mocaos/cortex-core` on the same npm prefix.
 */
export function resolveRuntimeVersions(overrideCorePkgPath?: string): DoctorVersionReport {
  const corePath = overrideCorePkgPath ?? locateCorePackageJson();
  const coreFromPkg = corePath ? readPackageVersion(corePath, "@mocaos/cortex-core") : null;
  const core = coreFromPkg ?? CORTEX_CORE_VERSION;
  let prefixCoreVersion: string | null = null;
  if (corePath !== null) {
    const normalized = corePath.replace(/\\/gu, "/");
    const nestedMarker = "/node_modules/@mocaos/cortex/node_modules/@mocaos/cortex-core/package.json";
    if (normalized.endsWith(nestedMarker)) {
      const prefixPkgPath = `${normalized.slice(0, -nestedMarker.length)}/node_modules/@mocaos/cortex-core/package.json`;
      const topVersion = readPackageVersion(prefixPkgPath, "@mocaos/cortex-core");
      if (topVersion !== null && topVersion !== core) {
        prefixCoreVersion = topVersion;
      }
    }
  }
  const versionDrift =
    core !== CORTEX_VERSION || (prefixCoreVersion !== null && prefixCoreVersion !== core);
  return {
    cli: CORTEX_VERSION,
    core,
    corePath,
    prefixCoreVersion,
    versionDrift,
  };
}

function resolveDoctorHermesHome(
  homeDir: string,
  env: Record<string, string | undefined>,
): string {
  const raw = nonEmpty(env.HERMES_HOME);
  if (raw !== undefined) return resolve(expandHome(raw, homeDir));
  return join(homeDir, ".hermes");
}

function inspectHermesSidecar(sidecarPath: string): DoctorHermesSidecarStatus {
  if (!existsSync(sidecarPath)) {
    return {
      path: sidecarPath,
      exists: false,
      validJson: false,
      hasPromptNote: false,
      hasRecallToolNote: false,
      hasToolNotes: false,
    };
  }
  try {
    const parsed = JSON.parse(readFileSync(sidecarPath, "utf8")) as unknown;
    if (!isRecord(parsed)) {
      return {
        path: sidecarPath,
        exists: true,
        validJson: false,
        hasPromptNote: false,
        hasRecallToolNote: false,
        hasToolNotes: false,
      };
    }
    const hasPromptNote =
      typeof parsed.prompt_note === "string" && parsed.prompt_note.trim().length > 0;
    const hasRecallToolNote =
      typeof parsed.recall_tool_note === "string" && parsed.recall_tool_note.trim().length > 0;
    const hasToolNotes =
      isRecord(parsed.tool_notes) &&
      Object.values(parsed.tool_notes).some(
        (entry) => typeof entry === "string" && entry.trim().length > 0,
      );
    return {
      path: sidecarPath,
      exists: true,
      validJson: true,
      hasPromptNote,
      hasRecallToolNote,
      hasToolNotes,
    };
  } catch {
    return {
      path: sidecarPath,
      exists: true,
      validJson: false,
      hasPromptNote: false,
      hasRecallToolNote: false,
      hasToolNotes: false,
    };
  }
}

export function inspectHermesHarness(
  homeDir: string,
  env: Record<string, string | undefined>,
): DoctorHermesHarnessReport {
  const hermesHome = resolveDoctorHermesHome(homeDir, env);
  const pluginDir = join(hermesHome, "plugins", "cortex");
  const sidecar = inspectHermesSidecar(join(hermesHome, "cortex.json"));
  const entrypoint = join(pluginDir, "__init__.py");
  const installed = existsSync(pluginDir) && existsSync(entrypoint);
  if (!installed) {
    const detail = `unavailable: Hermes Cortex provider not found at ${entrypoint}`;
    return {
      installed: false,
      compiles: false,
      imports: false,
      version: null,
      pluginDir,
      sidecar,
      detail,
      error: detail,
    };
  }
  const smoke = smokeCheckHermesPlugin(pluginDir);
  const compiles = smoke.compiled === true;
  const imports = smoke.imported === true;
  const error = smoke.error ?? (smoke.ok ? undefined : smoke.detail);
  return {
    installed: true,
    compiles,
    imports,
    version: smoke.version ?? null,
    pluginDir,
    sidecar,
    detail: smoke.detail,
    ...(error !== undefined ? { error } : {}),
  };
}

function modelRecoveryCommand(): string {
  return "Run `cortex doctor --local --json` (or `cortex doctor --disposable --json`) to re-check target resolution and the effective model stack.";
}

function capabilityRecord(
  id: string,
  configured: boolean,
  loadObserved: boolean,
  usable: boolean,
  status: string,
  reason?: string,
  durationMs?: number | null,
): DoctorCapabilityRecord {
  return {
    id,
    configured,
    loadObserved,
    usable,
    status,
    ...(reason !== undefined ? { reason } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

function readJsonIfPresent(path: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(path)) return undefined;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function hostConfigPresent(homeDir: string, cwd: string, env: Record<string, string | undefined>): {
  hermes: boolean;
  opencode: boolean;
  pi: boolean;
} {
  const hermesHome = resolveDoctorHermesHome(homeDir, env);
  const hermes = existsSync(join(hermesHome, "plugins", "cortex")) || existsSync(join(hermesHome, "cortex.json"));
  const opencodeDoc =
    readJsonIfPresent(join(cwd, "opencode.json")) ??
    readJsonIfPresent(join(homeDir, ".config", "opencode", "opencode.json"));
  const opencode =
    opencodeDoc !== undefined &&
    ((isRecord(opencodeDoc["mcp"]) &&
      isRecord((opencodeDoc["mcp"] as Record<string, unknown>)["servers"]) &&
      "cortex" in ((opencodeDoc["mcp"] as Record<string, unknown>)["servers"] as Record<string, unknown>)) ||
      (Array.isArray(opencodeDoc["plugins"]) &&
        opencodeDoc["plugins"].some((entry) => typeof entry === "string" && entry.includes("cortex-opencode"))));
  const piDoc =
    readJsonIfPresent(join(cwd, ".pi", "settings.json")) ??
    readJsonIfPresent(join(homeDir, ".pi", "settings.json"));
  const pi =
    piDoc !== undefined &&
    Array.isArray(piDoc["extensions"]) &&
    piDoc["extensions"].some((entry) => typeof entry === "string" && entry.includes("cortex-pi"));
  return { hermes, opencode, pi };
}

function resolveOptionalModulePath(specifier: string, fromDir?: string): string | null {
  try {
    const base = fromDir !== undefined ? join(fromDir, "package.json") : import.meta.url;
    const req = fromDir !== undefined ? createRequire(base) : createRequire(base);
    const resolved = req.resolve(specifier);
    return existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

function buildCapabilitiesReport(input: {
  homeDir: string;
  cwd: string;
  env: Record<string, string | undefined>;
  target: CortexTargetResolution;
  modelStack: DoctorModelStackReport;
  offline: boolean;
  disposable: boolean;
  disposableReport?: DoctorDisposableReport;
  readinessObservation: LearningReadinessPathObservation;
  disposableDurationMs: number;
  hermesReport?: DoctorHermesHarnessReport;
}): DoctorCapabilitiesReport {
  const { modelStack, target, offline, disposable, readinessObservation } = input;
  const configured: DoctorConfiguredCapability[] = [];
  const loadObserved: DoctorLoadObservation[] = [];
  const usable: DoctorUsableObservation[] = [];

  const embedderConfigured = modelStack.embedder.configured || modelStack.embedder.source === "env";
  const embedderMode = modelStack.embedder.mode || "unknown";
  const embedderIsBuiltin = /hash|builtin|cpu/u.test(embedderMode) && !/onnx/u.test(embedderMode);
  const rerankerDisabled = /off|disabled|none/u.test(modelStack.reranker.mode || "") || !modelStack.reranker.active;
  const rerankerConfigured = modelStack.reranker.configured || modelStack.reranker.source === "env";
  const rerankerMode = modelStack.reranker.mode || "unknown";
  const rerankerBuiltin = /cpu|builtin|hash/u.test(rerankerMode) && !/onnx/u.test(rerankerMode);

  configured.push(
    {
      id: "embedder",
      configured: embedderConfigured,
      state: embedderConfigured ? "configured" : "default",
      mode: embedderMode,
      source: embedderConfigured ? "env" : "default",
      model: modelStack.embedder.model,
    },
    {
      id: "reranker",
      configured: rerankerConfigured,
      state: rerankerDisabled ? "disabled" : rerankerConfigured ? "configured" : "default",
      mode: rerankerMode,
      source: rerankerConfigured ? "env" : "default",
      model: modelStack.reranker.model,
    },
  );
  const decisionModel = modelStack.summary?.decisionModel ?? null;
  const builderModel = modelStack.summary?.builder ?? null;
  configured.push(
    {
      id: "decision-model",
      configured: decisionModel !== null,
      state: decisionModel !== null ? "configured" : "not_configured",
      mode: decisionModel !== null ? "remote" : "off",
      source: decisionModel !== null ? "env" : "none",
      model: decisionModel,
    },
    {
      id: "builder-llm",
      configured: builderModel !== null,
      state: builderModel !== null ? "configured" : "not_configured",
      mode: builderModel !== null ? "remote" : "off",
      source: builderModel !== null ? "env" : "none",
      model: builderModel,
    },
  );
  const localDb = target.mode === "local" ? target.dbPath : undefined;
  configured.push(
    {
      id: "local-store",
      configured: target.mode === "local" && localDb !== undefined,
      state: target.mode === "local" ? "configured" : "unavailable",
      mode: "local",
      source: "target",
      model: null,
      ...(target.mode === "daemon" ? { reason: "daemon target" } : {}),
    },
    {
      id: "local-lifecycle",
      configured: disposable,
      state: disposable ? "configured" : "not_configured",
      mode: disposable ? "disposable" : "off",
      source: disposable ? "default" : "none",
      model: null,
    },
    {
      id: "learning-queue",
      configured: false,
      state: target.mode === "local" ? "default" : "unavailable",
      mode: "local",
      source: "default",
      model: null,
    },
    {
      id: "quote-retrieval",
      configured: disposable,
      state: disposable ? "configured" : "not_configured",
      mode: disposable ? "disposable" : "off",
      source: disposable ? "default" : "none",
      model: null,
    },
  );

  const onnxObserved = (model: string | null, kind: "embedder" | "reranker"): DoctorLoadObservation => {
    if (model === null) {
      return { id: kind, status: "not_configured", observed: null, kind: "none", reason: "no model configured" };
    }
    const path = resolveOptionalModulePath(model) ?? resolveOptionalModulePath("@huggingface/transformers");
    return path !== null
      ? { id: kind, status: "resolved", observed: true, kind: "onnx-package", path }
      : { id: kind, status: "missing", observed: false, kind: "onnx-package", reason: "onnx package not installed offline" };
  };
  loadObserved.push(
    embedderMode.includes("onnx")
      ? onnxObserved(modelStack.embedder.model, "embedder")
      : embedderIsBuiltin
        ? { id: "embedder", status: "builtin", observed: true, kind: "builtin" }
        : offline
          ? { id: "embedder", status: "unavailable", observed: null, kind: "remote-endpoint", reason: "offline: remote endpoint not contacted" }
          : { id: "embedder", status: "not_attempted", observed: null, kind: "remote-endpoint", reason: "remote endpoint resolution deferred" },
    rerankerDisabled
      ? { id: "reranker", status: "disabled", observed: null, kind: "none" }
      : rerankerMode.includes("onnx")
        ? onnxObserved(modelStack.reranker.model, "reranker")
        : rerankerBuiltin
          ? { id: "reranker", status: "builtin", observed: true, kind: "builtin" }
          : offline
            ? { id: "reranker", status: "unavailable", observed: null, kind: "remote-endpoint", reason: "offline: remote endpoint not contacted" }
            : { id: "reranker", status: "not_attempted", observed: null, kind: "remote-endpoint", reason: "remote endpoint resolution deferred" },
  );
  const modelLoad = (id: DoctorCapabilityId, model: string | null): DoctorLoadObservation =>
    model === null
      ? { id, status: "not_configured", observed: null, kind: "none" }
      : offline
        ? { id, status: "unavailable", observed: null, kind: "remote-endpoint", reason: "offline: remote endpoint not contacted" }
        : { id, status: "not_attempted", observed: null, kind: "remote-endpoint", reason: "remote endpoint resolution deferred" };
  loadObserved.push(modelLoad("decision-model", decisionModel), modelLoad("builder-llm", builderModel));
  const dbExists = localDb !== undefined && existsSync(localDb);
  const sqliteDriver = (globalThis as { Bun?: unknown }).Bun !== undefined ? "bun:sqlite" : "node:sqlite";
  loadObserved.push(
    dbExists
      ? { id: "local-store", status: "resolved", observed: true, kind: "sqlite-file", path: localDb }
      : { id: "local-store", status: localDb === undefined ? "unavailable" : "missing", observed: false, kind: "sqlite-file", ...(localDb !== undefined ? { path: localDb } : {}), reason: localDb === undefined ? "no local store target" : "local store missing" },
    { id: "learning-queue", status: readinessObservation.observed ? "resolved" : "missing", observed: readinessObservation.observed, kind: "learning-queue", ...(localDb !== undefined ? { path: localDb } : {}), reason: `sqlite driver ${sqliteDriver}` },
  );
  const coreModule = resolveOptionalModulePath("@mocaos/cortex-core");
  loadObserved.push(
    { id: "local-lifecycle", status: coreModule !== null ? "resolved" : "missing", observed: coreModule !== null, kind: "module", ...(coreModule !== null ? { path: coreModule } : {}), reason: disposable ? "disposable lifecycle" : "pass --disposable to observe" },
    { id: "quote-retrieval", status: coreModule !== null ? "resolved" : "missing", observed: coreModule !== null, kind: "module", ...(coreModule !== null ? { path: coreModule } : {}), reason: disposable ? "disposable quote recall" : "pass --disposable to observe" },
  );

  const hosts = hostConfigPresent(input.homeDir, input.cwd, input.env);
  configured.push(
    {
      id: "hermes",
      configured: hosts.hermes,
      state: hosts.hermes ? "configured" : "not_configured",
      mode: "provider",
      source: hosts.hermes ? "target" : "none",
      model: null,
    },
    {
      id: "opencode",
      configured: hosts.opencode,
      state: hosts.opencode ? "configured" : "not_configured",
      mode: "plugin",
      source: hosts.opencode ? "target" : "none",
      model: null,
    },
    {
      id: "pi",
      configured: hosts.pi,
      state: hosts.pi ? "configured" : "not_configured",
      mode: "extension",
      source: hosts.pi ? "target" : "none",
      model: null,
    },
  );
  const hermesReport = input.hermesReport ?? (hosts.hermes ? inspectHermesHarness(input.homeDir, input.env) : undefined);
  const hermesHealthy = hermesReport?.installed === true && hermesReport.compiles && hermesReport.imports;
  const hermesPluginEntry = join(resolveDoctorHermesHome(input.homeDir, input.env), "plugins", "cortex", "__init__.py");
  loadObserved.push(
    hermesHealthy
      ? { id: "hermes", status: "resolved", observed: true, kind: "module", path: hermesReport?.pluginDir }
      : hosts.hermes
        ? { id: "hermes", status: "unavailable", observed: false, kind: "module", path: hermesReport?.pluginDir ?? hermesPluginEntry, reason: hermesReport?.error ?? `host asset unavailable: Hermes provider missing at ${hermesPluginEntry}` }
        : { id: "hermes", status: "not_configured", observed: null, kind: "none" },
  );
  const opencodeEntry = resolveOptionalModulePath("@mocaos/cortex-opencode", input.cwd);
  const piEntry = resolveOptionalModulePath("@mocaos/cortex-pi", input.cwd);
  loadObserved.push(
    hosts.opencode
      ? opencodeEntry !== null
        ? { id: "opencode", status: "resolved", observed: true, kind: "module", path: opencodeEntry }
        : { id: "opencode", status: "unavailable", observed: false, kind: "module", reason: "host asset unavailable: opencode plugin missing under profile node_modules" }
      : { id: "opencode", status: "not_configured", observed: null, kind: "none" },
    hosts.pi
      ? piEntry !== null
        ? { id: "pi", status: "resolved", observed: true, kind: "module", path: piEntry }
        : { id: "pi", status: "unavailable", observed: false, kind: "module", reason: "host asset unavailable: pi extension missing under profile node_modules" }
      : { id: "pi", status: "not_configured", observed: null, kind: "none" },
  );

  const readiness = readinessObservation.readiness;
  const readinessReady = readiness?.state === "ready";
  const disposableQuoteOk = input.disposableReport?.quoteRetrieval?.status === "verified";
  usable.push(
    {
      id: "local-store",
      status: readinessObservation.observed ? "usable" : dbExists ? "failed" : "unavailable",
      usable: readinessObservation.observed,
      durationMs: readinessObservation.durationMs,
      ...(readinessObservation.reason !== undefined ? { reason: readinessObservation.reason } : {}),
    },
    {
      id: "learning-queue",
      status: "disabled",
      usable: false,
      durationMs: readinessObservation.durationMs,
      reason: "learning worker disabled",
      details: readiness !== undefined
        ? {
            state: readiness.state,
            queuedJobs: readiness.queuedJobs,
            expiredClaims: readiness.expiredClaims,
            dirtySections: readiness.dirtySections,
            terminalFailures: readiness.terminalFailures,
            oldestQueuedAgeMs: readiness.oldestQueuedAgeMs,
            lastSuccessfulDrainMs: readiness.lastSuccessfulDrainMs,
            timeToUsableMs: readiness.timeToUsableMs,
            reasons: readiness.reasons,
          }
        : {},
    },
    {
      id: "local-lifecycle",
      status: !disposable ? "skipped" : input.disposableReport?.ok ? "usable" : "failed",
      usable: !disposable ? null : input.disposableReport?.ok === true,
      durationMs: disposable ? input.disposableDurationMs : null,
      ...(!disposable ? { reason: "pass --disposable to run the real local lifecycle probe" } : {}),
    },
    {
      id: "quote-retrieval",
      status: !disposable ? "skipped" : disposableQuoteOk ? "usable" : input.disposableReport?.quoteRetrieval?.status === "not_run" ? "unknown" : "failed",
      usable: !disposable ? null : disposableQuoteOk,
      durationMs: disposable ? (input.disposableReport?.quoteRetrieval?.durationMs ?? input.disposableDurationMs) : null,
      ...(!disposable ? { reason: "pass --disposable to run the verified quote recall probe" } : {}),
    },
    {
      id: "embedder",
      status: embedderIsBuiltin ? "unverified" : offline ? "unavailable" : "unverified",
      usable: embedderIsBuiltin ? null : false,
      durationMs: null,
      ...(embedderIsBuiltin ? { reason: "functional model load deferred to keep doctor fast/offline" } : { reason: "remote endpoint not contacted" }),
    },
    {
      id: "reranker",
      status: rerankerDisabled ? "disabled" : rerankerBuiltin ? "unverified" : offline ? "unavailable" : "unverified",
      usable: rerankerDisabled ? null : rerankerBuiltin ? null : false,
      durationMs: null,
      reason: rerankerDisabled ? "reranker disabled" : "functional model load deferred to keep doctor fast/offline",
    },
    { id: "decision-model", status: decisionModel === null ? "disabled" : "unverified", usable: decisionModel === null ? null : false, durationMs: null },
    { id: "builder-llm", status: builderModel === null ? "disabled" : "unverified", usable: builderModel === null ? null : false, durationMs: null },
    {
      id: "hermes",
      status: hermesHealthy ? "usable" : hosts.hermes ? "unavailable" : "disabled",
      usable: hermesHealthy ? true : hosts.hermes ? false : null,
      durationMs: null,
      ...(hermesHealthy ? {} : { reason: hosts.hermes ? (hermesReport?.error ?? `Hermes provider missing at ${hermesPluginEntry}`) : "not configured" }),
    },
    {
      id: "opencode",
      status: hosts.opencode && opencodeEntry !== null ? "usable" : hosts.opencode ? "unavailable" : "disabled",
      usable: hosts.opencode ? opencodeEntry !== null : null,
      durationMs: null,
      ...(hosts.opencode && opencodeEntry === null ? { reason: "host asset unavailable: opencode plugin missing" } : {}),
    },
    {
      id: "pi",
      status: hosts.pi && piEntry !== null ? "usable" : hosts.pi ? "unavailable" : "disabled",
      usable: hosts.pi ? piEntry !== null : null,
      durationMs: null,
      ...(hosts.pi && piEntry === null ? { reason: "host asset unavailable: pi extension missing" } : {}),
    },
  );

  const recordFor = (id: string): DoctorCapabilityRecord => {
    const cfg = configured.find((entry) => entry.id === id);
    const load = loadObserved.find((entry) => entry.id === id);
    const use = usable.find((entry) => entry.id === id);
    const configuredBool = cfg?.configured === true;
    const loadBool = load?.observed === true;
    const usableBool = use?.usable === true;
    const status =
      usableBool
        ? "usable"
        : use?.status === "disabled"
          ? "disabled"
          : cfg?.state === "not_configured"
            ? hostsForCapability(id, hosts).present
              ? "unavailable"
              : "not_configured"
            : loadBool
              ? "unverified"
              : use?.status ?? load?.status ?? "unavailable";
    const reason = use?.reason ?? load?.reason ?? cfg?.reason;
    return capabilityRecord(id, configuredBool, loadBool, usableBool, status, reason, use?.durationMs ?? null);
  };
  const hostsForCapability = (id: string, info: { hermes: boolean; opencode: boolean; pi: boolean }): { present: boolean } =>
    id === "hermes" ? { present: info.hermes } : id === "opencode" ? { present: info.opencode } : id === "pi" ? { present: info.pi } : { present: false };

  const records = {
    embedder: recordFor("embedder"),
    reranker: recordFor("reranker"),
    decision_model: recordFor("decision-model"),
    builder_llm: recordFor("builder-llm"),
    local_store: recordFor("local-store"),
    local_lifecycle: recordFor("local-lifecycle"),
    learning_queue: recordFor("learning-queue"),
    learning_worker: capabilityRecord("learning-worker", false, false, false, "disabled", "learning worker disabled"),
    quote_retrieval: recordFor("quote-retrieval"),
    hermes: recordFor("hermes"),
    opencode: recordFor("opencode"),
    pi: recordFor("pi"),
    parity: capabilityRecord("parity", false, false, false, "not_configured"),
  };
  // Clean-install honest record: default local store is not env-configured but
  // was actually opened read-only and usable.
  records.local_store = {
    ...records.local_store,
    configured: false,
    loadObserved: readinessObservation.observed,
    usable: readinessObservation.observed,
    status: readinessObservation.observed ? "usable" : "unavailable",
    durationMs: readinessObservation.durationMs,
  };
  for (const entry of usable) {
    const record = recordFor(String(entry.id));
    entry.configured = record.configured;
    entry.loadObserved = record.loadObserved;
  }
  return {
    schema: DOCTOR_CAPABILITIES_SCHEMA,
    configured,
    loadObserved,
    usable,
    offline,
    disposable,
    parity: records.parity,
    embedder: records.embedder,
    reranker: records.reranker,
    decision_model: records.decision_model,
    builder_llm: records.builder_llm,
    local_store: records.local_store,
    local_lifecycle: records.local_lifecycle,
    learning_queue: records.learning_queue,
    learning_worker: records.learning_worker,
    quote_retrieval: records.quote_retrieval,
    hermes: records.hermes,
    opencode: records.opencode,
    pi: records.pi,
  };
}

/**
 * Run the content-free `cortex doctor` diagnostic.
 *
 * Required checks: target resolution, config consistency, effective model
 * stack (zero silent fallback), service backend selection; plus disposable
 * roundtrip when `disposable: true` and zero egress when `offline: true`.
 * Exit code is `0` iff every required check passes, else `1`.
 */
export async function runCortexDoctor(
  options: DoctorOptions = {},
): Promise<DoctorReport> {
  const doctorStarted = performance.now();
  const elapsedDoctorMs = (): number => {
    const value = performance.now() - doctorStarted;
    return Number.isFinite(value) && value > 0 ? Math.round(value * 1000) / 1000 : 0;
  };
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = resolve(options.homeDir ?? env.HOME ?? env.USERPROFILE ?? homedir());
  const cwd = resolve(options.cwd ?? process.cwd());
  const serviceBackend = resolveServiceBackend(platform);
  const offlineRequested = options.offline === true;
  const disposableRequested = options.disposable === true;

  const guard = installEgressGuard(offlineRequested, options.fetchImpl);

  let target: CortexTargetResolution;
  try {
    target = await resolveCortexTarget({
      ...(options.dbPath !== undefined ? { dbPath: options.dbPath } : {}),
      ...(options.dataDir !== undefined ? { dataDir: options.dataDir } : {}),
      ...(options.local === true ? { local: true } : {}),
      ...(options.daemonUrl !== undefined ? { daemonUrl: options.daemonUrl } : {}),
      ...(options.scopeId !== undefined ? { scopeId: options.scopeId } : {}),
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      ...(offlineRequested ? { probe: false } : {}),
      ...(options.timeoutMs !== undefined ? { healthTimeoutMs: options.timeoutMs } : {}),
      env,
      homeDir,
      cwd,
    });
  } catch (error) {
    target = {
      mode: options.daemonUrl ? "daemon" : "local",
      ...(options.daemonUrl ? { daemonUrl: options.daemonUrl } : {}),
      ...(options.dbPath ? { dbPath: resolve(options.dbPath) } : {}),
      scopeId: options.scopeId ?? "scope:private",
      source: options.daemonUrl ? "flag" : options.dbPath ? "flag" : "home",
      warnings: [],
      errors: [
        {
          code: "target_resolution_failed",
          message: failMessage(error),
        },
      ],
    };
  }

  try {
    const targetReport = targetDetails(target, platform);
    const targetFingerprint = targetReport.storeFingerprint;
    const targetErrors: TargetDiagnostic[] = [...target.errors];
    if (target.mode === "local" && target.dbPath !== undefined && existsSync(target.dbPath)) {
      try {
        const stats = statSync(target.dbPath);
        if (!stats.isFile()) {
          targetErrors.push({
            code: "local_store_not_file",
            message: `local store ${target.dbPath} is not a regular file`,
          });
        }
      } catch (error) {
        targetErrors.push({
          code: "local_store_unreadable",
          message: `local store ${target.dbPath} is unreadable: ${failMessage(error)}`,
        });
      }
    }
    const targetOk = targetErrors.length === 0;
    const targetRecovery: string[] = [];
    if (!targetOk) {
      const firstCode = targetErrors[0]?.code ?? "";
      if (firstCode === "ambiguous_private_scope") {
        targetRecovery.push(
          "Inspect scopes with `cortex scopes list --db <dbPath>` and reconcile literal `private` vs canonical `scope:private` before re-running doctor.",
        );
      } else if (firstCode.includes("daemon")) {
        targetRecovery.push(
          "Start the daemon with `cortex serve --dir <dataDir>` or pass `--local --db <path>` to `cortex doctor` to diagnose a local store.",
        );
      } else if (firstCode === "target_conflict") {
        targetRecovery.push(
          "Pass exactly one target kind to `cortex doctor`: local `--db <path>`/`--dir <dir>` OR remote `--url <daemonUrl>`.",
        );
      } else {
        targetRecovery.push(modelRecoveryCommand());
      }
    }
    const targetCheck: DoctorCheck = {
      id: "target-resolution",
      required: true,
      ok: targetOk,
      status: targetOk ? "pass" : "fail",
      summary: targetOk
        ? `resolved ${target.mode} target (${target.source}) scope=${target.scopeId}`
        : `target resolution failed (${targetErrors.length} error${targetErrors.length === 1 ? "" : "s"})`,
      recovery: targetRecovery,
      details: {
        mode: target.mode,
        source: target.source,
        scopeId: target.scopeId,
        ...(target.dbPath !== undefined ? { dbPath: target.dbPath } : {}),
        ...(target.daemonUrl !== undefined ? { daemonUrl: target.daemonUrl } : {}),
        storeFingerprint: targetFingerprint,
        errors: targetErrors.map((entry) => entry.code),
      },
    };

    const consistency = checkConfigConsistency({
      target,
      targetFingerprint,
      env,
      homeDir,
      cwd,
      platform,
    });
    const consistencyCheck: DoctorCheck = {
      id: "config-consistency",
      required: true,
      ok: consistency.ok,
      status: consistency.ok ? "pass" : "fail",
      summary: consistency.ok
        ? `CLI/MCP/adapter configs agree on ${consistency.expectedFingerprint ?? target.mode}`
        : `${consistency.mismatches.length} config target mismatch${consistency.mismatches.length === 1 ? "" : "es"}`,
      recovery: consistency.recovery,
      details: {
        expectedFingerprint: consistency.expectedFingerprint,
        sources: consistency.sources.length,
        mismatches: consistency.mismatches,
      },
    };

    const modelStack = checkModelStack(env);
    const modelCheck: DoctorCheck = {
      id: "model-stack",
      required: true,
      ok: modelStack.ok,
      status: modelStack.ok ? "pass" : "fail",
      summary: modelStack.ok
        ? `embedder=${modelStack.embedder.mode} reranker=${modelStack.reranker.mode} (zero silent fallback)`
        : modelStack.error ?? `silent fallback detected: ${modelStack.fallbacks.join("; ")}`,
      recovery: modelStack.recovery,
      details: {
        embedder: modelStack.embedder,
        reranker: modelStack.reranker,
        fallbacks: modelStack.fallbacks,
        egressHosts: modelStack.egressHosts,
        tier: modelStack.tier,
      },
    };

    let disposable: DoctorDisposableReport | undefined;
    let disposableCheck: DoctorCheck;
    let disposableDurationMs = 0;
    if (disposableRequested) {
      const disposableStarted = performance.now();
      disposable = await runDisposableRoundtrip(platform);
      disposableDurationMs = Math.round((performance.now() - disposableStarted) * 1000) / 1000;
      disposableCheck = {
        id: "disposable-roundtrip",
        required: true,
        ok: disposable.ok,
        status: disposable.ok ? "pass" : "fail",
        summary: disposable.ok
          ? "record -> recall -> correct/withdraw -> forget roundtrip passed with clean temp-store cleanup"
          : "disposable roundtrip failed",
        recovery: disposable.recovery,
        details: {
          record: disposable.record,
          recall: disposable.recall,
          correct: disposable.correct,
          freshness: disposable.freshness,
          forget: disposable.forget,
          zeroLeak: disposable.zeroLeak,
          cleanup: disposable.cleanup,
          tempStoreCleaned: disposable.tempStoreCleaned,
        },
      };
    } else {
      disposableCheck = {
        id: "disposable-roundtrip",
        required: false,
        ok: true,
        status: "skipped",
        summary: "disposable roundtrip not requested (pass --disposable to run it)",
        recovery: [],
      };
    }

    const offline = offlineReport(
      offlineRequested,
      target,
      env,
      options,
      guard.attemptedHosts,
      modelStack.egressHosts,
    );
    let offlineCheck: DoctorCheck;
    if (offlineRequested) {
      offlineCheck = {
        id: "offline-zero-egress",
        required: true,
        ok: offline.ok,
        status: offline.ok ? "pass" : "fail",
        summary: offline.ok
          ? "zero external network egress attempted and all endpoints local"
          : offline.error ?? "offline zero-egress check failed",
        recovery: offline.recovery,
        details: {
          externalEgressAttempts: offline.externalEgressAttempts,
          attemptedHosts: offline.attemptedHosts,
          externalConfiguredEgressHosts: offline.externalConfiguredEgressHosts,
          daemonLoopbackOnly: offline.daemonLoopbackOnly,
        },
      };
    } else {
      offlineCheck = {
        id: "offline-zero-egress",
        required: false,
        ok: true,
        status: "skipped",
        summary: "offline zero-egress check not requested (pass --offline to enforce it)",
        recovery: [],
      };
    }

    const serviceReport: DoctorServiceReport = {
      platform,
      backend: serviceBackend,
      supported: true,
      templateKind: serviceTemplateKind(serviceBackend),
      description: serviceDescription(serviceBackend),
    };
    const serviceCheck: DoctorCheck = {
      id: "service-backend",
      required: true,
      ok: true,
      status: "pass",
      summary: `platform=${platform} -> ${serviceBackend} (${serviceReport.templateKind})`,
      recovery: [],
      details: {
        platform,
        backend: serviceBackend,
        templateKind: serviceReport.templateKind,
      },
    };

    const versions = resolveRuntimeVersions();

    const hermesHome = resolveDoctorHermesHome(homeDir, env);
    const hermesPluginDir = join(hermesHome, "plugins", "cortex");
    const hermesRequested = options.harness === "hermes" || options.harness === "all";
    const hermesDetected = existsSync(hermesPluginDir);
    let harnesses: DoctorHarnessesReport | undefined;
    let hermesCheck: DoctorCheck | undefined;
    if (hermesRequested || hermesDetected) {
      const hermesReport = inspectHermesHarness(homeDir, env);
      harnesses = { hermes: hermesReport };
      const sidecarOk = !hermesReport.sidecar.exists || hermesReport.sidecar.validJson;
      const hermesOk =
        hermesReport.installed &&
        sidecarOk &&
        hermesReport.compiles &&
        hermesReport.imports;
      const hermesRecovery: string[] = [];
      if (!hermesReport.installed) {
        hermesRecovery.push("Run `cortex install hermes` to copy the Hermes Cortex provider files.");
      } else if (!hermesReport.compiles || !hermesReport.imports) {
        hermesRecovery.push(
          `Run \`python3 -m py_compile "${hermesReport.pluginDir}"/*.py\` to inspect the syntax/import error, or reinstall with \`cortex install hermes\`.`,
        );
      }
      if (!sidecarOk) {
        hermesRecovery.push(
          `Repair invalid JSON in ${hermesReport.sidecar.path} (move operator notes into valid JSON strings under "prompt_note" / "recall_tool_note").`,
        );
      }
      hermesCheck = {
        id: "harness-hermes",
        required: true,
        ok: hermesOk,
        status: hermesOk ? "pass" : "fail",
        summary: hermesOk
          ? `hermes plugin installed (${hermesReport.version ?? "unknown"}) — py_compile & import ok`
          : !sidecarOk
            ? `hermes sidecar JSON invalid at ${hermesReport.sidecar.path}`
            : hermesReport.error ?? `hermes plugin preflight failed (${hermesReport.detail})`,
        recovery: hermesRecovery,
        details: {
          installed: hermesReport.installed,
          compiles: hermesReport.compiles,
          imports: hermesReport.imports,
          version: hermesReport.version,
          pluginDir: hermesReport.pluginDir,
          sidecar: hermesReport.sidecar,
        },
      };
    }

    let learningReadiness: LearningReadiness | undefined;
    let readinessObservation: LearningReadinessPathObservation = {
      observed: false,
      durationMs: 0,
      reason: "read_only_driver_unavailable",
    };
    if (target.dbPath !== undefined && existsSync(target.dbPath)) {
      try {
        readinessObservation = observeLearningReadinessFromPath({
          dbPath: target.dbPath,
          scopeIds: [target.scopeId],
          nowMs: Date.now(),
        });
        learningReadiness = readinessObservation.readiness;
      } catch {
        learningReadiness = undefined;
      }
    }
    const capabilities = buildCapabilitiesReport({
      homeDir,
      cwd,
      env,
      target,
      modelStack,
      offline: offlineRequested,
      disposable: disposableRequested,
      disposableReport: disposable,
      readinessObservation,
      disposableDurationMs,
      ...(harnesses?.hermes !== undefined ? { hermesReport: harnesses.hermes } : {}),
    });
    const queueReceipt: DoctorQueueReadinessReceipt | undefined =
      learningReadiness !== undefined && targetReport.storeFingerprint !== null
        ? {
            source: "local-sqlite",
            readOnly: true,
            mutated: false,
            writes: 0,
            observedAtMs: Date.now(),
            storeFingerprint: targetReport.storeFingerprint,
            scopeId: target.scopeId,
            readiness: learningReadiness,
          }
        : undefined;

    const hostInstall = scanHostInstalls({
      homeDir,
      cwd,
      hermesHome,
      env,
    });
    const hostInstallFindings = hostInstall.findings;
    const hostInstallRequiredFail = hostInstallFindings.some((finding) => finding.required);
    const hostInstallCheck: DoctorCheck = {
      id: "host-install",
      required: hostInstallRequiredFail,
      ok: hostInstallFindings.length === 0,
      status: hostInstallFindings.length === 0 ? "pass" : "fail",
      summary:
        hostInstallFindings.length === 0
          ? "no legacy host install artifacts detected"
          : hostInstallRequiredFail
            ? `stale/corrupt host install detected (${hostInstallFindings.length} finding${hostInstallFindings.length === 1 ? "" : "s"})`
            : `legacy pre-manifest Cortex host install detected (${hostInstallFindings.length} artifact${hostInstallFindings.length === 1 ? "" : "s"})`,
      recovery: hostInstallFindings.length === 0 ? [] : hostInstall.remediation,
      details: {
        manifest: hostInstall.manifest,
        findings: hostInstallFindings.map((finding) => ({
          host: finding.host,
          kind: finding.kind,
          path: finding.path,
          state: finding.state,
          fragments: finding.fragments,
          reason: finding.reason,
          required: finding.required,
        })),
        legacyCount: hostInstall.legacy.length,
        staleCount: hostInstall.stale.length,
        partialCount: hostInstall.partial.length,
        driftedCount: hostInstall.drifted.length,
        corruptCount: hostInstall.corrupt.length,
        remediation: hostInstall.remediation,
      },
    };
    const memoryBudget = (() => {
      try {
        return resolveDaemonMemoryBudget({ env });
      } catch {
        return resolveDaemonMemoryBudget({ env: {} });
      }
    })();
    const memoryConcurrency: ConcurrencySummary = (() => {
      let embed = 4;
      let ingest = 4;
      let autoEnrich = false;
      try {
        const caps = createModelsFromEnv(env).summary.capabilities;
        embed = caps.embeddings.concurrency;
        ingest = caps.llmIngestion.concurrency;
        autoEnrich = caps.llmIngestion.autoEnrich;
      } catch {
        /* invalid model config is already reported by modelCheck */
      }
      let vision = 1;
      try {
        vision = resolveVisionConfig(env)?.concurrency ?? 1;
      } catch {
        vision = 1;
      }
      let ocr = 1;
      try {
        ocr = resolveOcrConfig(env)?.concurrency ?? 1;
      } catch {
        ocr = 1;
      }
      return { embed, ingest, vision, ocr, autoEnrich };
    })();
    const memoryAdvisories = smallHostMemoryWarnings(memoryBudget, memoryConcurrency);
    const procMem = process.memoryUsage();
    const memoryReport: DoctorMemoryReport = {
      process: {
        rssBytes: procMem.rss,
        heapUsedBytes: procMem.heapUsed,
      },
      budget: memoryBudget,
      concurrency: memoryConcurrency,
      advisories: memoryAdvisories,
    };
    const mibLabel = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))}MiB`;
    const memoryCheck: DoctorCheck = {
      id: "memory-budget",
      required: false,
      ok: true,
      status: "pass",
      summary:
        `slabCap=${mibLabel(memoryBudget.maxVectorSlabBytes)} (${memoryBudget.slabCapSource}) ` +
        `cgroup=${memoryBudget.cgroupLimitBytes !== null ? mibLabel(memoryBudget.cgroupLimitBytes) : "uncapped"} ` +
        `ingest=${memoryConcurrency.ingest} embed=${memoryConcurrency.embed}` +
        (memoryAdvisories.length > 0 ? ` (${memoryAdvisories.length} advisory)` : ""),
      recovery: memoryAdvisories,
      details: {
        budget: memoryBudget,
        concurrency: memoryConcurrency,
        advisories: memoryAdvisories,
      },
    };
    const checks = [
      targetCheck,
      consistencyCheck,
      modelCheck,
      disposableCheck,
      offlineCheck,
      serviceCheck,
      memoryCheck,
      ...(hermesCheck !== undefined ? [hermesCheck] : []),
      hostInstallCheck,
    ];
    const ok = checks.filter((check) => check.required).every((check) => check.ok);
    const recovery = uniqueStrings(
      checks.flatMap((check) => (check.ok ? [] : check.recovery)),
    );
    const warnings: TargetDiagnostic[] = [...target.warnings];
    if (versions.versionDrift) {
      const driftDetail =
        versions.prefixCoreVersion !== null
          ? `top-level @mocaos/cortex-core@${versions.prefixCoreVersion} on the same npm prefix differs from CLI-resolved @mocaos/cortex-core@${versions.core}; pin both with \`npm install @mocaos/cortex@${versions.cli} @mocaos/cortex-core@${versions.cli}\``
          : `CLI version ${versions.cli} differs from resolved @mocaos/cortex-core@${versions.core}; align both packages to the same release`;
      warnings.push({ code: "core_version_drift", message: driftDetail });
    }

    return {
      schema: DOCTOR_REPORT_SCHEMA,
      contentFree: true,
      ok,
      exitCode: ok ? 0 : 1,
      platform,
      serviceBackend,
      versions,
      target: targetReport,
      checks,
      recovery,
      hostInstall,
      warnings,
      configConsistency: consistency,
      modelStack,
      service: serviceReport,
      capabilities,
      memory: memoryReport,
      durationMs: elapsedDoctorMs(),
      ...(queueReceipt !== undefined ? { queueReceipt } : {}),
      ...(harnesses !== undefined ? { harnesses } : {}),
      ...(disposable !== undefined ? { disposable } : {}),
      ...(offlineRequested ? { offline } : {}),
      ...(learningReadiness !== undefined
        ? { learningReadiness, readiness: learningReadiness }
        : {}),
    };
  } finally {
    guard.restore();
  }
}
