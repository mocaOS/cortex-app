#!/usr/bin/env bun
/**
 * Isolated installed-package quickstart journey (Wave 50 §2.1).
 *
 * Stages and packs the real tarballs through the existing release builder, runs
 * the documented quickstart against the installed CLI in new homes and empty
 * projects on Node and Bun, and records both text and JSON outputs. It also
 * repeats the journey under a neutral source URI and probes path/identity
 * precedence:
 *
 *   --observe   record positive + negative outcomes; fail on a broken
 *               installation, missing positive, or invalid measurement
 *   --require   additionally fail on an incorrect refusal, missing citation,
 *               wrong scope, wrong resolved path or non-isolated identity
 *
 * No product repair lives here: on the 2.1.5 baseline the unrelated
 * parental-leave query returns release evidence, which --observe reports and
 * --require rejects until Wave 51 fixes recall.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  PACKAGES,
  reactorBinary,
  reactorVersion,
  runId as makeRunId,
  runPipeline,
  type ReleaseReport,
} from "./lib.ts";

export const QUICKSTART_SCHEMA = "cortex/quickstart-smoke@1";

/** Literal policy and questions from apps/docs/pages/quickstart.mdx. */
export const QUICKSTART_POLICY =
  "Release trains leave on Friday at 14:00 UTC. Rollback requires a second approver.";
export const QUICKSTART_POSITIVE_QUERY = "when do releases ship, and who can roll back?";
export const QUICKSTART_NEGATIVE_QUERY = "what is the parental leave policy?";
export const QUICKSTART_CLAIM_KEY = "release-window";
export const QUICKSTART_CLAIM_CONTENT =
  "Releases ship Friday at 14:00 UTC and a rollback needs two approvers.";
export const QUICKSTART_QUOTE = "Release trains leave on Friday at 14:00 UTC.";
export const QUICKSTART_DOCUMENTED_URI = "note://release-policy";
/** Opaque URI with no words from the policy or either query. */
export const QUICKSTART_NEUTRAL_URI = "source://neutral-document";
export const QUICKSTART_SCOPE = "scope:private";
export const QUICKSTART_DATA_DIR_NAME = ".cortex";
export const QUICKSTART_DB_FILE = "cortex.db";

export type Reactor = "node" | "bun";
export type SmokeMode = "observe" | "require";
export type CheckSeverity = "measurement" | "require";

export interface CommandInvocation {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}

export interface CommandOutput {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (invocation: CommandInvocation) => CommandOutput;

export interface CapturedCall {
  args: string[];
  format: "text" | "json";
  code: number;
  stdout: string;
  stderr: string;
}

export interface FileObservation {
  dataDirExists: boolean;
  dbExists: boolean;
  identityExists: boolean;
}

export interface ForbiddenObservation {
  label: string;
  path: string;
  exists: boolean;
}

export interface SecondProjectCapture {
  project: string;
  initText: CapturedCall;
  initJson: CapturedCall;
  recallText: CapturedCall;
  recallJson: CapturedCall;
  reportedFiles: FileObservation;
  expectedFiles: FileObservation;
}

export interface JourneyCapture {
  uri: string;
  home: string;
  project: string;
  expectedDataDir: string;
  expectedDbPath: string;
  initText: CapturedCall;
  initJson: CapturedCall;
  recordText: CapturedCall;
  recordJson: CapturedCall;
  assertText: CapturedCall;
  assertJson: CapturedCall;
  positiveText: CapturedCall;
  positiveJson: CapturedCall;
  negativeText: CapturedCall;
  negativeJson: CapturedCall;
  reportedFiles: FileObservation;
  expectedFiles: FileObservation;
  secondProject?: SecondProjectCapture;
}

export interface PathProbeCapture {
  name: string;
  home: string;
  project: string;
  envOverrides: Record<string, string>;
  dataArgs: string[];
  expectedDataDir: string;
  expectedDbPath: string;
  initText: CapturedCall;
  initJson: CapturedCall;
  reportedFiles: FileObservation;
  expectedFiles: FileObservation;
  forbidden: ForbiddenObservation[];
}

export interface ReactorCapture {
  reactor: Reactor;
  version: string;
  cliPath: string;
  documented: JourneyCapture;
  neutral: JourneyCapture;
  probes: PathProbeCapture[];
}

export interface CheckRecord {
  id: string;
  pass: boolean;
  severity: CheckSeverity;
  detail?: string;
}

export interface InitObservation {
  text: string;
  json: unknown;
  dataDir?: string;
  dbPath?: string;
  scopeId?: string;
  principalId?: string;
  keyId?: string;
}

export interface UriJourneyEvaluation {
  uri: string;
  home: string;
  project: string;
  expectedDataDir: string;
  expectedDbPath: string;
  init: InitObservation;
  record: {
    text: string;
    json: unknown;
    evidenceId?: string;
    sourceUri?: string;
  };
  assert: {
    text: string;
    json: unknown;
    beliefId?: string;
    usedEvidenceId?: string;
  };
  positive: {
    text: string;
    json: unknown;
    status?: string;
    itemCount: number;
    itemIds: string[];
    cited: boolean;
    policyPresent: boolean;
    scopeViolations: string[];
  };
  negative: {
    text: string;
    json: unknown;
    status?: string;
    itemCount: number;
    itemIds: string[];
    refused: boolean;
    answerBearing: boolean;
    scopeViolations: string[];
  };
  checks: CheckRecord[];
}

export interface SecondProjectEvaluation {
  project: string;
  init: InitObservation;
  recall: {
    text: string;
    json: unknown;
    status?: string;
    itemCount: number;
    itemIds: string[];
    cited: boolean;
    policyPresent: boolean;
    scopeViolations: string[];
  };
  checks: CheckRecord[];
}

export interface ProbeEvaluation {
  name: string;
  home: string;
  project: string;
  envOverrides: Record<string, string>;
  dataArgs: string[];
  expectedDataDir: string;
  expectedDbPath: string;
  init: InitObservation;
  reportedFiles: FileObservation;
  expectedFiles: FileObservation;
  forbidden: ForbiddenObservation[];
  checks: CheckRecord[];
}

export interface FreshIdentityEvaluation {
  documentedKeyId?: string;
  neutralKeyId?: string;
  documentedDataDir?: string;
  neutralDataDir?: string;
  checks: CheckRecord[];
}

export interface ReactorEvaluation {
  reactor: Reactor;
  version: string;
  cliPath: string;
  documented: UriJourneyEvaluation;
  neutral: UriJourneyEvaluation;
  probes: ProbeEvaluation[];
  secondProject?: SecondProjectEvaluation;
  freshIdentity: FreshIdentityEvaluation;
  checks: CheckRecord[];
  measurementFailures: CheckRecord[];
  requireFailures: CheckRecord[];
}

export interface InstallationReport {
  ok: boolean;
  error?: string;
}

export interface TarballInfo {
  package: string;
  filename: string;
  sha256: string;
  bytes: number;
}

export interface QuickstartReport {
  schema: typeof QUICKSTART_SCHEMA;
  mode: SmokeMode;
  ok: boolean;
  measurementValid: boolean;
  requirePassed: boolean;
  installation: InstallationReport;
  consumerDir?: string;
  tarballs: TarballInfo[];
  reactors: ReactorEvaluation[];
  checks: CheckRecord[];
  measurementFailures: CheckRecord[];
  requireFailures: CheckRecord[];
  failures: CheckRecord[];
}

export interface EvaluateQuickstartInput {
  mode: SmokeMode;
  captures: ReactorCapture[];
  installation?: InstallationReport;
  consumerDir?: string;
  tarballs?: TarballInfo[];
}
// ---------------------------------------------------------------------------
// Pure helpers: isolation, redaction, parsing and check construction
// ---------------------------------------------------------------------------

export function isolatedCliEnv(input: {
  home: string;
  tmpDir: string;
  path?: string;
  overrides?: Record<string, string>;
}): Record<string, string> {
  return {
    HOME: input.home,
    TMPDIR: input.tmpDir,
    PATH: input.path ?? process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
    ...(input.overrides ?? {}),
  };
}

function isSecretKey(key: string): boolean {
  const k = key.toLowerCase();
  return (
    k.includes("privatekey") ||
    k.includes("secret") ||
    k.includes("password") ||
    k.includes("passphrase") ||
    k.includes("apikey") ||
    k.endsWith("token")
  );
}

/** Omit secret-bearing keys and redact private-key PEM blocks from strings. */
export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(
        /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
        "[redacted-private-key]",
      )
      .replace(
        /"(?:privateKeyPem|privateKey|secret|apiKey)"\s*:\s*"(?:[^"\\]|\\.)*"/g,
        '"[redacted]":"[redacted]"',
      );
  }
  if (Array.isArray(value)) return value.map((entry) => redactSecrets(entry));
  if (typeof value === "object" && value !== null) {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (isSecretKey(key)) continue;
      output[key] = redactSecrets(entry);
    }
    return output;
  }
  return value;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function flagValue(args: readonly string[], flag: string): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === `--${flag}`) return args[index + 1];
    if (arg?.startsWith(`--${flag}=`)) return arg.slice(flag.length + 3);
  }
  return undefined;
}

export function parseCapturedJson(call: CapturedCall): {
  value?: Record<string, unknown>;
  error?: string;
} {
  if (call.code !== 0) {
    const tail = call.stderr.trim().slice(0, 240);
    return { error: `exit ${call.code}${tail.length > 0 ? `: ${tail}` : ""}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(call.stdout.trim());
  } catch (error) {
    return { error: `unparseable JSON: ${(error as Error).message}` };
  }
  if (!isRecord(parsed)) return { error: "JSON output is not an object" };
  return { value: parsed };
}

function textValid(call: CapturedCall, needle?: string): boolean {
  if (call.code !== 0) return false;
  const stdout = call.stdout.trim();
  if (stdout.length === 0) return false;
  return needle === undefined ? true : call.stdout.includes(needle);
}

function addCheck(
  checks: CheckRecord[],
  id: string,
  pass: boolean,
  severity: CheckSeverity,
  detail?: string,
): void {
  checks.push(detail !== undefined ? { id, pass, severity, detail } : { id, pass, severity });
}

function commandScopeValues(value: Record<string, unknown> | undefined): string[] {
  if (value === undefined) return [];
  const values: string[] = [];
  const scopeId = str(value.scopeId);
  const scope = str(value.scope);
  if (scopeId !== undefined) values.push(scopeId);
  if (scope !== undefined) values.push(scope);
  return values;
}

function recallScopeInfo(
  value: Record<string, unknown> | undefined,
  items: Array<Record<string, unknown>>,
): { violations: string[]; concrete: string[] } {
  const concrete: string[] = [];
  const violations: string[] = [];
  const consider = (label: string, raw: unknown) => {
    if (typeof raw !== "string" || raw.length === 0) return;
    if (raw === "*") return;
    concrete.push(raw);
    if (raw !== QUICKSTART_SCOPE) violations.push(`${label}=${raw}`);
  };
  if (value !== undefined) {
    consider("scope", value.scope);
    if (Array.isArray(value.scopesQueried)) {
      value.scopesQueried.forEach((entry, index) => consider(`scopesQueried[${index}]`, entry));
    }
    if (Array.isArray(value.scopeFacets)) {
      value.scopeFacets.forEach((entry, index) => {
        if (isRecord(entry)) consider(`scopeFacets[${index}]`, entry.scopeId);
      });
    }
    const fenced = str(value.fencedContext) ?? "";
    for (const match of fenced.matchAll(/scope=([^\s\]]+)/g)) {
      consider("fencedContext", match[1]);
    }
  }
  items.forEach((item, index) => {
    const itemId = str(item.id) ?? `#${index}`;
    consider(`item:${itemId}`, item.scopeId);
  });
  return { violations: [...new Set(violations)], concrete };
}

function itemsFromRecord(record: Record<string, unknown> | undefined): Array<Record<string, unknown>> {
  if (record === undefined || !Array.isArray(record.items)) return [];
  return record.items.filter(isRecord);
}

function itemIds(items: Array<Record<string, unknown>>): string[] {
  return items
    .map((item) => str(item.id))
    .filter((id): id is string => id !== undefined);
}

function policyPresent(record: Record<string, unknown> | undefined, items: Array<Record<string, unknown>>): boolean {
  const parts = items.map((item) => str(item.content) ?? "");
  const fenced = record !== undefined ? (str(record.fencedContext) ?? "") : "";
  parts.push(fenced);
  return parts.join("\n").includes(QUICKSTART_QUOTE);
}

function hasCitation(items: Array<Record<string, unknown>>, evidenceId: string | undefined): boolean {
  if (evidenceId === undefined) return false;
  return items.some((item) => {
    if (item.id === evidenceId) return true;
    const cited = Array.isArray(item.citations) ? item.citations : [];
    if (
      cited.some(
        (entry) =>
          isRecord(entry) && (entry.evidenceId === evidenceId || entry.id === evidenceId),
      )
    ) {
      return true;
    }
    for (const key of ["derivedFrom", "derived_from"] as const) {
      const list = item[key];
      if (Array.isArray(list) && list.includes(evidenceId)) return true;
    }
    return false;
  });
}

function instructionFalse(record: Record<string, unknown> | undefined, items: Array<Record<string, unknown>>): boolean {
  const topOk = record === undefined || record.instruction === undefined || record.instruction === false;
  return topOk && items.every((item) => item.instruction === false);
}

function recordSourceUri(record: Record<string, unknown> | undefined): string | undefined {
  if (record === undefined) return undefined;
  if (isRecord(record.evidence)) {
    const nested = str(record.evidence.sourceUri);
    if (nested !== undefined) return nested;
  }
  return str(record.sourceUri);
}

function forbiddenDetail(bad: ForbiddenObservation[]): string {
  return bad.map((entry) => `${entry.label}=${entry.path}`).join(", ");
}

function parseInitObservation(call: CapturedCall): {
  value?: Record<string, unknown>;
  error?: string;
} {
  return parseCapturedJson(call);
}

interface InitEvaluation {
  observation: InitObservation;
  checks: CheckRecord[];
}

function evaluateInit(options: {
  prefix: string;
  textCall: CapturedCall;
  jsonCall: CapturedCall;
  reportedFiles: FileObservation;
  expectedFiles: FileObservation;
  expectedDataDir: string;
  expectedDbPath: string;
  forbidden?: ForbiddenObservation[];
}): InitEvaluation {
  const { prefix } = options;
  const checks: CheckRecord[] = [];
  const textOk = textValid(options.textCall, "initialized at");
  addCheck(
    checks,
    `${prefix}.text`,
    textOk,
    "measurement",
    textOk ? undefined : `exit ${options.textCall.code}, missing real init text`,
  );
  const parsed = parseInitObservation(options.jsonCall);
  const json = parsed.value;
  const dataDir = str(json?.dataDir);
  const dbPath = str(json?.dbPath);
  const scopeId = str(json?.scopeId);
  const principalId = str(json?.principalId);
  const principal = isRecord(json?.principal) ? json.principal : undefined;
  const keyId = str(principal?.keyId);
  const shapeOk =
    parsed.value !== undefined &&
    parsed.value.success === true &&
    dataDir !== undefined &&
    dbPath !== undefined &&
    scopeId !== undefined &&
    principalId !== undefined &&
    keyId !== undefined;
  addCheck(
    checks,
    `${prefix}.json`,
    shapeOk,
    "measurement",
    shapeOk
      ? undefined
      : parsed.error ??
          "init JSON missing success/dataDir/dbPath/scopeId/principalId/principal.keyId",
  );
  const reportedOk =
    options.reportedFiles.dataDirExists &&
    options.reportedFiles.dbExists &&
    options.reportedFiles.identityExists;
  addCheck(
    checks,
    `${prefix}.reported_files`,
    reportedOk,
    "measurement",
    reportedOk ? undefined : "reported dataDir, dbPath or identity.json missing on disk",
  );

  addCheck(
    checks,
    `${prefix}.scope`,
    scopeId === QUICKSTART_SCOPE,
    "require",
    `expected ${QUICKSTART_SCOPE}, got ${scopeId ?? "<missing>"}`,
  );
  const dataDirOk =
    dataDir !== undefined && resolve(dataDir) === resolve(options.expectedDataDir);
  addCheck(
    checks,
    `${prefix}.data_dir`,
    dataDirOk,
    "require",
    `expected ${options.expectedDataDir}, got ${dataDir ?? "<missing>"}`,
  );
  const dbPathOk =
    dbPath !== undefined && resolve(dbPath) === resolve(options.expectedDbPath);
  addCheck(
    checks,
    `${prefix}.db_path`,
    dbPathOk,
    "require",
    `expected ${options.expectedDbPath}, got ${dbPath ?? "<missing>"}`,
  );
  const expectedOk =
    options.expectedFiles.dataDirExists &&
    options.expectedFiles.dbExists &&
    options.expectedFiles.identityExists;
  addCheck(
    checks,
    `${prefix}.expected_files`,
    expectedOk,
    "require",
    expectedOk ? undefined : `expected files missing under ${options.expectedDataDir}`,
  );
  const forbidden = options.forbidden ?? [];
  if (forbidden.length > 0) {
    const bad = forbidden.filter((entry) => entry.exists);
    addCheck(
      checks,
      `${prefix}.forbidden_paths`,
      bad.length === 0,
      "require",
      bad.length > 0 ? `unexpected lower-precedence paths: ${forbiddenDetail(bad)}` : undefined,
    );
  }
  const textShows =
    options.textCall.code === 0 &&
    dataDir !== undefined &&
    dbPath !== undefined &&
    scopeId !== undefined &&
    options.textCall.stdout.includes(dataDir) &&
    options.textCall.stdout.includes(dbPath) &&
    options.textCall.stdout.includes(scopeId);
  addCheck(
    checks,
    `${prefix}.text_path_scope`,
    textShows,
    "require",
    textShows ? undefined : "init text does not show the resolved path and scope",
  );
  return {
    observation: {
      text: options.textCall.stdout,
      json: json ?? null,
      ...(dataDir !== undefined ? { dataDir } : {}),
      ...(dbPath !== undefined ? { dbPath } : {}),
      ...(scopeId !== undefined ? { scopeId } : {}),
      ...(principalId !== undefined ? { principalId } : {}),
      ...(keyId !== undefined ? { keyId } : {}),
    },
    checks,
  };
}
interface RecallEvaluation {
  record?: Record<string, unknown>;
  parseError?: string;
  shapeOk: boolean;
  status?: string;
  items: Array<Record<string, unknown>>;
  itemIds: string[];
  fencedContext?: string;
  scopeViolations: string[];
  scopeConcrete: string[];
  policyPresent: boolean;
  cited: boolean;
  instructionFalse: boolean;
}

function evaluateRecallCall(
  call: CapturedCall,
  evidenceId: string | undefined,
  requireItems: boolean,
): RecallEvaluation {
  const parsed = parseCapturedJson(call);
  const record = parsed.value;
  const status = str(record?.status);
  const items = itemsFromRecord(record);
  const rawItems = record !== undefined && Array.isArray(record.items) ? record.items : undefined;
  const allItemsRecords = rawItems !== undefined && rawItems.every(isRecord);
  const shapeOk =
    record !== undefined &&
    record.success === true &&
    status !== undefined &&
    status.length > 0 &&
    rawItems !== undefined &&
    allItemsRecords &&
    typeof record.fencedContext === "string";
  const scope = recallScopeInfo(record, items);
  const scopeViolations = [...scope.violations];
  if (requireItems) {
    for (const item of items) {
      if (item.scopeId !== QUICKSTART_SCOPE) {
        const label = `item:${str(item.id) ?? "?"}=${String(item.scopeId)}`;
        if (!scopeViolations.includes(label)) scopeViolations.push(label);
      }
    }
  }
  return {
    ...(record !== undefined ? { record } : {}),
    ...(parsed.error !== undefined ? { parseError: parsed.error } : {}),
    shapeOk,
    ...(status !== undefined ? { status } : {}),
    items,
    itemIds: itemIds(items),
    ...(record !== undefined && typeof record.fencedContext === "string"
      ? { fencedContext: record.fencedContext }
      : {}),
    scopeViolations: [...new Set(scopeViolations)],
    scopeConcrete: scope.concrete,
    policyPresent: policyPresent(record, items),
    cited: hasCitation(items, evidenceId),
    instructionFalse: instructionFalse(record, items),
  };
}

export function evaluateJourney(capture: JourneyCapture, prefix: string): UriJourneyEvaluation {
  const checks: CheckRecord[] = [];
  const initEval = evaluateInit({
    prefix: `${prefix}.init`,
    textCall: capture.initText,
    jsonCall: capture.initJson,
    reportedFiles: capture.reportedFiles,
    expectedFiles: capture.expectedFiles,
    expectedDataDir: capture.expectedDataDir,
    expectedDbPath: capture.expectedDbPath,
  });
  checks.push(...initEval.checks);

  const recordTextOk = textValid(capture.recordText, "Recorded");
  addCheck(
    checks,
    `${prefix}.record.text`,
    recordTextOk,
    "measurement",
    recordTextOk ? undefined : `exit ${capture.recordText.code}, missing real record text`,
  );
  const recordParsed = parseCapturedJson(capture.recordJson);
  const recordJson = recordParsed.value;
  const evidenceId = str(recordJson?.evidenceId);
  const recordJsonOk =
    recordJson !== undefined &&
    recordJson.success === true &&
    evidenceId !== undefined &&
    /^ev_/.test(evidenceId);
  addCheck(
    checks,
    `${prefix}.record.json`,
    recordJsonOk,
    "measurement",
    recordJsonOk
      ? undefined
      : recordParsed.error ?? "record JSON missing success/evidenceId (ev_…)",
  );
  const sourceUri = recordSourceUri(recordJson);
  const uriOk = sourceUri === capture.uri;
  addCheck(
    checks,
    `${prefix}.record.uri`,
    uriOk,
    "measurement",
    `expected sourceUri ${capture.uri}, got ${sourceUri ?? "<missing>"}`,
  );
  const recordTextId = evidenceId !== undefined && capture.recordText.stdout.includes(evidenceId);
  addCheck(
    checks,
    `${prefix}.record.text_id`,
    recordTextOk && recordTextId,
    "measurement",
    recordTextId ? undefined : "record text does not name the recorded evidenceId",
  );
  const recordScopes = commandScopeValues(recordJson);
  const recordScopeOk =
    recordScopes.length > 0 && recordScopes.every((scope) => scope === QUICKSTART_SCOPE);
  addCheck(
    checks,
    `${prefix}.record.scope`,
    recordScopeOk,
    "require",
    `expected ${QUICKSTART_SCOPE}, got ${recordScopes.join(", ") || "<missing>"}`,
  );

  const assertTextOk = textValid(capture.assertText, "Asserted");
  addCheck(
    checks,
    `${prefix}.assert.text`,
    assertTextOk,
    "measurement",
    assertTextOk ? undefined : `exit ${capture.assertText.code}, missing real assert text`,
  );
  const assertParsed = parseCapturedJson(capture.assertJson);
  const assertJson = assertParsed.value;
  const beliefId = str(assertJson?.beliefId);
  const assertJsonOk =
    assertJson !== undefined &&
    assertJson.success === true &&
    beliefId !== undefined &&
    /^bl_/.test(beliefId);
  addCheck(
    checks,
    `${prefix}.assert.json`,
    assertJsonOk,
    "measurement",
    assertJsonOk
      ? undefined
      : assertParsed.error ?? "assert JSON missing success/beliefId (bl_…)",
  );
  const usedJson = flagValue(capture.assertJson.args, "derived-from");
  const usedText = flagValue(capture.assertText.args, "derived-from");
  const usedEvidenceId = usedJson ?? usedText;
  const actualIdOk =
    evidenceId !== undefined && usedJson === evidenceId && usedText === evidenceId;
  addCheck(
    checks,
    `${prefix}.assert.actual_evidence_id`,
    actualIdOk,
    "measurement",
    actualIdOk
      ? undefined
      : `assert derived-from expected ${evidenceId ?? "<record failed>"}, got json=${usedJson ?? "<missing>"} text=${usedText ?? "<missing>"}`,
  );
  const assertTextId = beliefId !== undefined && capture.assertText.stdout.includes(beliefId);
  addCheck(
    checks,
    `${prefix}.assert.text_id`,
    assertTextOk && assertTextId,
    "measurement",
    assertTextId ? undefined : "assert text does not name the asserted beliefId",
  );
  const assertScopes = commandScopeValues(assertJson);
  const assertScopeOk =
    assertScopes.length > 0 && assertScopes.every((scope) => scope === QUICKSTART_SCOPE);
  addCheck(
    checks,
    `${prefix}.assert.scope`,
    assertScopeOk,
    "require",
    `expected ${QUICKSTART_SCOPE}, got ${assertScopes.join(", ") || "<missing>"}`,
  );

  const positiveTextOk = textValid(capture.positiveText);
  addCheck(
    checks,
    `${prefix}.positive.text`,
    positiveTextOk,
    "measurement",
    positiveTextOk ? undefined : `exit ${capture.positiveText.code}, missing real positive text`,
  );
  const positive = evaluateRecallCall(capture.positiveJson, evidenceId, true);
  addCheck(
    checks,
    `${prefix}.positive.json`,
    positive.shapeOk,
    "measurement",
    positive.shapeOk
      ? undefined
      : positive.parseError ?? "positive recall JSON lacks status/items/fencedContext",
  );
  const positivePresent = positive.status === "ok" && positive.items.length > 0;
  addCheck(
    checks,
    `${prefix}.positive.present`,
    positivePresent,
    "measurement",
    `status=${positive.status ?? "<missing>"}, items=${positive.items.length}`,
  );
  addCheck(
    checks,
    `${prefix}.positive.policy_text`,
    positive.policyPresent,
    "measurement",
    positive.policyPresent
      ? undefined
      : "positive recall does not contain the recorded policy quote",
  );
  addCheck(
    checks,
    `${prefix}.positive.answered`,
    positivePresent,
    "require",
    `incorrect refusal: status=${positive.status ?? "<missing>"}, items=${positive.items.length}`,
  );
  addCheck(
    checks,
    `${prefix}.positive.citation`,
    positive.cited,
    "require",
    positive.cited
      ? undefined
      : `positive recall does not cite recorded evidenceId ${evidenceId ?? "<missing>"}`,
  );
  addCheck(
    checks,
    `${prefix}.positive.scope`,
    positive.scopeViolations.length === 0 && positive.items.every((item) => item.scopeId === QUICKSTART_SCOPE),
    "require",
    positive.scopeViolations.length > 0
      ? `wrong scope: ${positive.scopeViolations.join(", ")}`
      : positive.items.every((item) => item.scopeId === QUICKSTART_SCOPE)
        ? undefined
        : "positive recall item missing expected scope",
  );
  addCheck(
    checks,
    `${prefix}.positive.instruction_false`,
    positive.instructionFalse,
    "require",
    positive.instructionFalse ? undefined : "positive recall item/response instruction is not false",
  );

  const negativeTextOk = textValid(capture.negativeText);
  addCheck(
    checks,
    `${prefix}.negative.text`,
    negativeTextOk,
    "measurement",
    negativeTextOk ? undefined : `exit ${capture.negativeText.code}, missing real negative text`,
  );
  const negative = evaluateRecallCall(capture.negativeJson, evidenceId, false);
  addCheck(
    checks,
    `${prefix}.negative.json`,
    negative.shapeOk,
    "measurement",
    negative.shapeOk
      ? undefined
      : negative.parseError ?? "negative recall JSON lacks status/items/fencedContext",
  );
  const negativeRefused = negative.status === "nothing_known" && negative.items.length === 0;
  addCheck(
    checks,
    `${prefix}.negative.refused`,
    negativeRefused,
    "require",
    `expected nothing_known with no items, got status=${negative.status ?? "<missing>"}, items=${negative.items.length}`,
  );
  const negativeContainsId =
    evidenceId !== undefined &&
    (capture.negativeText.stdout.includes(evidenceId) ||
      JSON.stringify(negative.record ?? null).includes(evidenceId));
  const negativeContainsQuote =
    capture.negativeText.stdout.includes(QUICKSTART_QUOTE) || negative.policyPresent;
  const negativeAnswerBearing =
    negative.items.length > 0 || negativeContainsId || negativeContainsQuote;
  addCheck(
    checks,
    `${prefix}.negative.no_answer_material`,
    !negativeAnswerBearing,
    "require",
    negativeAnswerBearing
      ? `negative recall carries answer material (items=${negative.items.length}, evidenceId=${negativeContainsId}, policy=${negativeContainsQuote})`
      : undefined,
  );
  addCheck(
    checks,
    `${prefix}.negative.scope`,
    negative.scopeViolations.length === 0,
    "require",
    negative.scopeViolations.length > 0
      ? `wrong scope: ${negative.scopeViolations.join(", ")}`
      : undefined,
  );

  return {
    uri: capture.uri,
    home: capture.home,
    project: capture.project,
    expectedDataDir: capture.expectedDataDir,
    expectedDbPath: capture.expectedDbPath,
    init: initEval.observation,
    record: {
      text: capture.recordText.stdout,
      json: recordJson ?? null,
      ...(evidenceId !== undefined ? { evidenceId } : {}),
      ...(sourceUri !== undefined ? { sourceUri } : {}),
    },
    assert: {
      text: capture.assertText.stdout,
      json: assertJson ?? null,
      ...(beliefId !== undefined ? { beliefId } : {}),
      ...(usedEvidenceId !== undefined ? { usedEvidenceId } : {}),
    },
    positive: {
      text: capture.positiveText.stdout,
      json: positive.record ?? null,
      ...(positive.status !== undefined ? { status: positive.status } : {}),
      itemCount: positive.items.length,
      itemIds: positive.itemIds,
      cited: positive.cited,
      policyPresent: positive.policyPresent,
      scopeViolations: positive.scopeViolations,
    },
    negative: {
      text: capture.negativeText.stdout,
      json: negative.record ?? null,
      ...(negative.status !== undefined ? { status: negative.status } : {}),
      itemCount: negative.items.length,
      itemIds: negative.itemIds,
      refused: negativeRefused,
      answerBearing: negativeAnswerBearing,
      scopeViolations: negative.scopeViolations,
    },
    checks,
  };
}
export function evaluateSecondProject(
  capture: SecondProjectCapture,
  documented: UriJourneyEvaluation,
  prefix: string,
): SecondProjectEvaluation {
  const checks: CheckRecord[] = [];
  const initEval = evaluateInit({
    prefix: `${prefix}.init`,
    textCall: capture.initText,
    jsonCall: capture.initJson,
    reportedFiles: capture.reportedFiles,
    expectedFiles: capture.expectedFiles,
    expectedDataDir: documented.expectedDataDir,
    expectedDbPath: documented.expectedDbPath,
  });
  checks.push(...initEval.checks);
  const evidenceId = documented.record.evidenceId;
  const recallTextOk = textValid(capture.recallText);
  addCheck(
    checks,
    `${prefix}.recall.text`,
    recallTextOk,
    "measurement",
    recallTextOk ? undefined : `exit ${capture.recallText.code}, missing second-project recall text`,
  );
  const recall = evaluateRecallCall(capture.recallJson, evidenceId, true);
  addCheck(
    checks,
    `${prefix}.recall.json`,
    recall.shapeOk,
    "measurement",
    recall.shapeOk
      ? undefined
      : recall.parseError ?? "second-project recall JSON lacks status/items/fencedContext",
  );
  const sameIdentity =
    documented.init.keyId !== undefined &&
    initEval.observation.keyId !== undefined &&
    documented.init.keyId === initEval.observation.keyId;
  addCheck(
    checks,
    `${prefix}.same_identity`,
    sameIdentity,
    "require",
    `expected keyId ${documented.init.keyId ?? "<missing>"}, got ${initEval.observation.keyId ?? "<missing>"}`,
  );
  const samePath =
    documented.init.dataDir !== undefined &&
    documented.init.dbPath !== undefined &&
    initEval.observation.dataDir === documented.init.dataDir &&
    initEval.observation.dbPath === documented.init.dbPath;
  addCheck(
    checks,
    `${prefix}.same_path`,
    samePath,
    "require",
    `expected ${documented.init.dataDir ?? "?"} / ${documented.init.dbPath ?? "?"}, got ${initEval.observation.dataDir ?? "?"} / ${initEval.observation.dbPath ?? "?"}`,
  );
  const answered = recall.status === "ok" && recall.items.length > 0;
  addCheck(
    checks,
    `${prefix}.recall.answered`,
    answered,
    "require",
    `status=${recall.status ?? "<missing>"}, items=${recall.items.length}`,
  );
  addCheck(
    checks,
    `${prefix}.recall.citation`,
    recall.cited,
    "require",
    recall.cited
      ? undefined
      : `second-project recall does not cite recorded evidenceId ${evidenceId ?? "<missing>"}`,
  );
  addCheck(
    checks,
    `${prefix}.recall.policy_text`,
    recall.policyPresent,
    "require",
    recall.policyPresent ? undefined : "second-project recall lacks the policy quote",
  );
  addCheck(
    checks,
    `${prefix}.recall.scope`,
    recall.scopeViolations.length === 0 && recall.items.every((item) => item.scopeId === QUICKSTART_SCOPE),
    "require",
    recall.scopeViolations.length > 0
      ? `wrong scope: ${recall.scopeViolations.join(", ")}`
      : undefined,
  );
  addCheck(
    checks,
    `${prefix}.recall.instruction_false`,
    recall.instructionFalse,
    "require",
    recall.instructionFalse ? undefined : "second-project recall item instruction is not false",
  );
  return {
    project: capture.project,
    init: initEval.observation,
    recall: {
      text: capture.recallText.stdout,
      json: recall.record ?? null,
      ...(recall.status !== undefined ? { status: recall.status } : {}),
      itemCount: recall.items.length,
      itemIds: recall.itemIds,
      cited: recall.cited,
      policyPresent: recall.policyPresent,
      scopeViolations: recall.scopeViolations,
    },
    checks,
  };
}

export function evaluateFreshIdentity(
  documented: UriJourneyEvaluation,
  neutral: UriJourneyEvaluation,
  prefix: string,
): FreshIdentityEvaluation {
  const checks: CheckRecord[] = [];
  const documentedKeyId = documented.init.keyId;
  const neutralKeyId = neutral.init.keyId;
  const distinctKey =
    documentedKeyId !== undefined &&
    neutralKeyId !== undefined &&
    documentedKeyId !== neutralKeyId;
  addCheck(
    checks,
    `${prefix}.key_id`,
    distinctKey,
    "require",
    `fresh home must create a fresh identity (${documentedKeyId ?? "<missing>"} vs ${neutralKeyId ?? "<missing>"})`,
  );
  const documentedDataDir = documented.init.dataDir;
  const neutralDataDir = neutral.init.dataDir;
  const distinctDir =
    documentedDataDir !== undefined &&
    neutralDataDir !== undefined &&
    resolve(documentedDataDir) !== resolve(neutralDataDir);
  addCheck(
    checks,
    `${prefix}.data_dir`,
    distinctDir,
    "require",
    `fresh homes must resolve distinct data dirs (${documentedDataDir ?? "<missing>"} vs ${neutralDataDir ?? "<missing>"})`,
  );
  return {
    ...(documentedKeyId !== undefined ? { documentedKeyId } : {}),
    ...(neutralKeyId !== undefined ? { neutralKeyId } : {}),
    ...(documentedDataDir !== undefined ? { documentedDataDir } : {}),
    ...(neutralDataDir !== undefined ? { neutralDataDir } : {}),
    checks,
  };
}

export function evaluateProbe(capture: PathProbeCapture, prefix: string): ProbeEvaluation {
  const initEval = evaluateInit({
    prefix: `${prefix}.init`,
    textCall: capture.initText,
    jsonCall: capture.initJson,
    reportedFiles: capture.reportedFiles,
    expectedFiles: capture.expectedFiles,
    expectedDataDir: capture.expectedDataDir,
    expectedDbPath: capture.expectedDbPath,
    forbidden: capture.forbidden,
  });
  return {
    name: capture.name,
    home: capture.home,
    project: capture.project,
    envOverrides: capture.envOverrides,
    dataArgs: capture.dataArgs,
    expectedDataDir: capture.expectedDataDir,
    expectedDbPath: capture.expectedDbPath,
    init: initEval.observation,
    reportedFiles: capture.reportedFiles,
    expectedFiles: capture.expectedFiles,
    forbidden: capture.forbidden,
    checks: initEval.checks,
  };
}

export function evaluateReactor(capture: ReactorCapture): ReactorEvaluation {
  const prefix = capture.reactor;
  const documented = evaluateJourney(capture.documented, `${prefix}.documented`);
  const neutral = evaluateJourney(capture.neutral, `${prefix}.neutral`);
  const probes = capture.probes.map((probe) =>
    evaluateProbe(probe, `${prefix}.precedence.${probe.name}`),
  );
  const secondProject = capture.documented.secondProject
    ? evaluateSecondProject(
        capture.documented.secondProject,
        documented,
        `${prefix}.documented.second_project`,
      )
    : undefined;
  const freshIdentity = evaluateFreshIdentity(
    documented,
    neutral,
    `${prefix}.fresh_identity`,
  );
  const checks: CheckRecord[] = [
    ...documented.checks,
    ...neutral.checks,
    ...probes.flatMap((probe) => probe.checks),
    ...(secondProject?.checks ?? []),
    ...freshIdentity.checks,
  ];
  return {
    reactor: capture.reactor,
    version: capture.version,
    cliPath: capture.cliPath,
    documented,
    neutral,
    probes,
    ...(secondProject !== undefined ? { secondProject } : {}),
    freshIdentity,
    checks,
    measurementFailures: checks.filter((check) => check.severity === "measurement" && !check.pass),
    requireFailures: checks.filter((check) => check.severity === "require" && !check.pass),
  };
}

export function evaluateQuickstart(input: EvaluateQuickstartInput): QuickstartReport {
  const installation = input.installation ?? { ok: true };
  const checks: CheckRecord[] = [
    {
      id: "installation",
      pass: installation.ok,
      severity: "measurement",
      ...(installation.error !== undefined ? { detail: installation.error } : {}),
    },
  ];
  const reactors = input.captures.map(evaluateReactor);
  for (const reactor of reactors) checks.push(...reactor.checks);
  const measurementFailures = checks.filter(
    (check) => check.severity === "measurement" && !check.pass,
  );
  const requireFailures = checks.filter(
    (check) => check.severity === "require" && !check.pass,
  );
  const measurementValid = measurementFailures.length === 0;
  const requirePassed = measurementValid && requireFailures.length === 0;
  const ok = input.mode === "require" ? requirePassed : measurementValid;
  return {
    schema: QUICKSTART_SCHEMA,
    mode: input.mode,
    ok,
    measurementValid,
    requirePassed,
    installation,
    ...(input.consumerDir !== undefined ? { consumerDir: input.consumerDir } : {}),
    tarballs: input.tarballs ?? [],
    reactors,
    checks,
    measurementFailures,
    requireFailures,
    failures: [...measurementFailures, ...requireFailures],
  };
}
// ---------------------------------------------------------------------------
// Process boundary: command runner, manifests, captures
// ---------------------------------------------------------------------------

function nonEmptyPath(path: string): boolean {
  try {
    const info = statSync(path);
    return info.isDirectory() || info.size > 0;
  } catch {
    return false;
  }
}

export function observePaths(dataDir: string, dbPath: string): FileObservation {
  if (dataDir.length === 0 || dbPath.length === 0) {
    return { dataDirExists: false, dbExists: false, identityExists: false };
  }
  return {
    dataDirExists: nonEmptyPath(dataDir),
    dbExists: nonEmptyPath(dbPath),
    identityExists: nonEmptyPath(join(dataDir, "identity.json")),
  };
}

export function spawnCommand(invocation: CommandInvocation): CommandOutput {
  const result = spawnSync(invocation.command, invocation.args, {
    cwd: invocation.cwd,
    env: invocation.env as NodeJS.ProcessEnv,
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

function callCli(options: {
  runner: CommandRunner;
  reactor: Reactor;
  cliPath: string;
  cwd: string;
  argv: string[];
  format: "text" | "json";
  env: Record<string, string | undefined>;
}): CapturedCall {
  const bin = reactorBinary(options.reactor);
  const cliArgs = [...options.argv];
  if (options.format === "json" && !cliArgs.includes("--json")) cliArgs.push("--json");
  const result = options.runner({
    command: bin.command,
    args: [...bin.args, options.cliPath, ...cliArgs],
    cwd: options.cwd,
    env: options.env,
    timeoutMs: 120_000,
  });
  return {
    args: cliArgs,
    format: options.format,
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function tryJsonRecord(stdout: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(stdout.trim()) as unknown;
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function captureJourney(options: {
  reactor: Reactor;
  cliPath: string;
  runner: CommandRunner;
  root: string;
  uri: string;
  pathEnv: string;
  includeSecondProject: boolean;
}): JourneyCapture {
  const home = join(options.root, "home");
  const project = join(options.root, "project");
  const tmpDir = join(options.root, "tmp");
  for (const dir of [home, project, tmpDir]) mkdirSync(dir, { recursive: true });
  const env = isolatedCliEnv({ home, tmpDir, path: options.pathEnv });
  const expectedDataDir = join(home, QUICKSTART_DATA_DIR_NAME);
  const expectedDbPath = join(expectedDataDir, QUICKSTART_DB_FILE);
  const call = (
    argv: string[],
    format: "text" | "json",
    cwd = project,
  ): CapturedCall =>
    callCli({
      runner: options.runner,
      reactor: options.reactor,
      cliPath: options.cliPath,
      cwd,
      argv,
      format,
      env,
    });

  const initText = call(["init"], "text");
  const initJson = call(["init"], "json");
  const recordArgs = [
    "record",
    QUICKSTART_POLICY,
    "--source-uri",
    options.uri,
    "--source-class",
    "human_statement",
  ];
  const recordJson = call(recordArgs, "json");
  const recorded = tryJsonRecord(recordJson.stdout);
  const recordedId = str(recorded?.evidenceId);
  const evidenceIdArg = recordedId ?? "ev_missing";
  const recordText = call(recordArgs, "text");
  const assertArgs = [
    "assert",
    "--claim-key",
    QUICKSTART_CLAIM_KEY,
    "--content",
    QUICKSTART_CLAIM_CONTENT,
    "--derived-from",
    evidenceIdArg,
    "--quote",
    QUICKSTART_QUOTE,
  ];
  const assertJson = call(assertArgs, "json");
  const assertText = call(assertArgs, "text");
  const positiveArgs = ["recall", QUICKSTART_POSITIVE_QUERY, "--k", "5"];
  const positiveText = call(positiveArgs, "text");
  const positiveJson = call(positiveArgs, "json");
  const negativeArgs = ["recall", QUICKSTART_NEGATIVE_QUERY];
  const negativeText = call(negativeArgs, "text");
  const negativeJson = call(negativeArgs, "json");

  const initParsed = tryJsonRecord(initJson.stdout);
  const reportedDataDir = str(initParsed?.dataDir) ?? "";
  const reportedDbPath = str(initParsed?.dbPath) ?? "";
  const reportedFiles = observePaths(reportedDataDir, reportedDbPath);
  const expectedFiles = observePaths(expectedDataDir, expectedDbPath);

  let secondProject: SecondProjectCapture | undefined;
  if (options.includeSecondProject) {
    const project2 = join(options.root, "project2");
    mkdirSync(project2, { recursive: true });
    const secondInitText = call(["init"], "text", project2);
    const secondInitJson = call(["init"], "json", project2);
    const secondParsed = tryJsonRecord(secondInitJson.stdout);
    const secondDataDir = str(secondParsed?.dataDir) ?? "";
    const secondDbPath = str(secondParsed?.dbPath) ?? "";
    const secondRecallText = call(positiveArgs, "text", project2);
    const secondRecallJson = call(positiveArgs, "json", project2);
    secondProject = {
      project: project2,
      initText: secondInitText,
      initJson: secondInitJson,
      recallText: secondRecallText,
      recallJson: secondRecallJson,
      reportedFiles: observePaths(secondDataDir, secondDbPath),
      expectedFiles: observePaths(expectedDataDir, expectedDbPath),
    };
  }

  return {
    uri: options.uri,
    home,
    project,
    expectedDataDir,
    expectedDbPath,
    initText,
    initJson,
    recordText,
    recordJson,
    assertText,
    assertJson,
    positiveText,
    positiveJson,
    negativeText,
    negativeJson,
    reportedFiles,
    expectedFiles,
    ...(secondProject !== undefined ? { secondProject } : {}),
  };
}

function capturePrecedenceProbes(options: {
  reactor: Reactor;
  cliPath: string;
  runner: CommandRunner;
  root: string;
  pathEnv: string;
}): PathProbeCapture[] {
  const probes: PathProbeCapture[] = [];
  const runProbe = (spec: {
    name: string;
    base: string;
    envOverrides: Record<string, string>;
    dataArgs: string[];
    expectedDataDir: string;
    expectedDbPath: string;
    forbidden: Array<{ label: string; path: string }>;
    prepare?: () => void;
  }): void => {
    const home = join(spec.base, "home");
    const project = join(spec.base, "project");
    const tmpDir = join(spec.base, "tmp");
    for (const dir of [home, project, tmpDir]) mkdirSync(dir, { recursive: true });
    spec.prepare?.();
    const env = isolatedCliEnv({
      home,
      tmpDir,
      path: options.pathEnv,
      overrides: spec.envOverrides,
    });
    const call = (argv: string[], format: "text" | "json"): CapturedCall =>
      callCli({
        runner: options.runner,
        reactor: options.reactor,
        cliPath: options.cliPath,
        cwd: project,
        argv,
        format,
        env,
      });
    const initText = call(["init", ...spec.dataArgs], "text");
    const initJson = call(["init", ...spec.dataArgs], "json");
    const parsed = tryJsonRecord(initJson.stdout);
    const reportedDataDir = str(parsed?.dataDir) ?? "";
    const reportedDbPath = str(parsed?.dbPath) ?? "";
    probes.push({
      name: spec.name,
      home,
      project,
      envOverrides: spec.envOverrides,
      dataArgs: spec.dataArgs,
      expectedDataDir: spec.expectedDataDir,
      expectedDbPath: spec.expectedDbPath,
      initText,
      initJson,
      reportedFiles: observePaths(reportedDataDir, reportedDbPath),
      expectedFiles: observePaths(spec.expectedDataDir, spec.expectedDbPath),
      forbidden: spec.forbidden.map((entry) => ({
        ...entry,
        exists: existsSync(entry.path),
      })),
    });
  };

  const defaultBase = join(options.root, "default");
  const defaultHome = join(defaultBase, "home");
  const defaultDir = join(defaultHome, QUICKSTART_DATA_DIR_NAME);
  runProbe({
    name: "default_path",
    base: defaultBase,
    envOverrides: {},
    dataArgs: [],
    expectedDataDir: defaultDir,
    expectedDbPath: join(defaultDir, QUICKSTART_DB_FILE),
    forbidden: [],
  });

  const explicitBase = join(options.root, "explicit_flags");
  const explicitDir = join(explicitBase, "explicit-data");
  const explicitDb = join(explicitDir, "explicit.db");
  const explicitEnvDir = join(explicitBase, "env-data");
  const explicitEnvDb = join(explicitEnvDir, "env.db");
  runProbe({
    name: "explicit_flags_over_env",
    base: explicitBase,
    envOverrides: {
      CORTEX_DATA_DIR: explicitEnvDir,
      CORTEX_DB: explicitEnvDb,
    },
    dataArgs: ["--dir", explicitDir, "--db", explicitDb],
    expectedDataDir: explicitDir,
    expectedDbPath: explicitDb,
    forbidden: [
      { label: "CORTEX_DATA_DIR", path: explicitEnvDir },
      { label: "CORTEX_DB", path: explicitEnvDb },
    ],
  });

  const dirBase = join(options.root, "dir_flag_over_env");
  const dirEnv = join(dirBase, "env-data");
  const dirExplicit = join(dirBase, "explicit-data");
  runProbe({
    name: "dir_flag_over_env",
    base: dirBase,
    envOverrides: { CORTEX_DATA_DIR: dirEnv },
    dataArgs: ["--dir", dirExplicit],
    expectedDataDir: dirExplicit,
    expectedDbPath: join(dirExplicit, QUICKSTART_DB_FILE),
    forbidden: [{ label: "CORTEX_DATA_DIR", path: dirEnv }],
  });

  const dbBase = join(options.root, "db_flag_over_env");
  const dbHome = join(dbBase, "home");
  const dbEnvDir = join(dbBase, "env-data");
  const dbEnvPath = join(dbEnvDir, "env.db");
  const dbExplicitParent = join(dbBase, "explicit-db");
  const dbExplicitPath = join(dbExplicitParent, "custom.db");
  runProbe({
    name: "db_flag_over_env",
    base: dbBase,
    envOverrides: { CORTEX_DB: dbEnvPath },
    dataArgs: ["--db", dbExplicitPath],
    expectedDataDir: join(dbHome, QUICKSTART_DATA_DIR_NAME),
    expectedDbPath: dbExplicitPath,
    forbidden: [
      { label: "CORTEX_DB dir", path: dbEnvDir },
      { label: "CORTEX_DB", path: dbEnvPath },
    ],
    prepare: () => mkdirSync(dbExplicitParent, { recursive: true }),
  });

  const envBase = join(options.root, "env_override");
  const envHome = join(envBase, "home");
  const envDir = join(envBase, "env-data");
  const envDb = join(envDir, "env.db");
  runProbe({
    name: "env_override",
    base: envBase,
    envOverrides: { CORTEX_DATA_DIR: envDir, CORTEX_DB: envDb },
    dataArgs: [],
    expectedDataDir: envDir,
    expectedDbPath: envDb,
    forbidden: [{ label: "default ~/.cortex", path: join(envHome, QUICKSTART_DATA_DIR_NAME) }],
  });

  return probes;
}

export function captureReactor(options: {
  reactor: Reactor;
  cliPath: string;
  scratchRoot: string;
  runner: CommandRunner;
}): ReactorCapture {
  const reactorRoot = join(options.scratchRoot, options.reactor);
  mkdirSync(reactorRoot, { recursive: true });
  const pathEnv = process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
  const version = reactorVersion(options.reactor);
  const documented = captureJourney({
    reactor: options.reactor,
    cliPath: options.cliPath,
    runner: options.runner,
    root: join(reactorRoot, "documented"),
    uri: QUICKSTART_DOCUMENTED_URI,
    pathEnv,
    includeSecondProject: true,
  });
  const neutral = captureJourney({
    reactor: options.reactor,
    cliPath: options.cliPath,
    runner: options.runner,
    root: join(reactorRoot, "neutral"),
    uri: QUICKSTART_NEUTRAL_URI,
    pathEnv,
    includeSecondProject: false,
  });
  const probes = capturePrecedenceProbes({
    reactor: options.reactor,
    cliPath: options.cliPath,
    runner: options.runner,
    root: join(reactorRoot, "precedence"),
    pathEnv,
  });
  return {
    reactor: options.reactor,
    version,
    cliPath: options.cliPath,
    documented,
    neutral,
    probes,
  };
}

export interface RunQuickstartOptions {
  mode: SmokeMode;
  runner?: CommandRunner;
  log?: (line: string) => void;
  runId?: string;
  keepScratch?: boolean;
}

export async function runQuickstartSmoke(options: RunQuickstartOptions): Promise<QuickstartReport> {
  const runner = options.runner ?? spawnCommand;
  const log = options.log ?? (() => undefined);
  const pipelineRunId = options.runId ?? `quickstart-${makeRunId()}`;
  let pipeline: ReleaseReport | undefined;
  let scratchRoot: string | undefined;
  try {
    pipeline = await runPipeline({ runId: pipelineRunId, onLog: log });
    const tarballs: TarballInfo[] = pipeline.tarballs.map((tarball) => ({
      package: tarball.package,
      filename: tarball.filename,
      sha256: tarball.sha256,
      bytes: tarball.bytes,
    }));
    if (!pipeline.ok || pipeline.tarballs.length !== PACKAGES.length) {
      const details = pipeline.consumer.reactors
        .flatMap((reactor) => reactor.failures.map((failure) => `${reactor.reactor}: ${failure}`))
        .join("; ");
      throw new Error(
        `release tarball installation/smoke failed${details.length > 0 ? `: ${details}` : ""}`,
      );
    }
    const consumerDir = pipeline.consumer.consumerDir;
    const cliPath = join(consumerDir, "node_modules", "@mocaos", "cortex", "dist", "cortex.js");
    if (!existsSync(cliPath)) throw new Error(`installed CLI missing at ${cliPath}`);
    scratchRoot = mkdtempSync(join(tmpdir(), "cortex-quickstart-"));
    const root = scratchRoot;
    const captures = (["node", "bun"] as const).map((reactor) =>
      captureReactor({ reactor, cliPath, scratchRoot: root, runner }),
    );
    return evaluateQuickstart({
      mode: options.mode,
      captures,
      installation: { ok: true },
      consumerDir,
      tarballs,
    });
  } catch (error) {
    const tarballs: TarballInfo[] = (pipeline?.tarballs ?? []).map((tarball) => ({
      package: tarball.package,
      filename: tarball.filename,
      sha256: tarball.sha256,
      bytes: tarball.bytes,
    }));
    return evaluateQuickstart({
      mode: options.mode,
      captures: [],
      installation: {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      },
      ...(pipeline !== undefined ? { consumerDir: pipeline.consumer.consumerDir } : {}),
      tarballs,
    });
  } finally {
    if (scratchRoot !== undefined && options.keepScratch !== true) {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }
}

export interface ParsedQuickstartArgs {
  kind: "run" | "help" | "error";
  mode: SmokeMode;
  error?: string;
}

export function parseQuickstartArgs(argv: string[]): ParsedQuickstartArgs {
  let requireMode = false;
  for (const arg of argv) {
    if (arg === "--observe") continue;
    if (arg === "--require") {
      requireMode = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") return { kind: "help", mode: "observe" };
    return { kind: "error", mode: "observe", error: `unknown argument: ${arg}` };
  }
  return { kind: "run", mode: requireMode ? "require" : "observe" };
}

async function main(argv: string[]): Promise<number> {
  const parsed = parseQuickstartArgs(argv);
  if (parsed.kind === "help") {
    process.stdout.write(
      "Usage: bun --no-env-file run scripts/release/quickstart-smoke.ts [--observe|--require]\n",
    );
    return 0;
  }
  if (parsed.kind === "error") {
    process.stdout.write(
      `${JSON.stringify({ schema: QUICKSTART_SCHEMA, ok: false, error: parsed.error }, null, 2)}\n`,
    );
    return 2;
  }
  const report = await runQuickstartSmoke({
    mode: parsed.mode,
    log: (line) => process.stderr.write(`[quickstart] ${line}\n`),
  });
  for (const reactor of report.reactors) {
    for (const journey of [reactor.documented, reactor.neutral]) {
      process.stderr.write(
        `[quickstart] ${reactor.reactor} ${journey.uri}: positive=${journey.positive.status ?? "?"}/${journey.positive.itemCount} negative=${journey.negative.status ?? "?"}/${journey.negative.itemCount}\n`,
      );
    }
  }
  const safe = redactSecrets(report);
  process.stdout.write(`${JSON.stringify(safe, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

if (import.meta.main) {
  const exitCode = await main(process.argv.slice(2));
  if (exitCode !== 0) process.exitCode = exitCode;
}
