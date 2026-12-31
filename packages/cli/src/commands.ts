/**
 * `cortex` command line: a zero-dependency argument parser plus thin commands
 * over the same engine operations the local daemon exposes.
 *
 * Every command supports `--json` for machine-readable output, which is also
 * what the Hermes CLI fallback (`cortex <op> --json` with a JSON payload on
 * stdin) relies on.
 */

import { spawnSync } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { cpus, homedir, totalmem } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

import {
  ALL_SCOPES_WILDCARD,
  ApiKeyStore,
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  STANDING_ORDER,
  SystemOneDecisionsClient,
  computeScopeFacets,
  fenceMultiScopeItems,
  generateKeypair,
  parseSourceFilter,
  previewLocalArchive,
  RESOLUTION_SCHEMA,
  resolutionUnsupported,
  previewGenericImpactForEngine,
  confirmGenericImpactForEngine,
  cancelGenericImpactForEngine,
  resolveImpactAuthorizedPrincipalIds,
  type EvidenceInput,
  type PrincipalKind,
  type RecallItem,
  type RecallRequest,
  type RecallResponse,
  type Standing,
  type SyncBundle,
  type SyncImportResult,
  type V1ImportOptions,
} from "@mocaos/cortex-core";
import { FolderFeeder, GitFeeder, chunkMarkdown } from "@mocaos/cortex-feeders";
import {
  DEFAULT_MAX_BYTES,
  STRUCTURED_DOCUMENT_SCHEMA,
  SUPPORTED_DOCUMENT_EXTENSIONS,
  SUPPORTED_IMAGE_EXTENSIONS,
  extractEmbeddedImages,
  extractStructuredDocument,
  normalizeArchivePath,
  parseDocument,
  type ParsedDocument,
} from "@mocaos/cortex-parsers";
import {
  FilesystemSyncTransport,
  HttpPeerSyncTransport,
  ReplicaSyncCoordinator,
  S3ObjectSyncTransport,
  type SyncRunResult,
  type SyncTransport,
} from "@mocaos/cortex-sync";
import {
  OpenAICompatibleCompilerClient,
  OpenAICompatibleVisionClient,
  SwarmCompilerWorker,
  VisionBackfillWorker,
} from "@mocaos/cortex-worker";

import { UsageError, toErrorEnvelope } from "./errors.ts";
import { classifyCliRecallOutcome } from "./p75-cli-proof-projection.ts";
import {
  applyRestrictionsToWirePayload,
  assertRecallRestrictionsAcknowledged,
  attachRecallRestrictionReceipt,
  normalizeRecallRestrictions,
  type NormalizedRecallRestrictions,
} from "./p102-recall-restrictions.ts";
import {
  P77_INGEST_METADATA_SCHEMA,
  normalizeStructuredIngestMetadata,
  type IngestRouteKind,
} from "./p77-ingest-metadata.ts";
import {
  findActiveDocumentBySourceUri,
  findAnyCanonicalSiblingForMedia,
  parseIngestReconcileMode,
  resolveReconcilePlan,
  type IngestReconcileMode,
  type ReconcilePlan,
} from "./ingest-reconcile.ts";
import {
  curatorPath,
  ensureDataDir,
  loadOrCreateCuratorKeypair,
  loadOrCreateIdentity,
  readIdentity,
  readKeypairFile,
  resolveDataDir,
  resolveDbPath,
  type CortexIdentity,
} from "./identity.ts";
import { resolveDaemonMemoryBudget } from "./memory-budget.ts";
import { assertSafeBind, bindAuthEnforced } from "./bind-guard.ts";
import {
  PREACTION_CHECK_SCHEMA,
  checkLoadedPreActionEnvelope,
  loadPreActionEnvelope,
} from "./preaction-guard.ts";
import {
  DAEMON_URL_ENV,
  proxyDaemonJson,
  resolveRemoteDaemonUrl,
  resolveRunningDaemon,
  type DaemonTarget,
} from "./daemon-client.ts";
import { clearDaemonLock, writeDaemonLock, type DaemonLock } from "./daemon-lock.ts";
import {
  createModelsFromEnv,
  loadModelStackFromEnv,
  type ModelStack,
} from "./model-config.ts";
import {
  VisionCapabilityRegistry,
  resolveVisionConfig,
  visionCapabilityHint,
  visionUnconfiguredMessage,
  type VisionConfigOption,
} from "./vision-config.ts";
import {
  createCliIngestOcrRunner,
  pickSafePdfOcrMetadata,
  resolveOcrConfig,
  type CliIngestOcrRunner,
  type OcrRoleConfig,
} from "./ocr-config.ts";
import {
  archiveBySourceFromPayload,
  archiveFromPayload,
  coerceSyncBundle,
  createCortexHttpServer,
  createScopeFromPayload,
  createWatchFromPayload,
  forgetFromPayload,
  forgetBySourceFromPayload,
  graphFromPayload,
  healthBody,
  listScopesFromPayload,
  listWatchState,
  listWorkFromPayload,
  recallFromPayload,
  recordFromPayload,
  registerSyncExporter,
  resolveScopeId,
  assertFromPayload,
  syncExporterDescriptor,
  toEpochMs,
  unarchiveFromPayload,
  workFromPayload,
  type CortexHttpContext,
  type CortexHttpOptions,
} from "./server.ts";
import {
  SUPPORTED_HARNESSES,
  applyProjectSetupPlan,
  installHarness,
  readProjectSetupPlan,
  uninstallHarness,
  uninstallProjectSetup,
  type HarnessFilePlan,
  type HarnessInstallOptions,
  type HarnessInstallReport,
  type InstallTarget,
} from "./installer.ts";
import type { P96SetupHost } from "./p96-setup-plan.ts";
import {
  DEFAULT_ENV_FILE,
  defaultCliEntrypoint,
  defaultLaunchdEnvFile,
  installUserService,
  resolveLaunchdEnvFilePath,
  resolveServeBinding,
  serviceBackendFor,
  uninstallUserService,
  userServiceStatus,
  type ServiceInstallResult,
  type ServiceStatusResult,
  type ServiceUninstallResult,
} from "./service.ts";
import {
  SHOWCASE_ORG_SCOPE_ID,
  seedShowcase,
  type ShowcaseSeedSummary,
} from "./showcase.ts";
import {
  commandCompileSkill,
  commandImportCogx,
  commandImportMem0,
  createWave31FlagReader,
  type Wave31CliContext,
  type Wave31CommandOutcome,
  type Wave31FlagReader,
} from "./commands-wave31.ts";
import {
  commandConflicts,
  commandDeletionCert,
  commandImportLetta,
  commandImportOkf,
  commandImportOpenClaw,
  commandPrune,
  commandVerifyCert,
  createWave32FlagReader,
  type Wave32CliContext,
  type Wave32CommandOutcome,
  type Wave32FlagReader,
} from "./commands-wave32.ts";
import {
  commandArchivePreview,
  createArchivePreviewFlagReader,
  type ArchivePreviewCliContext,
} from "./archive-preview.ts";
import { CORTEX_VERSION } from "./version.ts";
import { runWorkshopShowcaseCommand } from "./workshop-showcase.ts";
import {
  runDecisionAuthorCommand,
  type DecisionAuthorCliContext,
} from "./decision-author-cli.ts";
import { runCortexDoctor, type DoctorReport } from "./p64-doctor.ts";

type JsonObject = Record<string, unknown>;

// ---------------------------------------------------------------------------
// argument parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "shred",
  "dry-run",
  "include-history",
  "explain",
  "include-collections",
  "quiet",
  "pretty",
  "once",
  "work-orders",
  "learning",
  "seed-only",
  "chunk",
  "require-receipts",
  "no-verify-checksums",
  "require-checksums",
  "include-contested",
  "incremental",
  "hard-forget",
  "all-scopes",
  "allow-default-embedder",
  "force-reimport",
  "local",
  "insecure-bind",
  "warmup",
  "learning-worker",
  "dedupe-content",
  "no-dedupe-content",
  "local-parse",
  "ocr",
  "raw-zip",
  "no-wait",
  "retry-failed",
  "include-failed",
  "force",
  "verify",
  "workshop",
  "cleanup",
  "register-unavailable",
  "apply",
  "approve",
  "signed",
  "unsigned",
  "authorized",
  "configured",
  "consistent",
  "exhaustive",
  "stale",
  "partial-sync",
  "missing-feeds",
  "unresolved-gaps",
  "truncated",
  "overflowed",
  "scope-restricted",
  "filtered-required-records",
  "changed-since",
  "disposable",
  "offline",
  "markdown",
  "preview",
  "hooks",
  "seed",
  "lifecycle-hooks",
  "repo-seed",
]);

const SHORT_FLAGS: Record<string, string> = {
  h: "help",
  V: "version",
  j: "json",
};

export interface ParsedInvocation {
  command: string;
  positionals: string[];
  flags: Map<string, string[]>;
  booleans: Set<string>;
}

export function normalizeFlagName(name: string): string {
  return name
    .replace(/^--/u, "")
    .replace(/([a-z0-9])([A-Z])/gu, "$1-$2")
    .toLowerCase();
}

export function parseArgv(argv: string[]): ParsedInvocation {
  const flags = new Map<string, string[]>();
  const booleans = new Set<string>();
  const positionals: string[] = [];
  let stopParsing = false;

  const addFlag = (name: string, value: string): void => {
    const key = normalizeFlagName(name);
    const existing = flags.get(key) ?? [];
    existing.push(value);
    flags.set(key, existing);
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] as string;
    if (stopParsing) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      stopParsing = true;
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        const rawName = normalizeFlagName(body.slice(0, eq));
        const rawValue = body.slice(eq + 1);
        if (BOOLEAN_FLAGS.has(rawName)) {
          const normalized = rawValue.trim().toLowerCase();
          if (["true", "1", "yes", "on"].includes(normalized)) booleans.add(rawName);
          else if (["false", "0", "no", "off"].includes(normalized)) booleans.delete(rawName);
          else addFlag(rawName, rawValue);
        } else {
          addFlag(rawName, rawValue);
        }
        continue;
      }
      const name = normalizeFlagName(body);
      if (BOOLEAN_FLAGS.has(name)) {
        booleans.add(name);
        continue;
      }
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`option --${name} requires a value`);
      }
      addFlag(name, next);
      index += 1;
      continue;
    }
    if (token.startsWith("-") && token.length > 1 && !/^-\d/u.test(token)) {
      const short = SHORT_FLAGS[token.slice(1)];
      if (!short) throw new UsageError(`unknown option ${token}`);
      if (BOOLEAN_FLAGS.has(short)) booleans.add(short);
      continue;
    }
    positionals.push(token);
  }

  const command = positionals.shift() ?? "";
  return { command, positionals, flags, booleans };
}

function flag(args: ParsedInvocation, ...names: string[]): string | undefined {
  for (const name of names) {
    const values = args.flags.get(normalizeFlagName(name));
    const last = values?.[values.length - 1];
    if (last !== undefined) return last;
  }
  return undefined;
}

function flagAll(args: ParsedInvocation, ...names: string[]): string[] {
  const collected: string[] = [];
  for (const name of names) {
    const values = args.flags.get(normalizeFlagName(name));
    if (values) collected.push(...values);
  }
  return collected;
}

function bool(args: ParsedInvocation, ...names: string[]): boolean {
  return names.some((name) => args.booleans.has(normalizeFlagName(name)));
}

function integerFlag(args: ParsedInvocation, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new UsageError(`--${name} must be a number`);
  return Math.trunc(value);
}

/**
 * Non-negative watch cursor, matching `GET /v1/watch`: `--since-seq` wins over
 * the `--json` stdin payload (`since_seq` / `sinceSeq`), and anything absent or
 * unparseable reads as `0` instead of throwing.
 */
function sinceSeqFrom(args: ParsedInvocation, stdin: JsonObject): number {
  const fromFlag = integerFlag(args, "since-seq");
  const raw = fromFlag ?? stdin["since_seq"] ?? stdin["sinceSeq"] ?? 0;
  const value = typeof raw === "number" ? raw : Number(String(raw));
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

function jsonFlag(args: ParsedInvocation, name: string): JsonObject | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
  } catch {
    /* fall through */
  }
  throw new UsageError(`--${name} must be a JSON object`);
}

// ---------------------------------------------------------------------------
// `--env-file <path>`
// ---------------------------------------------------------------------------

/** Expand the handful of escapes a double-quoted `.env` value may carry. */
function unescapeEnvValue(value: string): string {
  const escapes: Record<string, string> = { n: "\n", r: "\r", t: "\t" };
  return value.replace(/\\([nrt"\\])/gu, (_match, ch: string) => escapes[ch] ?? ch);
}

/**
 * Join systemd `\`-continued lines: a line ending in an odd number of
 * backslashes continues onto the next one (the backslash-newline pair is
 * dropped), exactly like `EnvironmentFile=` parsing.
 */
function joinLineContinuations(raw: string): string[] {
  const lines: string[] = [];
  let current = "";
  for (const rawLine of raw.split(/\r?\n/u)) {
    current += rawLine;
    let trailing = 0;
    while (
      trailing < current.length &&
      current[current.length - 1 - trailing] === "\\"
    ) {
      trailing += 1;
    }
    if (trailing % 2 === 1) {
      current = current.slice(0, -1);
      continue;
    }
    lines.push(current);
    current = "";
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

/** `~` / `~/…` expansion shared by `--env-file`, `--unit-dir` and `--dir`. */
export function expandHomePath(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

/**
 * `--env-file` value for a rendered unit.
 *
 * A systemd specifier (`%h/…`, `%t/…`) is kept verbatim; anything else is made
 * absolute (after `~` expansion) because systemd silently ignores a relative
 * `EnvironmentFile=` path.
 */
export function resolveUnitEnvFilePath(raw: string): string {
  const expanded = expandHomePath(raw);
  if (expanded.startsWith("%")) return expanded;
  return resolve(expanded);
}

/**
 * Expand the one specifier the default `EnvironmentFile=` uses (`%h` = home),
 * so the bind guard can read the values the unit will actually boot with.
 * Other specifiers are left verbatim (the file is then simply "not readable").
 */
function expandUnitEnvFileSpecifier(path: string): string {
  if (path === "%h") return homedir();
  if (path.startsWith("%h/")) return join(homedir(), path.slice(3));
  return path;
}

/** Read an optional unit env file; missing/unreadable means "no values". */
function readEnvFileVarsQuiet(path: string): Record<string, string> {
  try {
    return parseEnvFileContent(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/**
 * Parse a systemd-style `KEY=VALUE` environment file.
 *
 * Accepted: blank lines, `#` comment lines, optional `export ` prefixes,
 * `KEY=VALUE`, `\`-continued lines, single/double quoted values (quotes
 * stripped, simple `\n`/`\r`/`\t`/`\"`/`\\` escapes honored inside double
 * quotes) and trailing ` # …` comments after unquoted values. Lines without an
 * `=` or with a non-identifier key (e.g. a stray paragraph) are ignored rather
 * than rejected, so an operator's hand-maintained daemon env file never blocks
 * the CLI.
 */
export function parseEnvFileContent(raw: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of joinLineContinuations(raw)) {
    let line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice("export ".length).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2) {
      let end = 1;
      while (end < value.length) {
        if (quote === '"' && value[end] === "\\") {
          end += 2;
          continue;
        }
        if (value[end] === quote) break;
        end += 1;
      }
      const inner = value.slice(1, end);
      value = quote === '"' ? unescapeEnvValue(inner) : inner;
    } else {
      const comment = value.search(/\s#/u);
      if (comment >= 0) value = value.slice(0, comment).trimEnd();
    }
    values[key] = value;
  }
  return values;
}

/**
 * Read `--env-file <path>` into a plain object.
 *
 * Fails closed with `invalid_request` when the file is missing or unreadable:
 * an operator who explicitly names a daemon env file must not silently get a
 * hash-embedder fallback because a typo swallowed the path.
 */
export function parseEnvFile(filePath: string): Record<string, string> {
  const resolved = resolve(filePath);
  let raw: string;
  try {
    raw = readFileSync(resolved, "utf8");
  } catch (error) {
    throw new CortexError(
      "invalid_request",
      `--env-file ${resolved} could not be read: ${(error as Error).message}`,
    );
  }
  return parseEnvFileContent(raw);
}

// ---------------------------------------------------------------------------
// context
// ---------------------------------------------------------------------------

export interface CliEnvironment {
  env?: Record<string, string | undefined>;
}

export interface CliContextOptions extends CliEnvironment {
  dataDir?: string;
  dbPath?: string;
  scopeId?: string;
  principalId?: string;
  /**
   * Pre-built model stack (e.g. `cortex serve`'s daemon variant with the
   * default CPU reranker). Defaults to the strict CLI stack from env.
   */
  models?: ModelStack;
  /**
   * When true, defer explicit scope existence validation to the command
   * handler (used by resolution recall so nonexistent scopes fail closed with
   * generic `scope_forbidden` instead of `scope.not_found`).
   */
  deferScopeCheck?: boolean;
  /**
   * Explicit aggregate vector-slab ceiling passed into `CortexEngine`. Daemon
   * mode (`cortex serve`) always resolves a cgroup-aware default when omitted.
   */
  maxVectorSlabBytes?: number;
}

export interface CliContext {
  dataDir: string;
  dbPath: string;
  identity: CortexIdentity;
  engine: CortexEngine;
  scopeId: string;
  env: Record<string, string | undefined>;
  models: ModelStack;
  close(): void;
}

function environment(options: CliContextOptions): Record<string, string | undefined> {
  return options.env ?? process.env;
}

/** Open (auto-initializing) the local store plus the persistent principal. */
export function openCliContext(options: CliContextOptions = {}): CliContext {
  const env = environment(options);
  const dataDir = resolveDataDir(options.dataDir ?? env.CORTEX_DATA_DIR, env);
  const dbPath = resolveDbPath(dataDir, options.dbPath ?? env.CORTEX_DB, env);
  const identity = loadOrCreateIdentity(dataDir, {
    principalId: options.principalId ?? env.CORTEX_PRINCIPAL_ID,
    kind: (env.CORTEX_PRINCIPAL_KIND as PrincipalKind | undefined) ?? undefined,
  });
  const models = options.models ?? loadModelStackFromEnv(env);
  const engine = new CortexEngine({
    dbPath,
    ...(models.embedder ? { embedder: models.embedder } : {}),
    ...(models.reranker ? { reranker: models.reranker } : {}),
    ...(models.decisionModel ? { decisionModel: models.decisionModel } : {}),
    ...(models.recognitionFilter ? { recognitionFilter: models.recognitionFilter } : {}),
    ...(models.queryDecomposer ? { queryDecomposer: models.queryDecomposer } : {}),
    embedConcurrency: models.summary.capabilities.embeddings.concurrency,
    ...(options.maxVectorSlabBytes !== undefined
      ? { maxVectorSlabBytes: options.maxVectorSlabBytes }
      : {}),
  });
  engine.registerPrincipal(identity);
  /**
   * Safety belt against a second writer this CLI could not detect (a daemon
   * from another data dir, a stale lock, a script): wait up to 30s for the
   * journal instead of failing the command on a momentary `SQLITE_BUSY`.
   * `cortex serve` is preferred (and auto-proxied); this only softens the
   * direct-SQLite path.
   */
  engine.db.exec("PRAGMA busy_timeout = 30000");
  /**
   * A wildcard (`--scope "*"` / `CORTEX_SCOPE="*"`) is a *read* selector, not a
   * concrete write target: resolve the usual single-scope default instead of
   * failing scope resolution, so `cortex recall --all-scopes` and the R5 write
   * guard (not `scope.not_found`) decide what happens next.
   */
  const requestedScope = options.scopeId ?? env.CORTEX_SCOPE;
  let scopeId: string;
  if (options.deferScopeCheck) {
    scopeId =
      requestedScope?.trim() && requestedScope.trim() !== ALL_SCOPES_WILDCARD
        ? requestedScope.trim()
        : (engine.listScopes()[0]?.id ?? DEFAULT_PRIVATE_SCOPE_ID);
  } else {
    scopeId = resolveScopeId(
      engine,
      requestedScope?.trim() === ALL_SCOPES_WILDCARD ? undefined : requestedScope,
      DEFAULT_PRIVATE_SCOPE_ID,
    );
  }
  return {
    dataDir,
    dbPath,
    identity,
    engine,
    scopeId,
    env,
    models,
    close: () => engine.close(),
  };
}

export interface InitResult {
  dataDir: string;
  dbPath: string;
  identity: CortexIdentity;
  scopeId: string;
  scopes: Array<{ id: string; name: string; kind: string; createdAt: number; createdBy: string }>;
}

/** `cortex init`: identity + database + default private scope, no network. */
export function initCortex(options: CliContextOptions = {}): InitResult {
  const env = environment(options);
  const dataDir = resolveDataDir(options.dataDir ?? env.CORTEX_DATA_DIR, env);
  const dbPath = resolveDbPath(dataDir, options.dbPath ?? env.CORTEX_DB, env);
  ensureDataDir(dataDir);
  const identity = loadOrCreateIdentity(dataDir, {
    principalId: options.principalId ?? env.CORTEX_PRINCIPAL_ID,
    kind: (env.CORTEX_PRINCIPAL_KIND as PrincipalKind | undefined) ?? undefined,
  });
  const engine = new CortexEngine({ dbPath });
  try {
    engine.registerPrincipal(identity);
    const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
    if (!engine.getScope(scopeId)) {
      engine.createScope(
        { id: scopeId, name: "Private", kind: "private" },
        identity,
      );
    }
    return {
      dataDir,
      dbPath,
      identity,
      scopeId,
      scopes: engine.listScopes().map((scope) => ({
        id: scope.id,
        name: scope.name,
        kind: scope.kind,
        createdAt: scope.createdAt,
        createdBy: scope.createdBy,
      })),
    };
  } finally {
    engine.close();
  }
}

function httpContext(ctx: CliContext, options: CortexHttpOptions = {}): CortexHttpContext {
  return {
    engine: ctx.engine,
    signer: ctx.identity,
    options: { defaultScopeId: ctx.scopeId, env: ctx.env, ...options },
  };
}

/** Resolve the optional external OCR role from the invocation env, or fail cleanly. */
function resolveOcrRoleForCli(
  env: Record<string, string | undefined>,
  wanted: boolean,
): OcrRoleConfig | undefined {
  if (!wanted) return undefined;
  try {
    return resolveOcrConfig(env);
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

/** Default ingest-dir OCR runner, failing cleanly on an operator config error. */
function defaultCliOcrRunner(env: Record<string, string | undefined>): CliIngestOcrRunner {
  try {
    return createCliIngestOcrRunner({ env });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
}

type LosslessImportHandler = (
  ctx: Wave31CliContext,
  positionals: string[],
  flags: Wave31FlagReader,
) => Promise<Wave31CommandOutcome>;

/**
 * Adapt the CLI invocation to a lossless-import / skill-compile handler.
 *
 * The handlers live in `commands-wave31.ts` behind a tiny structural context so
 * they never import this module; this is the one seam that binds them.
 */
async function runImportCommand(
  handler: LosslessImportHandler,
  args: ParsedInvocation,
  ctx: CliContext,
): Promise<CommandOutcome> {
  const outcome = await handler(
    { engine: ctx.engine, signer: ctx.identity, scopeId: ctx.scopeId, env: ctx.env },
    args.positionals,
    createWave31FlagReader(args.flags, args.booleans),
  );
  return {
    data: outcome.data,
    text: outcome.text,
    ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
  };
}

/** A Wave 32 ecosystem/certificate/conflict/prune handler. */
type EcosystemCommandHandler = (
  ctx: Wave32CliContext,
  positionals: string[],
  flags: Wave32FlagReader,
) => Wave32CommandOutcome | Promise<Wave32CommandOutcome>;

/**
 * Adapt the CLI invocation to a `commands-wave32.ts` handler through the same
 * structural seam the lossless importers use.
 */
async function runEcosystemCommand(
  handler: EcosystemCommandHandler,
  args: ParsedInvocation,
  ctx: CliContext,
): Promise<CommandOutcome> {
  const context: Wave32CliContext = {
    engine: ctx.engine,
    signer: ctx.identity,
    scopeId: ctx.scopeId,
    env: ctx.env,
  };
  const outcome = await handler(
    context,
    args.positionals,
    createWave32FlagReader(args.flags, args.booleans),
  );
  return {
    data: outcome.data,
    text: outcome.text,
    ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
  };
}

// ---------------------------------------------------------------------------
// commands
// ---------------------------------------------------------------------------

interface CommandOutcome {
  data: JsonObject;
  text: string;
  exitCode?: number;
  /** Serve keeps running; it emits its own startup line instead of a final one. */
  silent?: boolean;
}

export interface CliRunIO {
  stdin?: string;
  env?: Record<string, string | undefined>;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

export interface CliRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  result?: unknown;
}

const HELP_TEXT = `cortex ${CORTEX_VERSION} — accountable local knowledge graph

Usage: cortex <command> [options]

Commands:
  init                        Create identity.json + cortex.db + scope:private
  serve                       Start the local HTTP/MCP daemon
  service [install|status|uninstall]  Manage the systemd --user unit or macOS LaunchAgent
  record <text>               Record immutable evidence
  recall <query>              Evidence-first, fenced recall
  assert                      Assert a belief from evidence or beliefs
  forget                      Retract with a value-keyed tombstone
  archive [id]                 Park evidence without forgetting it
  archive export|import         Portable L6 archive export / preview / --apply import
  unarchive [id]               Restore archived evidence to the active set
  graph [query]               Inspect entities, contested beliefs and why lineage
  work [list|add|claim|submit] Coordinate work orders
  watch [list|add|intent|handoff] Local watches, intents and handoffs
  scopes [list|create]        Inspect or create scopes (proxies to --daemon / the daemon URL env)
  jobs [list|get <id>]        Inspect background ingest/enrich/reembed/forget jobs on a daemon
  doctor                      Content-free target health (--disposable, --offline, --harness hermes, --json)
  decision [policy|register|rule|grant|revoke]  Author decisions from source quotes (no hand JSON)
  impact preview|confirm|cancel  Strict generic impact guard (explicit target, value/unit, revision)
  verify                      Verify the Ed25519 audit hash chain offline
  approve <beliefId>          Off-agent human approval of one exact payloadHash
  worker                      Drain governed work orders with CORTEX_BUILDER_* (--learning drains reserved learning intents, no model)
  ingest-git <repoPath>       Feed a git repository into signed evidence
  ingest-file <filePath>      Parse HTML/CSV/DOCX/PPTX/EPUB/PDF/JSON/YAML into evidence
  ingest-dir <dir|zip>        Recursively import a document tree or a .zip corpus as evidence
  watch-dir <dirPath>         Feed a directory once (--once) or continuously
  vision [status|abort]       Caption document images into governed evidence (backfill)
  export-md <outDir>          Export the scope as an OKF v0.2 Markdown vault
  diagnose communities        Zero-LLM read-only migration & community-summary diagnostic
  import-v1 <zipOrDir>        Import a Cortex v1 library losslessly
  import-cogx <dir>           Import a COGX archive losslessly (checksummed)
  import-mem0 <file>          Import a Mem0 export or history log
  import-letta <dir>          Import a Letta MemFS / Context Repository directory
  import-openclaw <dir>       Import an OpenClaw memory wiki (retractions tombstone)
  import-okf <dir>            Import an OKF v0.2 Markdown vault
  deletion-cert <tombstone>   Issue a signed, portable deletion certificate
  verify-cert <file>          Verify a deletion certificate offline
  conflicts [list|resolve]    Inspect or resolve contradictions in a scope
  prune                       Expire TTL/pin-governed memory records
  archive-preview <dir>       Preview a neutral local archive (preview-only; --apply pending)
  backup --out <dir>          Hot consistent backup of a data directory (VACUUM INTO)
  restore --from <dir>        Fail-closed restore of a cortex/backup@2 archive
  benchmark [run|verify|preflight]  Reproducible benchmark runner & manifest verifier
  calibrate [--gold <jsonl>]  Calibrate abstention threshold per (scope, embedder)
  compile-skill               Compile a scope into a traceable SKILL.md
  sync --peer <url>           Live bidirectional HTTP sync with a peer daemon
  setup [hosts...]            Preview or apply tools-only project setup (--preview|--apply)
  install [agent|all]         Wire Cortex into local agent harnesses (idempotent)
  uninstall [agent|all]       Restore exact pre-setup bytes or remove Cortex-owned entries
  showcase [--workshop]       Seed a rich demo swarm and launch the Inspector
                              (or run the disposable --workshop W53 walkthrough)

Global options:
  --json                      Machine-readable JSON output
  --dir <dataDir>             Data directory (default ~/.cortex)
  --db <path>                 Explicit SQLite database path
  --scope <id>                Concrete scope id (default scope:private or CORTEX_SCOPE)
  --principal <id>            Principal id used on first init
  --env-file <path>           Load KEY=VALUE operator env for this invocation only
  --local                     Ignore a running daemon and open SQLite directly
  --daemon <url>              Proxy record/recall/assert/forget/archive/scopes to that daemon
  -h, --help                  Show this help
  -V, --version               Print the version

Record options:
  --source-uri <uri> --source-class <class> --idempotency-key <key>
  --valid-at <iso> --metadata <json> --integrity <level>

Recall options:
  --k <n> --max-tokens <n> --min-standing <standing>
  --as-of <iso|ms> --source-prefix <uri>
  --include-history --explain --include-neighbors
  --labels <json>             metadata.labels all/any/none predicate filter
                              (accepts {all:{key:value}} or predicate lists)
  --reference-time <iso|ms>   Request clock anchor (default --as-of, then now)
  --time-zone <iana>          IANA time zone for relative time interpretation
  --event-interval <json>     Occurrence window {"start":<iso|ms>,"end":<iso|ms>}
                              (half-open, start < end)
  --page-slug <slug>          Restrict page/side-field projection to one slug
  --source-context-tokens <n> Positive token sublimit for source context
  --as-of-recorded <iso|ms>   Historical recorded-time cutoff
  Recall restrictions accept flags or JSON stdin (camelCase or snake_case
  names); conflicting spellings and malformed values fail with invalid_request.
  --json includes recallRestrictions (cortex/recall-restrictions@1) when any
  restriction is requested; a daemon that omits it fails with recall.unsupported.
  --resolve-subject <id> --resolve-setting <key>  Opt-in cortex/resolution@1
  --resolve-ablation <json> --resolve-project-id <id>
  --resolve-deadline-at <iso|ms> --resolve-ambiguous-subject
  --scope <id>                Search exactly one concrete scope
  --scopes <a,b>              Search a comma-separated list (alias "private" ok)
  --all-scopes                Search every scope in the store
  Recall defaults to every scope; CORTEX_SCOPE pins one scope unless
  --all-scopes or --scope "*" is passed. Writes stay strictly single-scope.

Verify options:
  --incremental               Verify from the last persisted checkpoint to the head
                              (explicitly scoped; never claims historical rows were
                              re-scanned — full verification is still required for
                              historical tamper)
  --since-seq <n>             Incremental mode from an explicit audit sequence (implies
                              --incremental)

Assert options:
  --claim-key <key> --content <text> --derived-from <id> (repeatable)
  --quote <q> (repeatable) --kind <fact|entity|relation|procedure|summary|community>
  --operation <add|corroborate|supersede|contest> --entity <name> (repeatable)
  --relation <from:predicate:to> (repeatable)

Forget options:
  --evidence <id> | --belief <id> | --value <text> | --source-prefix <uri>
  --reason <text> --shred

Archive options:
  cortex archive <id> | --evidence <id> | --source-prefix <uri>
  cortex unarchive <id> | --evidence <id> | --source-prefix <uri>
  --reason <text>             Archive only: why the evidence was parked
  --scope <id>                Concrete scope for the --source-prefix form
  cortex archive export [scope] [--out <file>] [--markdown [dir]]
  cortex archive import <file> [--dry-run | --apply] [--markdown [dir]]
  --target-scope <id>         Isolated target scope for import (default derived from digest)

Scopes options:
  --daemon <url>              Proxy list/create to that daemon (or ${DAEMON_URL_ENV})
  --api-key <key>             Daemon key (or CORTEX_API_KEY)

Jobs options:
  list                        Recent background jobs, newest first (default)
  get <id>                    One job by id (live progress or durable history)
  --kind <k>                  ingest|enrich|reembed|forget
  --status <s>                queued|running|completed|failed|aborted|interrupted
  --scope <id>                Scope id filter
  --limit <n> --offset <n>    Page size (default 20, max 200) and offset
  --url <url>                 Daemon URL (or --daemon / ${DAEMON_URL_ENV})
  --api-key <key>             Daemon key (or CORTEX_API_KEY)

Serve options:
  --port <n> --host <addr> --api-key <key> --insecure-bind
  --curator-token <token> --curator-id <principal>   (off-agent approval)
  --warmup                    Warm recall caches asynchronously after listen
  --warmup-scopes <csv>       Restrict warm-up to these scope ids
  --warmup-max-scopes <n>     Cap scopes warmed at startup (default 16)
  --max-vector-slab-bytes <n> Cap in-memory vector slabs (e.g. 256m; default 15% of container/host RAM, 64–512 MiB)
  --learning-worker           Opt in to bounded background learning-intent drains
  Defaults come from the existing daemon host/port env vars, then
  127.0.0.1:8787; explicit flags always win.

Service options:
  install                     Write the systemd unit (Linux) or LaunchAgent plist (macOS), then load it
  status                      Show unit/plist presence, enabled state and active state
  uninstall                   Disable and remove the systemd unit or LaunchAgent plist
  --dir <dataDir>             Data directory rendered into the service's serve command
  --host <addr> --port <n>    Bind address rendered into the service definition
  --env-file <path>           EnvironmentFile= written into the unit, loaded with - (optional)
                              macOS loads the file's values into the plist at install time
  --unit-dir <dir>            Unit dir (default ~/.config/systemd/user or ~/Library/LaunchAgents)
  --name <name>               Unit basename (default cortex; macOS label eco.cortex.cortex)
  --dry-run                   Render the unit/plist and report, write nothing

Approve options:
  --curator-id <principal>    Curator principal id (default human:curator)

Worker / feeder options:
  --concurrency <n> --max-tokens <n> --max-orders <n>
  --learning                  One bounded drain of reserved learning intents (no model; uses --max-orders, default 20)
  --work-orders               Enqueue extract_graph work orders while feeding
  --once                      Run one folder sync instead of watching

Ingest-dir options:
  --chunk                     Chunk every document structurally
  --dedupe-content            Skip a document whose normalized text an earlier
                              file already carried (foo.docx vs "foo (1).docx")
                              (default on for .zip archives)
  --no-dedupe-content         Disable the .zip archive content-dedupe default
  --checkpoint <path>         Resume file: completed files are skipped on a rerun
  --reconcile <mode>          auto|attach_media|supersede|none (default auto): how a
                              re-ingested file reconciles with the document already there
  --raw-zip                   Ingest a Cortex v1 export ZIP entry-by-entry
  --daemon <url>              Upload to that daemon (or ${DAEMON_URL_ENV}); never opens SQLite
  --api-key <key>             Daemon key (or CORTEX_API_KEY)
  --local-parse               Parse locally and upload clean Markdown instead of raw files
  --ocr                       OCR scanned PDFs via a configured external OCR
                              endpoint or local pdftoppm + tesseract; without
                              --local-parse the daemon runs its own bounded OCR
  --batch-files <n>           Files per daemon batch (default 20)
  --batch-bytes <n>           Bytes per daemon batch (default 10000000)
  --job-timeout-ms <ms>       Idle poll window before a daemon job gives up
                              (default 1800000; resets on progress)

Vision options:
  --scope <id> --source <uri> Restrict the caption backfill to one scope / document
  --dry-run                   Plan only: no probe, no model call, no write
  --retry-failed              Also retry previously failed images
  --retry-image-id <id>       Retry exactly one failed image (even a permanent one)
  --concurrency <n> --max-images <n> --model <m>
  --daemon <url>              Run the backfill on that daemon (or ${DAEMON_URL_ENV})
  --api-key <key> --job <id>  Daemon key and job selector for status/abort
  --job-timeout-ms <ms>       Idle poll window before a daemon job gives up
                              (default 1800000; resets on progress)
  --no-wait                   Return the accepted job without polling it

Import options:
  --dry-run --include-collections --allow-default-embedder
  --reset-phase <phase>       Clear only this import checkpoint phase before re-running
                              (documents|chunks|entities|relationships|communities|retired)
  --force-reimport            Clear every checkpoint phase for this import/scope and re-run
  --scope <id>                Target scope (default CORTEX_SCOPE or scope:private)
  --env-file <path>           Load the daemon's embedder env for this import
  --no-verify-checksums       Import a COGX archive without verifying checksums
  --require-checksums         Fail when a COGX record carries no checksum
  --on-tamper abort|skip      Policy for a checksum mismatch (default abort)

Ecosystem import options:
  --dry-run                   Parse and count without writing anything
  --scope <id>                Target scope (default CORTEX_SCOPE or scope:private)

Diagnose options:
  cortex diagnose communities [--min-size <n>]
  --scope <id>                Target scope (default CORTEX_SCOPE or scope:private)
  --min-size <n>              Minimum community size that counts as eligible (default 3)
  --json                      Machine-readable diagnosis (zero LLM calls, zero writes)

Deletion certificate options:
  --out <file.md>             Write the Markdown receipt to a file
  --expected-public-key <pem> Pin the issuer key when verifying

Conflicts options:
  list                        Every open contradiction (default)
  resolve --claim-key <key>   Signed curator resolution
  --action accept_winner|retract_both  --winner <beliefId> --reason <text>

Prune options:
  --dry-run                   Report the decision set without mutating
  --now <iso|ms>              Reference instant (default now)
  --task-ttl-ms <n>           Lifetime for ephemeral task beliefs
  --hard-forget               Tombstone expired evidence (default: audited expiry)
  --limit <n>                 Cap records pruned by one call

Compile-skill options:
  --name <name> --description <text> --skill-version <semver>
  --category <core|features|harnesses|ecosystem|design>
  --max-beliefs <n> --include-contested --claim-key <key> (repeatable)
  --out <SKILL.md>            Write the rendered skill to a file
  --check <artifact.json>     Verify a previously compiled artifact is fresh

Sync options:
  --peer <http://host:port>    Peer daemon base URL
  --fs <sharedDir>             Shared folder transport (NFS/Syncthing/USB)
  --s3 <s3://bucket/prefix>    S3/R2/MinIO transport (reads S3_*/AWS_* env)
  --replica-id <id>            Replica identity (default machine or principal+key)
  --direction push|pull|both   Sync direction (default both)
  --since-seq <n>              Export only records after this sequence (peer)
  --require-receipts           Fail a tombstone that has no signed receipt
  --api-key <key>              Peer X-API-Key (or CORTEX_API_KEY)

Ingest-file options:
  --chunk                     Force structural chunking (auto above 2000 chars)
  --work-orders               Enqueue extract_graph work orders per chunk
  --ocr                       OCR scanned PDFs via a configured external OCR
                              endpoint or local pdftoppm + tesseract

Ingest-dir options:
  --chunk                     Force structural chunking (auto above 2000 chars)
  --work-orders               Enqueue extract_graph work orders per evidence record
  --scope <id>                Target scope (default scope:private or CORTEX_SCOPE)
  Directory defaults to CORTEX_INGEST_DIR when the positional is omitted.

Showcase options:
  --port <n> --host <addr>    Launcher bind address (default 127.0.0.1:8787)
  --seed-only                 Seed the database and exit (no daemon)
  --curator-token <token>     Curator token for the Inspector workbench

Install / uninstall options:
  <agent>                     claude-code | opencode | openclaw | pi | hermes
  all                         Install every harness detected on this machine
  --home <dir>                User config root (default ~)
  --project <dir>             Project config root (default current directory)
  --cortex-url <url>          Cortex base URL (default http://127.0.0.1:8787)
  --scope <id>                Scope written into harness config
  --api-key <key>             Literal API key (defaults to the env placeholder)
  --continuity                Opt in to cross-harness continuity (sidecar keys; default false)
  --continuity-task-key <key> Portable task key for continuity handoffs
  --continuity-recipient <id> Recipient principal for continuity handoffs
  --continuity-cursor-path <p> Continuity cursor file (relative to HERMES_HOME)
  --stop-checkpoint           Opt in to the Claude Code Stop refs-only checkpoint hook
  --dry-run                   Report planned writes and diffs, touch nothing
`;

function jsonPayloadFromStdin(stdin: string | undefined): JsonObject {
  if (!stdin || stdin.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(stdin) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as JsonObject;
    }
  } catch {
    /* non-JSON stdin is ignored; explicit flags still apply */
  }
  return {};
}

function payloadFromFlags(
  stdin: JsonObject,
  values: Record<string, unknown>,
): JsonObject {
  const payload: JsonObject = { ...stdin };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    payload[key] = Array.isArray(value) && value.length === 0 ? undefined : value;
  }
  return payload;
}

function textFrom(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stringField(payload: JsonObject, key: string): string {
  return textFrom(payload[key]);
}

function relationFlag(value: string): JsonObject {
  const parts = value.split(":");
  const [from, predicate, ...rest] = parts;
  const to = rest.join(":");
  if (!from || !predicate || !to) {
    throw new UsageError("--relation must be <from:predicate:to>");
  }
  return { from, predicate, to };
}

// ---------------------------------------------------------------------------
// multi-scope selectors (`cortex/multi-scope@1` R1–R5)
// ---------------------------------------------------------------------------

/**
 * True when the invocation carries a read-only scope selector: a wildcard
 * `--scope "*"`, any `--scopes` list, `--all-scopes`, or an ambient
 * `CORTEX_SCOPE="*"` that no explicit concrete `--scope` overrides.
 */
function hasReadOnlyScopeSelector(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): boolean {
  if (bool(args, "all-scopes")) return true;
  if (args.flags.has("scopes")) return true;
  const scope = flag(args, "scope");
  if (scope !== undefined && scope.trim() === ALL_SCOPES_WILDCARD) return true;
  const hasConcreteScope =
    scope !== undefined && scope.trim().length > 0 && scope.trim() !== ALL_SCOPES_WILDCARD;
  return !hasConcreteScope && env.CORTEX_SCOPE?.trim() === ALL_SCOPES_WILDCARD;
}

/**
 * One central choke point for every command except `recall`: a wildcard or
 * plural scope selector is a read-only recall concept (R5), so
 * `approve`, `worker`, `watch-dir`, `sync`, `import-*`, `conflicts`, `prune`,
 * `compile-skill`, `graph` and every write fail closed here — including when
 * the wildcard arrives through `CORTEX_SCOPE="*"` instead of `--scope`.
 */
function assertWildcardScopesAllowed(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): void {
  if (!hasReadOnlyScopeSelector(args, env)) return;
  throw new CortexError(
    "invalid_request",
    "wildcard or multi-scope selectors are only allowed on recall (not single-scope or write commands)",
  );
}

/** R5: writes target exactly one concrete scope, never a wildcard or a list. */
function assertSingleScopeWrite(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): void {
  if (hasReadOnlyScopeSelector(args, env)) {
    throw new CortexError(
      "invalid_request",
      "wildcard or multi-scope selectors are not allowed for write commands",
    );
  }
}

type RecallScopeSelection =
  | { kind: "single"; scopeId: string }
  | { kind: "multi"; scopeIds: readonly string[] | "*" };

/**
 * Resolve one explicit scope selector against existing scopes.
 *
 * Mirrors `resolveScopeId` alias normalization (`"private"` ↔
 * `"scope:private"`) but fails with `invalid_request` on an empty entry and
 * `scope.not_found` on an unknown one, so a typo never silently narrows a
 * multi-scope read.
 */
function resolveExplicitScope(
  engine: CortexEngine,
  raw: string,
  hideScopeIds = false,
): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new CortexError("invalid_request", "--scopes entries must be non-empty scope ids");
  }
  if (engine.getScope(trimmed)) return trimmed;
  if (!trimmed.startsWith("scope:") && engine.getScope(`scope:${trimmed}`)) {
    return `scope:${trimmed}`;
  }
  if (trimmed.startsWith("scope:") && engine.getScope(trimmed.slice(6))) {
    return trimmed.slice(6);
  }
  if (hideScopeIds) {
    throw new CortexError("scope_forbidden", "scope is forbidden");
  }
  throw new CortexError("scope.not_found", `scope ${trimmed} does not exist`, {
    scopeId: trimmed,
  });
}

/**
 * Parse `--scopes a,b`. Empty entries, `[]` and a wildcard mixed with concrete
 * scopes are caller errors (R1); duplicates collapse while preserving order.
 */
function parseScopeList(
  engine: CortexEngine,
  raw: string,
  hideScopeIds = false,
): readonly string[] | "*" {
  const entries = raw.split(",").map((entry) => entry.trim());
  if (entries.some((entry) => entry.length === 0)) {
    throw new CortexError(
      "invalid_request",
      "--scopes must be a comma-separated list of non-empty scope ids",
    );
  }
  if (entries.includes(ALL_SCOPES_WILDCARD)) {
    if (entries.length > 1) {
      throw new CortexError(
        "invalid_request",
        '--scopes cannot mix the wildcard "*" with concrete scope ids',
      );
    }
    return ALL_SCOPES_WILDCARD;
  }
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const scopeId = resolveExplicitScope(engine, entry, hideScopeIds);
    if (seen.has(scopeId)) continue;
    seen.add(scopeId);
    resolved.push(scopeId);
  }
  return resolved;
}

/**
 * R1 precedence for `cortex recall`:
 * `--all-scopes` / `--scope "*"` → `"*"`; `--scopes a,b` → that list;
 * `--scope <id>` → one concrete scope (strict single-scope pipeline);
 * otherwise `CORTEX_SCOPE` pins one scope and an unpinned caller gets `"*"`.
 * Conflicting combinations are rejected before any recall runs.
 */
function recallScopeSelection(
  args: ParsedInvocation,
  ctx: CliContext,
  hideScopeIds = false,
): RecallScopeSelection {
  const rawScope = flag(args, "scope");
  const rawScopes = flag(args, "scopes");
  const wantsAll = bool(args, "all-scopes");
  const scopeIsWildcard =
    rawScope !== undefined && rawScope.trim() === ALL_SCOPES_WILDCARD;

  if (rawScope !== undefined && rawScope.trim().length === 0) {
    throw new CortexError("invalid_request", "--scope must not be empty");
  }
  if (rawScope !== undefined && rawScopes !== undefined) {
    throw new CortexError("invalid_request", "--scope cannot be combined with --scopes");
  }
  if (wantsAll && rawScopes !== undefined) {
    throw new CortexError("invalid_request", "--all-scopes cannot be combined with --scopes");
  }
  if (wantsAll && rawScope !== undefined && !scopeIsWildcard) {
    throw new CortexError(
      "invalid_request",
      "--all-scopes cannot be combined with a concrete --scope",
    );
  }

  if (wantsAll || scopeIsWildcard) {
    return { kind: "multi", scopeIds: ALL_SCOPES_WILDCARD };
  }
  if (rawScopes !== undefined) {
    return { kind: "multi", scopeIds: parseScopeList(ctx.engine, rawScopes, hideScopeIds) };
  }
  if (rawScope !== undefined) {
    return {
      kind: "single",
      scopeId: hideScopeIds
        ? resolveExplicitScope(ctx.engine, rawScope, true)
        : resolveScopeId(ctx.engine, rawScope),
    };
  }

  const envScope = ctx.env.CORTEX_SCOPE?.trim();
  if (envScope !== undefined && envScope.length > 0 && envScope !== ALL_SCOPES_WILDCARD) {
    return {
      kind: "single",
      scopeId: hideScopeIds
        ? resolveExplicitScope(ctx.engine, envScope, true)
        : resolveScopeId(ctx.engine, envScope),
    };
  }
  return { kind: "multi", scopeIds: ALL_SCOPES_WILDCARD };
}

function stdinValue(stdin: JsonObject, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = stdin[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

function stdinNumber(stdin: JsonObject, ...keys: string[]): number | undefined {
  const raw = stdinValue(stdin, ...keys);
  if (raw === undefined) return undefined;
  const value = typeof raw === "number" ? raw : Number(String(raw));
  return Number.isFinite(value) ? value : undefined;
}

function stdinBoolean(stdin: JsonObject, ...keys: string[]): boolean | undefined {
  const raw = stdinValue(stdin, ...keys);
  if (typeof raw === "boolean") return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return undefined;
}

function stdinString(stdin: JsonObject, ...keys: string[]): string | undefined {
  const raw = stdinValue(stdin, ...keys);
  return typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
}

/**
 * `--as-of` / `--as-of-recorded` accept epoch milliseconds (number or numeric
 * string) *and* ISO timestamps, exactly like the daemon's `toEpochMs`.
 */
function timestampSelector(
  args: ParsedInvocation,
  flagName: string,
  stdin: JsonObject,
  stdinKeys: string[],
): number | undefined {
  const fromFlag = flag(args, flagName);
  if (fromFlag !== undefined) {
    const parsed = toEpochMs(fromFlag);
    if (parsed === undefined) {
      throw new UsageError(`--${flagName} must be an ISO timestamp or epoch milliseconds`);
    }
    return parsed;
  }
  return toEpochMs(stdinValue(stdin, ...stdinKeys));
}

/**
 * Opt-in `cortex/resolution@1` request from CLI flags and/or JSON stdin.
 * Returns `undefined` when no resolution option was requested so ordinary
 * recall payloads stay byte-for-byte unchanged.
 */
function resolutionRequestFrom(
  args: ParsedInvocation,
  stdin: JsonObject,
): JsonObject | undefined {
  const rawStdin = stdin["resolution"];
  let base: JsonObject = {};
  if (rawStdin !== undefined && rawStdin !== null) {
    if (typeof rawStdin !== "object" || Array.isArray(rawStdin)) {
      throw new UsageError("resolution must be a JSON object");
    }
    base = { ...(rawStdin as JsonObject) };
  }
  const subjectFlag = flag(args, "resolve-subject", "resolution-subject");
  const settingFlag = flag(args, "resolve-setting", "resolution-setting");
  if (subjectFlag !== undefined || settingFlag !== undefined) {
    const subject = (subjectFlag ?? stringField(base, "subject")).trim();
    const setting = (settingFlag ?? stringField(base, "setting")).trim();
    if (!subject || !setting) {
      throw new UsageError(
        "--resolve-subject and --resolve-setting are required together",
      );
    }
    base["subject"] = subject;
    base["setting"] = setting;
  }
  const ablation =
    jsonFlag(args, "resolve-ablation") ?? jsonFlag(args, "resolution-ablation");
  if (ablation !== undefined) base["ablation"] = ablation;
  const projectId = flag(args, "resolve-project-id", "resolution-project-id");
  if (projectId !== undefined && projectId.trim().length > 0) {
    base["projectId"] = projectId.trim();
  }
  const deadlineRaw = flag(args, "resolve-deadline-at", "resolution-deadline-at");
  if (deadlineRaw !== undefined) {
    const deadlineAt = toEpochMs(deadlineRaw);
    if (deadlineAt === undefined) {
      throw new UsageError("--resolve-deadline-at must be an ISO timestamp or epoch milliseconds");
    }
    base["deadlineAt"] = deadlineAt;
  }
  if (bool(args, "resolve-ambiguous-subject", "resolution-ambiguous-subject")) {
    base["ambiguousSubject"] = true;
  }
  if (Object.keys(base).length === 0) return undefined;
  if (!stringField(base, "subject").trim() || !stringField(base, "setting").trim()) {
    throw new UsageError(
      "resolution requires subject and setting (--resolve-subject/--resolve-setting or JSON stdin)",
    );
  }
  return base;
}

function formatResolutionRef(ref: JsonObject): string {
  const scopeId = stringField(ref, "scopeId");
  const evidenceId = stringField(ref, "evidenceId");
  const quote = stringField(ref, "quote");
  const extras: string[] = [];
  if (stringField(ref, "approvalAuditHash")) {
    extras.push(`approval=${stringField(ref, "approvalAuditHash")}`);
  }
  if (stringField(ref, "beliefId")) extras.push(`belief=${stringField(ref, "beliefId")}`);
  return `  - [${scopeId}] ${evidenceId}: "${quote}"${extras.length ? ` (${extras.join(", ")})` : ""}`;
}

function timestampLabel(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "";
  try {
    return `${value} (${new Date(value).toISOString()})`;
  } catch {
    return String(value);
  }
}

function formatResolutionLines(resolution: JsonObject): string[] {
  const state = stringField(resolution, "state");
  const reason = stringField(resolution, "reason");
  const lines: string[] = [`Resolution: ${state}${reason ? ` (${reason})` : ""}`];
  const basis = Array.isArray(resolution["basis"])
    ? (resolution["basis"] as JsonObject[])
    : [];
  const alternatives = Array.isArray(resolution["alternatives"])
    ? (resolution["alternatives"] as JsonObject[])
    : [];
  const missing = Array.isArray(resolution["missing"])
    ? (resolution["missing"] as unknown[]).map((entry) => String(entry))
    : [];
  if (state === "supported") {
    const conclusion = asJsonObject(resolution["conclusion"]);
    if (conclusion) {
      const unit = stringField(conclusion, "unit");
      lines.push(
        `Conclusion: ${stringField(conclusion, "value")}${unit ? ` ${unit}` : ""}`,
      );
      if (conclusion["validAt"] !== undefined || conclusion["invalidAt"] !== undefined) {
        const from = timestampLabel(conclusion["validAt"]);
        const to = timestampLabel(conclusion["invalidAt"]);
        lines.push(`Applicable: from ${from || "open"} to ${to || "open"}`);
      }
    }
    if (basis.length > 0) {
      lines.push("Basis:");
      lines.push(...basis.map(formatResolutionRef));
    }
    const coverage = asJsonObject(resolution["coverage"]);
    if (coverage) {
      lines.push(
        `Coverage: ${stringField(coverage, "method")} ${stringField(coverage, "revision")}`,
      );
    }
    lines.push(
      `Clocks: asOfValid=${timestampLabel(resolution["asOfValid"])} asOfRecorded=${timestampLabel(
        resolution["asOfRecorded"],
      )}`,
    );
    lines.push(`Policy revision: ${stringField(resolution, "policyRevision")}`);
  } else if (state === "partial") {
    lines.push(`Missing: ${missing.join(", ")}`);
    if (basis.length > 0) {
      lines.push("Visible context:");
      lines.push(...basis.map(formatResolutionRef));
    }
    lines.push("No conclusion.");
  } else if (state === "contested") {
    lines.push("Review required — conflicting positions:");
    if (alternatives.length > 0) lines.push(...alternatives.map(formatResolutionRef));
    if (basis.length > 0) {
      lines.push("Shared basis:");
      lines.push(...basis.map(formatResolutionRef));
    }
    lines.push("No conclusion.");
  } else {
    lines.push("No conclusion; nothing known.");
  }
  lines.push(`instruction: ${String(resolution["instruction"] ?? false)}`);
  return lines;
}

function hasResolutionExtension(body: JsonObject): boolean {
  const resolution = asJsonObject(body["resolution"]);
  return resolution !== undefined && stringField(resolution, "schema") === RESOLUTION_SCHEMA;
}

function targetAdvertisesResolution(target: DaemonTarget): boolean {
  const capabilities = asJsonObject(target.health["capabilities"]);
  if (!capabilities) return false;
  const marker = capabilities["resolution"];
  if (marker === true) return true;
  const record = asJsonObject(marker);
  if (!record) return false;
  if (record["supported"] === false) return false;
  const schema = stringField(record, "schema");
  if (schema.length > 0 && schema !== RESOLUTION_SCHEMA) return false;
  return record["supported"] === true || schema === RESOLUTION_SCHEMA;
}

function resolutionUnsupportedOutcome(): CommandOutcome {
  const unsupported = resolutionUnsupported();
  return {
    data: { command: "recall", ...unsupported },
    text:
      `Resolution unsupported by this daemon (status: ${unsupported.status}, ` +
      `feature: ${unsupported.feature}, schema: ${unsupported.schema}, instruction: false).`,
  };
}

/**
 * The federated multi-scope read goes straight to `engine.recall`; every
 * recall flag / stdin knob the single-scope payload accepts is forwarded so
 * nothing silently disappears just because the request spans more than one
 * scope.
 */
function multiScopeRecallRequest(
  args: ParsedInvocation,
  stdin: JsonObject,
  query: string,
  scopeIds: readonly string[] | "*",
  restrictions: NormalizedRecallRestrictions,
): RecallRequest {
  const k = Math.max(
    1,
    Math.min(100, Math.trunc(integerFlag(args, "k") ?? stdinNumber(stdin, "k", "limit") ?? 8)),
  );
  const maxTokens = Math.max(
    1,
    Math.trunc(
      integerFlag(args, "max-tokens") ?? stdinNumber(stdin, "maxTokens", "max_tokens") ?? 2000,
    ),
  );
  const minStandingRaw =
    flag(args, "min-standing") ?? stdinString(stdin, "minStanding", "min_standing");
  if (minStandingRaw !== undefined && !STANDING_ORDER.includes(minStandingRaw as Standing)) {
    throw new UsageError(`--min-standing must be one of ${STANDING_ORDER.join(", ")}`);
  }
  const asOfValid = timestampSelector(args, "as-of", stdin, [
    "asOfValid",
    "as_of_valid",
    "as_of",
  ]);
  const minRelevance = stdinNumber(stdin, "minRelevance", "min_relevance");
  const routerTau = stdinNumber(stdin, "routerTau", "router_tau");
  const evidenceBudget = stdinNumber(stdin, "evidenceBudget", "evidence_budget");
  const conformalAlpha = stdinNumber(stdin, "conformalAlpha", "conformal_alpha");
  const dedupCosineThreshold = stdinNumber(stdin, "dedupCosineThreshold", "dedup_cosine_threshold");
  const embedderId = stdinString(stdin, "embedderId", "embedder_id");
  const sourcePrefix = (
    flag(args, "source-prefix") ??
    stdinString(stdin, "sourcePrefix", "source_prefix") ??
    ""
  ).trim();
  const includeSourcePrefixes = Array.isArray(stdin["includeSourcePrefixes"])
    ? (stdin["includeSourcePrefixes"] as unknown[]).filter(
        (value): value is string => typeof value === "string",
      )
    : Array.isArray(stdin["include_source_prefixes"])
      ? (stdin["include_source_prefixes"] as unknown[]).filter(
          (value): value is string => typeof value === "string",
        )
      : [];
  const excludeSourcePrefixes = Array.isArray(stdin["excludeSourcePrefixes"])
    ? (stdin["excludeSourcePrefixes"] as unknown[]).filter(
        (value): value is string => typeof value === "string",
      )
    : Array.isArray(stdin["exclude_source_prefixes"])
      ? (stdin["exclude_source_prefixes"] as unknown[]).filter(
          (value): value is string => typeof value === "string",
        )
      : [];
  const sourceFilter =
    sourcePrefix.length > 0 ||
    includeSourcePrefixes.length > 0 ||
    excludeSourcePrefixes.length > 0
      ? parseSourceFilter({
          ...(sourcePrefix.length > 0 ? { sourcePrefix } : {}),
          ...(includeSourcePrefixes.length > 0 ? { includeSourcePrefixes } : {}),
          ...(excludeSourcePrefixes.length > 0 ? { excludeSourcePrefixes } : {}),
        })
      : undefined;
  const resolution = resolutionRequestFrom(args, stdin);
  return {
    scopeIds,
    query,
    k,
    maxTokens,
    ...(minStandingRaw !== undefined ? { minStanding: minStandingRaw as Standing } : {}),
    includeHistory:
      bool(args, "include-history") ||
      stdinBoolean(stdin, "includeHistory", "include_history") === true,
    ...(asOfValid !== undefined ? { asOfValid } : {}),
    ...(restrictions.asOfRecorded !== undefined
      ? { asOfRecorded: restrictions.asOfRecorded }
      : {}),
    ...(restrictions.pageSlug !== undefined ? { pageSlug: restrictions.pageSlug } : {}),
    ...(restrictions.referenceTime !== undefined
      ? { referenceTime: restrictions.referenceTime }
      : {}),
    ...(restrictions.timeZone !== undefined ? { timeZone: restrictions.timeZone } : {}),
    ...(restrictions.eventInterval !== undefined
      ? { eventInterval: { ...restrictions.eventInterval } }
      : {}),
    ...(restrictions.labels !== undefined ? { labels: restrictions.labels } : {}),
    ...(restrictions.sourceContextTokens !== undefined
      ? { sourceContextTokens: restrictions.sourceContextTokens }
      : {}),
    ...(minRelevance !== undefined ? { minRelevance } : {}),
    ...(routerTau !== undefined && routerTau >= 0 ? { routerTau } : {}),
    ...(evidenceBudget !== undefined && Number.isInteger(evidenceBudget) && evidenceBudget > 0
      ? { evidenceBudget }
      : {}),
    ...(conformalAlpha !== undefined && conformalAlpha > 0 && conformalAlpha < 1
      ? { conformalAlpha }
      : {}),
    ...(dedupCosineThreshold !== undefined ? { dedupCosineThreshold } : {}),
    ...(embedderId !== undefined ? { embedderId } : {}),
    ...(sourceFilter !== undefined ? { sourceFilter } : {}),
    ...(stdinBoolean(stdin, "fullContent", "full_content") !== undefined
      ? { fullContent: stdinBoolean(stdin, "fullContent", "full_content") === true }
      : {}),
    ...(stdinBoolean(stdin, "recognitionMemory", "recognition_memory") !== undefined
      ? { recognitionMemory: stdinBoolean(stdin, "recognitionMemory", "recognition_memory") === true }
      : {}),
    ...(stdinBoolean(stdin, "useDecomposer", "use_decomposer") !== undefined
      ? { useDecomposer: stdinBoolean(stdin, "useDecomposer", "use_decomposer") === true }
      : {}),
    ...(stdinBoolean(stdin, "recordTrace", "record_trace") !== undefined
      ? { recordTrace: stdinBoolean(stdin, "recordTrace", "record_trace") === true }
      : {}),
    ...(stdinBoolean(stdin, "evidenceOnly", "evidence_only") !== undefined
      ? { evidenceOnly: stdinBoolean(stdin, "evidenceOnly", "evidence_only") === true }
      : {}),
    ...(stdinBoolean(stdin, "includeNeighbors", "include_neighbors") !== undefined
      ? {
          includeNeighbors:
            stdinBoolean(stdin, "includeNeighbors", "include_neighbors") === true,
        }
      : {}),
    ...(stdinBoolean(stdin, "explain") !== undefined
      ? { explain: stdinBoolean(stdin, "explain") === true }
      : {}),
    ...(stdin &&
    typeof stdin["ablation"] === "object" &&
    stdin["ablation"] !== null &&
    !Array.isArray(stdin["ablation"])
      ? { ablation: stdin["ablation"] as RecallRequest["ablation"] }
      : {}),
    ...(resolution !== undefined ? { resolution: resolution as unknown as RecallRequest["resolution"] } : {}),
    rerank: stdinBoolean(stdin, "rerank") === true,
  };
}

/** Honest view filters the single-scope projection also honors. */
interface RecallView {
  includeEvidence: boolean;
  includeBeliefs: boolean;
  sourcePrefix: string;
  k: number;
}

function hasOwnKey(record: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function recallBodyIsProofBearing(
  body: JsonObject,
  view: ReturnType<typeof classifyCliRecallOutcome>,
): boolean {
  return (
    view.reachability !== "connected" ||
    (view.recallStatus !== "ok" && view.recallStatus !== "partial") ||
    view.clarificationNeeded !== null ||
    view.livingBlocks !== null ||
    view.verifiedQuoteCount > 0 ||
    hasOwnKey(body, "clarificationNeeded") ||
    hasOwnKey(body, "clarification_needed") ||
    hasOwnKey(body, "livingBlocks") ||
    hasOwnKey(body, "living_blocks") ||
    body["partial"] === true ||
    body["itemsFiltered"] === true
  );
}

/**
 * Add classifier-derived proof fields to CLI `--json` recall successes only
 * when the outcome is proof-bearing, partial/filtered or empty-scope. Ordinary
 * legacy ok/partial recall keeps its exact pre-existing key set.
 */
function withCliRecallProofOutcome(data: JsonObject, body: JsonObject): JsonObject {
  const view = classifyCliRecallOutcome({ response: body });
  if (!recallBodyIsProofBearing(body, view)) return data;
  const next: JsonObject = {
    ...data,
    reachability: view.reachability,
    recallStatus: view.recallStatus,
    itemCount: view.itemCount,
    verifiedQuoteCount: view.verifiedQuoteCount,
  };
  const clarificationSupplied =
    view.clarificationNeeded !== null ||
    hasOwnKey(body, "clarificationNeeded") ||
    hasOwnKey(body, "clarification_needed");
  if (clarificationSupplied || view.reachability === "empty_scope") {
    next["clarificationNeeded"] = view.clarificationNeeded;
  }
  const livingSupplied =
    view.livingBlocks !== null ||
    hasOwnKey(body, "livingBlocks") ||
    hasOwnKey(body, "living_blocks");
  if (livingSupplied || view.reachability === "empty_scope") {
    next["livingBlocks"] = view.livingBlocks;
  }
  return next;
}

function recallViewFrom(args: ParsedInvocation, stdin: JsonObject, k: number): RecallView {
  return {
    includeEvidence: stdinBoolean(stdin, "includeEvidence", "include_evidence") !== false,
    includeBeliefs: stdinBoolean(stdin, "includeBeliefs", "include_beliefs") !== false,
    sourcePrefix: (
      flag(args, "source-prefix") ??
      stdinString(stdin, "sourcePrefix", "source_prefix") ??
      ""
    ).trim(),
    k,
  };
}

/** Path-boundary matcher shared with the daemon's `sourcePrefix` narrowing. */
function matchesSourcePrefix(uri: string, sourcePrefix: string): boolean {
  if (sourcePrefix.includes("://")) {
    if (sourcePrefix.endsWith("/")) return uri.startsWith(sourcePrefix);
    return uri === sourcePrefix || uri.startsWith(`${sourcePrefix}/`);
  }
  if (sourcePrefix.endsWith("/")) return uri.includes(sourcePrefix);
  const escaped = sourcePrefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(^|[/:])${escaped}($|[/?#])`, "u").test(uri);
}

function recallItemMatchesSourcePrefix(item: RecallItem, sourcePrefix: string): boolean {
  const matches = (candidate: string | undefined): boolean =>
    candidate !== undefined && matchesSourcePrefix(candidate, sourcePrefix);
  if (matches(item.sourceUri)) return true;
  if (item.type === "belief" && item.citations) {
    return item.citations.some((citation) => matches(citation.sourceUri));
  }
  return false;
}

/**
 * Apply the same type/source view filters the single-scope payload applies,
 * then rebuild the multi-scope fence, facets and counters over the survivors
 * so a withheld item never lingers in the fenced block.
 */
function applyMultiScopeView(response: RecallResponse, view: RecallView): JsonObject {
  let items: RecallItem[] = [...response.items];
  let status: string = response.status;
  let abstentionReason: string | undefined = response.abstentionReason;
  const stats: JsonObject = { ...response.stats };
  let itemsFiltered = false;

  if (view.includeEvidence === false || view.includeBeliefs === false) {
    const filtered = items.filter((item) => {
      if (view.includeEvidence === false && item.type === "evidence") return false;
      if (view.includeBeliefs === false && item.type === "belief") return false;
      return true;
    });
    if (filtered.length !== items.length) {
      items = filtered;
      itemsFiltered = true;
      const empty = items.length === 0;
      status = empty ? "nothing_known" : "partial";
      stats["returned"] = items.length;
      stats["abstained"] = empty;
      if (empty) {
        stats["abstainReason"] = "filtered_by_type";
        abstentionReason = "filtered_by_type";
      }
    }
  }

  if (view.sourcePrefix.length > 0) {
    const before = items.length;
    items = items
      .filter((item) => recallItemMatchesSourcePrefix(item, view.sourcePrefix))
      .slice(0, view.k);
    itemsFiltered = true;
    stats["k"] = view.k;
    if (items.length === 0) {
      status = "nothing_known";
      stats["abstained"] = true;
      if (before > 0 || response.abstentionReason === "filtered_by_source") {
        stats["abstainReason"] = "filtered_by_source";
        abstentionReason = "filtered_by_source";
      } else if (abstentionReason !== undefined) {
        stats["abstainReason"] = abstentionReason;
      }
    } else {
      status = "partial";
      stats["abstained"] = false;
      delete stats["abstainReason"];
      abstentionReason = undefined;
    }
  }

  stats["returned"] = items.length;
  const explanation = asJsonObject(response.explanation);
  const statsRecord = asJsonObject(response.stats);
  const clarificationNeeded =
    response.clarificationNeeded ??
    explanation?.["clarificationNeeded"] ??
    statsRecord?.["clarificationNeeded"];
  const livingBlocks = response.livingBlocks;
  return {
    success: true,
    scope: ALL_SCOPES_WILDCARD,
    status,
    items,
    watchDeltas: response.watchDeltas,
    fencedContext: fenceMultiScopeItems(items),
    instruction: false,
    stats,
    scopesQueried: [...(response.scopesQueried ?? [])],
    scopeFacets: computeScopeFacets(items),
    ...(clarificationNeeded !== undefined ? { clarificationNeeded } : {}),
    ...(livingBlocks !== undefined ? { livingBlocks } : {}),
    ...(response.explanation !== undefined ? { explanation: response.explanation } : {}),
    ...(response.stageTrace !== undefined ? { stageTrace: response.stageTrace } : {}),
    ...(response.timeInterpretation !== undefined
      ? { timeInterpretation: response.timeInterpretation }
      : {}),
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
    ...(abstentionReason !== undefined ? { abstentionReason } : {}),
    ...(view.sourcePrefix.length > 0 ? { sourcePrefix: view.sourcePrefix } : {}),
    ...(itemsFiltered ? { itemsFiltered: true, itemsReturned: items.length } : {}),
  };
}

/** `cortex record` payload from flags/stdin — shared by the local and proxy paths. */
function recordPayloadFrom(args: ParsedInvocation, stdin: JsonObject): JsonObject {
  const text = args.positionals.join(" ").trim() || flag(args, "content", "text");
  return payloadFromFlags(stdin, {
    content: text,
    scope: flag(args, "scope"),
    source_uri: flag(args, "source-uri"),
    source_class:
      flag(args, "source-class") || stringField(stdin, "source_class") || "cli",
    valid_at: flag(args, "valid-at"),
    idempotency_key: flag(args, "idempotency-key"),
    integrity: flag(args, "integrity"),
    metadata: jsonFlag(args, "metadata"),
  });
}

/** `cortex record` output for one `/v1/record` (or in-process) body. */
function recordOutcome(body: JsonObject, scopeLabel: string): CommandOutcome {
  const evidenceId = stringField(body, "evidenceId");
  const deduplicated = body["deduplicated"] === true;
  return {
    data: { command: "record", ...body },
    text: `Recorded ${evidenceId} in ${scopeLabel}${deduplicated ? " (deduplicated)" : ""}`,
  };
}

async function commandRecord(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const payload = recordPayloadFrom(args, stdin);
  if (!stringField(payload, "content")) throw new UsageError("record requires <text>");
  const body = await recordFromPayload(payload, httpContext(ctx));
  return recordOutcome(body, ctx.scopeId);
}

/** `cortex record` against the running daemon — never opens SQLite. */
async function commandRecordOverDaemon(
  args: ParsedInvocation,
  target: DaemonTarget,
  stdin: JsonObject,
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, env);
  const payload = recordPayloadFrom(args, stdin);
  if (!stringField(payload, "content")) throw new UsageError("record requires <text>");
  const body = await proxyDaemonJson(target, "POST", "/v1/record", payload);
  return recordOutcome(body, stringField(body, "scopeId") || proxyScopeLabel(args, env, target));
}

/**
 * Single-scope `cortex recall` output for one `/v1/recall` (or in-process)
 * body. `scopeLabel` is the scope the LOCAL invocation resolved; the human
 * "Nothing known" line names it exactly as before.
 */
function singleScopeRecallOutcome(
  body: JsonObject,
  scopeLabel: string,
  explain = false,
): CommandOutcome {
  const items = Array.isArray(body["items"]) ? (body["items"] as unknown[]) : [];
  const stats = (body["stats"] ?? {}) as JsonObject;
  const status = stringField(body, "status");
  const base =
    status === "nothing_known" || items.length === 0
      ? `Nothing known in ${scopeLabel}.`
      : `${stringField(body, "fencedContext")}\n(${items.length} items, ${String(
          stats["returned"] ?? items.length,
        )}/${String(stats["fusedCandidates"] ?? items.length)} candidates, ${String(
          stats["elapsedMs"] ?? 0,
        )}ms)`;
  const resolution = asJsonObject(body["resolution"]);
  const lines = [base];
  if (resolution !== undefined) lines.push(...formatResolutionLines(resolution));
  if (explain) lines.push(...formatRecallExplanation(body));
  return {
    data: withCliRecallProofOutcome({ command: "recall", ...body }, body),
    text: lines.join("\n"),
  };
}

/** Bounded, content-free human explanation derived from the additive diagnostics. */
function formatRecallExplanation(body: JsonObject): string[] {
  const explanation = (body["explanation"] ?? {}) as JsonObject;
  const stats = (body["stats"] ?? {}) as JsonObject;
  const gateEligibility = (explanation["gateEligibility"] ??
    stats["gateEligibility"]) as JsonObject | undefined;
  const gateRules = (explanation["gateRules"] ?? stats["gateRules"]) as
    | JsonObject[]
    | undefined;
  const sufficiency = (explanation["sufficiency"] ??
    stats["sufficiency"]) as JsonObject | undefined;
  const lines: string[] = ["Explanation:"];
  if (gateEligibility !== undefined && typeof gateEligibility === "object") {
    const reason =
      typeof gateEligibility["reason"] === "string"
        ? ` reason=${gateEligibility["reason"]}`
        : "";
    lines.push(
      `  gateEligibility rule=${String(gateEligibility["rule"] ?? "")} outcome=${String(
        gateEligibility["outcome"] ?? "",
      )} applied=${String(gateEligibility["applied"] ?? "")}${reason}`,
    );
  }
  if (Array.isArray(gateRules) && gateRules.length > 0) {
    lines.push(
      `  gateRules ${gateRules
        .map((entry) => {
          const rule = String(entry["rule"] ?? "");
          const outcome = String(entry["outcome"] ?? "");
          const reason =
            typeof entry["reason"] === "string" ? `:${entry["reason"]}` : "";
          return `${rule}=${outcome}${reason}`;
        })
        .join(", ")}`,
    );
  }
  if (sufficiency !== undefined && typeof sufficiency === "object") {
    const reason =
      typeof sufficiency["reason"] === "string"
        ? ` reason=${sufficiency["reason"]}`
        : "";
    lines.push(
      `  sufficiency rule=${String(sufficiency["rule"] ?? "")} outcome=${String(
        sufficiency["outcome"] ?? "",
      )} items=${String(sufficiency["itemCount"] ?? 0)} anchors=${String(
        sufficiency["anchorsMatched"] ?? 0,
      )}/${String(sufficiency["anchorsFound"] ?? 0)} properties=${String(
        sufficiency["propertyTermsMatched"] ?? 0,
      )}/${String(sufficiency["propertyTerms"] ?? 0)}${reason}`,
    );
  }
  return lines.length > 1 ? lines : [];
}

async function commandRecall(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
  restrictions: NormalizedRecallRestrictions,
): Promise<CommandOutcome> {
  const query =
    args.positionals.join(" ").trim() ||
    flag(args, "query", "q") ||
    stringField(stdin, "query");
  const hideScopeIds = resolutionRequestFrom(args, stdin) !== undefined;
  const selection = recallScopeSelection(args, ctx, hideScopeIds);
  const explain = bool(args, "explain");
  if (selection.kind === "multi") {
    const request = multiScopeRecallRequest(
      args,
      stdin,
      query,
      selection.scopeIds,
      restrictions,
    );
    const response = await ctx.engine.recall(request);
    const filtered = applyMultiScopeView(response, recallViewFrom(args, stdin, request.k ?? 8));
    const body = attachRecallRestrictionReceipt(filtered, restrictions);
    assertRecallRestrictionsAcknowledged(body, restrictions, {
      resolutionRequested: request.resolution !== undefined,
    });
    return {
      data: withCliRecallProofOutcome({ command: "recall", ...body }, body),
      text: explain ? [formatMultiScopeRecall(body), ...formatRecallExplanation(body)].join("\n") : formatMultiScopeRecall(body),
    };
  }
  const payload = recallPayloadFrom(args, stdin, selection.scopeId, restrictions);
  const body = await recallFromPayload(payload, httpContext(ctx));
  assertRecallRestrictionsAcknowledged(body, restrictions, {
    resolutionRequested: payload["resolution"] !== undefined,
  });
  return singleScopeRecallOutcome(body, selection.scopeId, explain);
}

/** Single-scope recall payload from flags/stdin. */
function recallPayloadFrom(
  args: ParsedInvocation,
  stdin: JsonObject,
  scope: string | undefined,
  restrictions: NormalizedRecallRestrictions,
): JsonObject {
  const query =
    args.positionals.join(" ").trim() ||
    flag(args, "query", "q") ||
    stringField(stdin, "query");
  const resolution = resolutionRequestFrom(args, stdin);
  const payload = payloadFromFlags(stdin, {
    query,
    ...(scope !== undefined ? { scope } : {}),
    k: integerFlag(args, "k"),
    max_tokens: integerFlag(args, "max-tokens"),
    min_standing: flag(args, "min-standing"),
    as_of: flag(args, "as-of"),
    source_prefix: flag(args, "source-prefix"),
    include_history: bool(args, "include-history") ? true : undefined,
    include_neighbors: bool(args, "include-neighbors") ? true : undefined,
    ...(resolution !== undefined ? { resolution } : {}),
  });
  return applyRestrictionsToWirePayload(payload, restrictions);
}

/**
 * R1 scope selection for the proxy path, without an engine.
 *
 * The local path resolves aliases (`private` ↔ `scope:private`) and existence
 * against SQLite. The daemon runs the very same resolver, so the raw selector
 * is forwarded and its answer is authoritative — no local open, no second
 * writer. Conflict validation mirrors `recallScopeSelection` so the operator
 * sees the same `invalid_request` before any request is made.
 */
function proxyRecallPayload(
  args: ParsedInvocation,
  stdin: JsonObject,
  env: Record<string, string | undefined>,
  restrictions: NormalizedRecallRestrictions,
): { payload: JsonObject; multi: boolean } {
  const rawScope = flag(args, "scope");
  const rawScopes = flag(args, "scopes");
  const wantsAll = bool(args, "all-scopes");
  const scopeIsWildcard = rawScope !== undefined && rawScope.trim() === ALL_SCOPES_WILDCARD;

  if (rawScope !== undefined && rawScope.trim().length === 0) {
    throw new CortexError("invalid_request", "--scope must not be empty");
  }
  if (rawScope !== undefined && rawScopes !== undefined) {
    throw new CortexError("invalid_request", "--scope cannot be combined with --scopes");
  }
  if (wantsAll && rawScopes !== undefined) {
    throw new CortexError("invalid_request", "--all-scopes cannot be combined with --scopes");
  }
  if (wantsAll && rawScope !== undefined && !scopeIsWildcard) {
    throw new CortexError(
      "invalid_request",
      "--all-scopes cannot be combined with a concrete --scope",
    );
  }

  const query =
    args.positionals.join(" ").trim() ||
    flag(args, "query", "q") ||
    stringField(stdin, "query");
  const view = recallViewFrom(args, stdin, integerFlag(args, "k") ?? 8);
  const multiPayload = (
    scopeIds: readonly string[] | "*",
  ): JsonObject =>
    withMultiScopeViewFilters(
      applyRestrictionsToWirePayload(
        multiScopeRecallRequest(
          args,
          stdin,
          query,
          scopeIds,
          restrictions,
        ) as unknown as JsonObject,
        restrictions,
      ),
      view,
    );

  if (wantsAll || scopeIsWildcard) {
    return {
      multi: true,
      payload: multiPayload(ALL_SCOPES_WILDCARD),
    };
  }
  if (rawScopes !== undefined) {
    const entries = rawScopes.split(",").map((entry) => entry.trim());
    return {
      multi: true,
      payload: multiPayload(entries),
    };
  }
  if (rawScope !== undefined) {
    return {
      multi: false,
      payload: recallPayloadFrom(args, stdin, rawScope, restrictions),
    };
  }
  const envScope = env.CORTEX_SCOPE?.trim();
  if (envScope !== undefined && envScope.length > 0 && envScope !== ALL_SCOPES_WILDCARD) {
    return {
      multi: false,
      payload: recallPayloadFrom(args, stdin, envScope, restrictions),
    };
  }
  return {
    multi: true,
    payload: multiPayload(ALL_SCOPES_WILDCARD),
  };
}

/**
 * The daemon applies `includeEvidence` / `includeBeliefs` / `sourcePrefix`
 * itself (same predicate the local view uses), so the proxy sends them instead
 * of filtering a second time.
 */
function withMultiScopeViewFilters(payload: JsonObject, view: RecallView): JsonObject {
  const next = { ...payload };
  if (view.includeEvidence === false) next["include_evidence"] = false;
  if (view.includeBeliefs === false) next["include_beliefs"] = false;
  if (view.sourcePrefix.length > 0) next["source_prefix"] = view.sourcePrefix;
  return next;
}

/** `cortex recall` against the running daemon — never opens SQLite. */
async function commandRecallOverDaemon(
  args: ParsedInvocation,
  target: DaemonTarget,
  stdin: JsonObject,
  env: Record<string, string | undefined>,
  restrictions: NormalizedRecallRestrictions,
): Promise<CommandOutcome> {
  const { payload, multi } = proxyRecallPayload(args, stdin, env, restrictions);
  const body = await proxyDaemonJson(target, "POST", "/v1/recall", payload);
  const resolutionRequested = payload["resolution"] !== undefined;
  assertRecallRestrictionsAcknowledged(body, restrictions, { resolutionRequested });
  if (
    resolutionRequested &&
    (!targetAdvertisesResolution(target) || !hasResolutionExtension(body))
  ) {
    return resolutionUnsupportedOutcome();
  }
  const explain = bool(args, "explain");
  if (multi) return multiScopeRecallOutcome(body, explain);
  const scopeLabel =
    stringField(body, "scope") || proxyScopeLabel(args, env, target);
  return singleScopeRecallOutcome(
    body,
    scopeLabel === ALL_SCOPES_WILDCARD ? "all scopes" : scopeLabel,
    explain,
  );
}

/**
 * Multi-scope output for one proxied `/v1/recall` body.
 *
 * The fence is rebuilt from `items` with the same `fenceMultiScopeItems` the
 * `--local` view uses, and the facets are recomputed from the same survivors,
 * so `scope=`/`source=`/`standing=` annotations and the `Scopes:` line match
 * the direct-SQLite path byte-for-byte — even when `"*"` resolves to exactly
 * one scope (the daemon would otherwise fence with its own predicate).
 */
function multiScopeRecallOutcome(body: JsonObject, explain = false): CommandOutcome {
  const items = Array.isArray(body["items"]) ? (body["items"] as RecallItem[]) : [];
  const normalized: JsonObject = {
    ...body,
    success: true,
    scope: ALL_SCOPES_WILDCARD,
    items,
    fencedContext: fenceMultiScopeItems(items),
    instruction: false,
    scopeFacets: computeScopeFacets(items),
  };
  return {
    data: withCliRecallProofOutcome({ command: "recall", ...normalized }, normalized),
    text: explain
      ? [formatMultiScopeRecall(normalized), ...formatRecallExplanation(normalized)].join("\n")
      : formatMultiScopeRecall(normalized),
  };
}

/** One human line per multi-scope hit, always naming the contributing scope. */
function formatMultiScopeRecallItem(item: JsonObject): string {
  const content = String(item["content"] ?? "")
    .replace(/\s+/gu, " ")
    .trim();
  const excerpt = content.length > 120 ? `${content.slice(0, 117)}…` : content;
  return `- [${String(item["scopeId"] ?? ALL_SCOPES_WILDCARD)}] ${String(
    item["type"] ?? "item",
  )} ${String(item["id"] ?? "")}: ${excerpt}`;
}

/**
 * Multi-scope human output: the fenced block keeps `scope=<id>` per line, the
 * item lines repeat `[scopeId]` so a reader can attribute every hit, and one
 * compact `Scopes:` line carries the per-scope facet counts.
 */
function formatMultiScopeRecall(body: JsonObject): string {
  const items = Array.isArray(body["items"]) ? (body["items"] as JsonObject[]) : [];
  const stats = (body["stats"] ?? {}) as JsonObject;
  const scopesQueried = Array.isArray(body["scopesQueried"])
    ? (body["scopesQueried"] as unknown[]).map((scope) => String(scope))
    : [];
  const scopeFacets = Array.isArray(body["scopeFacets"])
    ? (body["scopeFacets"] as JsonObject[])
    : [];
  const isMulti =
    scopesQueried.length > 1 || stringField(stats, "scopeId") === ALL_SCOPES_WILDCARD;
  const scopeLabel =
    scopesQueried.length > 0 ? scopesQueried.join(", ") : "all scopes";
  const status = stringField(body, "status");
  const resolution = asJsonObject(body["resolution"]);
  if (status === "nothing_known" || items.length === 0) {
    const empty = isMulti
      ? `Nothing known across ${scopeLabel}.`
      : `Nothing known in ${scopeLabel}.`;
    return resolution !== undefined
      ? [empty, ...formatResolutionLines(resolution)].join("\n")
      : empty;
  }
  const lines: string[] = [];
  const fenced = stringField(body, "fencedContext");
  if (fenced.length > 0) lines.push(fenced);
  if (isMulti) {
    lines.push(...items.map(formatMultiScopeRecallItem));
    if (scopeFacets.length > 0) {
      lines.push(
        `Scopes: ${scopeFacets
          .map((facet) => `${String(facet["scopeId"])}=${String(facet["count"])}`)
          .join(", ")}`,
      );
    }
  }
  lines.push(
    `(${items.length} items, ${String(
      stats["returned"] ?? items.length,
    )}/${String(stats["fusedCandidates"] ?? items.length)} candidates, ${String(
      stats["elapsedMs"] ?? 0,
    )}ms)`,
  );
  if (resolution !== undefined) lines.push(...formatResolutionLines(resolution));
  return lines.join("\n");
}

/** `cortex assert` payload from flags/stdin — shared by the local and proxy paths. */
function assertPayloadFrom(args: ParsedInvocation, stdin: JsonObject): JsonObject {
  const claimKey =
    flag(args, "claim-key", "claimKey") ||
    textFrom(stdin["claimKey"]) ||
    textFrom(stdin["claim_key"]);
  const content =
    flag(args, "content") ||
    args.positionals.join(" ").trim() ||
    textFrom(stdin["content"]);
  if (!claimKey) throw new UsageError("assert requires --claim-key <key>");
  if (!content) throw new UsageError("assert requires --content <text>");
  const derivedFrom = flagAll(args, "derived-from", "derivedFrom");
  const relations = flagAll(args, "relation").map(relationFlag);
  return payloadFromFlags(stdin, {
    claim_key: claimKey,
    content,
    scope: flag(args, "scope"),
    kind: flag(args, "kind"),
    operation: flag(args, "operation"),
    derived_from: derivedFrom.length > 0 ? derivedFrom : undefined,
    quotes: flagAll(args, "quote", "quotes"),
    entities: flagAll(args, "entity", "entities"),
    relations: relations.length > 0 ? relations : undefined,
    valid_at: flag(args, "valid-at"),
    builder_model: flag(args, "builder-model"),
    builder_endpoint: flag(args, "builder-endpoint"),
    metadata: jsonFlag(args, "metadata"),
  });
}

function assertOutcome(body: JsonObject, scopeLabel: string): CommandOutcome {
  return {
    data: { command: "assert", ...body },
    text: `Asserted ${stringField(body, "beliefId")} standing=${stringField(
      body,
      "standing",
    )} in ${scopeLabel}`,
  };
}

async function commandAssert(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const payload = assertPayloadFrom(args, stdin);
  const body = await assertFromPayload(payload, httpContext(ctx));
  return assertOutcome(body, ctx.scopeId);
}

/** `cortex assert` against the running daemon — never opens SQLite. */
async function commandAssertOverDaemon(
  args: ParsedInvocation,
  target: DaemonTarget,
  stdin: JsonObject,
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, env);
  const payload = assertPayloadFrom(args, stdin);
  const body = await proxyDaemonJson(target, "POST", "/v1/assert", payload);
  return assertOutcome(body, stringField(body, "scopeId") || proxyScopeLabel(args, env, target));
}

/**
 * `cortex forget` payload from flags/stdin, plus which daemon route it targets.
 *
 * `--source-prefix` is the bulk form (`POST /v1/forget/by-source`); it needs a
 * concrete scope because there is no single evidence/belief row to derive one
 * from, so the invocation's own scope is filled in exactly like the
 * target-less case.
 */
function forgetPayloadFrom(
  args: ParsedInvocation,
  stdin: JsonObject,
  defaultScope: string | undefined,
): { payload: JsonObject; bySource: boolean } {
  const sourcePrefix = flag(args, "source-prefix")?.trim();
  const bySource = sourcePrefix !== undefined && sourcePrefix.length > 0;
  const payload = payloadFromFlags(stdin, {
    evidence_id: flag(args, "evidence", "evidence-id"),
    belief_id: flag(args, "belief", "belief-id"),
    value: flag(args, "value"),
    reason: flag(args, "reason"),
    scope: flag(args, "scope"),
    crypto_shred: bool(args, "shred") ? true : undefined,
    ...(bySource ? { source_prefix: sourcePrefix } : {}),
  });
  // Original semantics preserved: an evidence/belief id owns its own scope, a
  // bare `--value` forget and the bulk `--source-prefix` form target this
  // invocation's scope when no `--scope` was given.
  const hasRowTarget =
    payload["evidence_id"] !== undefined || payload["belief_id"] !== undefined;
  if (!hasRowTarget || bySource) {
    if (payload["scope"] === undefined && defaultScope !== undefined) {
      payload["scope"] = defaultScope;
    }
  }
  return { payload, bySource };
}

function forgetOutcome(body: JsonObject, scopeLabel: string): CommandOutcome {
  // `--source-prefix` (`POST /v1/forget/by-source`) answers with a different,
  // also honest shape: how many rows matched and how many were retracted.
  if (typeof body["sourcePrefix"] === "string" && Array.isArray(body["evidenceIds"])) {
    const retracted = typeof body["retracted"] === "number" ? body["retracted"] : 0;
    const matched = typeof body["matched"] === "number" ? body["matched"] : retracted;
    const failed = typeof body["failed"] === "number" ? body["failed"] : 0;
    return {
      data: { command: "forget", ...body },
      text:
        `Forgot ${retracted} evidence under ${body["sourcePrefix"]} ` +
        `(${matched} matched, ${failed} failed) in ${scopeLabel}`,
    };
  }
  const evidence = Array.isArray(body["retractedEvidenceIds"])
    ? (body["retractedEvidenceIds"] as unknown[]).length
    : 0;
  const beliefs = Array.isArray(body["retractedBeliefIds"])
    ? (body["retractedBeliefIds"] as unknown[]).length
    : 0;
  const tombstones = Array.isArray(body["tombstoneIds"])
    ? (body["tombstoneIds"] as unknown[]).length
    : 0;
  return {
    data: { command: "forget", ...body },
    text: `Forgot ${evidence} evidence and ${beliefs} beliefs (${tombstones} tombstones) in ${scopeLabel}`,
  };
}

async function commandForget(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const { payload, bySource } = forgetPayloadFrom(args, stdin, ctx.scopeId);
  const body = bySource
    ? forgetBySourceFromPayload(payload, httpContext(ctx))
    : await forgetFromPayload(payload, httpContext(ctx));
  return forgetOutcome(body, ctx.scopeId);
}

/** `cortex forget` against the running daemon — never opens SQLite. */
async function commandForgetOverDaemon(
  args: ParsedInvocation,
  target: DaemonTarget,
  stdin: JsonObject,
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, env);
  const { payload, bySource } = forgetPayloadFrom(args, stdin, proxyScopeLabel(args, env, target));
  const body = await proxyDaemonJson(
    target,
    "POST",
    bySource ? "/v1/forget/by-source" : "/v1/forget",
    payload,
  );
  return forgetOutcome(body, stringField(body, "scopeId") || proxyScopeLabel(args, env, target));
}

/**
 * `cortex archive` / `cortex unarchive` payload from flags/stdin.
 *
 * Target precedence mirrors `cortex forget`: the positional id is the evidence
 * id, `--evidence` names it explicitly and `--source-prefix` selects the bulk
 * form. Archive also accepts `--reason`; unarchive does not (restoring has no
 * tombstone to justify).
 */
function archivePayloadFrom(
  args: ParsedInvocation,
  stdin: JsonObject,
  defaultScope: string | undefined,
  action: "archive" | "unarchive",
): { payload: JsonObject; bySource: boolean } {
  const positionalId = args.positionals[0]?.trim();
  const evidenceId =
    flag(args, "evidence", "evidence-id") ??
    (positionalId !== undefined && positionalId.length > 0 ? positionalId : undefined);
  const sourcePrefix = flag(args, "source-prefix", "sourcePrefix")?.trim();
  const payload = payloadFromFlags(stdin, {
    evidence_id: evidenceId,
    source_prefix:
      sourcePrefix !== undefined && sourcePrefix.length > 0 ? sourcePrefix : undefined,
    reason: action === "archive" ? flag(args, "reason") : undefined,
    scope: flag(args, "scope"),
  });
  if (payload["evidence_id"] !== undefined && payload["source_prefix"] !== undefined) {
    throw new UsageError("pass an evidence id or --source-prefix, not both");
  }
  if (payload["evidence_id"] === undefined && payload["source_prefix"] === undefined) {
    throw new UsageError(
      `${action} requires an evidence id (positional or --evidence) or --source-prefix`,
    );
  }
  // A source prefix has no row to derive a scope from: this invocation's scope
  // is the concrete one. A single id owns its own scope.
  if (payload["scope"] === undefined && payload["source_prefix"] !== undefined) {
    if (defaultScope !== undefined) payload["scope"] = defaultScope;
  }
  return { payload, bySource: payload["source_prefix"] !== undefined };
}

function archiveOutcome(
  body: JsonObject,
  action: "archive" | "unarchive",
  scopeLabel: string,
): CommandOutcome {
  const restored = typeof body["restored"] === "number" ? body["restored"] : 0;
  const archived = typeof body["archived"] === "number" ? body["archived"] : 0;
  const unarchive = action === "unarchive";
  const count = unarchive ? restored : archived;
  const target =
    typeof body["sourcePrefix"] === "string"
      ? body["sourcePrefix"]
      : typeof body["evidenceId"] === "string"
        ? body["evidenceId"]
        : scopeLabel;
  const skipped = Array.isArray(body["skippedTombstoned"])
    ? (body["skippedTombstoned"] as unknown[]).length
    : 0;
  return {
    data: { command: action, ...body },
    text: unarchive
      ? `Unarchived ${count} evidence from ${target}` +
        (skipped > 0 ? ` (${skipped} skipped: tombstoned)` : "")
      : `Archived ${count} evidence from ${target}`,
  };
}

/** `cortex archive` — archive one evidence row or a source prefix, locally. */
async function commandArchive(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const action: "archive" | "unarchive" = args.command === "unarchive" ? "unarchive" : "archive";
  const { payload, bySource } = archivePayloadFrom(args, stdin, ctx.scopeId, action);
  const context = httpContext(ctx);
  const body =
    action === "unarchive"
      ? await unarchiveFromPayload(payload, context)
      : bySource
        ? archiveBySourceFromPayload(payload, context)
        : archiveFromPayload(payload, context);
  return archiveOutcome(body, action, stringField(body, "scopeId") || ctx.scopeId);
}

/** `cortex archive` / `unarchive` against a live daemon — never opens SQLite. */
async function commandArchiveOverDaemon(
  args: ParsedInvocation,
  target: DaemonTarget,
  stdin: JsonObject,
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, env);
  const action: "archive" | "unarchive" = args.command === "unarchive" ? "unarchive" : "archive";
  const { payload, bySource } = archivePayloadFrom(
    args,
    stdin,
    proxyScopeLabel(args, env, target),
    action,
  );
  const route =
    action === "unarchive"
      ? "/v1/unarchive"
      : bySource
        ? "/v1/archive/by-source"
        : "/v1/archive";
  const body = await proxyDaemonJson(target, "POST", route, payload);
  return archiveOutcome(body, action, stringField(body, "scopeId") || proxyScopeLabel(args, env, target));
}


/** `cortex archive export` — serialize one scope into a portable archive. */
async function commandArchiveExport(
  args: ParsedInvocation,
  ctx: CliContext,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const positionals = args.positionals.slice(1);
  let scopeId = flag(args, "scope") ?? ctx.scopeId;
  let outPath = flag(args, "out", "output", "file", "archive");
  let markdownDir = flag(args, "markdown-dir", "out-dir");
  const markdownRequested = bool(args, "markdown") || markdownDir !== undefined;
  let scopePickedByFlag = flag(args, "scope") !== undefined;
  for (const positional of positionals) {
    if (!scopePickedByFlag && ctx.engine.getScope(positional)) {
      scopeId = positional;
      scopePickedByFlag = true;
      continue;
    }
    if (outPath === undefined) {
      outPath = positional;
      continue;
    }
    if (markdownRequested && markdownDir === undefined) {
      markdownDir = positional;
      continue;
    }
    if (outPath === undefined) outPath = positional;
  }
  if (markdownRequested && markdownDir === undefined) {
    if (outPath !== undefined) {
      const resolvedOut = resolve(outPath);
      markdownDir = join(
        dirname(resolvedOut),
        `${basename(resolvedOut).replace(/\.[^.]+$/u, "")}.okf`,
      );
    } else {
      markdownDir = resolve(`${scopeId.replace(/[^A-Za-z0-9._-]+/gu, "_")}.okf`);
    }
  }
  const archive = ctx.engine.exportPortableScopeArchive(scopeId, {
    ...(markdownDir !== undefined ? { markdownDir } : {}),
  });
  const serialized = JSON.stringify(archive);
  let writtenPath: string | undefined;
  if (outPath !== undefined) {
    writtenPath = resolve(outPath);
    mkdirSync(dirname(writtenPath), { recursive: true });
    writeFileSync(writtenPath, `${serialized}\n`, "utf8");
  }
  const text = writtenPath !== undefined
    ? `Exported archive ${archive.archiveId} (${archive.archiveDigest}) from ${scopeId} to ${writtenPath}` +
      (markdownDir !== undefined ? ` + Markdown ${resolve(markdownDir)}` : "")
    : serialized;
  return {
    data: {
      command: "archive-export",
      schema: archive.schema,
      archiveId: archive.archiveId,
      archiveDigest: archive.archiveDigest,
      sourceScopeId: archive.sourceScopeId,
      counts: archive.counts,
      ...(writtenPath !== undefined ? { path: writtenPath } : {}),
      ...(markdownDir !== undefined ? { markdownDir: resolve(markdownDir) } : {}),
      archive,
    },
    text,
  };
}

/** `cortex archive import [--dry-run | --apply] [--markdown]` — isolated portable apply. */
async function commandArchiveImport(
  args: ParsedInvocation,
  ctx: CliContext,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const positionals = args.positionals.slice(1);
  let archivePath = flag(args, "archive", "file", "in", "input");
  if (archivePath === undefined) {
    archivePath = positionals.shift();
  }
  if (archivePath === undefined || archivePath.trim().length === 0) {
    throw new UsageError("archive import requires <file>");
  }
  const resolvedArchivePath = resolve(archivePath);
  let raw: string;
  try {
    raw = readFileSync(resolvedArchivePath, "utf8");
  } catch (error) {
    throw new UsageError(
      `archive import cannot read ${resolvedArchivePath}: ${(error as Error).message}`,
    );
  }
  const dryRunFlag = bool(args, "dry-run");
  const applyFlag = bool(args, "apply");
  if (dryRunFlag && applyFlag) {
    throw new UsageError("pass --dry-run or --apply, not both");
  }
  const dryRun = !applyFlag;
  const targetScopeId =
    flag(args, "target-scope", "target-scope-id", "target") ??
    flag(args, "scope");
  const markdownDirFlag = flag(args, "markdown-dir", "out-dir");
  const markdownRequested = bool(args, "markdown") || markdownDirFlag !== undefined;
  let markdownDir = markdownDirFlag;
  if (markdownRequested && markdownDir === undefined) {
    const extra = positionals.shift();
    if (extra !== undefined) markdownDir = extra;
    else if (flag(args, "out") !== undefined) markdownDir = flag(args, "out");
    else {
      const stem = basename(resolvedArchivePath).replace(/\.[^.]+$/u, "");
      markdownDir = join(dirname(resolvedArchivePath), `${stem}.okf`);
    }
  }
  if (targetScopeId !== undefined) {
    const trimmed = targetScopeId.trim();
    if (trimmed.length === 0 || trimmed === ALL_SCOPES_WILDCARD) {
      throw new CortexError(
        "invalid_request",
        "archive import target scope must be one concrete scope",
      );
    }
  }
  const result = ctx.engine.applyPortableScopeArchive(raw, {
    dryRun,
    ...(targetScopeId !== undefined ? { targetScopeId: targetScopeId.trim() } : {}),
    throwOnError: false,
    ...(markdownRequested
      ? {
          markdown: true,
          ...(markdownDir !== undefined ? { markdownDir } : {}),
        }
      : {}),
  });
  const ok = result.ok === true;
  const importedEntries = Object.entries(result.imported ?? {});
  const importedSummary = importedEntries
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(", ");
  const lines = [
    `Archive import ${dryRun ? "(dry-run)" : "(apply)"}: ${ok ? "ok" : "errors"}`,
    `Archive: ${result.archiveId ?? "unknown"} (${result.archiveDigest ?? "no-digest"})`,
    `Target scope: ${result.targetScopeId} (isolated)`,
    `Applied: ${result.applied ? "yes" : "no"}${result.idempotent ? " (idempotent)" : ""}`,
    `Imported: ${importedSummary || "none"}`,
    `Tombstone blocked: ${result.tombstoneBlocked.length > 0 ? result.tombstoneBlocked.join(", ") : "none"}`,
    `Requires rebind: ${result.requiresRebind.length > 0 ? result.requiresRebind.join(", ") : "none"}`,
  ];
  if (markdownDir !== undefined && result.markdownFiles !== undefined) {
    lines.push(
      `Markdown projection: ${result.markdownFiles.length} files -> ${resolve(markdownDir)}`,
    );
  }
  if (!ok) {
    for (const issue of result.errors) {
      lines.push(`  ${issue.code} ${issue.location}: ${issue.message}`);
    }
  }
  return {
    data: {
      command: "archive-import",
      mode: dryRun ? "dry-run" : "apply",
      ...result,
    },
    text: lines.join("\n"),
    ...(ok ? {} : { exitCode: 1 }),
  };
}

async function commandGraph(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  const entity =
    args.positionals.join(" ").trim() || flag(args, "entity") || stringField(stdin, "entity");
  const beliefId = flag(args, "why", "belief", "belief-id");
  const payload = payloadFromFlags(stdin, {
    entity,
    belief_id: beliefId,
    depth: integerFlag(args, "depth"),
    scope: flag(args, "scope"),
  });
  const body = await graphFromPayload(payload, httpContext(ctx));
  const stats = (body["stats"] ?? {}) as JsonObject;
  const contested = Array.isArray(body["contested"]) ? (body["contested"] as unknown[]) : [];
  const text = [
    `Graph ${ctx.scopeId}: ${String(stats["evidence"] ?? 0)} evidence, ${String(
      stats["beliefs"] ?? 0,
    )} beliefs, ${String(stats["entities"] ?? 0)} entities, ${String(
      stats["relations"] ?? 0,
    )} relations`,
    `Contested beliefs: ${contested.length}`,
  ];
  if (body["why"]) text.push(`Why ${beliefId}: ${JSON.stringify(body["why"], null, 2)}`);
  return { data: { command: "graph", ...body }, text: text.join("\n") };
}

async function commandWork(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const action = (args.positionals[0] ?? flag(args, "action") ?? "list").toLowerCase();
  const id = args.positionals[1] ?? flag(args, "id", "work-order-id");
  if (action === "list") {
    const payload = payloadFromFlags(stdin, {
      scope: flag(args, "scope"),
      status: flag(args, "status"),
      kind: flag(args, "kind"),
      lease_owner: flag(args, "lease-owner"),
    });
    const body = listWorkFromPayload(payload, httpContext(ctx));
    const orders = Array.isArray(body["workOrders"]) ? (body["workOrders"] as JsonObject[]) : [];
    const text =
      orders.length === 0
        ? `No work orders in ${ctx.scopeId}.`
        : orders
            .map(
              (order) =>
                `- ${String(order["id"])} [${String(order["status"])}] ${String(order["kind"])}`,
            )
            .join("\n");
    return { data: { command: "work", action, ...body }, text };
  }
  if (action === "add" || action === "create") {
    const kind = flag(args, "kind");
    if (!kind) throw new UsageError(`work ${action} requires --kind <kind>`);
    const payload = payloadFromFlags(stdin, {
      action: "create",
      scope: flag(args, "scope"),
      kind,
      operation: jsonFlag(args, "operation"),
    });
    const body = workFromPayload(payload, httpContext(ctx));
    return {
      data: { command: "work", action, ...body },
      text: `Created work order ${String((body["workOrder"] as JsonObject | undefined)?.["id"])} (${kind})`,
    };
  }
  if (action === "claim" || action === "submit") {
    if (!id) throw new UsageError(`work ${action} requires a work order id`);
    const payload = payloadFromFlags(stdin, {
      action,
      scope: flag(args, "scope"),
      workOrderId: id,
      ttl_ms: integerFlag(args, "ttl-ms"),
      result: jsonFlag(args, "result"),
    });
    const body = workFromPayload(payload, httpContext(ctx));
    const order = (body["workOrder"] ?? {}) as JsonObject;
    return {
      data: { command: "work", action, ...body },
      text: `Work order ${String(order["id"])} is ${String(order["status"])}`,
    };
  }
  throw new UsageError(`unknown work action "${action}"`);
}

async function commandWatch(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const action = (args.positionals[0] ?? flag(args, "action") ?? "list").toLowerCase();
  if (action === "list") {
    // Parity with `GET /v1/watch`: the scope and the `since_seq` cursor come
    // from the same two sources, an explicit flag first and then the `--json`
    // stdin payload, so the Hermes CLI fallback sees identical results.
    const scopeId = resolveScopeId(
      ctx.engine,
      flag(args, "scope") ?? stdin["scope"] ?? stdin["scopeId"] ?? stdin["scope_id"],
      ctx.scopeId,
    );
    const body = listWatchState(ctx.engine, scopeId, sinceSeqFrom(args, stdin));
    const watches = Array.isArray(body["watches"]) ? (body["watches"] as JsonObject[]) : [];
    const deltas = Array.isArray(body["deltas"]) ? (body["deltas"] as JsonObject[]) : [];
    const lines = [
      ...watches.map(
        (watch) =>
          `- ${String(watch["id"])}: "${String(watch["query"])}" (last seen seq ${String(
            watch["lastSeenSeq"],
          )})`,
      ),
      ...deltas.map(
        (delta) =>
          `  delta ${String(delta["eventType"])} ${String(delta["targetId"])} @${String(
            delta["seq"],
          )}: ${String(delta["summary"])}`,
      ),
    ];
    return {
      data: { command: "watch", action, ...body },
      text: lines.length === 0 ? `No watches in ${scopeId}.` : lines.join("\n"),
    };
  }
  if (action === "add" || action === "create") {
    const query = args.positionals.slice(1).join(" ").trim() || flag(args, "query");
    if (!query) throw new UsageError("watch add requires a query");
    const payload = payloadFromFlags(stdin, { action: "create", query, scope: flag(args, "scope") });
    const body = createWatchFromPayload(payload, httpContext(ctx));
    return {
      data: { command: "watch", action, ...body },
      text: `Watching "${query}" in ${ctx.scopeId}`,
    };
  }
  if (action === "intent" || action === "handoff") {
    const payload = payloadFromFlags(stdin, {
      action,
      scope: flag(args, "scope"),
      subject: flag(args, "subject") ?? args.positionals.slice(1).join(" ").trim(),
      content: flag(args, "content"),
      ttl_ms: integerFlag(args, "ttl-ms"),
      to_principal: flag(args, "to"),
      note: flag(args, "note"),
      belief_ids: flagAll(args, "belief"),
    });
    const body = createWatchFromPayload(payload, httpContext(ctx));
    return {
      data: { command: "watch", action, ...body },
      text: `Created ${action} in ${ctx.scopeId}`,
    };
  }
  throw new UsageError(`unknown watch action "${action}"`);
}

async function commandScopes(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  const action = (args.positionals[0] ?? "list").toLowerCase();
  if (action === "list") {
    const body = listScopesFromPayload(ctx.engine);
    const scopes = Array.isArray(body["scopes"]) ? (body["scopes"] as JsonObject[]) : [];
    return {
      data: { command: "scopes", action, ...body },
      text: scopes
        .map((scope) => `- ${String(scope["id"])} [${String(scope["kind"])}] ${String(scope["name"])}`)
        .join("\n"),
    };
  }
  if (action === "create") {
    const name = args.positionals.slice(1).join(" ").trim() || flag(args, "name");
    if (!name) throw new UsageError("scopes create requires a name");
    const payload = payloadFromFlags(stdin, {
      name,
      kind: flag(args, "kind"),
      id: flag(args, "id"),
    });
    const body = createScopeFromPayload(payload, httpContext(ctx));
    const scope = (body["scope"] ?? {}) as JsonObject;
    return {
      data: { command: "scopes", action, ...body },
      text: `Created scope ${String(scope["id"])} (${String(scope["kind"])})`,
    };
  }
  throw new UsageError(`unknown scopes action "${action}"`);
}

/**
 * `cortex scopes [list|create]` against a daemon — identical output shape to
 * the local command, never opens SQLite (`--daemon`, the daemon URL env or a live
 * local daemon via the lock file).
 */
async function commandScopesOverDaemon(
  args: ParsedInvocation,
  target: RemoteDaemonTarget,
  stdin: JsonObject,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<CommandOutcome> {
  const action = (args.positionals[0] ?? "list").toLowerCase();
  const requestOptions = {
    timeoutMs: 30_000,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
  if (action === "list") {
    const body = await daemonRequest(target, "GET", "/v1/scopes", requestOptions);
    const scopes = Array.isArray(body["scopes"]) ? (body["scopes"] as JsonObject[]) : [];
    return {
      data: { command: "scopes", action, ...body },
      text: scopes
        .map((scope) => `- ${String(scope["id"])} [${String(scope["kind"])}] ${String(scope["name"])}`)
        .join("\n"),
    };
  }
  if (action === "create") {
    const name = args.positionals.slice(1).join(" ").trim() || flag(args, "name");
    if (!name) throw new UsageError("scopes create requires a name");
    const payload = payloadFromFlags(stdin, {
      name,
      kind: flag(args, "kind"),
      id: flag(args, "id"),
    });
    const body = await daemonRequest(target, "POST", "/v1/scopes", {
      json: payload,
      ...requestOptions,
    });
    const scope = (body["scope"] ?? {}) as JsonObject;
    return {
      data: { command: "scopes", action, ...body },
      text: `Created scope ${String(scope["id"])} (${String(scope["kind"])})`,
    };
  }
  throw new UsageError(`unknown scopes action "${action}"`);
}

async function resolveJobsDaemonTarget(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): Promise<RemoteDaemonTarget> {
  const apiKeyRaw = flag(args, "api-key", "apiKey") ?? env.CORTEX_API_KEY;
  const apiKey = apiKeyRaw !== undefined && apiKeyRaw.trim().length > 0 ? apiKeyRaw.trim() : undefined;
  const url = resolveRemoteDaemonUrl(flag(args, "daemon", "url"), env);
  if (url !== undefined) {
    return { url, ...(apiKey !== undefined ? { apiKey } : {}) };
  }
  const target = await resolveProxyTarget(args, env);
  if (target !== undefined) {
    return { url: target.url, ...(target.apiKey !== undefined ? { apiKey: target.apiKey } : {}) };
  }
  throw new UsageError(
    "cortex jobs requires a daemon: pass --url <url> (or --daemon) or start `cortex serve`",
  );
}

function jobSummaryLine(job: JsonObject): string {
  const jobId = String(job["jobId"] ?? "");
  const kind = String(job["kind"] ?? "");
  const status = String(job["status"] ?? "");
  const scopeId = String(job["scopeId"] ?? "");
  const phase = typeof job["phase"] === "string" && job["phase"].length > 0 ? ` phase=${job["phase"]}` : "";
  const live = job["live"] === true ? " live" : "";
  return `- ${jobId} [${kind}] ${status} scope=${scopeId}${phase}${live}`;
}

function jobDetailText(job: JsonObject): string {
  const lines = [
    `${String(job["jobId"] ?? "")} [${String(job["kind"] ?? "")}] ${String(job["status"] ?? "")}`,
    `  scope: ${String(job["scopeId"] ?? "")}`,
  ];
  if (typeof job["phase"] === "string" && job["phase"].length > 0) {
    lines.push(`  phase: ${job["phase"]}`);
  }
  if (job["lastStatus"] !== undefined) lines.push(`  lastStatus: ${String(job["lastStatus"])}`);
  if (job["createdAt"] !== undefined) lines.push(`  createdAt: ${String(job["createdAt"])}`);
  if (job["startedAt"] !== undefined) lines.push(`  startedAt: ${String(job["startedAt"])}`);
  if (job["finishedAt"] !== undefined) lines.push(`  finishedAt: ${String(job["finishedAt"])}`);
  if (job["error"] !== null && job["error"] !== undefined) {
    lines.push(`  error: ${String(job["error"])}`);
  }
  return lines.join("\n");
}

/**
 * `cortex jobs [list|get <id>]` — unified background job view over the daemon
 * HTTP API (`GET /v1/jobs` and `GET /v1/jobs/:id`). Never opens local SQLite:
 * the job ledger is the daemon's operational state, local or remote.
 */
async function commandJobs(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<CommandOutcome> {
  const action = (args.positionals[0] ?? "list").toLowerCase();
  if (action !== "list" && action !== "get") {
    throw new UsageError(`unknown jobs action "${action}" (expected list or get)`);
  }
  const target = await resolveJobsDaemonTarget(args, env);
  const requestOptions = {
    timeoutMs: 30_000,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };
  if (action === "get") {
    const jobId = (args.positionals[1] ?? flag(args, "id", "job-id", "job") ?? "").trim();
    if (jobId.length === 0) throw new UsageError("jobs get requires a job id");
    const payload = await daemonRequest(
      target,
      "GET",
      `/v1/jobs/${encodeURIComponent(jobId)}`,
      requestOptions,
    );
    const job = asJsonObject(payload["job"]) ?? payload;
    return {
      data: { command: "jobs", action, mode: "daemon", daemonUrl: target.url, ...payload },
      text: jobDetailText(job),
    };
  }
  const kindRaw = flag(args, "kind");
  const statusRaw = flag(args, "status");
  const scopeRaw = flag(args, "scope");
  const limitRaw = integerFlag(args, "limit");
  const offsetRaw = integerFlag(args, "offset");
  const params = new URLSearchParams();
  if (kindRaw !== undefined && kindRaw.trim().length > 0) params.set("kind", kindRaw.trim());
  if (statusRaw !== undefined && statusRaw.trim().length > 0) params.set("status", statusRaw.trim());
  if (scopeRaw !== undefined && scopeRaw.trim().length > 0) params.set("scopeId", scopeRaw.trim());
  if (limitRaw !== undefined) params.set("limit", String(limitRaw));
  if (offsetRaw !== undefined) params.set("offset", String(offsetRaw));
  const query = params.toString();
  const payload = await daemonRequest(
    target,
    "GET",
    `/v1/jobs${query.length > 0 ? `?${query}` : ""}`,
    requestOptions,
  );
  const jobs = Array.isArray(payload["jobs"])
    ? payload["jobs"].filter((entry): entry is JsonObject =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry),
      )
    : [];
  return {
    data: { command: "jobs", action, mode: "daemon", daemonUrl: target.url, ...payload },
    text: jobs.length === 0 ? "No jobs." : jobs.map((job) => jobSummaryLine(job)).join("\n"),
  };
}

function commandVerify(args: ParsedInvocation, ctx: CliContext): CommandOutcome {
  const sinceSeqRaw = integerFlag(args, "since-seq");
  if (sinceSeqRaw !== undefined && sinceSeqRaw < 0) {
    throw new UsageError("--since-seq must be a non-negative integer");
  }
  const incremental = bool(args, "incremental") || sinceSeqRaw !== undefined;
  const result = ctx.engine.verifyAuditChain(
    incremental
      ? {
          mode: "incremental",
          ...(sinceSeqRaw !== undefined ? { sinceSeq: sinceSeqRaw } : {}),
        }
      : {},
  );
  const failures = result.failures;
  const timing = `elapsed ${result.elapsedMs.toFixed(1)} ms; phases audit=${result.phases.auditChainMs.toFixed(1)}ms evidence=${result.phases.evidenceMs.toFixed(1)}ms beliefs=${result.phases.beliefsMs.toFixed(1)}ms tombstones=${result.phases.tombstonesMs.toFixed(1)}ms`;
  const text = result.ok
    ? result.mode === "incremental"
      ? `Incremental audit verification OK (since seq ${result.coverage.sinceAuditSeq ?? 0}, audit rows ${result.coverage.auditRowsChecked}/${result.auditEntries}): ${result.evidenceChecked} evidence, ${result.beliefChecked} beliefs, ${result.tombstoneChecked} tombstones (${timing}; full verification required for historical tamper; head ${result.headHash.slice(0, 16)}…)`
      : `Audit chain OK: ${result.auditEntries} entries, ${result.evidenceChecked} evidence, ${result.beliefChecked} beliefs, ${result.tombstoneChecked} tombstones (${timing}; head ${result.headHash.slice(0, 16)}…)`
    : `Audit chain FAILED (${failures.length}):\n${failures.join("\n")}`;
  return {
    data: { command: "verify", success: result.ok, ...result },
    text,
    exitCode: result.ok ? 0 : 1,
  };
}


// ---------------------------------------------------------------------------
// Wave 47 — credibility CLI: benchmark verify/preflight/run + abstention calibration
// ---------------------------------------------------------------------------

const BENCHMARK_MANIFEST_SCHEMA = "cortex/benchmark-manifest@1";
const BENCHMARK_PROFILES = ["smoke", "reproduce", "external", "production"] as const;
type CliBenchmarkProfile = (typeof BENCHMARK_PROFILES)[number];
const REPRODUCE_CACHE_FILES = [
  "musique_ans_v1.0_dev.jsonl",
  "2wiki_val_100.json",
  "longmemeval_oracle.json",
  "scifact",
] as const;

function cliSha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function cliCanonicalJson(value: unknown, seen: Set<object> = new Set()): string {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("non-finite number");
    return JSON.stringify(value);
  }
  if (typeof value === "undefined") return "null";
  if (typeof value === "bigint" || typeof value === "function" || typeof value === "symbol") {
    throw new TypeError(`unsupported canonical value: ${typeof value}`);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError("cyclic array");
    seen.add(value);
    const items = value.map((item) => cliCanonicalJson(item, seen));
    seen.delete(value);
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (seen.has(obj)) throw new TypeError("cyclic object");
    seen.add(obj);
    const keys = Object.keys(obj)
      .filter((key) => {
        const entry = obj[key];
        return entry !== undefined && typeof entry !== "function" && typeof entry !== "symbol";
      })
      .sort();
    const parts = keys.map((key) => `${JSON.stringify(key)}:${cliCanonicalJson(obj[key], seen)}`);
    seen.delete(obj);
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`unsupported canonical value: ${typeof value}`);
}

function cliIsPrivateHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (host.length === 0) return false;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/u.test(host)) {
    const [a, b] = host.split(".").map(Number);
    if (a === undefined || b === undefined) return false;
    return (
      a === 10 ||
      a === 127 ||
      a === 0 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    );
  }
  if (host.includes(":")) {
    return host === "::1" || host === "::" || host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd");
  }
  if (
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".corp") ||
    host.endsWith(".home") ||
    host.endsWith(".private") ||
    host.endsWith(".intranet") ||
    !host.includes(".")
  ) {
    return true;
  }
  return false;
}

function cliManifestLeaks(serialized: string): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  const add = (kind: string, value: string): void => {
    const key = `${kind}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push(`leak detected (${kind}): ${value}`);
  };
  for (const match of serialized.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]}]+/gi)) {
    const raw = match[0].replace(/[.,;:]+$/u, "");
    try {
      const url = new URL(raw);
      if (cliIsPrivateHost(url.hostname)) add("private_url", raw);
    } catch {
      const after = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
      const authority = after.split(/[/?#]/u)[0] ?? "";
      const host = authority
        .slice(authority.lastIndexOf("@") + 1)
        .replace(/^\[/u, "")
        .replace(/\]$/u, "")
        .replace(/:\d+$/u, "");
      if (cliIsPrivateHost(host)) add("private_url", raw);
    }
  }
  for (const match of serialized.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
    const raw = match[0];
    const parts = raw.split(".");
    if (parts.length === 4 && parts.every((part) => Number(part) <= 255)) add("ipv4", raw);
  }
  for (const match of serialized.matchAll(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi)) add("bearer_token", match[0]);
  for (const match of serialized.matchAll(/\bsk-[A-Za-z0-9_-]{6,}/g)) add("api_key", match[0]);
  for (const match of serialized.matchAll(/\bctx_[A-Za-z0-9_-]{6,}/g)) add("api_key", match[0]);
  for (const match of serialized.matchAll(/(?<![A-Za-z0-9._-])\/home\/[A-Za-z0-9._-]+/g)) add("private_path", match[0]);
  return issues;
}

interface BenchmarkVerifyCheck {
  id: string;
  passed: boolean;
  detail?: string;
}

function verifyBenchmarkManifestObject(manifest: unknown): {
  ok: boolean;
  errors: string[];
  warnings: string[];
  checks: BenchmarkVerifyCheck[];
  externalSuites: string[];
  authoredSuites: string[];
  manifestSha256?: string;
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const checks: BenchmarkVerifyCheck[] = [];
  const externalSuites: string[] = [];
  const authoredSuites: string[] = [];
  const pushCheck = (id: string, passed: boolean, detail?: string): void => {
    checks.push({ id, passed, ...(detail !== undefined ? { detail } : {}) });
    if (!passed && detail !== undefined) errors.push(detail);
  };
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) {
    pushCheck("json_object", false, "manifest must be a JSON object");
    return { ok: false, errors, warnings, checks, externalSuites, authoredSuites };
  }
  pushCheck("json_object", true);
  const m = manifest as Record<string, unknown>;
  pushCheck(
    "schema",
    m["schema"] === BENCHMARK_MANIFEST_SCHEMA,
    m["schema"] === BENCHMARK_MANIFEST_SCHEMA
      ? undefined
      : `schema must be "${BENCHMARK_MANIFEST_SCHEMA}" (got ${JSON.stringify(m["schema"])})`,
  );
  const requiredMissing = [
    "gitCommit",
    "cortexVersion",
    "executedAt",
    "profile",
    "status",
    "canonicalEligible",
    "datasets",
    "models",
    "flags",
    "environment",
    "seeds",
    "accounting",
    "suites",
    "manifestSha256",
    "gitDirty",
  ].filter((field) => m[field] === undefined);
  if (requiredMissing.length > 0) {
    pushCheck("required_fields", false, `missing required fields: ${requiredMissing.join(", ")}`);
  } else {
    pushCheck("required_fields", true);
  }
  if (m["profile"] !== undefined && !BENCHMARK_PROFILES.includes(m["profile"] as CliBenchmarkProfile)) {
    pushCheck("profile", false, `profile must be one of ${BENCHMARK_PROFILES.join(", ")}`);
  } else {
    pushCheck("profile", true);
  }
  const datasets = Array.isArray(m["datasets"]) ? (m["datasets"] as unknown[]) : [];
  let datasetsOk = true;
  datasets.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errors.push(`datasets[${index}] must be an object`);
      datasetsOk = false;
      return;
    }
    const d = raw as Record<string, unknown>;
    if (d["origin"] !== "external" && d["origin"] !== "cortex_authored") {
      errors.push(`datasets[${index}].origin must be "external" or "cortex_authored"`);
      datasetsOk = false;
    }
    if (typeof d["id"] !== "string" || d["id"].length === 0) {
      errors.push(`datasets[${index}].id must be a non-empty string`);
      datasetsOk = false;
    }
    if (typeof d["contentSha256"] !== "string" || !/^[0-9a-f]{64}$/u.test(d["contentSha256"])) {
      errors.push(`datasets[${index}].contentSha256 must be a 64-character lowercase hex SHA-256`);
      datasetsOk = false;
    }
  });
  pushCheck("datasets", datasetsOk, datasetsOk ? undefined : "one or more datasets are invalid");

  const suites = Array.isArray(m["suites"]) ? (m["suites"] as unknown[]) : [];
  let suitesOk = true;
  let allSuitesComplete = true;
  const suiteIds = new Set<string>();
  suites.forEach((raw, index) => {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      errors.push(`suites[${index}] must be an object`);
      suitesOk = false;
      allSuitesComplete = false;
      return;
    }
    const s = raw as Record<string, unknown>;
    if (typeof s["id"] !== "string" || s["id"].length === 0) {
      errors.push(`suites[${index}].id must be a non-empty string`);
      suitesOk = false;
    } else {
      if (suiteIds.has(s["id"])) errors.push(`suites[${index}].id duplicates "${s["id"]}"`);
      suiteIds.add(s["id"]);
    }
    if (s["origin"] !== "external" && s["origin"] !== "cortex_authored") {
      errors.push(`suites[${index}].origin must be "external" or "cortex_authored"`);
      suitesOk = false;
    } else if (s["origin"] === "external") {
      externalSuites.push(String(s["id"] ?? ""));
    } else {
      authoredSuites.push(String(s["id"] ?? ""));
    }
    if (typeof s["n"] !== "number" || !Number.isInteger(s["n"]) || (s["n"] as number) < 0) {
      errors.push(`suites[${index}].n must be a non-negative integer`);
      suitesOk = false;
    } else if ((s["n"] as number) < 30 && s["lowSampleWarning"] !== true) {
      errors.push(
        `suites[${index}] (${String(s["id"] ?? index)}) has n=${String(s["n"])} < 30 and must set lowSampleWarning: true`,
      );
      suitesOk = false;
    }
    if (typeof s["score"] !== "number" || !Number.isFinite(s["score"])) {
      errors.push(`suites[${index}].score must be a finite number`);
      suitesOk = false;
    }
    if (s["status"] !== "complete") allSuitesComplete = false;
  });
  pushCheck(
    "suites",
    suitesOk,
    suitesOk ? undefined : "one or more suites are invalid",
  );

  const models = typeof m["models"] === "object" && m["models"] !== null && !Array.isArray(m["models"])
    ? (m["models"] as Record<string, unknown>)
    : {};
  let modelsDegraded = false;
  for (const role of ["embedder", "reranker", "ingestModel", "decomposerModel", "readerModel", "judgeModel"]) {
    const entry = models[role];
    if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
      if ((entry as Record<string, unknown>)["degraded"] === true) modelsDegraded = true;
    }
  }
  const accounting =
    typeof m["accounting"] === "object" && m["accounting"] !== null && !Array.isArray(m["accounting"])
      ? (m["accounting"] as Record<string, unknown>)
      : {};
  const providerErrors =
    typeof accounting["providerErrors"] === "number" && Number.isInteger(accounting["providerErrors"])
      ? accounting["providerErrors"]
      : 0;
  const expectedCanonical =
    m["profile"] !== "smoke" &&
    m["gitDirty"] === false &&
    providerErrors === 0 &&
    m["status"] === "complete" &&
    suites.length > 0 &&
    allSuitesComplete &&
    !modelsDegraded;
  const canonicalConsistent = m["canonicalEligible"] === expectedCanonical;
  pushCheck(
    "canonical_consistency",
    canonicalConsistent,
    canonicalConsistent
      ? undefined
      : `canonicalEligible is ${String(m["canonicalEligible"])} but computed eligibility is ${String(expectedCanonical)}`,
  );
  if (m["gitDirty"] === true) warnings.push("git tree is dirty");
  if (m["status"] !== "complete") warnings.push(`run status is ${String(m["status"])}`);
  if (providerErrors > 0) warnings.push(`accounting.providerErrors is ${providerErrors} (> 0)`);

  let hashValue: string | undefined;
  if (typeof m["manifestSha256"] !== "string" || !/^[0-9a-f]{64}$/u.test(m["manifestSha256"])) {
    pushCheck("manifest_sha256", false, "manifestSha256 must be a 64-character lowercase hex SHA-256 digest");
  } else {
    hashValue = m["manifestSha256"];
    try {
      const body: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(m)) {
        if (key === "manifestSha256") continue;
        body[key] = value;
      }
      const expected = cliSha256(cliCanonicalJson(body));
      const matches = expected === hashValue;
      pushCheck(
        "manifest_sha256",
        matches,
        matches
          ? undefined
          : `manifestSha256 mismatch: expected ${expected}, got ${hashValue}`,
      );
    } catch (error) {
      pushCheck("manifest_sha256", false, `manifestSha256 could not be recomputed: ${(error as Error).message}`);
    }
  }

  let serialized: string;
  try {
    serialized = cliCanonicalJson(m);
  } catch {
    serialized = JSON.stringify(m);
  }
  const leaks = cliManifestLeaks(serialized);
  pushCheck(
    "leak_scan",
    leaks.length === 0,
    leaks.length === 0 ? "no secrets, IPs, private hosts or private paths" : leaks.join("; "),
  );

  const ok = errors.length === 0;
  return {
    ok,
    errors,
    warnings,
    checks,
    externalSuites,
    authoredSuites,
    ...(hashValue !== undefined ? { manifestSha256: hashValue } : {}),
  };
}

function benchmarkUsageText(): string {
  return `Usage: cortex benchmark <run|verify|preflight> [options]

  run --profile smoke|reproduce|external|production [--out <dir>] [--cache-dir <dir>] [--suites <a,b>] [--dry-run] [--json]
      Execute the reproducible benchmark profile (delegates to evals/credibility/src/repro-runner.ts when present).
  verify <manifest.json> [--json]
      Validate a cortex/benchmark-manifest@1 receipt: schema, required fields, manifestSha256, canonical consistency and leak scan.
  preflight --profile <profile> [--cache-dir <dir>] [--json]
      Check runtimes, hardware, dataset cache, git state and configured model roles (names only, never values).`;
}

function benchmarkPlanFor(profile: CliBenchmarkProfile): Array<{ id: string; label: string; argv: string[] }> {
  switch (profile) {
    case "smoke":
      return [
        { id: "conformance", label: "Public conformance suite", argv: ["bun", "run", "evals/conformance/src/run-all.ts"] },
        { id: "abstention-bench", label: "Abstention calibration benchmark", argv: ["bun", "run", "evals/abstention-bench/src/runner.ts", "--json"] },
        { id: "tier-ladder-mock", label: "Tier ladder smoke (--mock --scale quick)", argv: ["bun", "run", "evals/tier-ladder/src/run.ts", "--mock", "--scale", "quick"] },
      ];
    case "reproduce":
      return [
        { id: "tier-ladder-standard", label: "Canonical 4-tier ladder (--scale standard --cache-off --rerank-prefix)", argv: ["bun", "run", "evals/tier-ladder/src/run.ts", "--scale", "standard", "--cache-off", "--rerank-prefix"] },
        { id: "conformance", label: "Public conformance suite", argv: ["bun", "run", "evals/conformance/src/run-all.ts"] },
        { id: "live-benchmark", label: "Live bilingual benchmark", argv: ["bun", "run", "evals/live-benchmark/src/runner.ts"] },
      ];
    case "external":
      return [
        { id: "external-bench", label: "External benchmark campaign (--suites selector)", argv: ["bun", "run", "evals/external-bench/src/runner.ts"] },
      ];
    case "production":
      return [
        { id: "ops-scale-bench", label: "Synthetic 10k/60k/250k operational lab", argv: ["bun", "run", "evals/ops-scale-bench/src/runner.ts", "--scales", "10000,60000,250000"] },
      ];
  }
}

function cacheCheck(dir: string, entries: readonly string[]): JsonObject {
  const expected = entries.map((name) => {
    const path = join(dir, name);
    let present = false;
    try {
      const info = statSync(path);
      present = info.isFile() || info.isDirectory();
    } catch {
      present = false;
    }
    return { name, present };
  });
  const missing = expected.filter((entry) => !entry.present).map((entry) => entry.name);
  return {
    dir,
    exists: existsSync(dir),
    complete: existsSync(dir) && missing.length === 0,
    expected,
    missing,
  };
}

function gitStateForBenchmark(): { commit: string; dirty: boolean } {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 15_000 });
  const status = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8", timeout: 15_000 });
  const commit = head.status === 0 ? head.stdout.trim() : "unknown";
  const dirty = status.status === 0 ? status.stdout.trim().length > 0 : false;
  return { commit: commit.length > 0 ? commit : "unknown", dirty };
}

async function commandBenchmark(args: ParsedInvocation, env: Record<string, string | undefined>): Promise<CommandOutcome> {
  const sub = (args.positionals[0] ?? "help").toLowerCase();
  if (bool(args, "help") || sub === "help" || sub === "--help") {
    return { data: { command: "benchmark", action: "help", success: true }, text: benchmarkUsageText() };
  }
  if (sub === "verify") {
    const manifestArg = args.positionals[1] ?? flag(args, "manifest");
    if (manifestArg === undefined || manifestArg.trim().length === 0) {
      throw new UsageError("benchmark verify requires <manifest.json>");
    }
    const manifestPath = resolve(manifestArg);
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    } catch (error) {
      throw new UsageError(`benchmark verify could not read ${manifestPath}: ${(error as Error).message}`);
    }
    const result = verifyBenchmarkManifestObject(manifest);
    const lines: string[] = [];
    if (result.ok) {
      lines.push(`manifest OK: ${manifestPath}`);
      for (const check of result.checks) {
        lines.push(`  ✓ ${check.id}${check.detail !== undefined ? ` — ${check.detail}` : ""}`);
      }
    } else {
      lines.push(`manifest INVALID: ${manifestPath}`);
      for (const check of result.checks) {
        lines.push(`  ${check.passed ? "✓" : "✗"} ${check.id}${check.detail !== undefined ? ` — ${check.detail}` : ""}`);
      }
      for (const error of result.errors) lines.push(`  error: ${error}`);
    }
    for (const warning of result.warnings) lines.push(`  warn: ${warning}`);
    return {
      data: {
        command: "benchmark",
        action: "verify",
        success: result.ok,
        manifestPath,
        ...result,
      },
      text: lines.join("\n"),
      exitCode: result.ok ? 0 : 1,
    };
  }
  if (sub === "preflight") {
    const rawProfile = flag(args, "profile") ?? "smoke";
    if (!BENCHMARK_PROFILES.includes(rawProfile as CliBenchmarkProfile)) {
      throw new UsageError(`benchmark preflight: unknown profile "${rawProfile}" (expected one of: ${BENCHMARK_PROFILES.join(", ")})`);
    }
    const profile = rawProfile as CliBenchmarkProfile;
    const cacheDir = resolve(
      flag(args, "cache-dir")?.trim() ||
        join(homedir(), ".local", "state", "cortex-bench-cache"),
    );
    const expectedCache = profile === "reproduce" ? [...REPRODUCE_CACHE_FILES] : [];
    const cache = cacheCheck(cacheDir, expectedCache);
    const configuredRoles: string[] = [];
    let modelConfigError: string | undefined;
    try {
      const stack = loadModelStackFromEnv(env);
      const caps = stack.summary.capabilities;
      if (caps.embeddings.active) configuredRoles.push("embedder");
      if (caps.reranker.active && caps.reranker.mode !== "cpu") configuredRoles.push("reranker");
      if (caps.llmIngestion.active) configuredRoles.push("ingest");
    } catch (error) {
      modelConfigError = (error as Error).message;
    }
    const missingRoles =
      profile === "reproduce"
        ? (["embedder", "reranker", "ingest"] as const).filter((role) => !configuredRoles.includes(role))
        : [];
    const git = gitStateForBenchmark();
    const warnings: Array<{ code: string; message: string }> = [];
    const errors: Array<{ code: string; message: string }> = [];
    if (modelConfigError) {
      warnings.push({ code: "model_config_invalid", message: modelConfigError });
    }
    if (profile === "reproduce") {
      if (missingRoles.length > 0) {
        warnings.push({
          code: "missing_live_env",
          message: `missing live model roles for reproduce profile: ${missingRoles.join(", ")}`,
        });
      }
      if (!cache.complete) {
        warnings.push({
          code: "missing_cache_datasets",
          message: `dataset cache incomplete: missing ${(cache["missing"] as string[]).join(", ") || cacheDir}`,
        });
      }
    }
    const canonicalReady =
      profile === "reproduce"
        ? missingRoles.length === 0 && !modelConfigError && cache.complete === true && git.dirty === false
        : profile === "external"
          ? git.dirty === false
          : true;
    const ok = errors.length === 0;
    const result: JsonObject = {
      command: "benchmark",
      action: "preflight",
      success: ok,
      profile,
      ok,
      canonicalReady,
      runtime: {
        bun: (process.versions as Record<string, string | undefined>)["bun"] ?? null,
        node: process.versions.node ?? null,
        platform: process.platform,
        arch: process.arch,
      },
      hardware: {
        cpuCount: Math.max(0, cpus().length),
        totalMemoryMb: Math.max(0, Math.round(totalmem() / (1024 * 1024))),
      },
      cache,
      git,
      models: { configuredRoles, missingRoles },
      warnings,
      errors,
    };
    const lines = [
      `Cortex preflight — profile=${profile}`,
      `ok=${ok} canonicalReady=${canonicalReady}`,
      `runtime: bun=${String((result["runtime"] as JsonObject)["bun"])} node=${String((result["runtime"] as JsonObject)["node"])} platform=${process.platform}/${process.arch}`,
      `hardware: cpu=${String((result["hardware"] as JsonObject)["cpuCount"])} mem=${String((result["hardware"] as JsonObject)["totalMemoryMb"])} MB`,
      `cache: ${cache["exists"] === true ? "present" : "missing"} · complete=${String(cache["complete"])}` +
        ((cache["missing"] as string[]).length > 0 ? ` · missing=${(cache["missing"] as string[]).join(",")}` : ""),
      `git: ${git.commit} (dirty=${git.dirty})`,
      `model roles configured: ${configuredRoles.length > 0 ? configuredRoles.join(", ") : "none"}`,
      ...warnings.map((warning) => `warn: ${warning.code}: ${warning.message}`),
      ...errors.map((error) => `error: ${error.code}: ${error.message}`),
    ];
    return { data: result, text: lines.join("\n"), exitCode: ok ? 0 : 1 };
  }
  if (sub === "run") {
    const rawProfile = flag(args, "profile") ?? "smoke";
    if (!BENCHMARK_PROFILES.includes(rawProfile as CliBenchmarkProfile)) {
      throw new UsageError(`benchmark run: unknown profile "${rawProfile}" (expected one of: ${BENCHMARK_PROFILES.join(", ")})`);
    }
    const profile = rawProfile as CliBenchmarkProfile;
    const plan = benchmarkPlanFor(profile);
    const outDir = flag(args, "out");
    const cacheDir = flag(args, "cache-dir");
    const suites = flag(args, "suites");
    if (bool(args, "dry-run")) {
      const result: JsonObject = {
        command: "benchmark",
        action: "run",
        success: true,
        profile,
        dryRun: true,
        steps: plan,
        note: "Dry plan only; nothing executed.",
      };
      const lines = [
        `Cortex benchmark plan — profile=${profile}`,
        ...plan.map((step, index) => `${index + 1}. [${step.id}] ${step.label}\n   $ ${step.argv.join(" ")}`),
      ];
      return { data: result, text: lines.join("\n") };
    }
    const runnerPath = resolve(process.cwd(), "evals/credibility/src/repro-runner.ts");
    if (!existsSync(runnerPath)) {
      const result: JsonObject = {
        command: "benchmark",
        action: "run",
        success: false,
        profile,
        executed: false,
        reason: "repro-runner not found at evals/credibility/src/repro-runner.ts relative to cwd",
        steps: plan,
      };
      return {
        data: result,
        text: `benchmark run not executed: ${String(result["reason"])} (use --dry-run for the plan, or run from the Cortex repository root)`,
        exitCode: 1,
      };
    }
    const argsList = [runnerPath, "run", "--profile", profile];
    if (outDir !== undefined && outDir.trim().length > 0) argsList.push("--out", outDir.trim());
    if (cacheDir !== undefined && cacheDir.trim().length > 0) argsList.push("--cache-dir", cacheDir.trim());
    if (suites !== undefined && suites.trim().length > 0) argsList.push("--suites", suites.trim());
    if (bool(args, "json")) argsList.push("--json");
    const bunBinary = (process.versions as Record<string, string | undefined>)["bun"] !== undefined ? process.execPath : "bun";
    const spawned = spawnSync(bunBinary, argsList, {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      encoding: "utf8",
      timeout: 24 * 60 * 60 * 1000,
      maxBuffer: 64 * 1024 * 1024,
    });
    let parsed: JsonObject | undefined;
    const stdout = spawned.stdout.trim();
    if (bool(args, "json") && stdout.length > 0) {
      try {
        const candidate = JSON.parse(stdout) as unknown;
        if (typeof candidate === "object" && candidate !== null && !Array.isArray(candidate)) {
          parsed = candidate as JsonObject;
        }
      } catch {
        parsed = undefined;
      }
    }
    const exitCode = typeof spawned.status === "number" ? spawned.status : 1;
    const result: JsonObject = {
      command: "benchmark",
      action: "run",
      success: exitCode === 0,
      profile,
      executed: true,
      exitCode,
      ...(parsed ?? {}),
      ...(parsed === undefined && stdout.length > 0 ? { stdout: stdout.slice(0, 4000) } : {}),
      ...(spawned.stderr.trim().length > 0 ? { stderr: spawned.stderr.trim().slice(0, 4000) } : {}),
    };
    const text =
      parsed !== undefined
        ? JSON.stringify(parsed)
        : `benchmark run profile=${profile} exit=${exitCode}${spawned.stderr.trim().length > 0 ? `\n${spawned.stderr.trim()}` : ""}`;
    return { data: result, text, exitCode };
  }
  throw new UsageError(`benchmark: unknown subcommand "${sub}" (expected run | verify | preflight)`);
}

// ---------------------------------------------------------------------------
// cortex calibrate — abstention threshold calibration per (scope, embedder)
// ---------------------------------------------------------------------------

interface CalibrationProbe {
  id: string;
  query?: string;
  answerable: boolean;
  score: number;
  answered: boolean;
  split?: "dev" | "test";
}

interface CalibrationCurvePoint {
  threshold: number;
  n: number;
  coverage: number;
  answerableAnsweredRate: number;
  falseAbstentionRate: number;
  falseAbstentionCi95: [number, number];
  correctAbstentionRate: number;
  correctAbstentionCi95: [number, number];
  falseAnswerRate: number;
  falseAnswerCi95: [number, number];
  answeredCount: number;
  abstainedCount: number;
  answerableN: number;
  unanswerableN: number;
  meetsG3Gate: boolean;
}

function cliWilson(passed: number, n: number): [number, number] {
  if (!Number.isFinite(n) || n <= 0) return [0, 1];
  const clamped = Math.max(0, Math.min(n, passed));
  const p = clamped / n;
  const z = 1.959963984540054;
  const z2 = z * z;
  const denom = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / denom;
  const round6 = (value: number): number => {
    const rounded = Number(value.toFixed(6));
    return rounded === 0 ? 0 : rounded;
  };
  return [
    round6(p === 0 ? 0 : Math.max(0, center - margin)),
    round6(p === 1 ? 1 : Math.min(1, center + margin)),
  ];
}

function evaluateCalibrationPoint(probes: readonly CalibrationProbe[], threshold: number): CalibrationCurvePoint {
  const n = probes.length;
  const answerableN = probes.filter((probe) => probe.answerable).length;
  const unanswerableN = n - answerableN;
  let answeredCount = 0;
  let falseAbstentions = 0;
  let correctAbstentions = 0;
  for (const probe of probes) {
    const answered = probe.answered && probe.score >= threshold;
    if (answered) {
      answeredCount += 1;
    } else if (probe.answerable) {
      falseAbstentions += 1;
    } else {
      correctAbstentions += 1;
    }
  }
  const falseAnswerCount = unanswerableN - correctAbstentions;
  const falseAbstentionRate = answerableN > 0 ? falseAbstentions / answerableN : 0;
  const correctAbstentionRate = unanswerableN > 0 ? correctAbstentions / unanswerableN : 0;
  const falseAnswerRate = unanswerableN > 0 ? falseAnswerCount / unanswerableN : 0;
  const answerableAnsweredRate = answerableN > 0 ? 1 - falseAbstentionRate : 0;
  const meetsG3Gate =
    unanswerableN > 0 &&
    correctAbstentionRate >= 0.9 &&
    falseAbstentionRate <= 0.1;
  return {
    threshold,
    n,
    coverage: n > 0 ? answeredCount / n : 0,
    answerableAnsweredRate,
    falseAbstentionRate,
    falseAbstentionCi95: cliWilson(falseAbstentions, answerableN),
    correctAbstentionRate,
    correctAbstentionCi95: cliWilson(correctAbstentions, unanswerableN),
    falseAnswerRate,
    falseAnswerCi95: cliWilson(falseAnswerCount, unanswerableN),
    answeredCount,
    abstainedCount: n - answeredCount,
    answerableN,
    unanswerableN,
    meetsG3Gate,
  };
}

function selectCalibrationOperatingPoint(curve: readonly CalibrationCurvePoint[]): CalibrationCurvePoint | null {
  if (curve.length === 0) return null;
  const passing = curve.filter((point) => point.meetsG3Gate);
  if (passing.length > 0) {
    const ranked = [...passing].sort(
      (a, b) =>
        b.coverage - a.coverage ||
        a.falseAnswerRate - b.falseAnswerRate ||
        a.threshold - b.threshold,
    );
    return ranked[0] ?? null;
  }
  const violation = (point: CalibrationCurvePoint): number =>
    Math.max(0, 0.9 - point.correctAbstentionRate) +
    Math.max(0, point.falseAbstentionRate - 0.1);
  const ranked = [...curve].sort(
    (a, b) =>
      violation(a) - violation(b) ||
      b.coverage - a.coverage ||
      a.falseAnswerRate - b.falseAnswerRate ||
      a.threshold - b.threshold,
  );
  return ranked[0] ?? null;
}

function buildCalibrationThresholds(probes: readonly CalibrationProbe[]): number[] {
  const grid: number[] = [];
  for (let i = 0; i <= 20; i += 1) grid.push(Number((i * 0.05).toFixed(2)));
  const observed = probes
    .filter((probe) => probe.answered && Number.isFinite(probe.score))
    .map((probe) => probe.score);
  const unique = [...new Set(observed)].sort((a, b) => a - b);
  const max = unique.length > 0 ? (unique[unique.length - 1] as number) : 1;
  const aboveMax = max >= 1 ? max + 1e-9 : 1;
  return [...new Set([...grid, ...unique, aboveMax])].sort((a, b) => a - b);
}

function splitCalibrationProbes(probes: readonly CalibrationProbe[]): {
  dev: CalibrationProbe[];
  test: CalibrationProbe[];
} {
  const explicitDev = probes.filter((probe) => probe.split === "dev");
  const explicitTest = probes.filter((probe) => probe.split === "test");
  const unassigned = probes.filter((probe) => probe.split === undefined);
  const targetDevTotal = probes.length <= 1 ? probes.length : Math.max(1, Math.floor(probes.length * 0.4));
  const devQuota = Math.max(0, targetDevTotal - explicitDev.length);
  const ordered = [...unassigned].sort((a, b) => {
    const ha = cliSha256(`cortex-calibrate-v1:${a.id}`);
    const hb = cliSha256(`cortex-calibrate-v1:${b.id}`);
    if (ha < hb) return -1;
    if (ha > hb) return 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const dev: CalibrationProbe[] = [...explicitDev, ...ordered.slice(0, devQuota)];
  const test: CalibrationProbe[] = [...explicitTest, ...ordered.slice(devQuota)];
  return { dev, test };
}

interface GoldLineSpec {
  id?: unknown;
  query?: unknown;
  score?: unknown;
  answerable?: unknown;
  answered?: unknown;
  split?: unknown;
}

async function loadGoldProbes(
  goldPath: string,
  engine: CortexEngine,
  scopeId: string,
): Promise<CalibrationProbe[]> {
  const raw = readFileSync(goldPath, "utf8");
  const lines = raw.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length === 0) throw new UsageError(`--gold ${goldPath} contains no probes`);
  const probes: CalibrationProbe[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    let parsed: GoldLineSpec;
    try {
      const candidate = JSON.parse(line) as unknown;
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        throw new Error("expected a JSON object");
      }
      parsed = candidate as GoldLineSpec;
    } catch (error) {
      throw new UsageError(`--gold line ${index + 1}: ${(error as Error).message}`);
    }
    const id = typeof parsed.id === "string" && parsed.id.length > 0 ? parsed.id : `gold_${index + 1}`;
    if (typeof parsed.answerable !== "boolean") {
      throw new UsageError(`--gold line ${index + 1}: "answerable" must be a boolean`);
    }
    const split = parsed.split === "dev" || parsed.split === "test" ? parsed.split : undefined;
    let score: number;
    let answered: boolean;
    let query: string | undefined;
    if (typeof parsed.score === "number" && Number.isFinite(parsed.score)) {
      score = parsed.score;
      answered = typeof parsed.answered === "boolean" ? parsed.answered : score > 0;
    } else {
      if (typeof parsed.query !== "string" || parsed.query.trim().length === 0) {
        throw new UsageError(`--gold line ${index + 1}: needs a finite "score" or a non-empty "query"`);
      }
      query = parsed.query;
      const response = await engine.recall({ scopeId, query, k: 5 });
      const top = response.items.reduce((max, item) => Math.max(max, item.score), 0);
      score = top;
      answered =
        typeof parsed.answered === "boolean"
          ? parsed.answered
          : response.status === "ok" && response.items.length > 0;
    }
    probes.push({
      id,
      ...(query !== undefined ? { query } : {}),
      answerable: parsed.answerable,
      score,
      answered,
      ...(split !== undefined ? { split } : {}),
    });
  }
  return probes;
}

const BUILTIN_DIAGNOSTIC_EVIDENCE: readonly string[] = [
  "The Lanternfish Ferry departs the north pier every 45 minutes.",
  "The Mosswick Observatory dome seals with titanium bolts.",
  "The Bramblegate API rate limit is 120 requests per minute.",
  "The Quarryman payroll runs on the 25th of each month.",
];

const BUILTIN_DIAGNOSTIC_PROBES: ReadonlyArray<{ id: string; query: string; answerable: boolean }> = [
  { id: "diag_ans_1", query: "How often does the Lanternfish Ferry depart the north pier?", answerable: true },
  { id: "diag_ans_2", query: "What bolts seal the Mosswick Observatory dome?", answerable: true },
  { id: "diag_ans_3", query: "What is the Bramblegate API rate limit?", answerable: true },
  { id: "diag_ans_4", query: "When does the Quarryman payroll run?", answerable: true },
  { id: "diag_abs_1", query: "What is the airspeed velocity of an unladen swallow?", answerable: false },
  { id: "diag_abs_2", query: "Who painted the ceiling of the Sistine Chapel?", answerable: false },
  { id: "diag_abs_3", query: "How many chambers does a nautilus shell have?", answerable: false },
  { id: "diag_abs_4", query: "What is the melting point of gallium?", answerable: false },
  { id: "diag_abs_5", query: "Which ocean vendor maintains the Windrose Observatory logs?", answerable: false },
  { id: "diag_abs_6", query: "What is the inspection budget for the Harborlight Bridge?", answerable: false },
];

function calibrateUsageText(): string {
  return `Usage: cortex calibrate [--dir <dataDir>] [--scope <id>] [--gold <probes.jsonl>] [--json]

Calibrate the abstention threshold for one (scope, embedder) pair.
  --gold <file>    JSONL probes: {"id","answerable":true|false,"score":0..1}
                   or {"id","answerable":true|false,"query":"..."} (executed with recall)
  --scope <id>     Scope id recorded in the calibration key (default from --dir or CORTEX_SCOPE)
  --dir <dataDir>  Data directory used when --gold contains query probes
  --json           Machine-readable output (risk-coverage curve + operating point)
Without --gold, deterministic fictional diagnostic probes are run against a fresh
in-memory engine. Warns when n < 60.`;
}

async function commandCalibrate(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  if (bool(args, "help")) {
    return { data: { command: "calibrate", action: "help", success: true }, text: calibrateUsageText() };
  }
  const goldFlag = flag(args, "gold");
  const scopeFlag = flag(args, "scope") ?? env.CORTEX_SCOPE?.trim();
  let ctx: CliContext | undefined;
  let memoryEngine: CortexEngine | undefined;
  let engine: CortexEngine;
  let probeSource: "gold-jsonl" | "built-in-diagnostic";
  let scopeId: string;
  let probes: CalibrationProbe[];

  try {
    if (goldFlag !== undefined && goldFlag.trim().length > 0) {
      const goldPath = resolve(expandHomePath(goldFlag));
      // Peek at whether any line needs a live recall; score-only gold files do
      // not open the operator's database at all.
      const raw = readFileSync(goldPath, "utf8");
      let needsRecall = false;
      for (const line of raw.split(/\r?\n/u)) {
        if (line.trim().length === 0) continue;
        try {
          const parsed = JSON.parse(line) as GoldLineSpec;
          if (
            parsed !== null &&
            typeof parsed === "object" &&
            !(typeof parsed.score === "number" && Number.isFinite(parsed.score)) &&
            typeof parsed.query === "string"
          ) {
            needsRecall = true;
            break;
          }
        } catch {
          /* loadGoldProbes reports the malformed line precisely */
        }
      }
      if (needsRecall) {
        ctx = openCliContext(contextOptionsFromArgs(args, env));
        engine = ctx.engine;
        scopeId = scopeFlag ?? ctx.scopeId;
      } else {
        memoryEngine = new CortexEngine();
        engine = memoryEngine;
        scopeId = scopeFlag ?? DEFAULT_PRIVATE_SCOPE_ID;
      }
      probes = await loadGoldProbes(goldPath, engine, scopeId);
      probeSource = "gold-jsonl";
    } else {
      memoryEngine = new CortexEngine();
      engine = memoryEngine;
      scopeId = scopeFlag ?? "scope:calibration-diagnostic";
      const human = generateKeypair("human:calibration-curator", "human");
      engine.registerPrincipal(human);
      if (scopeId !== DEFAULT_PRIVATE_SCOPE_ID) {
        const existing = engine.getScope(scopeId);
        if (!existing) {
          engine.createScope({ id: scopeId, name: "Calibration Diagnostic", kind: "private" }, human);
        }
      }
      for (const content of BUILTIN_DIAGNOSTIC_EVIDENCE) {
        await engine.recordEvidence({ scopeId, content, sourceClass: "doc" }, human);
      }
      probes = [];
      for (const spec of BUILTIN_DIAGNOSTIC_PROBES) {
        const response = await engine.recall({ scopeId, query: spec.query, k: 5 });
        const top = response.items.reduce((max, item) => Math.max(max, item.score), 0);
        probes.push({
          id: spec.id,
          query: spec.query,
          answerable: spec.answerable,
          score: top,
          answered: response.status === "ok" && response.items.length > 0,
        });
      }
      probeSource = "built-in-diagnostic";
    }

    const embedderId = engine.embedder.id;
    const embedderDim = engine.embedder.dim;
    const { dev, test } = splitCalibrationProbes(probes);
    const thresholds = buildCalibrationThresholds(dev);
    const curve = thresholds.map((threshold) => evaluateCalibrationPoint(dev, threshold));
    const operatingPoint = selectCalibrationOperatingPoint(curve);
    const recommendedThreshold = operatingPoint?.threshold ?? 0;
    const devMetrics = evaluateCalibrationPoint(dev, recommendedThreshold);
    const testMetrics = evaluateCalibrationPoint(test, recommendedThreshold);
    const warnings: string[] = [];
    const minSample = 60;
    if (probes.length < minSample) {
      warnings.push(
        `low calibration sample: n=${probes.length} < ${minSample} minimum; threshold selection is underpowered (devN=${dev.length}, testN=${test.length})`,
      );
    }
    if (test.length === 0) {
      warnings.push("no held-out test probes: the recommended threshold is not evaluated out-of-sample");
    }
    const answerableN = probes.filter((probe) => probe.answerable).length;
    const result: JsonObject = {
      command: "calibrate",
      success: true,
      calibrationKey: `${scopeId}::${embedderId}`,
      scopeId,
      embedderId,
      embedderDim,
      probeSource,
      n: probes.length,
      devN: dev.length,
      testN: test.length,
      probes: { answerableN, unanswerableN: probes.length - answerableN },
      recommendedThreshold,
      operatingPoint,
      devMetrics,
      testMetrics,
      g3Passed: testMetrics.meetsG3Gate,
      devG3Passed: devMetrics.meetsG3Gate,
      curve,
      warnings,
      lowSampleWarning: probes.length < minSample,
    };
    const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
    const lines = [
      `Cortex calibrate — key=${scopeId}::${embedderId} source=${probeSource}`,
      `probes: n=${probes.length} dev=${dev.length} test=${test.length} answerable=${answerableN} unanswerable=${probes.length - answerableN}`,
      `recommended threshold: ${recommendedThreshold} (dev G3 ${devMetrics.meetsG3Gate ? "pass" : "fail"}, held-out test G3 ${testMetrics.meetsG3Gate ? "pass" : "fail"})`,
      `held-out test: false answer ${pct(testMetrics.falseAnswerRate)} [${pct(testMetrics.falseAnswerCi95[0])}, ${pct(testMetrics.falseAnswerCi95[1])}]; false abstention ${pct(testMetrics.falseAbstentionRate)} [${pct(testMetrics.falseAbstentionCi95[0])}, ${pct(testMetrics.falseAbstentionCi95[1])}]`,
      ...warnings.map((warning) => `warn: ${warning}`),
      "",
      "Risk-coverage curve (dev):",
      "| Threshold | Coverage | Answerable answered | False abstention | Correct abstention | False answer | G3 |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | --- |",
      ...curve.map(
        (point) =>
          `| ${point.threshold.toFixed(4)} | ${pct(point.coverage)} | ${pct(point.answerableAnsweredRate)} | ${pct(point.falseAbstentionRate)} | ${pct(point.correctAbstentionRate)} | ${pct(point.falseAnswerRate)} | ${point.meetsG3Gate ? "yes" : "no"} |`,
      ),
    ];
    return { data: result, text: lines.join("\n"), exitCode: 0 };
  } finally {
    ctx?.close();
    try {
      memoryEngine?.close();
    } catch {
      /* already closed */
    }
  }
}

function backupArgvFromParsed(args: ParsedInvocation): string[] {
  const rebuilt = [args.command, ...args.positionals];
  for (const [name, values] of args.flags) {
    if (name === "env-file" || name === "envFile") continue;
    for (const value of values) rebuilt.push(`--${name}`, value);
  }
  for (const name of args.booleans) rebuilt.push(`--${name}`);
  return rebuilt;
}

/**
 * Lazily load `./backup-commands.ts`.
 *
 * The release bin bundle runs `bun build --define import.meta.main=true` so
 * the recovery package's re-exported rehearsal entry executes on module
 * evaluation. A static import would therefore run the whole rehearsal on every
 * `cortex` invocation (and print its JSON on stdout). A dynamic import keeps
 * evaluation lazy; while it loads we silence `console.log` and preserve
 * `process.exitCode` so the rehearsal can never corrupt this command's output.
 */
async function loadBackupCommands(): Promise<typeof import("./backup-commands.ts")> {
  const originalLog = console.log;
  const beforeExit = process.exitCode;
  console.log = () => undefined;
  try {
    return await import("./backup-commands.ts");
  } finally {
    console.log = originalLog;
    process.exitCode = beforeExit;
  }
}

async function commandBackupWired(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  const { commandBackup } = await loadBackupCommands();
  const outcome = await commandBackup(argv, { env });
  return {
    data: outcome.data,
    text: outcome.text,
    exitCode: outcome.exitCode,
  };
}

async function commandRestoreWired(
  argv: string[],
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  const { commandRestore } = await loadBackupCommands();
  const outcome = await commandRestore(argv, { env });
  return {
    data: outcome.data,
    text: outcome.text,
    exitCode: outcome.exitCode,
  };
}

function commandExport(
  args: ParsedInvocation,
  ctx: CliContext,
): CommandOutcome {
  assertSingleScopeWrite(args, ctx.env);
  const outDir = args.positionals.join(" ").trim() || flag(args, "out", "out-dir");
  if (!outDir) throw new UsageError("export-md requires <outDir>");
  const resolved = resolve(outDir);
  const result = ctx.engine.exportMarkdownVault(ctx.scopeId, resolved);
  return {
    data: { command: "export-md", ...result },
    text: `Exported ${result.evidenceCount} evidence and ${result.beliefCount} beliefs (${result.files.length} files) to ${resolved}`,
  };
}

/** Active embedder identity an import writes with (never a URL or a secret). */
function activeEmbedder(ctx: CliContext): { id: string; dim: number } {
  const configured = ctx.models.embedder;
  return {
    id: configured?.id ?? ctx.engine.embedder.id,
    dim: configured?.dim ?? ctx.engine.embedder.dim,
  };
}

async function commandImport(
  args: ParsedInvocation,
  ctx: CliContext,
): Promise<CommandOutcome> {
  const source = args.positionals.join(" ").trim() || flag(args, "path");
  if (!source) throw new UsageError("import-v1 requires <zipOrDir>");
  const dryRun = bool(args, "dry-run");
  const includeCollections = bool(args, "include-collections");
  const allowDefaultEmbedder = bool(args, "allow-default-embedder");
  const resetPhases = flagAll(args, "reset-phase");
  const forceReimport = bool(args, "force-reimport");
  const embedder = activeEmbedder(ctx);
  const embeddings = ctx.models.summary.capabilities.embeddings;
  const tier = ctx.models.summary.capabilities.tier;

  /**
   * `allowDefaultEmbedder` is the explicit escape hatch for the fail-closed
   * embedder check (core adds it to `V1ImportOptions`); the intersection keeps
   * this package type-checking cleanly before that core change lands here.
   */
  const options = {
    dryRun,
    includeCollections,
    allowDefaultEmbedder,
    ...(resetPhases.length > 0 ? { resetPhases } : {}),
    ...(forceReimport ? { forceReimport: true } : {}),
  } as V1ImportOptions & {
    allowDefaultEmbedder?: boolean;
    resetPhases?: readonly string[];
    forceReimport?: boolean;
  };

  const summary = await ctx.engine.importV1Library(source, ctx.scopeId, ctx.identity, options);

  const warnings = [...summary.warnings];
  if (!dryRun) {
    if (embeddings.mode === "hash") {
      warnings.push(
        `no embedding endpoint was active for this invocation, so ${embedder.id} ` +
          `(${embedder.dim}-d) wrote the vectors of ${ctx.dbPath}; if the v1 library was ` +
          `embedded with a real model, re-run with --env-file <path> (or the matching ` +
          `CORTEX_EMBEDDING_* variables) so import and serve share one embedder space`,
      );
    }
    warnings.push(
      `import-v1 writes ${ctx.dbPath} directly — stop any running cortex serve daemon ` +
        `against the same DB before importing, and run with the same embedder env ` +
        `(--env-file) to avoid embedder_mismatch.`,
    );
  }

  const reembedHint = summary.embeddingCompatible
    ? undefined
    : "POST /v1/reembed on the daemon once the matching embedder env is active";
  const verification = {
    command: `cortex verify --dir ${ctx.dataDir}`,
    ...(reembedHint !== undefined ? { reembed: reembedHint } : {}),
  };

  const text = [
    `${dryRun ? "Dry run: " : "Imported "}${summary.evidenceCreated} evidence, ` +
      `${summary.beliefsCreated} beliefs, ${summary.relationsCreated} relations from ` +
      `${summary.sourcePath}` +
      (summary.skipped > 0 ? ` (${summary.skipped} skipped)` : ""),
    `  database : ${ctx.dbPath}`,
    `  embedder : ${embedder.id} (dim ${embedder.dim})`,
    `  tier     : ${tier}`,
    ...(warnings.length > 0 ? ["warnings:", ...warnings.map((w) => `- ${w}`)] : []),
    ...(summary.errors.length > 0 ? ["errors:", ...summary.errors.map((e) => `- ${e}`)] : []),
    `next: ${verification.command}` +
      (reembedHint !== undefined ? `; ${reembedHint}` : ""),
  ].join("\n");

  return {
    data: {
      command: "import-v1",
      ...summary,
      warnings,
      targetDb: ctx.dbPath,
      embedderId: embedder.id,
      embedderDim: embedder.dim,
      tier,
      allowDefaultEmbedder,
      ...(resetPhases.length > 0 ? { resetPhases } : {}),
      ...(forceReimport ? { forceReimport } : {}),
      verification,
    },
    text,
  };
}

/**
 * `cortex diagnose communities` — zero-LLM, read-only diagnostic for a scope's
 * migrated v1 checkpoints and stored community summaries. Never writes a row.
 */
function commandDiagnose(args: ParsedInvocation, ctx: CliContext): CommandOutcome {
  const subject = (args.positionals[0] ?? "").trim().toLowerCase();
  if (subject !== "communities") {
    throw new UsageError(
      `diagnose requires a subject (expected "communities"; got "${subject || "(none)"}")`,
    );
  }
  const minSize = integerFlag(args, "min-size");
  const diagnosis = ctx.engine.diagnoseCommunities(ctx.scopeId, {
    ...(minSize !== undefined ? { minCommunitySize: minSize } : {}),
  });
  const checkpoints = diagnosis.v1ImportCheckpoints.tablePresent
    ? `v1 checkpoints: ${diagnosis.v1ImportCheckpoints.checkpoints.length} row(s), skipped ${diagnosis.v1ImportCheckpoints.skippedCount}`
    : "v1 checkpoints: none (no import_checkpoints table)";
  const text = [
    `Community diagnosis for ${diagnosis.scopeId} (zero-LLM, read-only)`,
    `  summaries   : ${diagnosis.storedSummaries.total} total (v1-import ${diagnosis.storedSummaries.fromV1Import}, worker ${diagnosis.storedSummaries.fromWorker})`,
    `  detected    : ${diagnosis.detectedCommunities.total} total, ${diagnosis.detectedCommunities.eligibleCount} >= size ${diagnosis.minCommunitySize} (max ${diagnosis.detectedCommunities.sizeHistogram.maxSize})`,
    `  eligibility : ${diagnosis.eligibility.eligibleEvidenceCount}/${diagnosis.eligibility.activeEvidenceCount} active evidence eligible, ${diagnosis.eligibility.untrustedExternalCount} untrusted_external, ${diagnosis.eligibility.nonCoOccursRelationsCount} non-co_occurs relations`,
    `  ${checkpoints}`,
    `  likely causes: ${diagnosis.likelyCauses.length > 0 ? diagnosis.likelyCauses.join(", ") : "none"}`,
    `  next: ${diagnosis.recommendedAction}`,
  ].join("\n");
  return {
    data: { command: "diagnose", subcommand: "communities", ...diagnosis },
    text,
  };
}

// ---------------------------------------------------------------------------
// live peer sync and showcase launcher
// ---------------------------------------------------------------------------

const SYNC_DIRECTIONS = ["push", "pull", "both"] as const;
type SyncDirection = (typeof SYNC_DIRECTIONS)[number];

function normalizePeerUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UsageError("--peer must be an absolute http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UsageError("--peer must use http:// or https://");
  }
  return parsed.toString().replace(/\/+$/u, "");
}

function syncSummary(result: SyncImportResult): JsonObject {
  return {
    evidenceImported: result.evidenceImported,
    beliefsImported: result.beliefsImported,
    derivationsImported: result.derivationsImported,
    entitiesImported: result.entitiesImported,
    relationsImported: result.relationsImported,
    tombstonesImported: result.tombstonesImported,
    tombstoneBlocked: result.tombstoneBlocked,
    evidenceRetractedByTombstone: result.evidenceRetractedByTombstone,
    skipped: result.skipped,
    signatureValid: result.signatureValid,
  };
}

function syncLine(label: string, result: SyncImportResult): string {
  const propagated = result.tombstonesImported;
  const retracted = result.evidenceRetractedByTombstone.length;
  return (
    `  ${label}: ${result.evidenceImported} evidence, ${result.beliefsImported} beliefs, ` +
    `${result.entitiesImported} entities, ${result.relationsImported} relations, ` +
    `${result.derivationsImported} derivations; ${propagated} tombstones ` +
    `(${retracted} evidence retracted, ${result.tombstoneBlocked} blocked)` +
    (result.signatureValid ? "" : " [peer signature unverified]")
  );
}

async function peerJson(
  url: string,
  init: RequestInit,
  label: string,
): Promise<JsonObject> {
  let response: Response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    throw new CortexError(
      "sync.peer_unreachable",
      `cannot reach peer ${url}: ${(error as Error).message}`,
    );
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text.length > 0 ? (JSON.parse(text) as unknown) : {};
  } catch {
    throw new CortexError("sync.peer_invalid_json", `peer ${label} returned non-JSON`);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new CortexError("sync.peer_invalid_json", `peer ${label} returned a non-object`);
  }
  const record = body as JsonObject;
  if (!response.ok) {
    const message = textFrom(record["error"]) || `HTTP ${response.status}`;
    throw new CortexError(
      "sync.peer_error",
      `peer ${label} rejected the request: ${message}`,
    );
  }
  return record;
}

/** Stable replica id: explicit flag, machine id, else principal + key fingerprint. */
function replicaIdFor(args: ParsedInvocation, ctx: CliContext): string {
  return (
    flag(args, "replica-id", "replica") ??
    ctx.identity.machineId ??
    `${ctx.identity.principalId}#${ctx.identity.keyId.slice(0, 10)}`
  );
}

/** `s3://bucket/prefix` → bucket + optional prefix (no `/` trims). */
function parseS3Target(raw: string): { bucket: string; prefix?: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new UsageError("--s3 must be s3://bucket/prefix");
  }
  if (parsed.protocol !== "s3:") throw new UsageError("--s3 must be s3://bucket/prefix");
  const bucket = parsed.hostname || parsed.pathname.replace(/^\/+/, "").split("/")[0] || "";
  if (!bucket) throw new UsageError("--s3 must name a bucket, e.g. s3://my-bucket/cortex");
  const prefix = parsed.pathname.replace(/^\/+|\/+$/gu, "");
  return { bucket, ...(prefix ? { prefix } : {}) };
}

/** Build an S3 transport from the target URL plus `S3_*`/`AWS_*` env vars. */
function s3Transport(
  args: ParsedInvocation,
  ctx: CliContext,
  replicaId: string,
  scopeId: string,
): S3ObjectSyncTransport {
  const raw = flag(args, "s3");
  if (!raw) throw new UsageError("--s3 requires s3://bucket/prefix");
  const target = parseS3Target(raw);
  const env = ctx.env;
  const accessKeyId = env.S3_ACCESS_KEY_ID ?? env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.S3_SECRET_ACCESS_KEY ?? env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) {
    throw new UsageError(
      "--s3 requires S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY (or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY)",
    );
  }
  const sessionToken = env.S3_SESSION_TOKEN ?? env.AWS_SESSION_TOKEN;
  const endpoint = env.S3_ENDPOINT ?? env.AWS_ENDPOINT_URL;
  const region = env.S3_REGION ?? env.AWS_REGION;
  return new S3ObjectSyncTransport({
    bucket: target.bucket,
    accessKeyId,
    secretAccessKey,
    ...(sessionToken ? { sessionToken } : {}),
    ...(region ? { region } : {}),
    ...(endpoint ? { endpoint } : {}),
    prefix: target.prefix ?? env.S3_PREFIX ?? "cortex-sync",
    scopeId,
    replicaId,
  });
}

/**
 * `cortex sync --fs <dir>` / `--s3 <s3://…>` / `--peer <url>` — transport-driven
 * replication through `ReplicaSyncCoordinator`.
 *
 * The coordinator owns policy (residency, watermark cursors, deletion receipt
 * publication); each transport only moves signed bundles. `--require-receipts`
 * makes a tombstone without a signed receipt a hard cycle error.
 */
async function commandReplicaSync(
  args: ParsedInvocation,
  ctx: CliContext,
  direction: SyncDirection,
): Promise<CommandOutcome> {
  const scopeId = resolveScopeId(ctx.engine, flag(args, "scope") ?? ctx.scopeId, ctx.scopeId);
  const replicaId = replicaIdFor(args, ctx);
  const transports: SyncTransport[] = [];
  const fsDir = flag(args, "fs", "shared-dir", "shared");
  if (fsDir) {
    transports.push(
      new FilesystemSyncTransport({
        dir: resolve(fsDir),
        replicaId,
        scopeId,
        ...(flag(args, "region") ? { region: flag(args, "region") } : {}),
      }),
    );
  }
  const s3Raw = flag(args, "s3");
  if (s3Raw) transports.push(s3Transport(args, ctx, replicaId, scopeId));
  const peerRaw = flag(args, "peer", "remote", "hub");
  const apiKey = flag(args, "api-key", "apiKey") ?? ctx.env.CORTEX_API_KEY;
  if (peerRaw) {
    transports.push(
      new HttpPeerSyncTransport({
        baseUrl: normalizePeerUrl(peerRaw),
        replicaId,
        scopeId,
        ...(apiKey ? { apiKey } : {}),
      }),
    );
  }
  if (transports.length === 0) {
    throw new UsageError("sync requires --peer <url>, --fs <dir> or --s3 <s3://bucket/prefix>");
  }

  const regions = flag(args, "region")?.split(",").map((value) => value.trim()).filter(Boolean);
  const coordinator = new ReplicaSyncCoordinator({
    engine: ctx.engine,
    replicaId,
    scopeId,
    signer: ctx.identity,
    transports,
    direction,
    ...(bool(args, "require-receipts")
      ? { residency: { allowedRegions: regions && regions.length > 0 ? regions : ["*"], requireSignedReceipts: true } }
      : {}),
  });
  const results = await coordinator.run(direction);
  const tombstonesApplied = results.reduce((sum, result) => sum + result.tombstonesApplied, 0);
  const receiptsPublished = results.reduce((sum, result) => sum + result.receiptsPublished, 0);
  const errors = results.flatMap((result) => result.errors);
  const lines = [
    `Synced ${scopeId} as replica ${replicaId} (${direction}) through ${results.length} transport(s)`,
    ...results.map(syncRunLine),
  ];
  if (tombstonesApplied > 0) {
    lines.push(`  tombstones applied: ${tombstonesApplied}, signed receipts published: ${receiptsPublished}`);
  }
  if (errors.length > 0) lines.push(`  errors: ${errors.join("; ")}`);

  return {
    data: {
      command: "sync",
      scopeId,
      replicaId,
      direction,
      transports: results,
      tombstonesApplied,
      receiptsPublished,
      errors,
      synced: errors.length === 0,
    },
    text: lines.join("\n"),
    ...(errors.length > 0 ? { exitCode: 1 } : {}),
  };
}

function syncRunLine(result: SyncRunResult): string {
  return (
    `  ${result.transport} (${result.kind}/${result.region}): ` +
    `${result.pushed} pushed, ${result.pulled} pulled, ` +
    `${result.tombstonesApplied} tombstones, ${result.receiptsPublished} receipts published, ` +
    `${result.receiptsReceived} receipts received, watermark ${result.watermark}` +
    (result.errors.length > 0 ? ` [errors: ${result.errors.join("; ")}]` : "")
  );
}

/**
 * `cortex sync --peer <url>` — live bidirectional HTTP replication.
 *
 * Push: export the local scope as a signed `SyncBundle` and POST it to the
 * peer's `/v1/sync/import` (tombstones included, so deletions cascade).
 * Pull: GET the peer's `/v1/sync/export` and import it locally. Both legs
 * verify Ed25519 bundle/record signatures whenever the peer principal is
 * known, and pin a peer key on first contact.
 */
async function commandSync(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  const peerRaw = flag(args, "peer", "remote", "hub") ?? textFrom(stdin["peer"]);
  const fsRaw = flag(args, "fs", "shared-dir", "shared");
  const s3Raw = flag(args, "s3");
  if (!peerRaw && !fsRaw && !s3Raw) {
    throw new UsageError("sync requires --peer <http://host:port>, --fs <sharedDir> or --s3 <s3://bucket/prefix>");
  }
  const rawDirection = (flag(args, "direction") ?? "both").toLowerCase();
  if (!SYNC_DIRECTIONS.includes(rawDirection as SyncDirection)) {
    throw new UsageError("--direction must be push, pull or both");
  }
  const direction = rawDirection as SyncDirection;
  if (fsRaw || s3Raw) return commandReplicaSync(args, ctx, direction);
  if (!peerRaw) throw new UsageError("sync requires --peer <http://host:port>");
  const peer = normalizePeerUrl(peerRaw);
  const scopeId = resolveScopeId(
    ctx.engine,
    flag(args, "scope") ?? ctx.scopeId,
    ctx.scopeId,
  );
  const sinceSeq = Math.max(0, integerFlag(args, "since-seq") ?? 0);
  const apiKey = flag(args, "api-key", "apiKey") ?? ctx.env.CORTEX_API_KEY;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json",
    ...(apiKey ? { "x-api-key": apiKey } : {}),
  };

  let pushed: SyncImportResult | undefined;
  let pulled: SyncImportResult | undefined;

  if (direction === "push" || direction === "both") {
    const bundle: SyncBundle = ctx.engine.exportSyncBundle(scopeId, sinceSeq, ctx.identity);
    const body = await peerJson(
      `${peer}/v1/sync/import`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          ...bundle,
          exporter: syncExporterDescriptor(ctx.identity),
        }),
      },
      "/v1/sync/import",
    );
    pushed = body as unknown as SyncImportResult;
  }

  if (direction === "pull" || direction === "both") {
    const query = `scope=${encodeURIComponent(scopeId)}&sinceSeq=${sinceSeq}`;
    const body = await peerJson(
      `${peer}/v1/sync/export?${query}`,
      { method: "GET", headers },
      "/v1/sync/export",
    );
    const bundle = coerceSyncBundle(body);
    registerSyncExporter(ctx.engine, bundle, body["exporter"]);
    pulled = await ctx.engine.importSyncBundle(bundle, ctx.identity);
  }

  const lines = [`Synced ${scopeId} with ${peer} (${direction})`];
  if (pushed) lines.push(syncLine("pushed", pushed));
  if (pulled) lines.push(syncLine("pulled", pulled));
  const tombstonesPropagated =
    (pushed?.tombstonesImported ?? 0) + (pulled?.tombstonesImported ?? 0);
  if (tombstonesPropagated > 0) {
    lines.push(`  tombstones propagated: ${tombstonesPropagated}`);
  }

  return {
    data: {
      command: "sync",
      peer,
      scopeId,
      direction,
      sinceSeq,
      pushed: pushed ? syncSummary(pushed) : null,
      pulled: pulled ? syncSummary(pulled) : null,
      tombstonesPropagated,
      signaturesValid: [pushed, pulled]
        .filter((result): result is SyncImportResult => Boolean(result))
        .every((result) => result.signatureValid),
    },
    text: lines.join("\n"),
  };
}

function showcaseSample(
  baseUrl: string,
  curatorToken: string,
  seed: ShowcaseSeedSummary,
): { curl: string[]; mcp: string[]; approve?: string[] } {
  const scope = seed.scopeId;
  const curl = [
    `curl -s ${baseUrl}/health`,
    `curl -s -X POST ${baseUrl}/v1/recall -H 'content-type: application/json' ` +
      `-d '{"scope":"${scope}","query":"Aurora failover runbook"}'`,
    `curl -s ${baseUrl}/v1/curator/pending?scope=${encodeURIComponent(scope)} ` +
      `-H 'X-Curator-Token: ${curatorToken}'`,
    `curl -s -X GET '${baseUrl}/v1/sync/export?scope=${encodeURIComponent(scope)}' ` +
      `-H 'X-API-Key: <your-api-key>'`,
  ];
  const mcp = [
    `curl -s -X POST ${baseUrl}/mcp -H 'content-type: application/json' ` +
      `-d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'`,
    `curl -s -X POST ${baseUrl}/mcp -H 'content-type: application/json' ` +
      `-d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"cortex_recall","arguments":{"query":"deploy freeze"}}}'`,
  ];
  const approve = seed.approvalSample
    ? [
        `curl -s -X POST ${baseUrl}/v1/approve -H 'content-type: application/json' ` +
          `-H 'X-Curator-Token: ${curatorToken}' ` +
          `-d '{"beliefId":"${seed.approvalSample.beliefId}","payloadHash":"${seed.approvalSample.payloadHash}"}'`,
      ]
    : [];
  return { curl, mcp, ...(approve.length > 0 ? { approve } : {}) };
}

function showcaseText(
  dataDir: string,
  baseUrl: string | null,
  curatorToken: string,
  seed: ShowcaseSeedSummary,
  sample: { curl: string[]; mcp: string[]; approve?: string[] },
): string {
  const lines = [
    `Cortex showcase ${seed.seeded ? "seeded" : "already seeded"} at ${dataDir}`,
    baseUrl
      ? `  Inspector UI : ${baseUrl}/ui`
      : `  Seed only    : start the daemon with \`cortex serve --dir ${dataDir}\``,
    ...(baseUrl
      ? [
          `  MCP endpoint : ${baseUrl}/mcp (streamable HTTP)`,
          `  Curator token: ${curatorToken}`,
        ]
      : [`  Curator token: ${curatorToken}`]),
    `  Scope        : ${seed.scopeId} — ${seed.scopeName}`,
    `  Graph        : ${seed.evidenceCount} evidence, ${seed.beliefCount} beliefs ` +
      `(${seed.contested} contested), ${seed.entityCount} entities, ` +
      `${seed.relationCount} relations, ${seed.derivationCount} derivations`,
    `  Curator queue: ${seed.pending.total} pending ` +
      `(${seed.pending.proposed} proposed, ${seed.pending.corroborated} corroborated, ` +
      `${seed.pending.contested} contested)`,
    `  Coordination : ${seed.watches} watches, ${seed.intents} intents, ` +
      `${seed.handoffs} handoffs, ${seed.workOrders} work orders`,
    `  Languages    : ${seed.languages.join(", ").toUpperCase()}`,
    `  Audit chain  : ${seed.audit.ok ? "OK" : "FAILED"} ` +
      `(${seed.audit.auditEntries} entries, head ${seed.audit.headHash.slice(0, 16)}…)`,
  ];
  if (baseUrl) {
    lines.push("", "Try it:");
    for (const command of sample.curl) lines.push(`  ${command}`);
    for (const command of sample.mcp) lines.push(`  ${command}`);
    if (sample.approve) {
      lines.push("", "Approve the pending contested claim (off-agent curator):");
      for (const command of sample.approve) lines.push(`  ${command}`);
    }
  }
  return lines.join("\n");
}

/**
 * `cortex showcase` — one command from an empty directory to a clickable,
 * pre-seeded institutional swarm with a live Inspector and curator queue.
 */
async function commandShowcase(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  io: CliRunIO,
  wantsJson: boolean,
): Promise<CommandOutcome> {
  const workshopMode =
    bool(args, "workshop") ||
    args.positionals[0] === "workshop" ||
    args.positionals[0] === "workshop-showcase";
  if (workshopMode) {
    const tokens: string[] = ["showcase"];
    for (const positional of args.positionals) tokens.push(positional);
    for (const name of args.booleans) tokens.push(`--${name}`);
    for (const [name, values] of args.flags) {
      for (const value of values) tokens.push(`--${name}`, value);
    }
    const outcome = await runWorkshopShowcaseCommand(tokens, { env });
    return {
      exitCode: outcome.exitCode,
      data: outcome.data,
      text: outcome.text,
    };
  }
  const explicitDir = flag(args, "dir", "data-dir") ?? env.CORTEX_SHOWCASE_DIR;
  const dataDir = explicitDir
    ? resolveDataDir(explicitDir, env)
    : join(homedir(), ".cortex-showcase");
  const ctx = openCliContext({ dataDir, env });
  const curatorId = flag(args, "curator-id") ?? env.CORTEX_CURATOR_ID ?? "human:curator";
  const curator = loadOrCreateCuratorKeypair(ctx.dataDir, {
    principalId: curatorId,
    kind: "curator",
  });
  const seed = await seedShowcase({
    engine: ctx.engine,
    identity: ctx.identity,
    curator,
  });
  const curatorToken =
    flag(args, "curator-token") ?? env.CORTEX_CURATOR_TOKEN ?? randomBytes(24).toString("hex");

  if (bool(args, "seed-only")) {
    const expectedUrl = `http://${flag(args, "host") ?? "127.0.0.1"}:${
      integerFlag(args, "port") ?? 8787
    }`;
    const sample = showcaseSample(expectedUrl, curatorToken, seed);
    return {
      data: {
        command: "showcase",
        mode: "seed-only",
        running: false,
        dataDir: ctx.dataDir,
        dbPath: ctx.dbPath,
        url: null,
        ui: null,
        curatorId: curator.principalId,
        curatorToken,
        seed,
        sample,
      },
      text: showcaseText(ctx.dataDir, null, curatorToken, seed, sample),
    };
  }

  const port = integerFlag(args, "port") ?? 8787;
  const host = flag(args, "host") ?? "127.0.0.1";
  const apiKey = flag(args, "api-key", "apiKey") ?? env.CORTEX_API_KEY;
  /**
   * `cortex showcase` runs a real HTTP daemon too, so it must not silently bind
   * a non-loopback address keyless: same guard, same `--insecure-bind` opt-in.
   */
  const bindSafety = (() => {
    try {
      return assertSafeBind({
        host,
        authEnforced: bindAuthEnforced({
          ...(apiKey ? { apiKey } : {}),
          env,
          keyStore: new ApiKeyStore(ctx.engine.db),
        }),
        ...(bool(args, "insecure-bind") ? { insecureBind: true } : {}),
      });
    } catch (error) {
      ctx.close();
      throw error;
    }
  })();
  if (bindSafety.warning !== undefined) {
    io.stderr?.(`cortex: warning: ${bindSafety.warning}\n`);
  }
  const server = createCortexHttpServer(ctx.engine, ctx.identity, {
    ...(apiKey ? { apiKey } : {}),
    curatorToken,
    curatorSigner: curator,
    defaultScopeId: SHOWCASE_ORG_SCOPE_ID,
    dataDir: ctx.dataDir,
    port,
    host,
    onRequest: bool(args, "quiet")
      ? undefined
      : (info) => {
          io.stderr?.(`${info.method} ${info.path} ${info.status} ${info.elapsedMs}ms\n`);
        },
  });
  const info = await server.listen(port, host);
  const sample = showcaseSample(info.url, curatorToken, seed);
  const body = {
    command: "showcase",
    mode: "serve",
    running: true,
    dataDir: ctx.dataDir,
    dbPath: ctx.dbPath,
    url: info.url,
    ui: `${info.url}/ui`,
    mcp: `${info.url}/mcp`,
    curatorId: curator.principalId,
    curatorToken,
    apiKeyRequired: Boolean(apiKey),
    seed,
    sample,
  };
  io.stdout?.(
    wantsJson ? `${JSON.stringify({ success: true, ...body })}\n` : `${showcaseText(ctx.dataDir, info.url, curatorToken, seed, sample)}\n`,
  );
  await new Promise<void>((resolvePromise) => {
    const shutdown = (): void => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void server.close().finally(() => resolvePromise());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return { data: { ...body }, text: "", silent: true };
}

// ---------------------------------------------------------------------------
// curator approval, swarm worker and feeders
// ---------------------------------------------------------------------------

/**
 * `cortex approve <beliefId>` — off-agent human approval.
 *
 * Loads (or generates once) the separate curator keypair at
 * `<dataDir>/curator.json`, binds the approval to the belief's exact
 * `payloadHash`, and appends a signed `belief.approve` audit entry. The agent
 * identity is never used as the approver.
 */
async function commandApprove(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  const beliefId =
    args.positionals[0] ??
    flag(args, "belief", "belief-id") ??
    (textFrom(stdin["beliefId"]) || textFrom(stdin["belief_id"]) || undefined);
  if (!beliefId) throw new UsageError("approve requires <beliefId>");
  const curatorId =
    flag(args, "curator-id", "curatorId") ??
    ctx.env.CORTEX_CURATOR_ID?.trim() ??
    "human:curator";

  const belief = ctx.engine.getBelief(beliefId);
  if (!belief) throw new CortexError("belief.not_found", `belief ${beliefId} does not exist`);
  const curator = loadOrCreateCuratorKeypair(ctx.dataDir, {
    principalId: curatorId,
    kind: "curator",
  });
  ctx.engine.registerPrincipal(curator);
  const approved = ctx.engine.approveBelief(beliefId, belief.payloadHash, curator);
  return {
    data: {
      command: "approve",
      beliefId,
      scopeId: belief.scopeId,
      standing: approved.belief.standing,
      approvedBy: approved.approvedBy,
      payloadHash: belief.payloadHash,
      auditHash: approved.auditHash,
    },
    text: `Approved ${beliefId} by ${approved.approvedBy} → standing=${approved.belief.standing}`,
  };
}

/**
 * `cortex worker` — run one bounded swarm-compiler pass over governed work
 * orders using the env-configured builder model (`CORTEX_BUILDER_*`).
 */
async function commandWorker(
  args: ParsedInvocation,
  ctx: CliContext,
): Promise<CommandOutcome> {
  if (bool(args, "learning")) {
    const limit = integerFlag(args, "max-orders") ?? 20;
    const summary = await ctx.engine.drainLearningIntents(ctx.scopeId, limit, ctx.identity);
    return {
      data: { command: "worker", learning: true, ...summary },
      text:
        `Worker learning drain in ${ctx.scopeId}: ${summary.processed} processed, ` +
        `${summary.proposed} proposed, ${summary.failed.length} failed, ` +
        `${summary.skipped} skipped (limit ${summary.limit}, no model)`,
    };
  }
  const builder = ctx.models.builderLlm;
  if (!builder) {
    throw new UsageError(
      "cortex worker requires CORTEX_BUILDER_BASE_URL and CORTEX_BUILDER_MODEL " +
        "(optionally CORTEX_BUILDER_API_KEY); unset means Tier 0 with no builder model",
    );
  }
  const llm = new OpenAICompatibleCompilerClient({
    baseUrl: builder.baseUrl,
    model: builder.model,
    ...(builder.apiKey ? { apiKey: builder.apiKey } : {}),
    endpointLabel: builder.endpointLabel,
  });
  const worker = new SwarmCompilerWorker({
    engine: ctx.engine,
    signer: ctx.identity,
    llm,
    scopeId: ctx.scopeId,
    concurrency: integerFlag(args, "concurrency") ?? 2,
    maxTokensPerRun: integerFlag(args, "max-tokens") ?? 50_000,
    maxOrdersPerRun: integerFlag(args, "max-orders") ?? 20,
  });
  const summary = await worker.runOnce();
  return {
    data: { command: "worker", ...summary },
    text:
      `Worker ${summary.stopReason} in ${ctx.scopeId}: ${summary.processed} orders, ` +
      `${summary.beliefsCreated} beliefs, ${summary.tokensUsed} tokens ` +
      `(model ${summary.builderModel} @ ${summary.builderEndpoint})`,
  };
}

function formatFolderStats(stats: {
  root: string;
  filesScanned: number;
  chunksAdded: number;
  chunksForgotten: number;
  workOrdersCreated: number;
  elapsedMs: number;
}): string {
  return (
    `Synced ${stats.root}: ${stats.chunksAdded} chunks added, ` +
    `${stats.chunksForgotten} forgotten (${stats.filesScanned} files scanned, ` +
    `${stats.workOrdersCreated} work orders, ${stats.elapsedMs}ms)`
  );
}

function formatGitStats(stats: {
  repoDir: string;
  repoName: string;
  commit: string | null;
  initialSync: boolean;
  commitUnchanged: boolean;
  filesScanned: number;
  chunksAdded: number;
  chunksForgotten: number;
  workOrdersCreated: number;
  elapsedMs: number;
}): string {
  const commit = stats.commit ? stats.commit.slice(0, 12) : "no-commit";
  const mode = stats.initialSync
    ? "initial"
    : stats.commitUnchanged
      ? "unchanged"
      : "delta";
  return (
    `Synced git://${stats.repoName}@${commit} (${mode}): ${stats.chunksAdded} chunks added, ` +
    `${stats.chunksForgotten} forgotten (${stats.filesScanned} files, ` +
    `${stats.workOrdersCreated} work orders, ${stats.elapsedMs}ms)`
  );
}

/** Files above this many Markdown characters are always chunked. */
const INGEST_FILE_CHUNK_THRESHOLD = 2000;

/**
 * `cortex ingest-file <filePath>` — parse one institutional document into
 * clean Markdown, chunk it structurally, and record every chunk as signed
 * Evidence in ONE atomic batch (one embedding pass, one transaction).
 *
 * Formats are delegated to `@mocaos/cortex-parsers` (HTML, CSV/TSV, DOCX,
 * PPTX, EPUB, PDF, JSON/YAML, Markdown, plain text). `DOCLING_SERVICE_URL`
 * opts scanned PDFs into the Docling sidecar; everything else is local.
 */
function resolvedDoclingUrl(env: Record<string, string | undefined>): string {
  return (env.DOCLING_SERVICE_URL ?? "").trim();
}

const MAX_CLI_STRUCTURED_EXTRACT_BYTES = 1_048_576;

/** Structured document + immutable revision fields attached to ingested evidence. */
function structuredFieldsForParsed(
  parsed: ParsedDocument,
  filename: string,
  sourceUri: string,
): Record<string, unknown> {
  const existingStructured = parsed.metadata["structuredDocument"];
  const structuredDocument =
    existingStructured !== undefined
      ? existingStructured
      : parsed.byteLength <= MAX_CLI_STRUCTURED_EXTRACT_BYTES &&
          (parsed.format === "markdown" || parsed.format === "text" || parsed.format === "html")
        ? extractStructuredDocument({
            format: parsed.format === "html" ? "html" : parsed.format,
            filename,
            sourceUri,
            content: parsed.markdown,
          })
        : undefined;
  const revisionHash =
    typeof parsed.metadata["revisionHash"] === "string"
      ? (parsed.metadata["revisionHash"] as string)
      : parsed.sha256;
  return {
    ...(structuredDocument !== undefined
      ? {
          structuredDocumentSchema:
            typeof parsed.metadata["structuredDocumentSchema"] === "string"
              ? parsed.metadata["structuredDocumentSchema"]
              : STRUCTURED_DOCUMENT_SCHEMA,
          structuredDocument,
        }
      : {}),
    revision: parsed.sha256,
    revisionHash,
    ...(parsed.metadata["immutableRevision"] !== undefined
      ? { immutableRevision: parsed.metadata["immutableRevision"] }
      : {}),
  };
}

/** Route-independent normalized p77 ingest identity metadata for one chunk. */
function p77IngestMetadataFields(input: {
  parsed: ParsedDocument;
  filename: string;
  sourceUri: string;
  scopeId: string;
  route: IngestRouteKind;
  chunkIndex: number;
  locatorCoordinates?: Record<string, unknown> | null;
}): Record<string, unknown> {
  const revisionHash =
    typeof input.parsed.metadata["revisionHash"] === "string"
      ? (input.parsed.metadata["revisionHash"] as string)
      : input.parsed.sha256;
  const baseName = input.filename.split("/").pop() ?? input.filename;
  const envelope = normalizeStructuredIngestMetadata({
    route: input.route,
    scopeId: input.scopeId,
    sourceId: baseName,
    sourceUri: input.sourceUri,
    revisionHash,
    chunkIndex: input.chunkIndex,
    locatorCoordinates: input.locatorCoordinates ?? null,
  });
  return {
    p77IngestSchema: P77_INGEST_METADATA_SCHEMA,
    ingestMetadata: envelope,
    ingestEnvelope: envelope,
    idempotencyKey: envelope.idempotencyKey,
    ingestIdempotencyKey: envelope.idempotencyKey,
  };
}

async function commandIngestFile(
  args: ParsedInvocation,
  ctx: CliContext,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const fileArg = args.positionals[0] ?? flag(args, "file", "file-path", "path");
  if (!fileArg) throw new UsageError("ingest-file requires <filePath>");
  const filePath = resolve(fileArg);
  let bytes: Uint8Array;
  try {
    bytes = readFileSync(filePath);
  } catch (error) {
    throw new UsageError(
      `ingest-file cannot read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const filename = basename(filePath);
  const wantOcr = bool(args, "ocr");
  const ocrConfig = resolveOcrRoleForCli(ctx.env, wantOcr);
  const doclingUrl = resolvedDoclingUrl(ctx.env);
  const parsed = await parseDocument(bytes, filename, {
    doclingUrl,
    ...(wantOcr
      ? { allowLocalOcr: true, ocrConfig: ocrConfig ?? false }
      : { ocrConfig: false }),
  });
  const sourceUri = `file://${filePath}`;
  const chunked = bool(args, "chunk") || parsed.markdown.length > INGEST_FILE_CHUNK_THRESHOLD;
  const baseMetadata: Record<string, unknown> = {
    kind: "document",
    title: parsed.title,
    format: parsed.format,
    filename,
    byteLength: parsed.byteLength,
    sha256: parsed.sha256,
    warnings: parsed.warnings,
    ...structuredFieldsForParsed(parsed, filename, sourceUri),
    ...(parsed.format === "pdf" ? pickSafePdfOcrMetadata(parsed.metadata) : {}),
  };
  const chunks = chunked
    ? chunkMarkdown(sourceUri, parsed.markdown, { maxChars: INGEST_FILE_CHUNK_THRESHOLD })
    : [];
  const inputs: EvidenceInput[] =
    chunks.length > 0
      ? chunks.map((chunk, index) => ({
          scopeId: ctx.scopeId,
          content: chunk.context,
          sourceUri,
          sourceClass: "local_document",
          metadata: {
            ...baseMetadata,
            ...p77IngestMetadataFields({
              parsed,
              filename,
              sourceUri,
              scopeId: ctx.scopeId,
              route: "file",
              chunkIndex: index,
              locatorCoordinates: {
                headingPath: chunk.headingPath,
                startLine: chunk.startLine,
                endLine: chunk.endLine,
              },
            }),
            chunkId: chunk.id,
            headingPath: chunk.headingPath,
            heading: chunk.headingPath[chunk.headingPath.length - 1] ?? "",
            startLine: chunk.startLine,
            endLine: chunk.endLine,
            contentHash: chunk.contentHash,
          },
        }))
      : [
          {
            scopeId: ctx.scopeId,
            content: parsed.markdown,
            sourceUri,
            sourceClass: "local_document",
            metadata: {
              ...baseMetadata,
              ...p77IngestMetadataFields({
                parsed,
                filename,
                sourceUri,
                scopeId: ctx.scopeId,
                route: "file",
                chunkIndex: 0,
                locatorCoordinates: null,
              }),
            },
          },
        ];
  if (inputs.every((input) => input.content.trim().length === 0)) {
    throw new CortexError("evidence.empty", `${filename} produced no readable text`);
  }

  const batch = await ctx.engine.recordEvidenceBatch(inputs, ctx.identity);
  let workOrdersCreated = 0;
  if (bool(args, "work-orders")) {
    for (const record of batch.records) {
      ctx.engine.createWorkOrder(
        {
          scopeId: ctx.scopeId,
          kind: "extract_graph",
          operation: {
            evidenceId: record.id,
            sourceUri,
            title: parsed.title,
            format: parsed.format,
          },
        },
        ctx.identity,
      );
      workOrdersCreated += 1;
    }
  }

  const evidenceIds = batch.records.map((record) => record.id);
  const lines = [
    `Ingested ${parsed.title} (${parsed.format}, ${byteLengthLabel(parsed.byteLength)}) ` +
      `into ${ctx.scopeId}: ${evidenceIds.length} evidence recorded` +
      (chunked ? ` in ${inputs.length} chunk(s)` : "") +
      (batch.duplicates.length > 0 ? `, ${batch.duplicates.length} deduplicated` : "") +
      (batch.blocked.length > 0 ? `, ${batch.blocked.length} tombstone-blocked` : "") +
      (workOrdersCreated > 0 ? `, ${workOrdersCreated} work orders` : ""),
  ];
  if (parsed.warnings.length > 0) lines.push(`warnings: ${parsed.warnings.join("; ")}`);

  return {
    data: {
      command: "ingest-file",
      scopeId: ctx.scopeId,
      filePath,
      sourceUri,
      title: parsed.title,
      format: parsed.format,
      byteLength: parsed.byteLength,
      sha256: parsed.sha256,
      chunked,
      chunks: inputs.length,
      evidenceIds,
      duplicates: batch.duplicates.map((record) => record.id),
      blocked: batch.blocked.length,
      embedBatches: batch.embedBatches,
      workOrdersCreated,
      warnings: parsed.warnings,
      ...(parsed.format === "pdf" ? pickSafePdfOcrMetadata(parsed.metadata) : {}),
    },
    text: lines.join("\n"),
  };
}

function byteLengthLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Document extensions `cortex ingest-dir` imports, derived from the parser router. */
const INGEST_DIR_EXTENSIONS: ReadonlySet<string> = new Set([
  ...SUPPORTED_DOCUMENT_EXTENSIONS,
  "rst",
]);

/** Directories skipped while walking an import tree (and inside an archive). */
const INGEST_DIR_SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".cortex",
  ".next",
  "dist",
  "node_modules",
]);

/** `recordEvidenceBatch()` group size used by `ingest-dir`. */
const INGEST_DIR_BATCH_SIZE = 100;

/** Default files per daemon ingest batch. */
const INGEST_DIR_REMOTE_BATCH_FILES = 20;

/** Default bytes per daemon ingest batch (a single bigger file rides alone). */
const INGEST_DIR_REMOTE_BATCH_BYTES = 10_000_000;

/** Ceiling used when a daemon advertises no `ingest.maxFileBytes`. */
const INGEST_DIR_REMOTE_MAX_FILE_BYTES = DEFAULT_MAX_BYTES;

/** Default idle window for one remote batch to make progress (30 minutes). */
const INGEST_DIR_REMOTE_POLL_TIMEOUT_MS = 30 * 60_000;

/** Poll cadence while a daemon ingest/vision job runs. */
const REMOTE_POLL_INTERVAL_MS = 100;

/**
 * Resolve `--job-timeout-ms` (`--poll-timeout-ms`) for daemon job polling.
 *
 * Explicitly passing `0` or a negative value is a usage error; positive values
 * below 100 ms clamp to the 100 ms floor. Absent means the 30 minute default.
 */
function resolveRemoteJobTimeoutMs(
  args: ParsedInvocation,
  fallback = INGEST_DIR_REMOTE_POLL_TIMEOUT_MS,
): number {
  const explicit =
    integerFlag(args, "job-timeout-ms") ?? integerFlag(args, "poll-timeout-ms");
  if (explicit === undefined) return fallback;
  if (explicit <= 0) throw new UsageError("--job-timeout-ms must be a positive integer (ms)");
  return Math.max(100, explicit);
}

/** Lowercased extension without the dot; `""` when the name has none. */
function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** UTF-8 encoder for locally parsed Markdown parts. */
const utf8Encoder = new TextEncoder();

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, Math.max(0, ms));
  });
}

/**
 * Recursively collect importable files under `root`, sorted for a
 * deterministic sync order. Symlinks and hidden directories are skipped.
 */
export function collectIngestDirFiles(root: string): string[] {
  const files: string[] = [];
  const visit = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".") || INGEST_DIR_SKIP_DIRS.has(entry.name)) continue;
        visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const extension = extensionOf(entry.name);
      if (extension.length === 0) continue;
      if (!INGEST_DIR_EXTENSIONS.has(extension)) continue;
      files.push(full);
    }
  };
  visit(root);
  files.sort();
  return files;
}

interface IngestDirFailure {
  path: string;
  error: string;
  /** Stable machine code (`pdf.no_extractable_text`, `payload_too_large`, …). */
  code?: string;
}

/** One central-directory record; the entry data is still on disk. */
interface StreamingZipEntry {
  name: string;
  /** 0 = stored, 8 = deflate. */
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

interface StreamingZipDirectory {
  entries: StreamingZipEntry[];
  warnings: string[];
}

/** One importable file, from a directory walk or from an archive entry. */
interface IngestSourceFile {
  /** Normalized path inside the tree/archive (forward slashes). */
  relativePath: string;
  /** Path reported in failures and duplicate reports. */
  displayPath: string;
  filename: string;
  /** Absolute path on disk, for a directory walk. */
  filePath?: string;
  /** Archive the entry lives in, for a `.zip` corpus. */
  archivePath?: string;
  /** Central-directory record to inflate on demand. */
  zipEntry?: StreamingZipEntry;
  byteLength: number;
}

interface IngestSource {
  /** The directory walked, or the archive file itself. */
  dirPath: string;
  zipPath?: string;
  files: IngestSourceFile[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// streaming ZIP reader
//
// A real v1 export (`documents-216-files.zip`) is hundreds of megabytes, so the
// whole archive must never be read into RAM: this reader walks the EOCD, the
// (ZIP64) central directory and then inflates exactly one entry at a time, with
// a hard `DEFAULT_MAX_BYTES` ceiling per entry. Metadata-only listing means
// v1-export detection costs one central directory read, never a full inflate.
// ---------------------------------------------------------------------------

const ZIP_SIG_EOCD = 0x06054b50;
const ZIP_SIG_EOCD64 = 0x06064b50;
const ZIP_SIG_EOCD64_LOCATOR = 0x07064b50;
const ZIP_SIG_CENTRAL = 0x02014b50;
const ZIP_SIG_LOCAL = 0x04034b50;
const ZIP64_EXTRA_ID = 0x0001;
const ZIP64_SENTINEL_32 = 0xffffffff;
const ZIP_SENTINEL_16 = 0xffff;
const ZIP_EOCD_BYTES = 22;
const ZIP_CENTRAL_HEADER_BYTES = 46;
const ZIP_LOCAL_HEADER_BYTES = 30;
const ZIP64_LOCATOR_BYTES = 20;
const ZIP64_EOCD_BYTES = 56;
/** Hostile central directories stay bounded; real ones are tiny metadata. */
const ZIP_MAX_DIRECTORY_BYTES = 64 * 1024 * 1024;
/** One entry may never inflate past the parser router's own ceiling. */
const ZIP_MAX_OUTPUT_BYTES = DEFAULT_MAX_BYTES;

/** Read exactly `length` bytes at `position` (short at EOF, never throws). */
function readAt(fd: number, position: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const read = readSync(fd, buffer, 0, length, position);
  return read === length ? buffer : buffer.subarray(0, Math.max(0, read));
}

function zipU16(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 2 > bytes.length) return undefined;
  return (bytes[offset] as number) | ((bytes[offset + 1] as number) << 8);
}

function zipU32(bytes: Uint8Array, offset: number): number | undefined {
  if (offset < 0 || offset + 4 > bytes.length) return undefined;
  return (
    ((bytes[offset] as number) |
      ((bytes[offset + 1] as number) << 8) |
      ((bytes[offset + 2] as number) << 16) |
      ((bytes[offset + 3] as number) << 24)) >>>
    0
  );
}

function zipU64(bytes: Uint8Array, offset: number): number | undefined {
  const low = zipU32(bytes, offset);
  const high = zipU32(bytes, offset + 4);
  if (low === undefined || high === undefined) return undefined;
  return high * 0x1_0000_0000 + low;
}

function isZipMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

/** True when `path` is a regular file whose bytes are (or claim to be) a ZIP. */
function looksLikeZipArchive(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
  } catch {
    return false;
  }
  if (extensionOf(path) === "zip") return true;
  // A DOCX/PPTX/XLSX/EPUB is a ZIP too, but it is one *document*, not a corpus.
  if (["docx", "pptx", "xlsx", "epub"].includes(extensionOf(path))) return false;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = readAt(fd, 0, 4);
    return isZipMagic(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Offset of the end-of-central-directory record, scanned from the tail. */
function findZipEocd(fd: number, fileSize: number): number | undefined {
  const tailLength = Math.min(fileSize, ZIP_EOCD_BYTES + 0xffff);
  if (tailLength < ZIP_EOCD_BYTES) return undefined;
  const tailStart = fileSize - tailLength;
  const tail = readAt(fd, tailStart, tailLength);
  for (let index = tail.length - ZIP_EOCD_BYTES; index >= 0; index -= 1) {
    if (zipU32(tail, index) === ZIP_SIG_EOCD) return tailStart + index;
  }
  return undefined;
}

interface ZipDirectoryLocation {
  entryCount: number;
  directoryOffset: number;
  directorySize: number;
}

/** Locate the central directory, following ZIP64 when the classic fields saturate. */
function locateZipDirectory(fd: number, fileSize: number): ZipDirectoryLocation | undefined {
  const eocdOffset = findZipEocd(fd, fileSize);
  if (eocdOffset === undefined) return undefined;
  const eocd = readAt(fd, eocdOffset, ZIP_EOCD_BYTES);
  let entryCount = zipU16(eocd, 10) ?? 0;
  let directorySize = zipU32(eocd, 12) ?? 0;
  let directoryOffset = zipU32(eocd, 16) ?? 0;

  if (
    entryCount === ZIP_SENTINEL_16 ||
    directorySize === ZIP64_SENTINEL_32 ||
    directoryOffset === ZIP64_SENTINEL_32
  ) {
    const locatorOffset = eocdOffset - ZIP64_LOCATOR_BYTES;
    if (locatorOffset >= 0) {
      const locator = readAt(fd, locatorOffset, ZIP64_LOCATOR_BYTES);
      if (zipU32(locator, 0) === ZIP_SIG_EOCD64_LOCATOR) {
        const recordOffset = zipU64(locator, 8);
        if (recordOffset !== undefined && recordOffset + ZIP64_EOCD_BYTES <= fileSize) {
          const record = readAt(fd, recordOffset, ZIP64_EOCD_BYTES);
          if (zipU32(record, 0) === ZIP_SIG_EOCD64) {
            entryCount = zipU64(record, 32) ?? entryCount;
            directorySize = zipU64(record, 40) ?? directorySize;
            directoryOffset = zipU64(record, 48) ?? directoryOffset;
          }
        }
      }
    }
  }

  if (directoryOffset < 0 || directoryOffset >= fileSize) return undefined;
  const boundedSize = Math.min(directorySize, fileSize - directoryOffset, ZIP_MAX_DIRECTORY_BYTES);
  return { entryCount, directoryOffset, directorySize: boundedSize };
}

/**
 * List every file entry of an archive from its central directory.
 *
 * Nothing is inflated here: a 915 MB corpus costs one metadata read. Unsafe
 * names go through `normalizeArchivePath()` (zip-slip refusal, Windows drive
 * letters rejected) and are skipped with a warning instead of silently renamed.
 */
function readStreamingZipDirectory(path: string): StreamingZipDirectory {
  const warnings: string[] = [];
  const entries: StreamingZipEntry[] = [];
  const fileSize = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const location = locateZipDirectory(fd, fileSize);
    if (location === undefined) {
      return { entries, warnings: ["ZIP end-of-central-directory record not found"] };
    }
    const directory = readAt(fd, location.directoryOffset, location.directorySize);
    let cursor = 0;
    let parsedRecords = 0;
    while (cursor + ZIP_CENTRAL_HEADER_BYTES <= directory.length) {
      if (parsedRecords >= location.entryCount) break;
      if (zipU32(directory, cursor) !== ZIP_SIG_CENTRAL) break;
      const method = zipU16(directory, cursor + 10) ?? 0;
      let compressedSize = zipU32(directory, cursor + 20) ?? 0;
      let uncompressedSize = zipU32(directory, cursor + 24) ?? 0;
      let localHeaderOffset = zipU32(directory, cursor + 42) ?? 0;
      const nameLength = zipU16(directory, cursor + 28) ?? 0;
      const extraLength = zipU16(directory, cursor + 30) ?? 0;
      const commentLength = zipU16(directory, cursor + 32) ?? 0;
      const nameStart = cursor + ZIP_CENTRAL_HEADER_BYTES;
      const nameEnd = nameStart + nameLength;
      const extraStart = nameEnd;
      const extraEnd = extraStart + extraLength;
      const next = extraEnd + commentLength;
      if (nameEnd > directory.length || next <= cursor) break;
      const rawName = directory.subarray(nameStart, nameEnd).toString("utf8");
      const extra = directory.subarray(extraStart, Math.min(extraEnd, directory.length));

      // A ZIP64 extra field supersedes the saturated 32-bit fields it repeats.
      if (
        uncompressedSize === ZIP64_SENTINEL_32 ||
        compressedSize === ZIP64_SENTINEL_32 ||
        localHeaderOffset === ZIP64_SENTINEL_32
      ) {
        let extraCursor = 0;
        while (extraCursor + 4 <= extra.length) {
          const headerId = zipU16(extra, extraCursor) ?? 0;
          const dataSize = zipU16(extra, extraCursor + 2) ?? 0;
          const dataStart = extraCursor + 4;
          const dataEnd = dataStart + dataSize;
          if (dataEnd > extra.length) break;
          if (headerId === ZIP64_EXTRA_ID) {
            let field = dataStart;
            if (uncompressedSize === ZIP64_SENTINEL_32 && field + 8 <= dataEnd) {
              uncompressedSize = zipU64(extra, field) ?? uncompressedSize;
              field += 8;
            }
            if (compressedSize === ZIP64_SENTINEL_32 && field + 8 <= dataEnd) {
              compressedSize = zipU64(extra, field) ?? compressedSize;
              field += 8;
            }
            if (localHeaderOffset === ZIP64_SENTINEL_32 && field + 8 <= dataEnd) {
              localHeaderOffset = zipU64(extra, field) ?? localHeaderOffset;
            }
            break;
          }
          extraCursor = dataEnd;
        }
      }

      cursor = next;
      parsedRecords += 1;
      if (rawName.endsWith("/") || rawName.endsWith("\\")) continue;
      const name = normalizeArchivePath(rawName);
      if (name === null || name.length === 0) {
        warnings.push(`skipped unsafe archive path ${rawName}`);
        continue;
      }
      if (localHeaderOffset < 0 || localHeaderOffset >= fileSize) {
        warnings.push(`skipped ${name}: central directory points past the archive`);
        continue;
      }
      entries.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset });
    }
    if (parsedRecords < location.entryCount) {
      warnings.push(
        `ZIP central directory ended after ${parsedRecords} of ${location.entryCount} record(s)`,
      );
    }
    return { entries, warnings };
  } finally {
    closeSync(fd);
  }
}

/** Inflate exactly one entry, with a hard output ceiling and a clean error. */
function readStreamingZipEntry(path: string, entry: StreamingZipEntry): Uint8Array {
  const fileSize = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const local = readAt(fd, entry.localHeaderOffset, ZIP_LOCAL_HEADER_BYTES);
    if (local.length < ZIP_LOCAL_HEADER_BYTES || zipU32(local, 0) !== ZIP_SIG_LOCAL) {
      throw new Error(`${entry.name}: ZIP local header is unreadable`);
    }
    const nameLength = zipU16(local, 26) ?? 0;
    const extraLength = zipU16(local, 28) ?? 0;
    const dataStart =
      entry.localHeaderOffset + ZIP_LOCAL_HEADER_BYTES + nameLength + extraLength;
    if (dataStart + entry.compressedSize > fileSize) {
      throw new Error(`${entry.name}: ZIP entry data runs past the end of the archive`);
    }
    if (entry.uncompressedSize > ZIP_MAX_OUTPUT_BYTES) {
      throw new Error(
        `${entry.name}: ${entry.uncompressedSize} bytes is above the ${ZIP_MAX_OUTPUT_BYTES}-byte entry ceiling`,
      );
    }
    const compressed = readAt(fd, dataStart, entry.compressedSize);
    if (entry.method === 0) return new Uint8Array(compressed);
    if (entry.method === 8) {
      const limit = Math.max(
        1,
        Math.min(
          entry.uncompressedSize > 0 ? entry.uncompressedSize : ZIP_MAX_OUTPUT_BYTES,
          ZIP_MAX_OUTPUT_BYTES,
        ),
      );
      try {
        // `maxOutputLength` turns a lying header into a clean error instead of
        // an out-of-memory inflate.
        return new Uint8Array(inflateRawSync(compressed, { maxOutputLength: limit }));
      } catch (error) {
        throw new Error(
          `${entry.name}: could not inflate (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }
    throw new Error(`${entry.name}: unsupported ZIP compression method ${entry.method}`);
  } finally {
    closeSync(fd);
  }
}

/** Directory segments that disqualify an archive entry (`__MACOSX`, `.git`, …). */
function zipEntrySkipped(name: string): boolean {
  const segments = name.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return true;
  const base = segments[segments.length - 1] as string;
  if (base.startsWith(".")) return true;
  for (const segment of segments.slice(0, -1)) {
    if (segment.startsWith(".")) return true;
    if (INGEST_DIR_SKIP_DIRS.has(segment)) return true;
    if (segment === "__MACOSX") return true;
  }
  if (!INGEST_DIR_EXTENSIONS.has(extensionOf(base))) return true;
  return false;
}

/**
 * A Cortex v1 `download-zip` export bundles `manifest.json` next to
 * `documents.ndjson` / `chunks.ndjson`. Treating those NDJSON rows as plain
 * documents would lose entities, relations and beliefs, so the CLI refuses
 * unless the operator explicitly asks for raw entries (`--raw-zip`).
 */
function detectV1ExportDirectory(entryNames: readonly string[]): string | undefined {
  const byDirectory = new Map<string, Set<string>>();
  for (const name of entryNames) {
    const slash = name.lastIndexOf("/");
    const directory = slash < 0 ? "" : name.slice(0, slash);
    const base = (slash < 0 ? name : name.slice(slash + 1)).toLowerCase();
    const bucket = byDirectory.get(directory) ?? new Set<string>();
    bucket.add(base);
    byDirectory.set(directory, bucket);
  }
  for (const [directory, names] of byDirectory) {
    if (!names.has("manifest.json")) continue;
    if (names.has("documents.ndjson") || names.has("chunks.ndjson")) return directory;
  }
  return undefined;
}

/**
 * Resolve `<dirOrZip>` into a bounded, deterministic list of importable files.
 *
 * A directory is walked recursively (same rules as before). A `.zip` file is
 * listed from its central directory only — ZIP64 aware, zip-slip safe, with a
 * `DEFAULT_MAX_BYTES` ceiling per entry — and each entry is inflated lazily, so
 * a multi-hundred-megabyte corpus never lands in RAM as one buffer.
 */
function resolveIngestSource(dirArg: string, options: { rawZip?: boolean } = {}): IngestSource {
  const dirPath = resolve(dirArg);
  let stat: ReturnType<typeof statSync> | undefined;
  try {
    stat = statSync(dirPath);
  } catch {
    stat = undefined;
  }
  if (stat === undefined) {
    throw new UsageError(`ingest-dir cannot read ${dirPath} (pass a directory or a .zip archive)`);
  }
  if (stat.isDirectory()) {
    const files = collectIngestDirFiles(dirPath).map<IngestSourceFile>((filePath) => ({
      relativePath: relative(dirPath, filePath).split(sep).join("/"),
      displayPath: filePath,
      filename: basename(filePath),
      filePath,
      byteLength: (() => {
        try {
          return statSync(filePath).size;
        } catch {
          return 0;
        }
      })(),
    }));
    return { dirPath, files, warnings: [] };
  }
  if (!stat.isFile() || !looksLikeZipArchive(dirPath)) {
    throw new UsageError(
      `ingest-dir cannot read directory ${dirPath} (pass a directory or a .zip archive)`,
    );
  }

  const directory = readStreamingZipDirectory(dirPath);
  const warnings = [...directory.warnings];
  const v1Directory = detectV1ExportDirectory(directory.entries.map((entry) => entry.name));
  if (v1Directory !== undefined && options.rawZip !== true) {
    throw new UsageError(
      `${basename(dirPath)} looks like a Cortex v1 library export (contains manifest.json + NDJSON). ` +
        `Use 'cortex import-v1 ${dirPath}' to preserve entities, relations and beliefs — ` +
        "or pass --raw-zip to ingest archive entries as raw files.",
    );
  }

  const files: IngestSourceFile[] = [];
  const sorted = [...directory.entries].sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const entry of sorted) {
    if (zipEntrySkipped(entry.name)) continue;
    if (entry.uncompressedSize > ZIP_MAX_OUTPUT_BYTES) {
      warnings.push(
        `skipped ${entry.name}: ${entry.uncompressedSize} bytes is above the ` +
          `${ZIP_MAX_OUTPUT_BYTES}-byte entry ceiling`,
      );
      continue;
    }
    files.push({
      relativePath: entry.name,
      displayPath: `${dirPath}#${entry.name}`,
      filename: basename(entry.name),
      archivePath: dirPath,
      zipEntry: entry,
      byteLength: entry.uncompressedSize,
    });
  }
  if (files.length === 0) {
    throw new UsageError(
      `ingest-dir found no supported files inside ${dirPath} ` +
        `(supported: ${[...INGEST_DIR_EXTENSIONS].sort().join(", ")})`,
    );
  }
  return { dirPath, zipPath: dirPath, files, warnings };
}

/** Read one source file: a directory file, or a single inflated entry. */
function readIngestSourceBytes(file: IngestSourceFile): Uint8Array {
  if (file.zipEntry !== undefined && file.archivePath !== undefined) {
    return readStreamingZipEntry(file.archivePath, file.zipEntry);
  }
  if (file.filePath === undefined) return new Uint8Array(0);
  return readFileSync(file.filePath);
}

function sha256HexOf(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Whole-document dedupe key: case- and whitespace-insensitive Markdown. */
function normalizeDedupeText(text: string): string {
  return text.toLowerCase().replace(/\s+/gu, " ").trim();
}

/** Parse/ZIP warnings shown in the human summary (the JSON keeps them all). */
const MAX_WARNINGS_IN_TEXT = 5;

function collectParseWarnings(
  target: string[],
  relativePath: string,
  warnings: readonly string[],
): void {
  for (const warning of warnings) target.push(`${relativePath}: ${warning}`);
}

/**
 * Human-readable warning tail.
 *
 * ZIP-structure and per-file parse warnings are surfaced here as well as in
 * `--json`, so an operator piping the CLI to a terminal still sees that an
 * entry was skipped or that a document was truncated.
 */
function formatWarningsText(warnings: readonly string[]): string {
  if (warnings.length === 0) return "";
  const shown = warnings.slice(0, MAX_WARNINGS_IN_TEXT);
  const rest = warnings.length - shown.length;
  return `\nwarnings: ${shown.join("; ")}${rest > 0 ? ` (+${rest} more)` : ""}`;
}

/** One completed file, as persisted by `--checkpoint`. */
interface IngestCheckpointEntry {
  sha256: string;
  evidenceCount: number;
  finishedAt: number;
  /** Normalized-body hash, so `--dedupe-content` still works across runs. */
  contentHash?: string;
  /** Relative path of the file whose body this one duplicated. */
  duplicateOf?: string;
}

/** `--checkpoint` payload. Version 1; forward-compatible extra per-file fields. */
interface IngestCheckpoint {
  version: 1;
  scopeId: string;
  completed: Record<string, IngestCheckpointEntry>;
}

function emptyIngestCheckpoint(scopeId: string): IngestCheckpoint {
  return { version: 1, scopeId, completed: {} };
}

function asJsonObject(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonObject)
    : undefined;
}

/**
 * Read a resume checkpoint, failing closed.
 *
 * A missing file is a fresh checkpoint. An existing file that is unreadable,
 * not JSON, not version 1, or written for a *different* scope is an operator
 * error: silently treating it as empty would overwrite another scope's resume
 * state (and then claim its files were never imported).
 */
function readIngestCheckpoint(path: string, scopeId: string): IngestCheckpoint {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return emptyIngestCheckpoint(scopeId);
    }
    throw new UsageError(
      `--checkpoint ${path} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new UsageError(
      `--checkpoint ${path} is not valid JSON; remove it or pass another --checkpoint path`,
    );
  }
  const record = asJsonObject(parsed);
  if (record === undefined || record["version"] !== 1) {
    throw new UsageError(
      `--checkpoint ${path} is not a version 1 Cortex ingest checkpoint; ` +
        "remove it or pass another --checkpoint path",
    );
  }
  const checkpointScope = textFrom(record["scopeId"]);
  if (checkpointScope !== undefined && checkpointScope !== scopeId) {
    throw new UsageError(
      `--checkpoint ${path} belongs to scope ${checkpointScope}; ` +
        `refusing to overwrite it for ${scopeId} (remove it or pass another --checkpoint path)`,
    );
  }
  const completed: Record<string, IngestCheckpointEntry> = {};
  const completedRaw = asJsonObject(record["completed"]);
  if (completedRaw !== undefined) {
    for (const [key, value] of Object.entries(completedRaw)) {
      const entry = asJsonObject(value);
      const sha256 = textFrom(entry?.["sha256"]);
      if (entry === undefined || sha256 === undefined) continue;
      const evidenceCount =
        typeof entry["evidenceCount"] === "number" && Number.isFinite(entry["evidenceCount"])
          ? Math.max(0, Math.trunc(entry["evidenceCount"]))
          : 0;
      const finishedAt =
        typeof entry["finishedAt"] === "number" && Number.isFinite(entry["finishedAt"])
          ? entry["finishedAt"]
          : 0;
      const contentHash = textFrom(entry["contentHash"]);
      const duplicateOf = textFrom(entry["duplicateOf"]);
      completed[key] = {
        sha256,
        evidenceCount,
        finishedAt,
        ...(contentHash !== undefined ? { contentHash } : {}),
        ...(duplicateOf !== undefined ? { duplicateOf } : {}),
      };
    }
  }
  return { version: 1, scopeId, completed };
}

/** Atomic checkpoint write (`.tmp` + rename), so Ctrl-C leaves a valid file. */
function writeIngestCheckpoint(path: string, checkpoint: IngestCheckpoint): void {
  const directory = dirname(path);
  if (directory.length > 0) mkdirSync(directory, { recursive: true });
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(checkpoint, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

/** A file whose evidence inputs are queued but not yet committed. */
interface PendingIngestFile {
  relativePath: string;
  sha256: string;
  items: number;
  remaining: number;
  contentHash?: string;
  /** Canonical source uri this file's inputs were written under. */
  sourceUri: string;
  /** Evidence ids committed for this file (filled in by `commitBuffer`). */
  ids: string[];
  /** Local-only details for tombstone-blocked reconciliation. */
  filename?: string;
  markdown?: string;
  bodyHash?: string;
  bytes?: Uint8Array;
  reconcile?: ReconcilePlan;
}

// ---------------------------------------------------------------------------
// remote transport (`--daemon` / the daemon URL env var): no local SQLite
// ---------------------------------------------------------------------------

/** One daemon target plus the credential to present to it. */
interface RemoteDaemonTarget {
  /** Normalized base URL, no trailing slash. */
  url: string;
  apiKey?: string;
}

/**
 * The daemon this invocation should talk to, or `undefined` for local mode.
 *
 * `--local` always wins; otherwise `--daemon` (then the shared daemon URL knob)
 * selects it. URL parsing/validation is `daemon-client.ts`'s single dialect —
 * this function only adds the credential.
 */
function resolveRemoteDaemonTarget(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): RemoteDaemonTarget | undefined {
  if (bool(args, "local")) return undefined;
  const url = resolveRemoteDaemonUrl(flag(args, "daemon"), env);
  if (url === undefined) return undefined;
  const apiKey = flag(args, "api-key", "apiKey") ?? env.CORTEX_API_KEY;
  return {
    url,
    ...(apiKey !== undefined && apiKey.length > 0 ? { apiKey } : {}),
  };
}

/** One JSON request against the daemon, with the API key and a bounded budget. */
async function daemonRequest(
  target: RemoteDaemonTarget,
  method: string,
  path: string,
  init: { json?: unknown; form?: FormData; timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<JsonObject> {
  const fetchImpl = init.fetchImpl ?? globalThis.fetch;
  const timeoutMs = Math.max(500, init.timeoutMs ?? 30_000);
  const headers: Record<string, string> = { accept: "application/json" };
  if (init.json !== undefined) headers["content-type"] = "application/json";
  if (target.apiKey !== undefined) headers["x-api-key"] = target.apiKey;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetchImpl(`${target.url}${path}`, {
        method,
        headers,
        ...(init.form !== undefined
          ? { body: init.form }
          : init.json !== undefined
            ? { body: JSON.stringify(init.json) }
            : {}),
        signal: controller.signal,
      });
    } catch (error) {
      const reason = controller.signal.aborted
        ? `timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error);
      throw new CortexError("daemon.unreachable", `cannot reach daemon ${target.url}: ${reason}`);
    }
    const bodyText = await response.text();
    let payload: JsonObject = {};
    if (bodyText.trim().length > 0) {
      try {
        const parsed = JSON.parse(bodyText) as unknown;
        payload = asJsonObject(parsed) ?? { value: parsed };
      } catch {
        if (response.ok) {
          throw new CortexError(
            "daemon.invalid_response",
            `${method} ${path} on ${target.url} returned non-JSON`,
          );
        }
      }
    }
    if (!response.ok) {
      const message =
        textFrom(payload["error"]) || textFrom(payload["message"]) || `HTTP ${response.status}`;
      throw new CortexError(
        "daemon.request_failed",
        `${method} ${path} on ${target.url} failed (HTTP ${response.status}): ${message}`,
      );
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

/** What the CLI needs from `GET /health` before it uploads anything. */
interface IngestDaemonHealth {
  maxFileBytes: number;
  doclingConfigured: boolean;
  defaultScopeId?: string;
}

async function probeIngestDaemonHealth(
  target: RemoteDaemonTarget,
  fetchImpl?: typeof fetch,
): Promise<IngestDaemonHealth> {
  const payload = await daemonRequest(target, "GET", "/health", {
    timeoutMs: 10_000,
    ...(fetchImpl !== undefined ? { fetchImpl } : {}),
  });
  const ingest = asJsonObject(payload["ingest"]);
  const capabilities = asJsonObject(payload["capabilities"]);
  const docling = asJsonObject(capabilities?.["docling"]);
  const advertised = ingest?.["maxFileBytes"];
  const maxFileBytes =
    typeof advertised === "number" && Number.isFinite(advertised) && advertised > 0
      ? Math.trunc(advertised)
      : INGEST_DIR_REMOTE_MAX_FILE_BYTES;
  const configured = docling?.["configured"];
  return {
    maxFileBytes,
    doclingConfigured: configured === true,
    ...(textFrom(payload["scope"]) !== undefined
      ? { defaultScopeId: textFrom(payload["scope"]) as string }
      : {}),
  };
}

/** Concrete write scope for the daemon: explicit flag, env, daemon default. */
function remoteWriteScopeId(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  daemonDefault?: string,
): string {
  const explicit = flag(args, "scope")?.trim();
  const fromEnv = env.CORTEX_SCOPE?.trim();
  const chosen =
    explicit !== undefined && explicit.length > 0
      ? explicit
      : fromEnv !== undefined && fromEnv.length > 0
        ? fromEnv
        : daemonDefault !== undefined && daemonDefault.length > 0
          ? daemonDefault
          : DEFAULT_PRIVATE_SCOPE_ID;
  return chosen.includes(":") ? chosen : `scope:${chosen}`;
}

/**
 * Write scope for a vision job: explicit `--scope` → env scope → the daemon's
 * own default from `GET /health` — the same inheritance `ingest-dir --daemon`
 * already uses, so `cortex vision --daemon <url>` targets what that daemon
 * serves instead of a local `scope:private` guess.
 */
async function remoteVisionScopeId(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  target: RemoteDaemonTarget,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const explicit = flag(args, "scope")?.trim();
  const fromEnv = env.CORTEX_SCOPE?.trim();
  const chosen =
    explicit !== undefined && explicit.length > 0
      ? explicit
      : fromEnv !== undefined && fromEnv.length > 0
        ? fromEnv
        : undefined;
  if (chosen !== undefined) return chosen.includes(":") ? chosen : `scope:${chosen}`;
  try {
    const payload = await daemonRequest(target, "GET", "/health", {
      timeoutMs: 5_000,
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    });
    const daemonScope = textFrom(payload["scope"]);
    if (daemonScope !== undefined) return daemonScope;
  } catch {
    /* an older daemon without /health keeps the local default scope */
  }
  return DEFAULT_PRIVATE_SCOPE_ID;
}

function isTerminalJobStatus(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return (
    normalized === "completed" ||
    normalized === "complete" ||
    normalized === "done" ||
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "cancelled" ||
    normalized === "canceled" ||
    normalized === "aborted" ||
    normalized === "interrupted"
  );
}

/** One ingest job as the daemon reports it, flattened for the CLI envelope. */
interface IngestJobSnapshot {
  jobId?: string;
  status: string;
  totalFiles: number;
  processedFiles: number;
  evidenceCount: number;
  failedFiles: number;
  duplicateFiles: number;
  /** Files the daemon reconciled into an existing document. */
  updatedFiles: number;
  /** Embedded images the daemon registered in the vision store. */
  mediaAttached: number;
  blockedFiles: number;
  bytes: number;
  errors: IngestDirFailure[];
  evidenceIds: string[];
  items: Array<{ filename: string; evidenceIds: string[]; duplicateOf?: string }>;
}

function ingestJobSnapshotFrom(payload: JsonObject, fallbackJobId?: string): IngestJobSnapshot {
  const job =
    asJsonObject(payload["job"]) ?? asJsonObject(payload["ingest"]) ?? asJsonObject(payload["result"]) ?? payload;
  const progress = asJsonObject(job["progress"]) ?? {};
  const count = (key: string): number => {
    const value = job[key] ?? progress[key];
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
  };
  const errors: IngestDirFailure[] = [];
  if (Array.isArray(job["errors"])) {
    for (const entry of job["errors"]) {
      const record = asJsonObject(entry);
      if (record === undefined) continue;
      const message = textFrom(record["message"]) ?? textFrom(record["error"]) ?? "";
      if (message.length === 0) continue;
      errors.push({
        path: textFrom(record["filename"]) ?? textFrom(record["name"]) ?? "",
        error: message,
        ...(textFrom(record["code"]) !== undefined ? { code: textFrom(record["code"]) as string } : {}),
      });
    }
  }
  const singleError = textFrom(job["error"]) ?? textFrom(job["lastError"]);
  if (errors.length === 0 && singleError !== undefined) {
    errors.push({ path: "", error: singleError });
  }
  const items: Array<{ filename: string; evidenceIds: string[]; duplicateOf?: string }> = [];
  const evidenceIds: string[] = [];
  if (Array.isArray(job["items"])) {
    for (const entry of job["items"]) {
      const record = asJsonObject(entry);
      if (record === undefined) continue;
      const filename = textFrom(record["filename"]) ?? textFrom(record["name"]) ?? "";
      const ids = Array.isArray(record["evidenceIds"])
        ? (record["evidenceIds"] as unknown[]).filter((id): id is string => typeof id === "string")
        : [];
      items.push({
        filename,
        evidenceIds: ids,
        ...(textFrom(record["duplicateOf"]) !== undefined
          ? { duplicateOf: textFrom(record["duplicateOf"]) as string }
          : {}),
      });
      evidenceIds.push(...ids);
    }
  }
  return {
    ...(textFrom(job["jobId"]) !== undefined
      ? { jobId: textFrom(job["jobId"]) as string }
      : textFrom(job["id"]) !== undefined
        ? { jobId: textFrom(job["id"]) as string }
        : fallbackJobId !== undefined
          ? { jobId: fallbackJobId }
          : {}),
    status: textFrom(job["status"]) ?? "queued",
    totalFiles: count("totalFiles"),
    processedFiles: count("processedFiles"),
    evidenceCount: count("evidenceCount"),
    failedFiles: count("failedFiles"),
    duplicateFiles: count("duplicateFiles"),
    updatedFiles: count("updatedFiles"),
    mediaAttached: count("mediaAttached"),
    blockedFiles: count("blockedFiles"),
    bytes: count("bytes"),
    errors,
    evidenceIds,
    items,
  };
}

/**
 * Liveness fingerprint of one daemon job poll: every monotonic progress field
 * the ingest and vision surfaces expose, read from the top level, `job` and
 * `progress` envelopes so both job families reset the idle window.
 */
function remoteJobLivenessSignature(payload: JsonObject): string {
  const sources = [
    payload,
    asJsonObject(payload["job"]),
    asJsonObject(payload["progress"]),
  ].filter((entry): entry is JsonObject => entry !== undefined);
  const keys = [
    "status",
    "processedFiles",
    "processedBytes",
    "evidenceCount",
    "failedFiles",
    "currentFile",
    "processed",
    "imagesCaptioned",
    "imagesSkippedLowSignal",
    "imagesFailed",
    "modelCalls",
    "heartbeatAt",
  ];
  return JSON.stringify(
    keys.map((key) => {
      for (const source of sources) {
        const value = source[key];
        if (value !== undefined && value !== null) return [key, value];
      }
      return [key, null];
    }),
  );
}

/**
 * Poll one daemon job until it is terminal.
 *
 * `timeoutMs` is an **idle** window: any progress (a change in the liveness
 * signature) resets it, so a long OCR/vision job that keeps advancing never
 * times out. A hard cap (4× the idle window, at least 2 hours; 4× for short
 * unit-test budgets) still bounds a job that emits endless heartbeats.
 */
async function pollRemoteJob(
  target: RemoteDaemonTarget,
  path: string,
  jobId: string,
  fetchImpl?: typeof fetch,
  timeoutMs = INGEST_DIR_REMOTE_POLL_TIMEOUT_MS,
): Promise<JsonObject> {
  const startedAt = Date.now();
  const hardDeadline =
    startedAt + (timeoutMs < 10_000 ? timeoutMs * 4 : Math.max(timeoutMs * 4, 2 * 60 * 60_000));
  let idleDeadline = startedAt + timeoutMs;
  const separator = path.includes("?") ? "&" : "?";
  const pollUrl = `${path}${separator}jobId=${encodeURIComponent(jobId)}`;
  let previousSignature: string | undefined;
  let pollCount = 0;
  for (;;) {
    const payload = await daemonRequest(target, "GET", pollUrl, {
      timeoutMs: 30_000,
      ...(fetchImpl !== undefined ? { fetchImpl } : {}),
    });
    const status = ingestJobSnapshotFrom(payload).status;
    if (isTerminalJobStatus(status)) return payload;
    const signature = remoteJobLivenessSignature(payload);
    if (previousSignature !== undefined && signature !== previousSignature) {
      idleDeadline = Math.min(hardDeadline, Date.now() + timeoutMs);
    }
    previousSignature = signature;
    const now = Date.now();
    if (now >= idleDeadline || now >= hardDeadline) {
      throw new CortexError(
        "daemon.job_timeout",
        `job ${jobId} did not finish within ${timeoutMs}ms (last status: ${status}); pass --job-timeout-ms <ms> or check GET ${path}?jobId=${encodeURIComponent(jobId)}`,
      );
    }
    pollCount += 1;
    // Gentle adaptive backoff: fast polls keep tests and small jobs snappy,
    // longer OCR/vision jobs settle at one poll per second.
    const interval =
      pollCount <= 10
        ? REMOTE_POLL_INTERVAL_MS
        : pollCount <= 30
          ? 250
          : pollCount <= 60
            ? 500
            : 1_000;
    const remaining = Math.min(idleDeadline, hardDeadline) - Date.now();
    await sleep(Math.min(interval, Math.max(0, remaining)));
  }
}

/** Declared MIME type for one raw upload; the daemon parses by extension. */
const REMOTE_UPLOAD_MIME_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  mdx: "text/markdown",
  txt: "text/plain",
  text: "text/plain",
  log: "text/plain",
  rst: "text/plain",
  html: "text/html",
  htm: "text/html",
  xhtml: "application/xhtml+xml",
  xml: "application/xml",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  yaml: "application/yaml",
  yml: "application/yaml",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  epub: "application/epub+zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

function mimeTypeForFilename(name: string): string {
  return REMOTE_UPLOAD_MIME_TYPES[extensionOf(name)] ?? "application/octet-stream";
}

/** One file queued for upload (raw bytes, or locally parsed Markdown). */
interface RemoteIngestItem {
  source: IngestSourceFile;
  sha256: string;
  /** Name sent to the daemon: the file name, or `<rel>.md` for local parse. */
  name: string;
  bytes?: Uint8Array;
  text?: string;
  /** What the batch planner counts: bytes, or UTF-8 length of the Markdown. */
  size: number;
  contentHash?: string;
}

interface RemoteIngestBatch {
  items: RemoteIngestItem[];
  bytes: number;
}

/**
 * Text a text-layer extraction only pretends to have: empty, or dominated by
 * replacement characters / control bytes (a scanned PDF decoded as garbage).
 */
function looksGarbledText(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) return true;
  let suspicious = 0;
  for (const char of trimmed) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\uFFFD" || code === 0x7f) suspicious += 1;
    else if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) suspicious += 1;
  }
  return suspicious / trimmed.length > 0.3;
}

/** Injectable seams (`fetch`, OCR) so tests stay hermetic. */
export interface IngestDirOptions {
  fetchImpl?: typeof fetch;
  ocr?: CliIngestOcrRunner;
}

/**
 * `cortex ingest-dir <dirOrZip>` — recursively import a whole document tree
 * (markdown vault, shared drive, `scp`-ed `docs/` folder) — or a `.zip` corpus —
 * as signed Evidence.
 *
 * Local mode: every supported file is normalized through `parseDocument()`,
 * optionally structurally chunked, and written through `recordEvidenceBatch()`
 * in groups of 100, flushed as the run proceeds (a 10 GiB tree never buffers
 * every chunk). One unreadable file never aborts the run: it is reported in
 * `failed`.
 *
 * Remote mode (`--daemon <url>` / the daemon URL env): nothing local is opened; files
 * ride to the daemon in bounded multipart (or locally parsed Markdown) batches
 * and each job is polled to a terminal state.
 *
 * `--checkpoint <path>` makes the run resumable, and `--dedupe-content` skips a
 * document whose normalized text an earlier file already carried.
 */
export async function commandIngestDir(
  args: ParsedInvocation,
  ctx: CliContext,
  options: IngestDirOptions = {},
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const dirArg =
    args.positionals[0] ??
    flag(args, "path", "dir-path") ??
    ctx.env.CORTEX_INGEST_DIR;
  if (!dirArg) {
    throw new UsageError("ingest-dir requires <dirPath> (or CORTEX_INGEST_DIR)");
  }
  const remote = resolveRemoteDaemonTarget(args, ctx.env);
  if (remote !== undefined) {
    return ingestDirRemote(args, ctx.env, remote, dirArg, options);
  }

  const started = Date.now();
  const source = resolveIngestSource(dirArg, { rawZip: bool(args, "raw-zip") });
  const dirPath = source.dirPath;
  const forceChunk = bool(args, "chunk");
  const wantWorkOrders = bool(args, "work-orders");
  const wantOcr = bool(args, "ocr");
  const ocrConfig = resolveOcrRoleForCli(ctx.env, wantOcr);
  const doclingUrl = resolvedDoclingUrl(ctx.env);
  const dedupeContent =
    bool(args, "no-dedupe-content")
      ? false
      : bool(args, "dedupe-content") || source.zipPath !== undefined;
  // Reconcile an incoming file against the scope's active documents instead of
  // silently creating a second one (`auto` is the same default the daemon uses).
  const reconcileMode: IngestReconcileMode = parseIngestReconcileMode(flag(args, "reconcile"));
  const checkpointFlag = flag(args, "checkpoint");
  const checkpointPath = checkpointFlag !== undefined ? resolve(checkpointFlag) : undefined;
  const checkpoint =
    checkpointPath !== undefined
      ? readIngestCheckpoint(checkpointPath, ctx.scopeId)
      : emptyIngestCheckpoint(ctx.scopeId);

  // Every body hash a previous run recorded, so `--dedupe-content` spans runs.
  const contentHashes = new Map<string, string>();
  for (const [relativePath, entry] of Object.entries(checkpoint.completed)) {
    if (entry.contentHash !== undefined) contentHashes.set(entry.contentHash, relativePath);
  }

  const buffer: EvidenceInput[] = [];
  const pendingFiles: PendingIngestFile[] = [];
  const evidenceIds: string[] = [];
  const failures: IngestDirFailure[] = [];
  const dedupedFiles: Array<{ path: string; duplicateOf: string }> = [];
  const warnings = [...source.warnings];
  const parseWarnings: string[] = [];
  let filesParsed = 0;
  let chunksCreated = 0;
  let duplicates = 0;
  let contentDuplicates = 0;
  let updatedFiles = 0;
  let mediaAttached = 0;
  let blocked = 0;
  let workOrdersCreated = 0;
  let skippedCheckpoint = 0;
  /** In-run body hash → source uri, so a twin later in the run reconciles. */
  const seenSourceUris = new Map<string, string>();

  const persistCheckpoint = (): void => {
    if (checkpointPath === undefined) return;
    try {
      writeIngestCheckpoint(checkpointPath, checkpoint);
    } catch (error) {
      warnings.push(
        `checkpoint ${checkpointPath} could not be written: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  /** Commit the buffered inputs in `INGEST_DIR_BATCH_SIZE` groups. */
  const commitBuffer = async (): Promise<PendingIngestFile[]> => {
    const completedFiles: PendingIngestFile[] = [];
    while (buffer.length > 0) {
      const batchInputs = buffer.splice(0, INGEST_DIR_BATCH_SIZE);
      const batch = await ctx.engine.recordEvidenceBatch(batchInputs, ctx.identity);
      for (const record of batch.records) {
        evidenceIds.push(record.id);
        if (!wantWorkOrders) continue;
        ctx.engine.createWorkOrder(
          {
            scopeId: ctx.scopeId,
            kind: "extract_graph",
            operation: {
              evidenceId: record.id,
              sourceUri: record.sourceUri ?? "",
              title: textFrom(record.metadata?.["title"]),
              format: textFrom(record.metadata?.["format"]),
            },
          },
          ctx.identity,
        );
        workOrdersCreated += 1;
      }
      duplicates += batch.duplicates.length;
      blocked += batch.blocked.length;
      // Bind each committed record to the file that produced it by its own
      // source uri: the id set is what a reconciled (supersede) file and the
      // embedded-image registration both need.
      const bySourceUri = new Map(pendingFiles.map((entry) => [entry.sourceUri, entry]));
      for (const record of [...batch.records, ...batch.duplicates]) {
        const uri = record.sourceUri ?? "";
        const owner = bySourceUri.get(uri);
        if (owner === undefined) continue;
        if (!owner.ids.includes(record.id)) owner.ids.push(record.id);
      }
      // Attribute the committed inputs back to the files that produced them.
      let unassigned = batchInputs.length;
      while (unassigned > 0 && pendingFiles.length > 0) {
        const head = pendingFiles[0] as PendingIngestFile;
        const take = Math.min(unassigned, head.remaining);
        head.remaining -= take;
        unassigned -= take;
        if (head.remaining > 0) continue;
        pendingFiles.shift();
        completedFiles.push(head);
        checkpoint.completed[head.relativePath] = {
          sha256: head.sha256,
          evidenceCount: head.items,
          finishedAt: Date.now(),
          ...(head.contentHash !== undefined ? { contentHash: head.contentHash } : {}),
        };
      }
      persistCheckpoint();
    }
    return completedFiles;
  };

  /**
   * Tombstone-aware recovery mirroring the daemon: a file whose every chunk
   * was value-keyed tombstone-blocked committed 0 ids. Never supersede the
   * active canonical document; keep it and attach the file's media to it (or
   * surface an actionable fresh-scope warning when there is no sibling).
   */
  const resolveTombstoneBlocked = async (file: PendingIngestFile): Promise<boolean> => {
    if (file.items === 0 || file.ids.length > 0) return false;
    const filename = file.filename;
    if (filename === undefined) return false;
    const markdown = file.markdown ?? "";
    if (file.reconcile?.action === "supersede" && file.reconcile.target !== undefined) {
      const target = file.reconcile.target;
      collectParseWarnings(parseWarnings, file.relativePath, [
        "replacement text blocked by value-keyed tombstone; retained existing canonical document and attached embedded media",
      ]);
      if (isMediaCapableFile(filename) && file.bytes !== undefined) {
        await registerLocalMedia(file.bytes, filename, target.evidenceId, target.sourceUri);
      }
      if (file.bodyHash !== undefined && seenSourceUris.get(file.bodyHash) === file.sourceUri) {
        seenSourceUris.delete(file.bodyHash);
      }
      return true;
    }
    const sibling = findAnyCanonicalSiblingForMedia(
      ctx.engine,
      ctx.scopeId,
      file.sourceUri,
      filename,
      markdown,
    );
    if (sibling !== undefined) {
      collectParseWarnings(parseWarnings, file.relativePath, [
        `content blocked by value-keyed tombstone; attached embedded media to active canonical document ${sibling.sourceUri}`,
      ]);
      dedupedFiles.push({ path: file.relativePath, duplicateOf: sibling.sourceUri });
      if (isMediaCapableFile(filename) && file.bytes !== undefined) {
        await registerLocalMedia(file.bytes, filename, sibling.evidenceId, sibling.sourceUri);
      }
    } else {
      collectParseWarnings(parseWarnings, file.relativePath, [
        "content blocked by value-keyed tombstone in this scope; create a fresh scope with 'cortex scopes create <id>' to re-ingest previously forgotten content",
      ]);
    }
    if (file.bodyHash !== undefined && seenSourceUris.get(file.bodyHash) === file.sourceUri) {
      seenSourceUris.delete(file.bodyHash);
    }
    return true;
  };

  /**
   * Register one file's embedded images under its canonical parent evidence.
   *
   * The same L1.5 pipeline the daemon uses: a 16×16 bullet icon or a repeated
   * logo is filtered/deduplicated before it reaches the store. Fail-safe —
   * image provenance is derived, so it can never fail a text import.
   */
  const registerLocalMedia = async (
    bytes: Uint8Array,
    filename: string,
    parentEvidenceId: string | undefined,
    parentSourceUri: string,
  ): Promise<number> => {
    if (parentEvidenceId === undefined || parentEvidenceId.length === 0) return 0;
    let count = 0;
    try {
      const extracted = await extractEmbeddedImages(bytes, filename, {
        minSide: 64,
        minBytes: 4_096,
      });
      const seen = new Set<string>();
      for (const image of extracted.images) {
        if (seen.has(image.sha256)) continue;
        seen.add(image.sha256);
        ctx.engine.visionStore.registerImage({
          scopeId: ctx.scopeId,
          parentEvidenceId,
          parentSourceUri,
          imageSha256: image.sha256,
          mimeType: image.mimeType,
          byteLength: image.byteLength,
          ...(image.width !== undefined ? { width: image.width } : {}),
          ...(image.height !== undefined ? { height: image.height } : {}),
          ...(image.pageNumber !== undefined ? { pageNumber: image.pageNumber } : {}),
          mediaName: image.mediaName,
          dataBase64: Buffer.from(image.cleanBytes).toString("base64"),
        });
        count += 1;
      }
    } catch {
      /* image extraction must never fail a text import */
    }
    mediaAttached += count;
    return count;
  };

  /** True when this file's bytes can yield embedded rasters (L1.5 media). */
  const isMediaCapableFile = (filename: string): boolean => {
    const extension = extensionOf(filename);
    return (
      extension === "docx" ||
      extension === "pptx" ||
      extension === "xlsx" ||
      extension === "epub" ||
      extension === "pdf" ||
      SUPPORTED_IMAGE_EXTENSIONS.includes(extension)
    );
  };

  for (const file of source.files) {
    let bytes: Uint8Array;
    try {
      bytes = readIngestSourceBytes(file);
    } catch (error) {
      failures.push({
        path: file.displayPath,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const sha256 = sha256HexOf(bytes);
    const completed = checkpoint.completed[file.relativePath];
    if (completed !== undefined && completed.sha256 === sha256) {
      skippedCheckpoint += 1;
      continue;
    }
    try {
      const parsed = await parseDocument(bytes, file.filename, {
        doclingUrl,
        ...(wantOcr
          ? { allowLocalOcr: true, ocrConfig: ocrConfig ?? false }
          : { ocrConfig: false }),
      });
      collectParseWarnings(parseWarnings, file.relativePath, parsed.warnings);
      if (parsed.markdown.trim().length === 0) {
        // A PDF says *why* it produced no text; that code travels with the
        // failure so a caller can tell a scanned page from a crashed extractor.
        const errorCodeValue = parsed.metadata["errorCode"];
        const typed =
          errorCodeValue === "pdf.no_extractable_text" || errorCodeValue === "pdf.pdftotext_failed"
            ? errorCodeValue
            : undefined;
        failures.push({
          path: file.displayPath,
          error: parsed.warnings[0] ?? "produced no readable text",
          ...(typed !== undefined ? { code: typed } : {}),
        });
        continue;
      }
      filesParsed += 1;
      const contentHash = dedupeContent ? sha256HexOf(normalizeDedupeText(parsed.markdown)) : undefined;
      if (contentHash !== undefined) {
        const previous = contentHashes.get(contentHash);
        if (previous !== undefined) {
          contentDuplicates += 1;
          dedupedFiles.push({ path: file.displayPath, duplicateOf: previous });
          // Nothing left to upload: the file is complete for resume purposes.
          checkpoint.completed[file.relativePath] = {
            sha256,
            evidenceCount: 0,
            finishedAt: Date.now(),
            contentHash,
            duplicateOf: previous,
          };
          persistCheckpoint();
          continue;
        }
        contentHashes.set(contentHash, file.relativePath);
      }
      const sourceUri =
        file.filePath !== undefined
          ? `file://${file.filePath}`
          : `file://${source.zipPath ?? dirPath}!/${file.relativePath}`;
      // Canonical reconciliation with what this scope already holds: a raw file
      // that replaces its interim Markdown conversion, or a re-ingest of the same
      // source uri, must not become a second document here either.
      const bodyHash = sha256HexOf(normalizeDedupeText(parsed.markdown));
      const plan = resolveReconcilePlan(ctx.engine, ctx.scopeId, {
        mode: reconcileMode,
        dedupeByContent: dedupeContent,
        sourceUri,
        filename: file.filename,
        markdown: parsed.markdown,
        normalizedBodySha256: bodyHash,
        seenBodyHashes: seenSourceUris,
      });
      seenSourceUris.set(bodyHash, sourceUri);
      if (
        plan.target !== undefined &&
        (plan.action === "unchanged_attach_media" || plan.action === "attach_media")
      ) {
        // The text is already there: keep it (and its enrichment), attach the
        // images, and record the file as complete for `--checkpoint`.
        duplicates += 1;
        if (plan.target.matchKind === "markdown_sibling") updatedFiles += 1;
        dedupedFiles.push({ path: file.displayPath, duplicateOf: plan.target.sourceUri });
        let parentEvidenceId = plan.target.evidenceId;
        if (parentEvidenceId.length === 0) {
          // An earlier in-job sibling (e.g. `labor.md`) is still buffered: commit
          // it first so its active evidence id exists before media attaches.
          await commitBuffer();
          parentEvidenceId =
            findActiveDocumentBySourceUri(ctx.engine, ctx.scopeId, plan.target.sourceUri)
              ?.evidenceId ?? "";
        }
        if (isMediaCapableFile(file.filename)) {
          await registerLocalMedia(
            bytes,
            file.filename,
            parentEvidenceId,
            plan.target.sourceUri,
          );
        }
        checkpoint.completed[file.relativePath] = {
          sha256,
          evidenceCount: 0,
          finishedAt: Date.now(),
          contentHash: bodyHash,
          duplicateOf: plan.target.sourceUri,
        };
        persistCheckpoint();
        continue;
      }
      const mediaMetadata: Record<string, unknown> = {};
      for (const key of [
        "hasMedia",
        "mimeType",
        "mediaSha256",
        "width",
        "height",
        "strippedSegments",
        "cleanByteLength",
      ]) {
        if (parsed.metadata[key] !== undefined) mediaMetadata[key] = parsed.metadata[key];
      }
      const baseMetadata: Record<string, unknown> = {
        kind: "document",
        title: parsed.title,
        format: parsed.format,
        filename: file.filename,
        relativePath: file.relativePath,
        byteLength: parsed.byteLength,
        sha256: parsed.sha256,
        warnings: parsed.warnings,
        ...structuredFieldsForParsed(parsed, file.filename, sourceUri),
        ...mediaMetadata,
        ...(parsed.format === "pdf" ? pickSafePdfOcrMetadata(parsed.metadata) : {}),
        ...(source.zipPath !== undefined ? { archivePath: source.zipPath, archiveEntry: file.relativePath } : {}),
      };
      const chunked = forceChunk || parsed.markdown.length > INGEST_FILE_CHUNK_THRESHOLD;
      const inputs: EvidenceInput[] = [];
      if (!chunked) {
        inputs.push({
          scopeId: ctx.scopeId,
          content: parsed.markdown,
          sourceUri,
          sourceClass: "local_document",
          metadata: {
            ...baseMetadata,
            ...p77IngestMetadataFields({
              parsed,
              filename: file.filename,
              sourceUri,
              scopeId: ctx.scopeId,
              route: "folder",
              chunkIndex: 0,
              locatorCoordinates: null,
            }),
          },
        });
      } else {
        const chunks = chunkMarkdown(sourceUri, parsed.markdown, {
          maxChars: INGEST_FILE_CHUNK_THRESHOLD,
        });
        for (const [chunkIndex, chunk] of chunks.entries()) {
          chunksCreated += 1;
          inputs.push({
            scopeId: ctx.scopeId,
            content: chunk.context,
            sourceUri,
            sourceClass: "local_document",
            metadata: {
              ...baseMetadata,
              ...p77IngestMetadataFields({
                parsed,
                filename: file.filename,
                sourceUri,
                scopeId: ctx.scopeId,
                route: "folder",
                chunkIndex,
                locatorCoordinates: {
                  headingPath: chunk.headingPath,
                  startLine: chunk.startLine,
                  endLine: chunk.endLine,
                },
              }),
              chunkId: chunk.id,
              headingPath: chunk.headingPath,
              heading: chunk.headingPath[chunk.headingPath.length - 1] ?? "",
              startLine: chunk.startLine,
              endLine: chunk.endLine,
              contentHash: chunk.contentHash,
            },
          });
        }
      }
      if (inputs.length === 0) {
        failures.push({ path: file.displayPath, error: "produced no readable text" });
        continue;
      }
      buffer.push(...inputs);
      const pendingFile: PendingIngestFile = {
        relativePath: file.relativePath,
        sha256,
        items: inputs.length,
        remaining: inputs.length,
        sourceUri,
        ids: [],
        filename: file.filename,
        markdown: parsed.markdown,
        bodyHash,
        reconcile: plan,
        ...(isMediaCapableFile(file.filename) ? { bytes } : {}),
        ...(contentHash !== undefined ? { contentHash } : {}),
      };
      pendingFiles.push(pendingFile);
      // Commit this file on its own whenever the next step needs its ids on disk:
      //  - a media-capable file registers its images under its own first id, and
      //  - a supersede may only retract the stale revision *after* the fresh one
      //    is durably committed. Retracting first would make one failed
      //    `recordEvidenceBatch` delete the document instead of raising its
      //    revision — exactly the ordering the daemon already guarantees.
      if (isMediaCapableFile(file.filename) || plan.action === "supersede") {
        for (const done of await commitBuffer()) await resolveTombstoneBlocked(done);
      } else if (buffer.length >= INGEST_DIR_BATCH_SIZE) {
        for (const done of await commitBuffer()) await resolveTombstoneBlocked(done);
      }
      if (
        plan.action === "supersede" &&
        plan.target !== undefined &&
        pendingFile.ids.length > 0
      ) {
        // The fresh revision is committed: retire every stale chunk of the
        // document it replaced (never an id this write produced).
        const written = new Set(pendingFile.ids);
        let retracted = 0;
        for (const staleId of plan.target.evidenceIds) {
          if (written.has(staleId)) continue;
          try {
            ctx.engine.supersedeEvidence(
              {
                scopeId: ctx.scopeId,
                evidenceId: staleId,
                reason: "raw re-ingest reconciliation",
              },
              ctx.identity,
            );
            retracted += 1;
          } catch {
            /* an already-gone chunk must not fail the file */
          }
        }
        if (retracted > 0 || plan.target.sourceUri !== sourceUri) updatedFiles += 1;
      }
      if (isMediaCapableFile(file.filename) && pendingFile.ids[0] !== undefined) {
        await registerLocalMedia(bytes, file.filename, pendingFile.ids[0], sourceUri);
      }
    } catch (error) {
      failures.push({
        path: file.displayPath,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof CortexError ? { code: error.code } : {}),
      });
    }
  }
  for (const done of await commitBuffer()) await resolveTombstoneBlocked(done);

  const elapsedMs = Date.now() - started;
  const notes: string[] = [];
  if (chunksCreated > 0) notes.push(`${chunksCreated} chunk(s)`);
  if (duplicates > 0) notes.push(`${duplicates} deduplicated`);
  if (contentDuplicates > 0) notes.push(`${contentDuplicates} duplicate content skipped`);
  if (updatedFiles > 0) notes.push(`${updatedFiles} document(s) updated in place`);
  if (mediaAttached > 0) notes.push(`${mediaAttached} image(s) attached`);
  if (blocked > 0) notes.push(`${blocked} tombstone-blocked`);
  if (workOrdersCreated > 0) notes.push(`${workOrdersCreated} work orders`);
  if (skippedCheckpoint > 0) notes.push(`${skippedCheckpoint} already in the checkpoint`);

  return {
    data: {
      command: "ingest-dir",
      scopeId: ctx.scopeId,
      dirPath,
      files: source.files.length,
      evidence: evidenceIds.length,
      failed: failures.length,
      failures,
      duplicates: duplicates + contentDuplicates,
      updatedFiles,
      mediaAttached,
      reconcile: reconcileMode,
      blocked,
      workOrdersCreated,
      elapsedMs,
      evidenceIds,
      // Additive fields (the pre-existing envelope above is unchanged).
      mode: "local",
      ocr: wantOcr,
      ...(source.zipPath !== undefined ? { zipPath: source.zipPath } : {}),
      skippedCheckpoint,
      contentDuplicates,
      dedupedFiles,
      checkpoint: checkpointPath ?? null,
      warnings,
      parseWarnings,
    },
    text:
      `Ingested ${dirPath} into ${ctx.scopeId}: ${evidenceIds.length} evidence from ` +
      `${filesParsed}/${source.files.length} file(s), ${failures.length} failed, ${elapsedMs}ms` +
      (notes.length > 0 ? ` (${notes.join(", ")})` : "") +
      formatWarningsText([...warnings, ...parseWarnings]),
    ...(failures.length > 0 && evidenceIds.length === 0 ? { exitCode: 1 } : {}),
  };
}

/**
 * `cortex ingest-dir` against `--daemon <url>` / the daemon URL env var.
 *
 * Probes `GET /health` for `ingest.maxFileBytes` and the Docling capability,
 * then uploads bounded batches: raw multipart parts (original filename + MIME)
 * by default, or locally parsed Markdown with `--local-parse` (and optional
 * `--ocr` for scanned PDFs). Each job is polled to a terminal state and the
 * checkpoint is written after every completed batch.
 */
async function ingestDirRemote(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  target: RemoteDaemonTarget,
  dirArg: string,
  options: IngestDirOptions = {},
): Promise<CommandOutcome> {
  const started = Date.now();
  const source = resolveIngestSource(dirArg, { rawZip: bool(args, "raw-zip") });
  const localParse = bool(args, "local-parse");
  const wantOcr = bool(args, "ocr");
  const dedupeContent =
    bool(args, "no-dedupe-content")
      ? false
      : bool(args, "dedupe-content") || source.zipPath !== undefined;
  const forceChunk = bool(args, "chunk");
  // The same reconciliation switch the local run uses, forwarded to the daemon.
  const reconcileMode: IngestReconcileMode = parseIngestReconcileMode(flag(args, "reconcile"));
  // `--ocr` without `--local-parse`: the daemon runs its own bounded OCR on the
  // raw PDF, so the flag is forwarded instead of ignored.
  const serverOcr = wantOcr && !localParse;
  const health = await probeIngestDaemonHealth(target, options.fetchImpl);
  const scopeId = remoteWriteScopeId(args, env, health.defaultScopeId);
  const checkpointFlag = flag(args, "checkpoint");
  const checkpointPath = checkpointFlag !== undefined ? resolve(checkpointFlag) : undefined;
  const checkpoint =
    checkpointPath !== undefined
      ? readIngestCheckpoint(checkpointPath, scopeId)
      : emptyIngestCheckpoint(scopeId);
  const contentHashes = new Map<string, string>();
  for (const [relativePath, entry] of Object.entries(checkpoint.completed)) {
    if (entry.contentHash !== undefined) contentHashes.set(entry.contentHash, relativePath);
  }

  const maxFiles = Math.max(1, integerFlag(args, "batch-files") ?? INGEST_DIR_REMOTE_BATCH_FILES);
  const maxBytes = Math.max(1, integerFlag(args, "batch-bytes") ?? INGEST_DIR_REMOTE_BATCH_BYTES);
  const jobTimeoutMs = resolveRemoteJobTimeoutMs(args);
  const doclingUrl = resolvedDoclingUrl(env);
  const ocrRunner: CliIngestOcrRunner =
    options.ocr ??
    (wantOcr && localParse
      ? defaultCliOcrRunner(env)
      : { available: () => false, run: () => "" });
  const ocrAvailable = wantOcr && (localParse ? ocrRunner.available() : false);

  const failures: IngestDirFailure[] = [];
  const dedupedFiles: Array<{ path: string; duplicateOf: string }> = [];
  const warnings = [...source.warnings];
  const parseWarnings: string[] = [];
  const evidenceIds: string[] = [];
  const jobIds: string[] = [];
  // One bounded batch in memory at a time (never the whole corpus).
  const pendingBatch: RemoteIngestItem[] = [];
  let pendingBytes = 0;
  let filesParsed = 0;
  let skippedCheckpoint = 0;
  let contentDuplicates = 0;
  let batches = 0;
  let duplicates = 0;
  let updatedFiles = 0;
  let mediaAttached = 0;
  let blocked = 0;
  let evidenceCount = 0;
  let ocrWarned = false;

  if (wantOcr && !ocrAvailable && localParse) {
    warnings.push(
      ocrRunner.unavailableHint ??
        "OCR requested but pdftoppm/tesseract are not both on PATH; scanned PDFs will be uploaded as parsed text",
    );
  }

  const persistCheckpoint = (): void => {
    if (checkpointPath === undefined) return;
    try {
      writeIngestCheckpoint(checkpointPath, checkpoint);
    } catch (error) {
      warnings.push(
        `checkpoint ${checkpointPath} could not be written: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  const markCompleted = (
    item: RemoteIngestItem,
    evidenceForFile: number,
    duplicateOf?: string,
  ): void => {
    checkpoint.completed[item.source.relativePath] = {
      sha256: item.sha256,
      evidenceCount: evidenceForFile,
      finishedAt: Date.now(),
      ...(item.contentHash !== undefined ? { contentHash: item.contentHash } : {}),
      ...(duplicateOf !== undefined ? { duplicateOf } : {}),
    };
  };

  const uploadBatch = async (batch: RemoteIngestBatch): Promise<void> => {
    let payload: JsonObject;
    // Every item parsed locally → one JSON batch of clean Markdown. One raw
    // raster in the batch (an image `--local-parse` must not flatten) falls
    // back to multipart, where text items ride as `.md` parts.
    const allText = batch.items.every((item) => item.text !== undefined);
    if (localParse && allText) {
      payload = await daemonRequest(target, "POST", "/v1/ingest/batch", {
        json: {
          files: batch.items.map((item) => ({ name: item.name, text: item.text ?? "" })),
          scopeId,
          chunk: true,
          ...(dedupeContent ? { dedupeByContent: true } : {}),
          ...(reconcileMode !== "auto" ? { reconcile: reconcileMode } : {}),
          // `--ocr` without `--local-parse`: the daemon runs its own bounded OCR.
          ...(serverOcr ? { ocr: true } : {}),
        },
        timeoutMs: 120_000,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      });
    } else {
      const form = new FormData();
      for (const item of batch.items) {
        const blob =
          item.text !== undefined
            ? new Blob([utf8Encoder.encode(item.text)], { type: "text/markdown" })
            : new Blob([item.bytes ?? new Uint8Array(0)], { type: mimeTypeForFilename(item.name) });
        form.append("files", blob, item.name);
      }
      form.append("scopeId", scopeId);
      form.append("chunk", forceChunk || localParse ? "true" : "false");
      if (dedupeContent) form.append("dedupeByContent", "true");
      if (reconcileMode !== "auto") form.append("reconcile", reconcileMode);
      if (serverOcr) form.append("ocr", "true");
      payload = await daemonRequest(target, "POST", "/v1/ingest/batch", {
        form,
        timeoutMs: 120_000,
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
      });
    }
    batches += 1;
    const accepted = ingestJobSnapshotFrom(payload);
    const jobId = accepted.jobId;
    if (jobId !== undefined && jobId.length > 0) jobIds.push(jobId);
    let job: IngestJobSnapshot;
    if (jobId !== undefined && jobId.length > 0) {
      let polled: JsonObject;
      try {
        polled = await pollRemoteJob(
          target,
          "/v1/ingest/status",
          jobId,
          options.fetchImpl,
          jobTimeoutMs,
        );
      } catch (error) {
        // Every earlier batch is already recorded in the checkpoint; persist
        // it before surfacing a poll timeout so a rerun resumes cleanly.
        persistCheckpoint();
        throw error;
      }
      job = ingestJobSnapshotFrom(polled, jobId);
    } else {
      job = accepted;
    }
    duplicates += job.duplicateFiles;
    updatedFiles += job.updatedFiles;
    mediaAttached += job.mediaAttached;
    blocked += job.blockedFiles;
    evidenceCount += job.evidenceCount;
    evidenceIds.push(...job.evidenceIds);
    const failedNames = new Set(
      job.errors.map((error) => error.path).filter((path) => path.length > 0),
    );
    for (const error of job.errors) {
      if (error.path.length === 0) continue;
      failures.push({
        path: error.path,
        error: error.error,
        ...(error.code !== undefined ? { code: error.code } : {}),
      });
    }
    if (job.status.toLowerCase() === "failed" && job.errors.length === 0) {
      failures.push({
        path: batch.items.map((item) => item.name).join(", "),
        error: `daemon reported job ${jobId ?? "(unnamed)"} failed`,
      });
    }
    for (const item of batch.items) {
      if (failedNames.has(item.name)) continue;
      const receipt = job.items.find((entry) => entry.filename === item.name);
      markCompleted(
        item,
        receipt?.evidenceIds.length ?? 0,
        receipt === undefined ? undefined : receipt.duplicateOf,
      );
    }
    persistCheckpoint();
  };

  /** Upload whatever is buffered (a no-op when the batch is empty). */
  const flushPending = async (): Promise<void> => {
    if (pendingBatch.length === 0) return;
    const batch: RemoteIngestBatch = { items: [...pendingBatch], bytes: pendingBytes };
    pendingBatch.length = 0;
    pendingBytes = 0;
    await uploadBatch(batch);
  };

  /**
   * Add one file to the in-flight batch, uploading as soon as it is full.
   *
   * This is what keeps RAM bounded on a 10 GiB corpus: file N+1's bytes are
   * never even read before the batch holding file N has been uploaded and
   * checkpointed. A file larger than `--batch-bytes` (but within the daemon's
   * `maxFileBytes`) rides alone.
   */
  const enqueue = async (item: RemoteIngestItem): Promise<void> => {
    if (item.size > health.maxFileBytes) {
      failures.push({
        path: item.source.displayPath,
        error: `file is ${item.size} bytes, above the daemon limit of ${health.maxFileBytes} bytes`,
      });
      return;
    }
    if (item.size > maxBytes) {
      await flushPending();
      await uploadBatch({ items: [item], bytes: item.size });
      return;
    }
    if (pendingBatch.length >= maxFiles || pendingBytes + item.size > maxBytes) {
      await flushPending();
    }
    pendingBatch.push(item);
    pendingBytes += item.size;
  };

  for (const file of source.files) {
    let bytes: Uint8Array;
    try {
      bytes = readIngestSourceBytes(file);
    } catch (error) {
      failures.push({
        path: file.displayPath,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const sha256 = sha256HexOf(bytes);
    const completed = checkpoint.completed[file.relativePath];
    if (completed !== undefined && completed.sha256 === sha256) {
      skippedCheckpoint += 1;
      continue;
    }
    if (!localParse) {
      if (file.byteLength > health.maxFileBytes) {
        failures.push({
          path: file.displayPath,
          error: `file is ${file.byteLength} bytes, above the daemon limit of ${health.maxFileBytes} bytes`,
        });
        continue;
      }
      await enqueue({
        source: file,
        sha256,
        name: file.relativePath,
        bytes,
        size: bytes.byteLength,
      });
      continue;
    }
    if (SUPPORTED_IMAGE_EXTENSIONS.includes(extensionOf(file.filename))) {
      // An image is media, not prose: `--local-parse` uploads the raster so
      // the daemon registers it for the vision backfill.
      if (file.byteLength > health.maxFileBytes) {
        failures.push({
          path: file.displayPath,
          error: `file is ${file.byteLength} bytes, above the daemon limit of ${health.maxFileBytes} bytes`,
        });
        continue;
      }
      await enqueue({
        source: file,
        sha256,
        name: file.relativePath,
        bytes,
        size: bytes.byteLength,
      });
      continue;
    }
    try {
      const parsed = await parseDocument(bytes, file.filename, {
        doclingUrl,
        ocrConfig: false,
      });
      collectParseWarnings(parseWarnings, file.relativePath, parsed.warnings);
      let markdown = parsed.markdown;
      if (
        wantOcr &&
        extensionOf(file.filename) === "pdf" &&
        (markdown.trim().length === 0 || looksGarbledText(markdown))
      ) {
        if (!ocrAvailable) {
          if (!ocrWarned) {
            warnings.push("no OCR text produced: pdftoppm/tesseract unavailable");
            ocrWarned = true;
          }
        } else {
          const ocrText = (await ocrRunner.run(bytes)).trim();
          if (ocrText.length > 0) markdown = `# ${parsed.title}\n\n${ocrText}`;
        }
      }
      if (markdown.trim().length === 0) {
        const errorCodeValue = parsed.metadata["errorCode"];
        const typed =
          errorCodeValue === "pdf.no_extractable_text" || errorCodeValue === "pdf.pdftotext_failed"
            ? errorCodeValue
            : undefined;
        failures.push({
          path: file.displayPath,
          error: parsed.warnings[0] ?? "produced no readable text",
          ...(typed !== undefined ? { code: typed } : {}),
        });
        continue;
      }
      filesParsed += 1;
      const contentHash = dedupeContent ? sha256HexOf(normalizeDedupeText(markdown)) : undefined;
      let duplicateOf: string | undefined;
      if (contentHash !== undefined) {
        const previous = contentHashes.get(contentHash);
        if (previous !== undefined) {
          duplicateOf = previous;
          contentDuplicates += 1;
          dedupedFiles.push({ path: file.displayPath, duplicateOf: previous });
          markCompleted(
            {
              source: file,
              sha256,
              name: file.relativePath,
              text: markdown,
              size: Buffer.byteLength(markdown),
              contentHash,
            },
            0,
            previous,
          );
          persistCheckpoint();
          continue;
        }
        contentHashes.set(contentHash, file.relativePath);
      }
      const uploadName = `${file.relativePath.replace(/\.[^./]+$/u, "")}.md`;
      const text = markdown;
      await enqueue({
        source: file,
        sha256,
        name: uploadName,
        text,
        size: Buffer.byteLength(text),
        ...(contentHash !== undefined ? { contentHash } : {}),
      });
    } catch (error) {
      failures.push({
        path: file.displayPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  await flushPending();

  const elapsedMs = Date.now() - started;
  const notes: string[] = [];
  if (batches > 0) notes.push(`${batches} batch(es)`);
  if (contentDuplicates > 0) notes.push(`${contentDuplicates} duplicate content skipped`);
  if (duplicates > 0) notes.push(`${duplicates} deduplicated`);
  if (updatedFiles > 0) notes.push(`${updatedFiles} document(s) updated in place`);
  if (mediaAttached > 0) notes.push(`${mediaAttached} image(s) attached`);
  if (blocked > 0) notes.push(`${blocked} tombstone-blocked`);
  if (skippedCheckpoint > 0) notes.push(`${skippedCheckpoint} already in the checkpoint`);
  if (health.doclingConfigured) notes.push("Docling available");

  return {
    data: {
      command: "ingest-dir",
      scopeId,
      dirPath: source.dirPath,
      files: source.files.length,
      evidence: evidenceCount,
      failed: failures.length,
      failures,
      duplicates: duplicates,
      updatedFiles,
      mediaAttached,
      reconcile: reconcileMode,
      blocked,
      workOrdersCreated: 0,
      elapsedMs,
      evidenceIds,
      mode: "daemon",
      daemonUrl: target.url,
      parsing: localParse ? "local" : "daemon",
      parsedLocally: localParse ? filesParsed : 0,
      ocr: ocrAvailable || serverOcr,
      batches,
      jobIds,
      ...(source.zipPath !== undefined ? { zipPath: source.zipPath } : {}),
      skippedCheckpoint,
      contentDuplicates,
      dedupedFiles,
      checkpoint: checkpointPath ?? null,
      warnings,
      parseWarnings,
    },
    text:
      `Uploaded ${source.files.length} file(s) from ${source.dirPath} to ${target.url} ` +
      `(${scopeId}): ${evidenceCount} evidence in ${batches} batch(es), ` +
      `${failures.length} failed, ${elapsedMs}ms` +
      (notes.length > 0 ? ` (${notes.join(", ")})` : "") +
      formatWarningsText([...warnings, ...parseWarnings]),
    ...(failures.length > 0 && evidenceCount === 0 ? { exitCode: 1 } : {}),
  };
}

/**
 * Dispatcher entry for the daemon path: resolve `<dirOrZip>` and upload
 * without ever opening SQLite (no second-writer risk, no local engine).
 */
async function commandIngestDirOverDaemon(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  target: RemoteDaemonTarget,
  options: IngestDirOptions = {},
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, env);
  const dirArg =
    args.positionals[0] ??
    flag(args, "path", "dir-path") ??
    env.CORTEX_INGEST_DIR;
  if (!dirArg) {
    throw new UsageError("ingest-dir requires <dirPath> (or CORTEX_INGEST_DIR)");
  }
  return ingestDirRemote(args, env, target, dirArg, options);
}

/** `cortex ingest-git <repoPath>` — incremental, retraction-aware git feeder. */
async function commandIngestGit(
  args: ParsedInvocation,
  ctx: CliContext,
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const repoPath = args.positionals[0] ?? flag(args, "repo", "path", "repo-path");
  if (!repoPath) throw new UsageError("ingest-git requires <repoPath>");
  const feeder = new GitFeeder({
    repoDir: resolve(repoPath),
    engine: ctx.engine,
    signer: ctx.identity,
    scopeId: ctx.scopeId,
    enqueueWorkOrders: bool(args, "work-orders"),
  });
  const stats = await feeder.sync();
  return {
    data: { command: "ingest-git", scopeId: ctx.scopeId, ...stats },
    text: formatGitStats(stats),
  };
}

/**
 * `cortex watch-dir <dirPath>` — one incremental folder sync (`--once`) or a
 * debounced watcher that keeps the scope current until SIGINT/SIGTERM.
 */
async function commandWatchDir(
  args: ParsedInvocation,
  ctx: CliContext,
  io: CliRunIO,
  wantsJson: boolean,
): Promise<CommandOutcome> {
  const dirPath = args.positionals[0] ?? flag(args, "path", "dir-path");
  if (!dirPath) throw new UsageError("watch-dir requires <dirPath>");
  const feeder = new FolderFeeder({
    root: resolve(dirPath),
    engine: ctx.engine,
    signer: ctx.identity,
    scopeId: ctx.scopeId,
    enqueueWorkOrders: bool(args, "work-orders"),
  });

  if (bool(args, "once")) {
    const stats = await feeder.sync();
    return {
      data: { command: "watch-dir", scopeId: ctx.scopeId, mode: "once", ...stats },
      text: formatFolderStats(stats),
    };
  }

  const emit = (stats: Awaited<ReturnType<FolderFeeder["sync"]>>): void => {
    const data = { success: true, command: "watch-dir", scopeId: ctx.scopeId, mode: "watch", ...stats };
    io.stdout?.(wantsJson ? `${JSON.stringify(data)}\n` : `${formatFolderStats(stats)}\n`);
  };
  const watcher = feeder.watch({
    onSync: emit,
    onError: (error) => io.stderr?.(`cortex: watch-dir ${String(error)}\n`),
  });
  const first = await feeder.sync();
  emit(first);
  await new Promise<void>((resolvePromise) => {
    const shutdown = (): void => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      watcher.close();
      resolvePromise();
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  return {
    data: { command: "watch-dir", scopeId: ctx.scopeId, mode: "watch", stopped: true },
    text: "",
    silent: true,
  };
}

// ---------------------------------------------------------------------------
// harness installer
// ---------------------------------------------------------------------------

function harnessTarget(args: ParsedInvocation): InstallTarget {
  const raw = args.positionals[0] ?? "all";
  if (raw !== "all" && !(SUPPORTED_HARNESSES as readonly string[]).includes(raw)) {
    throw new UsageError(
      `install target must be one of ${SUPPORTED_HARNESSES.join(", ")} or "all"`,
    );
  }
  return raw as InstallTarget;
}

function harnessOptions(args: ParsedInvocation): HarnessInstallOptions {
  return {
    homeDir: flag(args, "home", "home-dir"),
    projectDir: flag(args, "project", "project-dir"),
    cortexUrl: flag(args, "cortex-url"),
    scopeId: flag(args, "scope"),
    apiKey: flag(args, "api-key"),
    continuity: bool(args, "continuity"),
    continuityTaskKey: flag(args, "continuity-task-key"),
    continuityRecipient: flag(args, "continuity-recipient"),
    continuityCursorPath: flag(args, "continuity-cursor-path"),
    stopCheckpoint: bool(args, "stop-checkpoint", "claude-stop-checkpoint"),
    dryRun: bool(args, "dry-run", "preview"),
  };
}

function formatHarnessReport(
  report: HarnessInstallReport,
  dryRun: boolean,
  mode: "install" | "uninstall",
): string {
  const state = report.installed
    ? dryRun
      ? "planned"
      : mode === "uninstall"
        ? "uninstalled"
        : "installed"
    : "skipped";
  const detected = report.detected ? "" : " (not detected)";
  const lines = [`${report.harness}: ${state}${detected}`];
  if (report.skippedReason !== undefined) lines.push(`  ${report.skippedReason}`);
  for (const file of report.files) {
    lines.push(`  ${file.action.padEnd(9)} ${file.path}${backupSuffix(file)}`);
    for (const change of file.diff.slice(0, 8)) lines.push(`      ${change}`);
    if (file.diff.length > 8) lines.push(`      … ${file.diff.length - 8} more`);
  }
  if (!dryRun && report.smoke !== undefined && !report.smoke.ok) {
    lines.push(`  preflight FAIL: ${report.smoke.error ?? report.smoke.detail}`);
  }
  return lines.join("\n");
}

function backupSuffix(file: HarnessFilePlan): string {
  return file.backupPath !== undefined ? ` (backup ${file.backupPath})` : "";
}

const P96_SETUP_HOSTS: readonly P96SetupHost[] = ["claude-code", "opencode", "pi", "hermes"];

function setupRootDir(args: ParsedInvocation): string {
  return resolve(flag(args, "project", "project-dir", "root") ?? process.cwd());
}

function setupHostsFromArgs(args: ParsedInvocation): P96SetupHost[] {
  const raw: string[] = [];
  for (const positional of args.positionals) raw.push(positional);
  const hostsFlag = flag(args, "hosts", "host");
  if (hostsFlag !== undefined) raw.push(...hostsFlag.split(","));
  if (raw.length === 0) return [...P96_SETUP_HOSTS];
  const hosts: P96SetupHost[] = [];
  for (const entry of raw) {
    const normalized = entry.trim().toLowerCase();
    if (normalized.length === 0) continue;
    if (!(P96_SETUP_HOSTS as readonly string[]).includes(normalized)) {
      throw new UsageError(`setup host must be one of ${P96_SETUP_HOSTS.join(", ")}`);
    }
    if (!hosts.includes(normalized as P96SetupHost)) hosts.push(normalized as P96SetupHost);
  }
  return hosts.length > 0 ? hosts : [...P96_SETUP_HOSTS];
}

/** `cortex setup [hosts...] [--preview|--apply] [--hooks] [--seed]`. */
function commandSetup(args: ParsedInvocation): CommandOutcome {
  const apply = bool(args, "apply");
  const preview = bool(args, "preview");
  if (apply && preview) {
    throw new UsageError("--preview and --apply cannot be combined");
  }
  const mode: "preview" | "apply" = apply ? "apply" : "preview";
  const rootDir = setupRootDir(args);
  const hosts = setupHostsFromArgs(args);
  const hooks = bool(args, "hooks", "lifecycle-hooks");
  const seed = bool(args, "seed", "repo-seed");
  const plan = readProjectSetupPlan({
    rootDir,
    hosts,
    enableLifecycleHooks: hooks,
    enableRepoSeed: seed,
  });
  if (mode === "preview") {
    const lines = [
      `setup preview (${hosts.join(", ")}) — tools-only=${!hooks && !seed} hooks=${hooks} seed=${seed} writes=0`,
      ...plan.previewDiffs.map((diff) => {
        const frags = diff.fragments
          .map((fragment) => `${fragment.action}:${fragment.path}${fragment.owned ? " (owned)" : ""}`)
          .join(", ");
        return `  ${diff.action.padEnd(9)} ${diff.path}${frags.length > 0 ? ` [${frags}]` : ""}`;
      }),
      ...(plan.conflicts.length > 0
        ? [`  conflict  ${plan.conflicts.map((entry) => `${entry.path} (${entry.reason})`).join(", ")}`]
        : []),
    ];
    return {
      data: {
        command: "setup",
        mode: "preview",
        rootDir,
        hosts,
        ...plan,
        writes: 0,
        changed: plan.previewDiffs.some((diff) => diff.action === "create" || diff.action === "merge"),
        written: [],
      },
      text: lines.join("\n"),
    };
  }
  const applied = applyProjectSetupPlan(plan, rootDir);
  const lines = [
    `setup apply (${hosts.join(", ")}) — written=${applied.written.length} unchanged=${applied.unchanged.length} manifest=${applied.manifestAction}`,
    ...plan.previewDiffs.map((diff) => `  ${diff.action.padEnd(9)} ${diff.path}`),
  ];
  return {
    data: {
      command: "setup",
      mode: "apply",
      rootDir,
      hosts,
      ...plan,
      previewDiffs: plan.previewDiffs,
      applied,
      written: applied.written,
      unchanged: applied.unchanged,
      changed: applied.written.length > 0,
      writes: applied.writes,
      manifestPath: applied.manifestPath,
      manifestAction: applied.manifestAction,
      manifestSha256: createHash("sha256").update(JSON.stringify(applied.manifest)).digest("hex"),
    },
    text: lines.join("\n"),
  };
}

/** `cortex uninstall` — exact inverse of the setup ownership manifest. */
function commandSetupUninstall(
  args: ParsedInvocation,
  env: Record<string, string | undefined> = process.env,
): CommandOutcome {
  const preview = bool(args, "preview", "dry-run");
  const rootDir = setupRootDir(args);
  const report = uninstallProjectSetup({
    rootDir,
    preview,
    ...(flag(args, "home", "home-dir") !== undefined
      ? { homeDir: flag(args, "home", "home-dir") }
      : {}),
    ...(flag(args, "project", "project-dir") !== undefined
      ? { projectDir: flag(args, "project", "project-dir") }
      : {}),
    ...(flag(args, "hermes-home") !== undefined
      ? { hermesHome: flag(args, "hermes-home") }
      : {}),
    env,
  });
  const lines = [
    `uninstall ${preview ? "preview" : "apply"} — found=${report.found} ok=${report.ok} writes=${report.writes}`,
    ...report.files.map((file) => {
      const target = file.path;
      return `  ${file.action.padEnd(9)} ${target}${file.reason ? ` (${file.reason})` : ""}`;
    }),
    ...report.refused.map((entry) => `  refused   ${entry.path} (${entry.reason})`),
  ];
  return {
    data: {
      command: "uninstall",
      mode: preview ? "preview" : "apply",
      ...report,
      preview,
      rootDir,
    },
    text: lines.join("\n"),
    ...(report.ok ? {} : { exitCode: 1 }),
  };
}

/** `cortex install <agent|all>` / `cortex uninstall <agent|all>`. */
function commandHarnessInstall(
  args: ParsedInvocation,
  mode: "install" | "uninstall",
  warn: (chunk: string) => void,
): CommandOutcome {
  const target = harnessTarget(args);
  const options = harnessOptions(args);
  const reports =
    mode === "install" ? installHarness(target, options) : uninstallHarness(target, options);
  const dryRun = Boolean(options.dryRun);
  let preflightFailed = false;
  for (const report of reports) {
    for (const warning of report.warnings) {
      warn(`cortex: warning (${report.harness}): ${warning}\n`);
    }
    if (mode === "install" && !dryRun && report.smoke !== undefined && !report.smoke.ok) {
      preflightFailed = true;
      warn(
        `cortex: preflight failed (${report.harness}): ${report.smoke.error ?? report.smoke.detail}\n`,
      );
    }
  }
  const text = reports.map((report) => formatHarnessReport(report, dryRun, mode)).join("\n");
  return {
    data: {
      command: mode,
      target,
      dryRun,
      ok: !preflightFailed,
      detected: reports.filter((report) => report.detected).length,
      installed: reports.filter((report) => report.installed).length,
      harnesses: reports,
    },
    text: text.length > 0 ? text : "no harnesses detected on this machine",
    ...(preflightFailed ? { exitCode: 1 } : {}),
  };
}

// ---------------------------------------------------------------------------
// `cortex decision` — typed decision authoring over signed records
// ---------------------------------------------------------------------------

function argvForSubcommand(args: ParsedInvocation): string[] {
  const out = [...args.positionals];
  for (const [name, values] of args.flags) {
    for (const value of values) out.push(`--${name}`, value);
  }
  for (const name of args.booleans) out.push(`--${name}`);
  return out;
}

async function commandDecision(args: ParsedInvocation, ctx: CliContext): Promise<CommandOutcome> {
  let approver: ReturnType<typeof loadOrCreateCuratorKeypair> | undefined;
  if (bool(args, "approve")) {
    approver = loadOrCreateCuratorKeypair(ctx.dataDir, {
      principalId: flag(args, "curator-id") ?? ctx.env.CORTEX_CURATOR_ID,
    });
    ctx.engine.registerPrincipal(approver);
  }
  const authorCtx: DecisionAuthorCliContext = {
    engine: ctx.engine,
    signer: ctx.identity,
    identity: ctx.identity,
    scopeId: ctx.scopeId,
    env: ctx.env,
    ...(approver !== undefined ? { approver } : {}),
  };
  const outcome = await runDecisionAuthorCommand(argvForSubcommand(args), authorCtx);
  return {
    data: outcome.data,
    text: outcome.text,
    ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
  };
}

// ---------------------------------------------------------------------------
// `cortex impact preview|confirm|cancel` — strict generic impact guard
// ---------------------------------------------------------------------------

async function commandImpact(
  args: ParsedInvocation,
  ctx: CliContext,
  stdin: JsonObject,
): Promise<CommandOutcome> {
  const action = (args.positionals[0] ?? "preview").trim().toLowerCase();
  if (action !== "preview" && action !== "confirm" && action !== "cancel") {
    throw new UsageError(`impact: unknown action "${action}" (expected preview, confirm or cancel)`);
  }
  const payload: JsonObject = { ...stdin };
  const assign = (key: string, value: unknown): void => {
    if (value !== undefined && value !== null && (typeof value !== "string" || value.trim().length > 0)) {
      payload[key] = value;
    }
  };
  assign("scopeId", flag(args, "scope", "scope-id") ?? ctx.scopeId);
  assign("mutationKind", flag(args, "kind", "mutation-kind", "mutationKind"));
  assign("targetId", flag(args, "target", "target-id", "targetId", "evidence", "evidence-id", "belief", "belief-id"));
  assign("subject", flag(args, "subject"));
  assign("setting", flag(args, "setting"));
  assign("value", flag(args, "value"));
  assign("unit", flag(args, "unit"));
  assign("expectedRevision", flag(args, "expected-revision", "expectedRevision", "revision"));
  assign("expectedDigest", flag(args, "expected-digest", "expectedDigest"));
  assign("previewId", flag(args, "preview-id", "previewId"));
  assign("actorId", flag(args, "actor", "actor-id", "actorId") ?? ctx.identity.principalId);
  assign("producerId", flag(args, "producer", "producer-id", "producerId"));
  assign("validAt", integerFlag(args, "valid-at") ?? flag(args, "valid-at"));
  assign("invalidAt", integerFlag(args, "invalid-at") ?? flag(args, "invalid-at"));
  const replacementEvidence = flag(args, "replacement-evidence", "replacement-evidence-id");
  const replacementBelief = flag(args, "replacement-belief", "replacement-belief-id");
  if (replacementEvidence || replacementBelief) {
    payload["replacementIds"] = [replacementEvidence, replacementBelief].filter(
      (entry): entry is string => entry !== undefined && entry.trim().length > 0,
    );
  }
  if (action === "preview") {
    const result = previewGenericImpactForEngine(ctx.engine, payload, ctx.identity);
    if (!result.ok) {
      throw new CortexError(result.code, result.message, result.details);
    }
    return {
      data: { command: "impact", action, ...result },
      text: bool(args, "json") ? JSON.stringify({ success: true, action, ...result }) : JSON.stringify(result.summary, null, 2),
    };
  }
  if (action === "confirm") {
    // A CLI invocation is a fresh process: rehydrate the preview session from
    // the explicit coordinates when the caller supplied only its previewId.
    const previewPayload = payload["preview"];
    if (
      !(
        typeof previewPayload === "object" &&
        previewPayload !== null &&
        !Array.isArray(previewPayload)
      ) &&
      typeof payload["previewId"] === "string" &&
      payload["previewId"].trim().length > 0
    ) {
      const rebuilt = previewGenericImpactForEngine(ctx.engine, payload, ctx.identity);
      if (rebuilt.ok && rebuilt.preview.previewId === payload["previewId"]) {
        payload["preview"] = rebuilt.preview;
      }
    }
    const curatorPrincipalIds: string[] = [];
    if (bool(args, "approve")) {
      const curator = loadOrCreateCuratorKeypair(ctx.dataDir, {
        principalId: flag(args, "curator-id") ?? ctx.env.CORTEX_CURATOR_ID,
      });
      ctx.engine.registerPrincipal(curator);
      curatorPrincipalIds.push(curator.principalId);
      payload["approverSigner"] = curator;
      payload["curatorSigner"] = curator;
    } else {
      try {
        const path = curatorPath(ctx.dataDir);
        if (existsSync(path)) {
          const curator = readKeypairFile(path);
          if (curator) {
            ctx.engine.registerPrincipal(curator);
            curatorPrincipalIds.push(curator.principalId);
          }
        }
      } catch {
        /* best effort: a corrupt curator file fails closed at approval */
      }
    }
    const fallbackPrincipalIds =
      ctx.identity.kind === "human" || ctx.identity.kind === "curator"
        ? [ctx.identity.principalId]
        : [];
    const confirmScopeId =
      typeof payload["scopeId"] === "string" && payload["scopeId"].trim().length > 0
        ? payload["scopeId"].trim()
        : ctx.scopeId;
    const confirmSetting =
      typeof payload["setting"] === "string" && payload["setting"].trim().length > 0
        ? payload["setting"].trim()
        : undefined;
    const actorPrincipalId =
      typeof payload["actorId"] === "string" && payload["actorId"].trim().length > 0
        ? payload["actorId"].trim()
        : ctx.identity.principalId;
    const authorizedPrincipalIds = resolveImpactAuthorizedPrincipalIds(ctx.engine, {
      scopeId: confirmScopeId,
      ...(confirmSetting !== undefined ? { setting: confirmSetting } : {}),
      curatorPrincipalIds,
      fallbackPrincipalIds,
    });
    const result = confirmGenericImpactForEngine(ctx.engine, payload, ctx.identity, {
      authorizedPrincipalIds,
      actorPrincipalId,
    });
    if (!result.ok) {
      throw new CortexError(result.code, result.message, result.details);
    }
    return {
      data: { command: "impact", action, ...result },
      text: bool(args, "json") ? JSON.stringify({ success: true, action, ...result }) : JSON.stringify(result.summary, null, 2),
    };
  }
  const result = cancelGenericImpactForEngine(ctx.engine, payload);
  if (!result.ok) {
    throw new CortexError(
      result.code ?? "impact.invalid_request",
      result.messageKey ?? "impact cancellation failed",
      { ...(result.details ?? {}) },
    );
  }
  return {
    data: { command: "impact", action, ...result },
    text: bool(args, "json") ? JSON.stringify({ success: true, action, ...result }) : `Cancelled ${String(result.previewId ?? "")}`,
  };
}

// ---------------------------------------------------------------------------
// `cortex doctor` — content-free target health and disposable probe
// ---------------------------------------------------------------------------

function formatDoctorReportText(report: DoctorReport): string {
  const passed = report.checks.filter((check) => check.status === "pass").length;
  const targetLocation =
    report.target.mode === "daemon"
      ? `daemon=${report.target.daemonUrl ?? "(missing)"}`
      : `db=${report.target.dbPath ?? "(missing)"}`;
  const versionSuffix =
    report.versions.versionDrift && report.versions.prefixCoreVersion !== null
      ? ` (prefix drift: top-level @mocaos/cortex-core=${report.versions.prefixCoreVersion})`
      : "";
  const lines = [
    `doctor: ${report.ok ? "ok" : "fail"} (${passed}/${report.checks.length} checks passed)`,
    `versions: cli=${report.versions.cli} core=${report.versions.core}${versionSuffix}`,
    `target: mode=${report.target.mode} source=${report.target.source} scope=${report.target.scopeId} ${targetLocation}` +
      `${report.target.storeFingerprint !== null ? ` fingerprint=${report.target.storeFingerprint}` : ""}`,
    `service: platform=${report.platform} backend=${report.serviceBackend}`,
  ];
  if (report.memory !== undefined) {
    const mib = (bytes: number): string => `${Math.round(bytes / (1024 * 1024))}MiB`;
    const cgroupLabel =
      report.memory.budget.cgroupLimitBytes !== null
        ? `${mib(report.memory.budget.cgroupLimitBytes)} (${report.memory.budget.cgroupSource})`
        : "uncapped";
    lines.push(
      `memory: rss=${mib(report.memory.process.rssBytes)} cgroup=${cgroupLabel} ` +
        `slabCap=${mib(report.memory.budget.maxVectorSlabBytes)} (${report.memory.budget.slabCapSource}) ` +
        `softGuard=${mib(report.memory.budget.softRssThresholdBytes)}`,
    );
    lines.push(
      `concurrency: ingest=${report.memory.concurrency.ingest} embed=${report.memory.concurrency.embed} ` +
        `vision=${report.memory.concurrency.vision} ocr=${report.memory.concurrency.ocr} ` +
        `autoEnrich=${report.memory.concurrency.autoEnrich ? "on" : "off"}`,
    );
    for (const advisory of report.memory.advisories) {
      lines.push(`advisory (memory): ${advisory}`);
    }
  }
  for (const check of report.checks) {
    const marker = check.status === "pass" ? "ok" : check.status === "fail" ? "fail" : "skip";
    lines.push(`${marker} ${check.id}: ${check.summary}`);
  }
  for (const warning of report.warnings) lines.push(`warning (${warning.code}): ${warning.message}`);
  for (const line of report.recovery) lines.push(`recovery: ${line}`);
  return lines.join("\n");
}

async function commandDoctor(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  const apiKey = flag(args, "api-key", "apiKey") ?? env.CORTEX_API_KEY;
  const timeoutRaw = integerFlag(args, "timeout-ms");
  const rawHarness = flag(args, "harness")?.trim().toLowerCase();
  if (rawHarness !== undefined && rawHarness !== "hermes" && rawHarness !== "all") {
    throw new UsageError(`doctor: unknown --harness "${rawHarness}" (expected hermes or all)`);
  }
  const report = await runCortexDoctor({
    disposable: bool(args, "disposable"),
    offline: bool(args, "offline"),
    ...(flag(args, "db") !== undefined ? { dbPath: flag(args, "db") } : {}),
    ...(flag(args, "dir", "data-dir") !== undefined
      ? { dataDir: flag(args, "dir", "data-dir") }
      : {}),
    ...(flag(args, "daemon", "url") !== undefined
      ? { daemonUrl: flag(args, "daemon", "url") }
      : {}),
    ...(flag(args, "scope") !== undefined ? { scopeId: flag(args, "scope") } : {}),
    ...(flag(args, "home") !== undefined ? { homeDir: flag(args, "home") } : {}),
    ...(rawHarness !== undefined ? { harness: rawHarness } : {}),
    ...(bool(args, "local") ? { local: true } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(timeoutRaw !== undefined ? { timeoutMs: Math.max(1, timeoutRaw) } : {}),
    env,
  });
  const reportText = formatDoctorReportText(report);
  return {
    data: { command: "doctor", ...report, text: reportText },
    text: reportText,
    exitCode: report.exitCode,
  };
}

// ---------------------------------------------------------------------------
// `cortex vision` — governed image captioning, locally or over the daemon
// ---------------------------------------------------------------------------

type VisionSubcommand = "run" | "status" | "abort";

function visionSubcommandFrom(args: ParsedInvocation): VisionSubcommand {
  const raw = (args.positionals[0] ?? "").trim().toLowerCase();
  if (raw === "" || raw === "run") return "run";
  if (raw === "status") return "status";
  if (raw === "abort") return "abort";
  throw new UsageError(`vision: unknown subcommand "${raw}" (try status or abort)`);
}

/** Injectable seams (`fetch`, probe budget) so tests stay hermetic. */
export interface VisionCommandOptions {
  fetchImpl?: typeof fetch;
  probeTimeoutMs?: number;
}



function visionOptionFrom(args: ParsedInvocation): VisionConfigOption {
  const option: VisionConfigOption = {};
  const model = flag(args, "model");
  if (model !== undefined && model.trim().length > 0) option.model = model.trim();
  const concurrency = integerFlag(args, "concurrency");
  if (concurrency !== undefined) option.concurrency = concurrency;
  const baseUrl = flag(args, "base-url", "vision-base-url");
  if (baseUrl !== undefined && baseUrl.trim().length > 0) option.baseUrl = baseUrl.trim();
  const apiKey = flag(args, "vision-api-key");
  if (apiKey !== undefined && apiKey.trim().length > 0) option.apiKey = apiKey.trim();
  return option;
}

function visionFailureCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
}

/** Retryable vs permanent failure counts, when the source carries them. */
function visionFailureBreakdown(
  source: JsonObject | undefined,
): { retryable: number; permanent: number } | undefined {
  if (!source) return undefined;
  const candidates: JsonObject[] = [source];
  const coverage = asJsonObject(source["visionCoverage"]);
  if (coverage) candidates.push(coverage);
  for (const candidate of candidates) {
    const hasRetryable =
      typeof candidate["imagesFailedRetryable"] === "number" &&
      Number.isFinite(candidate["imagesFailedRetryable"]);
    const hasPermanent =
      typeof candidate["imagesFailedPermanent"] === "number" &&
      Number.isFinite(candidate["imagesFailedPermanent"]);
    if (hasRetryable || hasPermanent) {
      return {
        retryable: hasRetryable ? visionFailureCount(candidate["imagesFailedRetryable"]) : 0,
        permanent: hasPermanent ? visionFailureCount(candidate["imagesFailedPermanent"]) : 0,
      };
    }
  }
  return undefined;
}

function visionFailureBreakdownLine(
  source: JsonObject | undefined,
): string | undefined {
  const breakdown = visionFailureBreakdown(source);
  if (!breakdown) return undefined;
  if (breakdown.retryable === 0 && breakdown.permanent === 0) return undefined;
  return (
    `  failures: ${breakdown.retryable} retryable, ${breakdown.permanent} permanent` +
    (breakdown.permanent > 0 ? " (needs repair)" : "")
  );
}

/** Human summary shared by the local and daemon paths. */
function visionSummaryText(label: string, report: JsonObject): string {
  const read = (key: string): number => {
    const value = report[key];
    return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
  };
  const model = textFrom(report["model"]) ?? "vision";
  const dryRun = report["dryRun"] === true;
  const lines = [
    `${label}: ${dryRun ? "plan" : "caption backfill"} with ${model}`,
    `  images: ${read("imagesCaptioned")} captioned, ${read("imagesSkippedLowSignal")} low-signal, ` +
      `${read("imagesFailed")} failed, ${read("imagesUnprocessed")} unprocessed, ` +
      `${read("imagesRemaining")} remaining (${read("imagesTotal")} selected)`,
    `  ${read("modelCalls")} model call(s), ${read("cacheHits")} cache hit(s), ` +
      `${read("inputTokens")}/${read("outputTokens")} tokens, ${read("elapsedMs")}ms`,
  ];
  const breakdownLine = visionFailureBreakdownLine(report);
  if (breakdownLine !== undefined) lines.push(breakdownLine);
  return lines.join("\n");
}

function visionCapabilityText(scopeId: string, capability: JsonObject): string {
  const active = capability["active"] === true;
  const model = textFrom(capability["model"]) ?? "(none)";
  const reason = textFrom(capability["reason"]);
  const headline = active
    ? `Vision active for ${scopeId}: ${model} (${textFrom(capability["mode"]) ?? "configured"}, concurrency ${String(capability["concurrency"] ?? 0)})`
    : `Vision unavailable for ${scopeId}: ${reason ?? "not configured"} (model ${model})`;
  return headline;
}

/** Local status: coverage from the store plus the resolved capability. */
function visionLocalStatus(
  ctx: CliContext,
  config: ReturnType<typeof resolveVisionConfig>,
): CommandOutcome {
  const coverage = ctx.engine.visionStore.getScopeVisionCoverage(ctx.scopeId);
  const capability = new VisionCapabilityRegistry().getCachedStatus(config);
  const data: JsonObject = {
    command: "vision-status",
    scopeId: ctx.scopeId,
    mode: "local",
    coverage,
    vision: capability,
    job: null,
  };
  const lines = [
    visionCapabilityText(ctx.scopeId, { ...capability } as JsonObject),
    `  images: ${coverage.imagesCaptioned} captioned, ${coverage.imagesSkippedLowSignal} low-signal, ` +
      `${coverage.imagesFailed} failed, ${coverage.imagesPending} pending ` +
      `(${coverage.imagesTotal} in ${coverage.documentsWithImages} document(s))`,
  ];
  const breakdownLine = visionFailureBreakdownLine(coverage as unknown as JsonObject);
  if (breakdownLine !== undefined) lines.push(breakdownLine);
  return { data, text: lines.join("\n") };
}

/**
 * `cortex vision [status|abort]` — caption the images a document import
 * registered, so recall can cite a diagram instead of losing it.
 *
 * Remote (`--daemon <url>` / the daemon URL env var): the daemon runs the backfill and
 * the CLI polls its job. Local: the same `VisionBackfillWorker` runs against
 * this store, gated on a real capability probe so a text-only model fails once
 * with an actionable message instead of per image.
 */
export async function commandVision(
  args: ParsedInvocation,
  ctx: CliContext,
  options: VisionCommandOptions = {},
): Promise<CommandOutcome> {
  assertSingleScopeWrite(args, ctx.env);
  const sub = visionSubcommandFrom(args);
  const remote = resolveRemoteDaemonTarget(args, ctx.env);
  if (remote !== undefined) return visionRemote(args, ctx.env, remote, sub, options);

  const config = resolveVisionConfig(ctx.env, ctx.models.builderLlm, visionOptionFrom(args));
  if (sub === "status") return visionLocalStatus(ctx, config);
  if (sub === "abort") {
    throw new UsageError(
      "vision abort needs a daemon job: pass --daemon <url> (a local run has no job to abort)",
    );
  }

  if (config === undefined) {
    return {
      data: {
        command: "vision",
        scopeId: ctx.scopeId,
        mode: "local",
        status: "unconfigured",
        reason: "vision_unconfigured",
        message: visionUnconfiguredMessage(),
        vision: { active: false, mode: "off", model: null, concurrency: 0, reason: "vision_unconfigured" },
      },
      text: visionUnconfiguredMessage(),
      exitCode: 1,
    };
  }

  const registry = new VisionCapabilityRegistry();
  const dryRun = bool(args, "dry-run");
  const capability = dryRun
    ? registry.getCachedStatus(config)
    : await registry.probeCapability(config, {
        ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
        ...(options.probeTimeoutMs !== undefined ? { timeoutMs: options.probeTimeoutMs } : {}),
      });
  if (!capability.active) {
    const reason = capability.reason ?? "vision_unavailable";
    const hint = visionCapabilityHint(config, reason);
    const message = `Vision unavailable for ${ctx.scopeId} (${reason}): ${hint}`;
    return {
      data: {
        command: "vision",
        scopeId: ctx.scopeId,
        mode: "local",
        status: "unavailable",
        reason,
        message,
        vision: capability,
      },
      text: message,
      exitCode: 1,
    };
  }

  const client = new OpenAICompatibleVisionClient({
    baseUrl: config.baseUrl,
    model: config.model,
    ...(config.apiKey !== undefined ? { apiKey: config.apiKey } : {}),
    endpointLabel: config.endpointLabel,
    ...(options.fetchImpl !== undefined ? { fetch: options.fetchImpl } : {}),
  });
  const worker = new VisionBackfillWorker({
    store: ctx.engine.visionStore,
    engine: ctx.engine,
    client,
    signer: ctx.identity,
  });
  const sourceUri = flag(args, "source", "source-uri");
  const maxImages = integerFlag(args, "max-images");
  const retryFailed = bool(args, "retry-failed", "include-failed");
  const retryImageIdRaw = flag(args, "retry-image-id", "retry_image_id");
  const retryImageId =
    retryImageIdRaw !== undefined && retryImageIdRaw.trim().length > 0
      ? retryImageIdRaw.trim()
      : undefined;
  const report = await worker.run({
    scopeId: ctx.scopeId,
    dryRun,
    ...(retryFailed ? { retryFailed: true } : {}),
    ...(retryImageId !== undefined ? { retryImageId } : {}),
    concurrency: config.concurrency,
    ...(sourceUri !== undefined && sourceUri.trim().length > 0 ? { sourceUri: sourceUri.trim() } : {}),
    ...(maxImages !== undefined ? { maxImages } : {}),
  });
  const reportData: JsonObject = { ...report };
  const data: JsonObject = {
    command: "vision",
    scopeId: ctx.scopeId,
    mode: "local",
    status: report.visionUnavailable ? "unavailable" : report.aborted ? "aborted" : "completed",
    vision: capability,
    ...(retryImageId !== undefined ? { retryImageId } : {}),
    ...reportData,
  };
  const summarySource: JsonObject = {
    ...reportData,
    visionCoverage: ctx.engine.visionStore.getScopeVisionCoverage(ctx.scopeId) as unknown as JsonObject,
  };
  const text = visionSummaryText(`Vision for ${ctx.scopeId}`, summarySource);
  if (report.visionUnavailable) {
    return {
      data,
      text: `${text}\nThe model rejected image input; ${visionCapabilityHint(config, "vision_unavailable")}.`,
      exitCode: 1,
    };
  }
  return { data, text };
}

/** `cortex vision [status|abort]` against `--daemon <url>` / the daemon URL env. */
async function visionRemote(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  target: RemoteDaemonTarget,
  sub: VisionSubcommand,
  options: VisionCommandOptions = {},
): Promise<CommandOutcome> {
  const scopeId = await remoteVisionScopeId(args, env, target, options.fetchImpl);
  const jobId = flag(args, "job", "job-id")?.trim();
  const requestOptions = {
    timeoutMs: 60_000,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  };

  if (sub === "status") {
    const query = new URLSearchParams();
    if (jobId !== undefined && jobId.length > 0) query.set("jobId", jobId);
    else query.set("scope", scopeId);
    const payload = await daemonRequest(target, "GET", `/v1/vision/status?${query.toString()}`, requestOptions);
    const report = asJsonObject(payload["report"]);
    const data: JsonObject = {
      command: "vision-status",
      scopeId,
      mode: "daemon",
      daemonUrl: target.url,
      ...payload,
    };
    return {
      data,
      text: report !== undefined ? visionSummaryText("Vision status", report) : visionStatusText(payload),
    };
  }

  if (sub === "abort") {
    const payload = await daemonRequest(target, "POST", "/v1/vision/abort", {
      json: {
        scopeId,
        ...(jobId !== undefined && jobId.length > 0 ? { jobId } : {}),
      },
      ...requestOptions,
    });
    const aborted = payload["aborted"] !== false && payload["success"] !== false;
    const data: JsonObject = {
      command: "vision-abort",
      scopeId,
      mode: "daemon",
      daemonUrl: target.url,
      aborted,
      ...payload,
    };
    return {
      data,
      text: aborted
        ? `Aborted the vision job${jobId !== undefined ? ` ${jobId}` : ` in ${scopeId}`}.`
        : `Nothing was in flight${jobId !== undefined ? ` for ${jobId}` : ` in ${scopeId}`}.`,
    };
  }

  const dryRun = bool(args, "dry-run");
  const sourceUri = flag(args, "source", "source-uri");
  const concurrency = integerFlag(args, "concurrency");
  const maxImages = integerFlag(args, "max-images");
  const model = flag(args, "model");
  const retryFailed = bool(args, "retry-failed", "include-failed");
  const retryImageIdRaw = flag(args, "retry-image-id", "retry_image_id");
  const retryImageId =
    retryImageIdRaw !== undefined && retryImageIdRaw.trim().length > 0
      ? retryImageIdRaw.trim()
      : undefined;
  let payload = await daemonRequest(target, "POST", "/v1/vision", {
    json: {
      scopeId,
      ...(sourceUri !== undefined && sourceUri.trim().length > 0 ? { sourceUri: sourceUri.trim() } : {}),
      ...(dryRun ? { dryRun: true } : {}),
      ...(retryFailed ? { retryFailed: true } : {}),
      ...(retryImageId !== undefined ? { retryImageId } : {}),
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(maxImages !== undefined ? { maxImages } : {}),
      ...(model !== undefined && model.trim().length > 0 ? { model: model.trim() } : {}),
    },
    ...requestOptions,
  });
  const acceptedJobId = textFrom(payload["jobId"]) ?? textFrom(payload["id"]);
  const noWait = bool(args, "no-wait");
  let status = textFrom(payload["status"]) ?? "queued";
  if (!dryRun && !noWait && acceptedJobId !== undefined && !isTerminalJobStatus(status)) {
    payload = await pollRemoteJob(
      target,
      "/v1/vision/status",
      acceptedJobId,
      options.fetchImpl,
      resolveRemoteJobTimeoutMs(args),
    );
    status = textFrom(payload["status"]) ?? status;
  }
  const report =
    asJsonObject(payload["report"]) ??
    (payload["imagesCaptioned"] !== undefined || payload["imagesTotal"] !== undefined
      ? payload
      : undefined);
  const plan =
    asJsonObject(payload["plan"]) ??
    (dryRun && payload["imagesTotal"] !== undefined ? payload : undefined);
  const data: JsonObject = {
    // The report first: the invocation's own `scopeId`/`status` win over the
    // daemon's echo so the envelope always names what *this* command targeted.
    ...(report !== undefined ? report : {}),
    command: "vision",
    scopeId,
    mode: "daemon",
    daemonUrl: target.url,
    dryRun,
    status,
    ...(acceptedJobId !== undefined && acceptedJobId.length > 0 ? { jobId: acceptedJobId } : {}),
    ...(plan !== undefined ? { plan } : {}),
    ...(report !== undefined ? { report } : {}),
  };
  const text = plan !== undefined
    ? `Vision plan for ${scopeId}: ${String(plan["imagesTotal"] ?? 0)} image(s), ` +
      `${String(plan["modelCalls"] ?? 0)} model call(s), ${String(plan["cacheHits"] ?? 0)} cached, ` +
      `${String(plan["imagesRemaining"] ?? 0)} remaining`
    : report !== undefined
      ? visionSummaryText(`Vision for ${scopeId}`, report)
      : `Vision job${acceptedJobId !== undefined ? ` ${acceptedJobId}` : ""} for ${scopeId}: ${status}${noWait ? " (not polled)" : ""}`;
  return {
    data,
    text,
    ...(status.toLowerCase() === "failed" ? { exitCode: 1 } : {}),
  };
}

function visionStatusText(payload: JsonObject): string {
  const job = asJsonObject(payload["job"]) ?? payload;
  const status = textFrom(job["status"]) ?? "unknown";
  const scope = textFrom(job["scopeId"]) ?? "";
  const jobId = textFrom(job["jobId"]) ?? textFrom(job["id"]);
  const lines = [
    `Vision job${jobId !== undefined ? ` ${jobId}` : ""}${scope.length > 0 ? ` in ${scope}` : ""}: ${status}`,
  ];
  const coverage =
    asJsonObject(payload["visionCoverage"]) ?? asJsonObject(job["visionCoverage"]);
  if (coverage) {
    lines.push(
      `  images: ${visionFailureCount(coverage["imagesCaptioned"])} captioned, ` +
        `${visionFailureCount(coverage["imagesSkippedLowSignal"])} low-signal, ` +
        `${visionFailureCount(coverage["imagesFailed"])} failed, ` +
        `${visionFailureCount(coverage["imagesPending"])} pending ` +
        `(${visionFailureCount(coverage["imagesTotal"])} in ${visionFailureCount(coverage["documentsWithImages"])} document(s))`,
    );
    const breakdownLine = visionFailureBreakdownLine(coverage);
    if (breakdownLine !== undefined) lines.push(breakdownLine);
  }
  return lines.join("\n");
}

/** Dispatcher entry for the daemon path: never opens SQLite. */
async function commandVisionOverDaemon(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  options: VisionCommandOptions = {},
): Promise<CommandOutcome> {
  const target = resolveRemoteDaemonTarget(args, env);
  if (target === undefined) throw new UsageError("vision: no daemon selected");
  assertSingleScopeWrite(args, env);
  return visionRemote(args, env, target, visionSubcommandFrom(args), options);
}

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------

function contextOptionsFromArgs(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): CliContextOptions {
  return {
    dataDir: flag(args, "dir", "data-dir"),
    dbPath: flag(args, "db"),
    scopeId: flag(args, "scope"),
    principalId: flag(args, "principal"),
    env,
  };
}

/** Commands that a running daemon can execute with identical output. */
const DAEMON_PROXY_COMMANDS = new Set([
  "record",
  "recall",
  "assert",
  "forget",
  "archive",
  "unarchive",
  "scopes",
]);

/**
 * Human scope label for the proxy path's `… in <scope>` lines.
 *
 * The local path renders the scope `openCliContext` resolved; without opening
 * SQLite the closest honest label is the operator's explicit selector (alias
 * normalized like `resolveScopeId`: `private` → `scope:private`), then
 * `CORTEX_SCOPE`, then the daemon's own default scope from `/health`.
 */
function proxyScopeLabel(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  target: DaemonTarget,
): string {
  const normalize = (value: string): string =>
    value.includes(":") ? value : `scope:${value}`;
  const explicit = flag(args, "scope")?.trim();
  if (explicit !== undefined && explicit.length > 0 && explicit !== ALL_SCOPES_WILDCARD) {
    return normalize(explicit);
  }
  const fromEnv = env.CORTEX_SCOPE?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0 && fromEnv !== ALL_SCOPES_WILDCARD) {
    return normalize(fromEnv);
  }
  const daemonScope =
    typeof target.health.scope === "string" ? target.health.scope.trim() : "";
  return daemonScope.length > 0 ? daemonScope : DEFAULT_PRIVATE_SCOPE_ID;
}

/**
 * Resolve the daemon this invocation should proxy to, or `undefined` for the
 * ordinary direct-SQLite path.
 *
 * `--local` skips the probe entirely. Otherwise the lock under the invocation's
 * data dir is preferred; an explicit `--daemon <url>` is probed directly and is
 * trusted to name its own store/principal (the operator asked for it).
 */
async function resolveProxyTarget(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): Promise<DaemonTarget | undefined> {
  if (bool(args, "local")) return undefined;
  const dataDir = resolveDataDir(flag(args, "dir", "data-dir"), env);
  const dbPath = resolveDbPath(dataDir, flag(args, "db"), env);
  const apiKey = flag(args, "api-key", "apiKey") ?? env.CORTEX_API_KEY;
  const daemonUrl = flag(args, "daemon");
  if (daemonUrl !== undefined) {
    return resolveRunningDaemon({
      dataDir,
      env,
      ...(apiKey ? { apiKey } : {}),
      daemonUrl,
    });
  }
  // A configured daemon URL is authoritative for memory commands: a
  // disconnected daemon fails closed instead of silently opening a local store.
  const envDaemonUrl = env[DAEMON_URL_ENV]?.trim();
  if (envDaemonUrl !== undefined && envDaemonUrl.length > 0) {
    return resolveRunningDaemon({
      dataDir,
      env,
      ...(apiKey ? { apiKey } : {}),
      daemonUrl: envDaemonUrl,
    });
  }
  let expectedPrincipalId: string | undefined;
  try {
    expectedPrincipalId = readIdentity(dataDir)?.principalId;
  } catch {
    /* a corrupt identity is reported by the local open path, not the probe */
  }
  return resolveRunningDaemon({
    dataDir,
    env,
    expectedDbPath: dbPath,
    ...(apiKey ? { apiKey } : {}),
    ...(expectedPrincipalId !== undefined ? { expectedPrincipalId } : {}),
  });
}

function redactIdentity(identity: CortexIdentity): JsonObject {
  return {
    principalId: identity.principalId,
    kind: identity.kind,
    keyId: identity.keyId,
    machineId: identity.machineId ?? null,
    ownerPrincipalId: identity.ownerPrincipalId ?? null,
    publicKeyPem: identity.publicKeyPem,
    createdAt: identity.createdAt,
  };
}

async function commandInit(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  const result = initCortex(contextOptionsFromArgs(args, env));
  return {
    data: {
      command: "init",
      version: CORTEX_VERSION,
      dataDir: result.dataDir,
      dbPath: result.dbPath,
      principalId: result.identity.principalId,
      principal: redactIdentity(result.identity),
      scopeId: result.scopeId,
      scopes: result.scopes,
    },
    text: `Cortex ${CORTEX_VERSION} initialized at ${result.dataDir}\n  principal: ${result.identity.principalId} (${result.identity.keyId})\n  database:  ${result.dbPath}\n  scope:     ${result.scopeId}`,
  };
}

async function commandServe(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
  io: CliRunIO,
  wantsJson: boolean,
): Promise<CommandOutcome> {
  // Daemon mode: default to the built-in CPU reranker (`rerank:cpu-local`) so
  // `cortex serve` boots green in Basic mode unless `CORTEX_RERANK=off`.
  const models = createModelsFromEnv(env, { defaultCpuReranker: true });
  const slabFlag = flag(args, "max-vector-slab-bytes", "maxVectorSlabBytes");
  let memoryBudget: ReturnType<typeof resolveDaemonMemoryBudget>;
  try {
    memoryBudget = resolveDaemonMemoryBudget({
      ...(slabFlag !== undefined ? { cliMaxVectorSlabBytes: slabFlag } : {}),
      env,
    });
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : String(error));
  }
  const ctx = openCliContext({
    ...contextOptionsFromArgs(args, env),
    env,
    models,
    maxVectorSlabBytes: memoryBudget.maxVectorSlabBytes,
  });
  // Bind precedence: `--host`/`--port` > the already-shipped daemon host/port
  // env vars > 127.0.0.1:8787. The resolver lives in `service.ts` so
  // `cortex service install` renders the exact address this command would use.
  const hostFlag = flag(args, "host");
  const portFlag = integerFlag(args, "port");
  const binding = resolveServeBinding(env, {
    ...(hostFlag !== undefined ? { host: hostFlag } : {}),
    ...(portFlag !== undefined ? { port: portFlag } : {}),
  });
  const port = binding.port;
  const host = binding.host;
  const apiKey = flag(args, "api-key", "apiKey") ?? env.CORTEX_API_KEY;
  /**
   * Non-loopback bind safety: before a single socket exists, refuse to expose
   * the store on `0.0.0.0`/`::`/a LAN address unless the daemon enforces auth
   * (legacy key, or the require-API-key mode with an active scoped key) or the
   * operator explicitly accepts the exposure with `--insecure-bind`.
   */
  const bindSafety = (() => {
    try {
      return assertSafeBind({
        host,
        authEnforced: bindAuthEnforced({
          ...(apiKey ? { apiKey } : {}),
          env,
          keyStore: new ApiKeyStore(ctx.engine.db),
        }),
        ...(bool(args, "insecure-bind") ? { insecureBind: true } : {}),
      });
    } catch (error) {
      // Refused before listening: release the store so the CLI process (and a
      // test runner) is not left holding an open SQLite handle.
      ctx.close();
      throw error;
    }
  })();
  if (bindSafety.warning !== undefined) {
    io.stderr?.(`cortex: warning: ${bindSafety.warning}\n`);
  }
  // Off-agent human governance: a separate curator keypair + separate token.
  // The agent X-API-Key is never accepted on POST /v1/approve.
  const curatorId = flag(args, "curator-id") ?? env.CORTEX_CURATOR_ID ?? "human:curator";
  const curator = loadOrCreateCuratorKeypair(ctx.dataDir, {
    principalId: curatorId,
    kind: "curator",
  });
  ctx.engine.registerPrincipal(curator);
  const curatorToken = flag(args, "curator-token") ?? env.CORTEX_CURATOR_TOKEN;
  const learningWorker = bool(args, "learning-worker");
  const warmup = bool(args, "warmup");
  const warmupScopesRaw = flag(args, "warmup-scopes");
  const warmupScopes =
    warmupScopesRaw === undefined
      ? undefined
      : warmupScopesRaw
          .split(",")
          .map((value) => value.trim())
          .filter((value) => value.length > 0);
  const warmupMaxScopesRaw = integerFlag(args, "warmup-max-scopes");
  const warmupMaxScopes =
    warmupMaxScopesRaw === undefined ? undefined : Math.max(0, warmupMaxScopesRaw);
  const server = createCortexHttpServer(ctx.engine, ctx.identity, {
    ...(apiKey ? { apiKey } : {}),
    ...(curatorToken ? { curatorToken } : {}),
    curatorSigner: curator,
    defaultScopeId: ctx.scopeId,
    dataDir: ctx.dataDir,
    port,
    host,
    env,
    capabilities: models.summary.capabilities,
    ...(models.builderLlm ? { builderLlm: models.builderLlm } : {}),
    // Only the typed System One client can triage entity pairs inside the
    // enrichment worker; a `/decisions` client keeps its write-screen role.
    ...(models.decisionModel instanceof SystemOneDecisionsClient
      ? { decisionClient: models.decisionModel }
      : {}),
    defaultRerank: Boolean(models.reranker),
    memoryBudget,
    onMemoryLog: (line) => {
      io.stderr?.(`${line}\n`);
    },
    ...(learningWorker ? { learningWorker: true } : {}),
    ...(warmup ? { warmup: true } : {}),
    ...(warmupScopes && warmupScopes.length > 0 ? { warmupScopes } : {}),
    ...(warmupMaxScopes !== undefined ? { warmupMaxScopes } : {}),
    onRequest: bool(args, "quiet")
      ? undefined
      : (info) => {
          io.stderr?.(`${info.method} ${info.path} ${info.status} ${info.elapsedMs}ms\n`);
        },
  });
  let info: { url: string; host: string; port: number };
  try {
    info = await server.listen(port, host);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "EADDRINUSE") {
      throw new CortexError(
        "invalid_request",
        `cannot bind ${host}:${port}: address already in use — another cortex serve ` +
          `(or any other process) is listening there; stop it or pass --port <n>`,
      );
    }
    throw error;
  }
  const body = {
    success: true,
    command: "serve",
    url: info.url,
    host: info.host,
    port: info.port,
    hostSource: binding.hostSource,
    portSource: binding.portSource,
    ui: `${info.url}/ui`,
    scopeId: ctx.scopeId,
    principalId: ctx.identity.principalId,
    curatorId: curator.principalId,
    curatorTokenRequired: Boolean(curatorToken),
    bindLevel: bindSafety.level,
    models: ctx.models.summary,
    health: healthBody(
      httpContext(ctx, {
        env,
        capabilities: models.summary.capabilities,
        ...(models.builderLlm ? { builderLlm: models.builderLlm } : {}),
        defaultRerank: Boolean(models.reranker),
      }),
    ),
  };
  /**
   * Publish `daemon.json` only once the socket is actually up: the port in it
   * is the bound one (`server.address().port`), so a `--port 0` daemon still
   * advertises the real address every CLI will probe.
   */
  const daemonLock: DaemonLock = {
    pid: process.pid,
    host: info.host,
    port: info.port,
    dbPath: ctx.dbPath,
    principalId: ctx.identity.principalId,
    version: CORTEX_VERSION,
    startedAt: Date.now(),
  };
  try {
    writeDaemonLock(ctx.dataDir, daemonLock);
  } catch (error) {
    // A lock this process cannot write only disables auto-proxy; the daemon
    // itself must still run.
    io.stderr?.(
      `cortex: warning: could not write ${ctx.dataDir}/daemon.json ` +
        `(${(error as Error).message}); local commands will open SQLite directly\n`,
    );
  }
  /** PID-checked: a successor that already wrote its own lock is never clobbered. */
  const releaseDaemonLock = (): void => {
    clearDaemonLock(ctx.dataDir, daemonLock.pid);
  };
  io.stdout?.(
    wantsJson
      ? `${JSON.stringify(body)}\n`
      : `Cortex daemon listening on ${info.url} (scope ${ctx.scopeId}, UI ${info.url}/ui)\n`,
  );
  await new Promise<void>((resolvePromise) => {
    const shutdown = (): void => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void server.close().finally(() => {
        releaseDaemonLock();
        ctx.close();
        resolvePromise();
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
  releaseDaemonLock();
  return { data: { ...body }, text: "", silent: true };
}

const SERVICE_ACTIONS = ["install", "status", "uninstall"] as const;
type ServiceAction = (typeof SERVICE_ACTIONS)[number];

function serviceAction(raw: string | undefined): ServiceAction {
  const action = (raw ?? "status").toLowerCase();
  if (!SERVICE_ACTIONS.includes(action as ServiceAction)) {
    throw new UsageError(
      `unknown service action "${action}" (expected install, status or uninstall)`,
    );
  }
  return action as ServiceAction;
}

/**
 * `cortex service install|status|uninstall` — the daemon's service lifecycle.
 *
 * Linux gets a `systemd --user` unit; macOS gets a `launchd` LaunchAgent
 * (`~/Library/LaunchAgents/eco.cortex.<name>.plist`). Both are rendered from
 * exactly the values `cortex serve` would use: the same `--dir`, the same
 * host/port precedence (flag > daemon env > default) and the same absolute
 * interpreter. `--dry-run` prints the definition and touches nothing; an absent
 * supervisor installs the definition and reports the manual activation command
 * instead of pretending the service is running. The wording follows the
 * platform so Linux output is unchanged.
 */
async function commandService(
  args: ParsedInvocation,
  env: Record<string, string | undefined>,
): Promise<CommandOutcome> {
  const action = serviceAction(args.positionals[0]);
  const launchd = serviceBackendFor() === "launchd";
  const serviceName = flag(args, "name", "service-name");
  const unitDirFlag = flag(args, "unit-dir");
  // `--unit-dir` follows the same `~` expansion as `--dir`; a relative value is
  // resolved against the cwd once here, never by systemd.
  const unitDir =
    unitDirFlag !== undefined ? resolve(expandHomePath(unitDirFlag)) : undefined;
  const dryRun = bool(args, "dry-run");
  const dataDir = resolveDataDir(flag(args, "dir", "data-dir"), env);
  const hostFlag = flag(args, "host");
  const portFlag = integerFlag(args, "port");
  if (portFlag !== undefined && (portFlag < 1 || portFlag > 65_535)) {
    throw new UsageError("--port must be an integer between 1 and 65535");
  }
  const binding = resolveServeBinding(env, {
    ...(hostFlag !== undefined ? { host: hostFlag } : {}),
    ...(portFlag !== undefined ? { port: portFlag } : {}),
  });
  const envFileFlag = flag(args, "env-file");
  // A unit `EnvironmentFile=` must be absolute (or a `%`-specifier): systemd
  // ignores relative paths without a word, so `./daemon.env` is resolved here.
  const envFilePath =
    envFileFlag !== undefined ? resolveUnitEnvFilePath(envFileFlag) : undefined;
  const manage = {
    ...(serviceName !== undefined ? { serviceName } : {}),
    ...(unitDir !== undefined ? { unitDir } : {}),
    dryRun,
  };

  if (action === "install") {
    /**
     * The unit's own environment is what the daemon boots with: `--env-file`
     * (or the default `~/.config/cortex/cortex.env`) for systemd, and the same
     * file loaded into the LaunchAgent. An auth env var there (or an auth flag
     * on this invocation) is what makes a non-loopback bind safe; otherwise the
     * guard fails closed exactly like `cortex serve` would on boot.
     */
    const unitEnvFile = launchd
      ? resolveLaunchdEnvFilePath(envFileFlag)
      : expandUnitEnvFileSpecifier(envFilePath ?? DEFAULT_ENV_FILE);
    const apiKeyFlag = flag(args, "api-key", "apiKey");
    const bindSafety = assertSafeBind({
      host: binding.host,
      authEnforced: bindAuthEnforced({
        ...(apiKeyFlag !== undefined ? { apiKey: apiKeyFlag } : {}),
        env,
        envFileVars: readEnvFileVarsQuiet(unitEnvFile),
      }),
      ...(bool(args, "insecure-bind") ? { insecureBind: true } : {}),
    });
    const result: ServiceInstallResult = await installUserService({
      runtimePath: process.execPath,
      cliEntrypoint: defaultCliEntrypoint(),
      dataDir,
      host: binding.host,
      port: binding.port,
      ...(envFilePath !== undefined ? { envFilePath } : {}),
      ...manage,
    });
    if (bindSafety.warning !== undefined) result.warnings.push(bindSafety.warning);
    // `launchctl` has no optional EnvironmentFile=: the values are loaded into
    // the plist at install time. Dry-run/JSON print `result.unit`, whose env
    // values are `[REDACTED]`; the real ones live only in the 0600 plist.
    const launchdEnvFile = launchd ? resolveLaunchdEnvFilePath(envFileFlag) : undefined;
    const unitLabel = launchd
      ? (result.label ?? `${result.serviceName}.plist`)
      : `${result.serviceName}.service`;
    const headline = result.dryRun
      ? `Cortex service dry run for ${unitLabel} (nothing written)`
      : `Cortex service installed at ${result.unitPath}`;
    const text = [
      headline,
      `  runtime : ${result.runtimePath}`,
      `  data dir: ${dataDir}`,
      `  bind    : ${binding.host}:${binding.port} ` +
        `(host from ${binding.hostSource}, port from ${binding.portSource})`,
      launchd
        ? `  env file: ${launchdEnvFile ?? defaultLaunchdEnvFile()} ` +
          `(optional, loaded into the LaunchAgent at install time)`
        : `  env file: ${envFilePath ?? DEFAULT_ENV_FILE} (optional, EnvironmentFile=-)`,
      `  enabled : ${result.enabled ? "yes" : "no"}`,
      `  active  : ${result.active ? "yes" : "no"}`,
      ...(result.enabled && result.active
        ? []
        : [`  manual  : ${result.manualCommand}`]),
      ...result.warnings.map((warning) => `  warning: ${warning}`),
      // The dry-run body is the redacted render (env values shown as
      // [REDACTED]); real values never appear in stdout or --json.
      ...(result.dryRun ? ["", result.unit.trimEnd()] : []),
    ].join("\n");
    return {
      data: { command: "service", action, dataDir, ...result },
      text,
    };
  }

  if (action === "uninstall") {
    const result: ServiceUninstallResult = await uninstallUserService(manage);
    const unitLabel = launchd
      ? (result.label ?? `${result.serviceName}.plist`)
      : `${result.serviceName}.service`;
    const text = [
      result.dryRun
        ? `Cortex service dry run for ${unitLabel} (nothing removed)`
        : result.removed
          ? `Cortex service removed at ${result.unitPath}`
          : `Cortex service already absent at ${result.unitPath}`,
      `  enabled : no`,
      `  active  : no`,
      ...result.warnings.map((warning) => `  warning: ${warning}`),
    ].join("\n");
    return { data: { command: "service", action, ...result }, text };
  }

  const result: ServiceStatusResult = await userServiceStatus({
    ...manage,
    ...(envFilePath !== undefined ? { envFilePath } : {}),
    runtimePath: process.execPath,
  });
  const unitLabel = launchd
    ? (result.label ?? `${result.serviceName}.plist`)
    : `${result.serviceName}.service`;
  const presence = result.unitFilePresent
    ? launchd
      ? "plist present"
      : "unit file present"
    : launchd
      ? "plist missing"
      : "unit file missing";
  const text = [
    `Cortex service ${unitLabel}: ` +
      `${presence}, ${result.enabledState}, ${result.activeState}`,
    `  ${launchd ? "plist file" : "unit file"}: ${result.unitPath}`,
    `  enabled  : ${result.enabledState}`,
    `  active   : ${result.activeState}`,
    `  runtime  : ${result.runtimePath ?? process.execPath} ` +
      `(${result.runtimeValid === false ? "not executable" : "executable"})`,
    `  manual   : ${result.manualCommand}`,
    ...result.warnings.map((warning) => `  warning: ${warning}`),
  ].join("\n");
  return { data: { command: "service", action, ...result }, text };
}

/**
 * Run the CLI. Returns captured output instead of printing so callers (and
 * tests) can assert on it; `bin.ts` forwards the capture to stdio.
 */
function commandPreActionCheck(
  ctx: CliContext,
  envelopePath: string,
): CommandOutcome {
  const envelope = loadPreActionEnvelope(envelopePath);
  if (envelope === undefined) {
    return {
      data: {
        command: "preaction",
        mode: "check",
        schema: PREACTION_CHECK_SCHEMA,
        checked: false,
        reason: "no_envelope",
        action: "proceed",
        canActImmediately: true,
        envelopePath,
        wroteToStorage: false,
      },
      text: "",
      exitCode: 0,
    };
  }
  const result = checkLoadedPreActionEnvelope(
    ctx.engine,
    ctx.identity.principalId,
    envelope,
  );
  const lines = [
    `action: ${result.action}`,
    `handoffId: ${result.handoffId}`,
    ...(result.staleDecisionIds.length > 0
      ? [`stale: ${result.staleDecisionIds.join(", ")}`]
      : []),
    ...(result.deniedDecisionIds.length > 0
      ? [`denied: ${result.deniedDecisionIds.join(", ")}`]
      : []),
  ];
  const { schema: _revalidationSchema, ...rest } = result;
  return {
    data: {
      command: "preaction",
      mode: "check",
      schema: PREACTION_CHECK_SCHEMA,
      checked: true,
      envelopePath,
      ...rest,
    },
    text: lines.join("\n"),
    exitCode: result.action === "proceed" ? 0 : 2,
  };
}

export async function runCli(argv: string[], io: CliRunIO = {}): Promise<CliRunResult> {
  let stdout = "";
  let stderr = "";
  const writeOut = (chunk: string): void => {
    stdout += chunk;
    io.stdout?.(chunk);
  };
  const writeErr = (chunk: string): void => {
    stderr += chunk;
    io.stderr?.(chunk);
  };
  const wantsJson = argv.includes("--json") || argv.includes("-j");
  let env = io.env ?? process.env;

  let args: ParsedInvocation;
  try {
    args = parseArgv(argv);
  } catch (error) {
    const envelope = toErrorEnvelope(error);
    if (wantsJson) writeOut(`${JSON.stringify(envelope)}\n`);
    else writeErr(`cortex: ${envelope.error}\n`);
    return { exitCode: 2, stdout, stderr, result: envelope };
  }

  /**
   * `--env-file <path>` loads an operator's daemon env (`KEY=VALUE`, systemd
   * style) as the base environment of THIS invocation only. It never mutates
   * `process.env`, it is not a new `CORTEX_*` knob, and every command
   * (`import-v1`, `serve`, `recall`, …) sees the same values through the normal
   * env lookup. `cortex service` is the exception: there `--env-file` names the
   * `EnvironmentFile=` written into the unit and is not read here.
   *
   * `--help` / `--version` return above, so `cortex --help --env-file /missing`
   * still prints the help text instead of failing on a file it never needs.
   */

  if (bool(args, "version") || args.command === "version") {
    const data = { success: true, name: "cortex", version: CORTEX_VERSION };
    writeOut(wantsJson ? `${JSON.stringify(data)}\n` : `cortex ${CORTEX_VERSION}\n`);
    return { exitCode: 0, stdout, stderr, result: data };
  }

  if (bool(args, "help") || args.command === "help" || args.command === "") {
    const data = { success: true, name: "cortex", version: CORTEX_VERSION, usage: HELP_TEXT };
    writeOut(wantsJson ? `${JSON.stringify(data)}\n` : HELP_TEXT);
    return { exitCode: 0, stdout, stderr, result: data };
  }

  const envFileFlag = flag(args, "env-file", "envFile");
  if (envFileFlag !== undefined && args.command !== "service") {
    try {
      env = { ...env, ...parseEnvFile(envFileFlag) };
    } catch (error) {
      const envelope = toErrorEnvelope(error);
      if (wantsJson) writeOut(`${JSON.stringify(envelope)}\n`);
      else writeErr(`cortex: ${envelope.error}\n`);
      return { exitCode: 1, stdout, stderr, result: envelope };
    }
  }

  /**
   * Single choke point for every command except `recall` (help/version already
   * returned above): a wildcard or plural scope selector is a read-only recall
   * concept, so no single-scope or write command may accept one — not from a
   * flag and not from `CORTEX_SCOPE="*"`.
   */
  if (args.command !== "recall") {
    try {
      assertWildcardScopesAllowed(args, env);
    } catch (error) {
      const envelope = toErrorEnvelope(error);
      if (wantsJson) writeOut(`${JSON.stringify(envelope)}\n`);
      else writeErr(`cortex: ${envelope.error}\n`);
      return { exitCode: 1, stdout, stderr, result: envelope };
    }
  }

  const stdin = jsonPayloadFromStdin(io.stdin);
  const output = (outcome: CommandOutcome): CliRunResult => {
    const data = { success: true, ...outcome.data };
    if (outcome.silent) {
      /* startup output already emitted by the command */
    } else if (wantsJson) writeOut(`${JSON.stringify(data)}\n`);
    else if (outcome.text.length > 0) writeOut(`${outcome.text}\n`);
    return {
      exitCode: outcome.exitCode ?? 0,
      stdout,
      stderr,
      result: data,
    };
  };

  let ctx: CliContext | undefined;
  try {
    const contextOptions = contextOptionsFromArgs(args, env);
    /**
     * One probe per invocation, only for the four operations a daemon can
     * execute identically. A live matching daemon means the CLI proxies over
     * HTTP and never opens SQLite (a second writer is the `SQLITE_BUSY`
     * footgun); no daemon (or `--local`) keeps the existing local path.
     */
    let daemonProbed = false;
    let daemonTarget: DaemonTarget | undefined;
    const proxyTarget = async (): Promise<DaemonTarget | undefined> => {
      if (!DAEMON_PROXY_COMMANDS.has(args.command)) return undefined;
      if (!daemonProbed) {
        daemonProbed = true;
        daemonTarget = await resolveProxyTarget(args, env);
      }
      return daemonTarget;
    };
    switch (args.command) {
      case "init":
        return output(await commandInit(args, env));
      case "serve":
        return output(await commandServe(args, env, io, wantsJson));
      case "service":
        return output(await commandService(args, env));
      case "record": {
        const target = await proxyTarget();
        if (target) return output(await commandRecordOverDaemon(args, target, stdin, env));
        ctx = openCliContext(contextOptions);
        return output(await commandRecord(args, ctx, stdin));
      }
      case "preaction": {
        if (args.positionals[0] !== "check") {
          throw new UsageError("preaction requires the check subcommand");
        }
        const envelopePath = flag(args, "envelope", "envelope-file");
        if (!envelopePath || envelopePath.trim().length === 0) {
          throw new UsageError("preaction check requires --envelope <path>");
        }
        if (!existsSync(envelopePath)) {
          return output({
            data: {
              command: "preaction",
              mode: "check",
              schema: PREACTION_CHECK_SCHEMA,
              checked: false,
              reason: "no_envelope",
              action: "proceed",
              canActImmediately: true,
              envelopePath,
              wroteToStorage: false,
            },
            text: "",
            exitCode: 0,
          });
        }
        ctx = openCliContext(contextOptions);
        return output(commandPreActionCheck(ctx, envelopePath));
      }
      case "recall": {
        const restrictions = normalizeRecallRestrictions(args, stdin);
        const target = await proxyTarget();
        if (target) {
          return output(await commandRecallOverDaemon(args, target, stdin, env, restrictions));
        }
        const hasResolution = resolutionRequestFrom(args, stdin) !== undefined;
        ctx = openCliContext(
          hasResolution ? { ...contextOptions, deferScopeCheck: true } : contextOptions,
        );
        return output(await commandRecall(args, ctx, stdin, restrictions));
      }
      case "assert": {
        const target = await proxyTarget();
        if (target) return output(await commandAssertOverDaemon(args, target, stdin, env));
        ctx = openCliContext(contextOptions);
        return output(await commandAssert(args, ctx, stdin));
      }
      case "forget": {
        const target = await proxyTarget();
        if (target) return output(await commandForgetOverDaemon(args, target, stdin, env));
        ctx = openCliContext(contextOptions);
        return output(await commandForget(args, ctx, stdin));
      }
      case "archive":
      case "unarchive": {
        const archiveSubcommand =
          args.command === "archive" ? args.positionals[0] : undefined;
        if (archiveSubcommand === "export" || archiveSubcommand === "import") {
          ctx = openCliContext(contextOptions);
          return output(
            archiveSubcommand === "export"
              ? await commandArchiveExport(args, ctx)
              : await commandArchiveImport(args, ctx),
          );
        }
        const target = await proxyTarget();
        if (target) return output(await commandArchiveOverDaemon(args, target, stdin, env));
        ctx = openCliContext(contextOptions);
        return output(await commandArchive(args, ctx, stdin));
      }
      case "graph": {
        ctx = openCliContext(contextOptions);
        return output(await commandGraph(args, ctx, stdin));
      }
      case "work": {
        ctx = openCliContext(contextOptions);
        return output(await commandWork(args, ctx, stdin));
      }
      case "watch": {
        ctx = openCliContext(contextOptions);
        return output(await commandWatch(args, ctx, stdin));
      }
      case "jobs":
        return output(await commandJobs(args, env));
      case "scopes": {
        // An explicit `--daemon` / daemon URL env must always go over HTTP:
        // silently opening local SQLite would answer from the wrong store.
        const remoteTarget = resolveRemoteDaemonTarget(args, env);
        if (remoteTarget !== undefined) {
          return output(await commandScopesOverDaemon(args, remoteTarget, stdin));
        }
        const target = await proxyTarget();
        if (target) {
          return output(
            await commandScopesOverDaemon(
              args,
              { url: target.url, ...(target.apiKey ? { apiKey: target.apiKey } : {}) },
              stdin,
            ),
          );
        }
        ctx = openCliContext(contextOptions);
        return output(await commandScopes(args, ctx, stdin));
      }
      case "verify": {
        ctx = openCliContext(contextOptions);
        return output(commandVerify(args, ctx));
      }
      case "approve": {
        ctx = openCliContext(contextOptions);
        return output(await commandApprove(args, ctx, stdin));
      }
      case "worker": {
        ctx = openCliContext(contextOptions);
        return output(await commandWorker(args, ctx));
      }
      case "ingest-file": {
        ctx = openCliContext(contextOptions);
        return output(await commandIngestFile(args, ctx));
      }
      case "ingest-git": {
        ctx = openCliContext(contextOptions);
        return output(await commandIngestGit(args, ctx));
      }
      case "ingest-dir": {
        /**
         * `--daemon <url>` / the daemon URL env uploads straight to the daemon: no
         * SQLite handle is opened here, exactly like the record/recall proxies.
         */
        const remoteTarget = resolveRemoteDaemonTarget(args, env);
        if (remoteTarget !== undefined) {
          return output(await commandIngestDirOverDaemon(args, env, remoteTarget));
        }
        ctx = openCliContext(contextOptions);
        return output(await commandIngestDir(args, ctx));
      }
      case "vision": {
        const remoteTarget = resolveRemoteDaemonTarget(args, env);
        if (remoteTarget !== undefined) {
          return output(await commandVisionOverDaemon(args, env));
        }
        ctx = openCliContext(contextOptions);
        return output(await commandVision(args, ctx));
      }
      case "watch-dir": {
        ctx = openCliContext(contextOptions);
        return output(await commandWatchDir(args, ctx, io, wantsJson));
      }
      case "export-md":
      case "export": {
        ctx = openCliContext(contextOptions);
        return output(commandExport(args, ctx));
      }
      case "import-v1": {
        ctx = openCliContext(contextOptions);
        return output(await commandImport(args, ctx));
      }
      case "diagnose": {
        ctx = openCliContext(contextOptions);
        return output(commandDiagnose(args, ctx));
      }
      case "import-cogx": {
        ctx = openCliContext(contextOptions);
        return output(await runImportCommand(commandImportCogx, args, ctx));
      }
      case "import-mem0": {
        ctx = openCliContext(contextOptions);
        return output(await runImportCommand(commandImportMem0, args, ctx));
      }
      case "import-letta": {
        ctx = openCliContext(contextOptions);
        return output(await runEcosystemCommand(commandImportLetta, args, ctx));
      }
      case "import-openclaw": {
        ctx = openCliContext(contextOptions);
        return output(await runEcosystemCommand(commandImportOpenClaw, args, ctx));
      }
      case "import-okf": {
        ctx = openCliContext(contextOptions);
        return output(await runEcosystemCommand(commandImportOkf, args, ctx));
      }
      case "deletion-cert": {
        ctx = openCliContext(contextOptions);
        return output(await runEcosystemCommand(commandDeletionCert, args, ctx));
      }
      case "verify-cert": {
        ctx = openCliContext(contextOptions);
        return output(await runEcosystemCommand(commandVerifyCert, args, ctx));
      }
      case "conflicts": {
        ctx = openCliContext(contextOptions);
        return output(await runEcosystemCommand(commandConflicts, args, ctx));
      }
      case "prune": {
        ctx = openCliContext(contextOptions);
        return output(await runEcosystemCommand(commandPrune, args, ctx));
      }
      case "archive-preview": {
        // Preview-only and database-free: never opens SQLite or touches the archive.
        const archivePreviewContext: ArchivePreviewCliContext = {
          env,
          previewLocalArchive,
        };
        const outcome = await commandArchivePreview(
          archivePreviewContext,
          args.positionals,
          createArchivePreviewFlagReader(args.flags, args.booleans),
        );
        return output({
          data: outcome.data,
          text: outcome.text,
          ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
        });
      }
      case "backup":
        return output(await commandBackupWired(backupArgvFromParsed(args), env));
      case "restore":
        return output(await commandRestoreWired(backupArgvFromParsed(args), env));
      case "benchmark":
        return output(await commandBenchmark(args, env));
      case "calibrate":
        return output(await commandCalibrate(args, env));
      case "compile-skill": {
        ctx = openCliContext(contextOptions);
        return output(await runImportCommand(commandCompileSkill, args, ctx));
      }
      case "sync": {
        ctx = openCliContext(contextOptions);
        return output(await commandSync(args, ctx, stdin));
      }
      case "showcase":
        return output(await commandShowcase(args, env, io, wantsJson));
      case "decision":
      case "decision-author": {
        ctx = openCliContext(contextOptions);
        return output(await commandDecision(args, ctx));
      }
      case "impact": {
        ctx = openCliContext(contextOptions);
        return output(await commandImpact(args, ctx, stdin));
      }
      case "doctor": {
        return output(await commandDoctor(args, env));
      }
      case "setup":
        return output(commandSetup(args));
      case "install":
        return output(commandHarnessInstall(args, "install", writeErr));
      case "uninstall": {
        const explicitTarget = args.positionals[0];
        if (explicitTarget === undefined || explicitTarget.trim().length === 0) {
          return output(commandSetupUninstall(args, env));
        }
        return output(commandHarnessInstall(args, "uninstall", writeErr));
      }
      case "health": {
        ctx = openCliContext(contextOptions);
        const body = healthBody(httpContext(ctx));
        return output({
          data: { command: "health", ...body },
          text: `status: ${String(body["status"])}\nversion: ${String(
            body["version"],
          )}\nscope: ${ctx.scopeId}\nscopes: ${String(body["scopes"])}\nevidence: ${String(
            body["evidenceCount"],
          )}\nbeliefs: ${String(body["beliefCount"])}`,
        });
      }
      default: {
        const unknown = toErrorEnvelope(
          new UsageError(`unknown command "${args.command}" (try --help)`),
        );
        if (wantsJson) writeOut(`${JSON.stringify(unknown)}\n`);
        else writeErr(`cortex: ${unknown.error}\n`);
        return { exitCode: 2, stdout, stderr, result: unknown };
      }
    }
  } catch (error) {
    const baseEnvelope = toErrorEnvelope(error);
    const errorRecord = error as {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      message?: unknown;
    } | null;
    const envelope =
      args.command === "recall"
        ? (() => {
            const projection = classifyCliRecallOutcome({
              error: {
                ...(typeof errorRecord?.code === "string"
                  ? { code: errorRecord.code }
                  : {}),
                ...(typeof errorRecord?.status === "number"
                  ? { status: errorRecord.status }
                  : typeof errorRecord?.statusCode === "number"
                    ? { status: errorRecord.statusCode }
                    : {}),
                ...(typeof errorRecord?.message === "string"
                  ? { message: errorRecord.message }
                  : {}),
              },
            });
            return {
              ...baseEnvelope,
              reachability: projection.reachability,
              recallStatus: projection.recallStatus,
              itemCount: projection.itemCount,
              verifiedQuoteCount: projection.verifiedQuoteCount,
              clarificationNeeded: projection.clarificationNeeded,
              livingBlocks: projection.livingBlocks,
              errorCode: baseEnvelope.code,
              recoveryHint: projection.recoveryHint,
            };
          })()
        : baseEnvelope;
    if (wantsJson) writeOut(`${JSON.stringify(envelope)}\n`);
    else writeErr(`cortex: ${envelope.error}\n`);
    return {
      exitCode: error instanceof UsageError ? 2 : 1,
      stdout,
      stderr,
      result: envelope,
    };
  } finally {
    ctx?.close();
  }
}

export { HELP_TEXT };
