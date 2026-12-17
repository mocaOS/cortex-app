#!/usr/bin/env bun
/**
 * Offline verifier for third-party Cortex benchmark reproduction submissions.
 *
 * A submission directory holds:
 *   - `submission.json` (`cortex/reproduction-submission@1`) — submitter,
 *     independence declaration, command, git commit, manifest digest, hardware,
 *     runtime, discrepancy accounting, discrepancies and failure log;
 *   - `manifest.json` (`cortex/benchmark-manifest@1`) — the run receipt, which
 *     must pass `verifyBenchmarkManifest()` from the credibility manifest
 *     module with zero errors and zero leaks.
 *
 * The verifier is pure and offline: zero network calls, zero new `CORTEX_*`
 * environment variables, no secret values echoed in errors.
 *
 * CLI:
 *   bun run evals/reproduce/verify-submission.ts <submission-dir> [--json]
 *
 * Exit codes: 0 valid, 1 invalid, 2 usage error.
 */

import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  scanManifestLeaks,
  verifyBenchmarkManifest,
  type ManifestLeak,
  type VerifyBenchmarkManifestResult,
} from "../credibility/src/manifest.ts";

/* ------------------------------------------------------------------ schema */

export const REPRODUCTION_SUBMISSION_SCHEMA =
  "cortex/reproduction-submission@1" as const;
export const REPRODUCTION_SUBMISSION_FILENAME = "submission.json";
export const DEFAULT_MANIFEST_FILENAME = "manifest.json";

export const SUBMISSION_PROFILES = [
  "smoke",
  "reproduce",
  "external",
  "production",
] as const;
export type SubmissionProfile = (typeof SUBMISSION_PROFILES)[number];

export const DISCREPANCY_SEVERITIES = [
  "info",
  "minor",
  "major",
  "blocking",
] as const;
export type DiscrepancySeverity = (typeof DISCREPANCY_SEVERITIES)[number];

export interface SubmissionIssue {
  code: string;
  path: string;
  message: string;
}

export interface SubmissionLeak {
  kind: string;
  match: string;
  path: string;
}

export interface SubmissionSummary {
  submitterName: string;
  affiliation: string;
  independent: boolean;
  gitCommit: string;
  profile: SubmissionProfile;
  manifestSha256: string;
  suites: {
    matching: number;
    divergent: number;
    failed: number;
    total: number;
  };
  discrepancyCount: number;
}

export interface SubmissionVerificationResult {
  ok: boolean;
  exitCode: 0 | 1 | 2;
  dir: string | null;
  submissionPath: string | null;
  manifestPath: string | null;
  checks: number;
  errors: SubmissionIssue[];
  warnings: SubmissionIssue[];
  leaks: SubmissionLeak[];
  manifestVerification?: VerifyBenchmarkManifestResult;
  summary?: SubmissionSummary;
}

export interface SubmissionObjectsOptions {
  /** Label used for submission artifact paths (default `submission.json`). */
  submissionLabel?: string;
  /** Label used for manifest paths (default `manifest.json`). */
  manifestLabel?: string;
}

export interface VerifySubmissionObjectsResult {
  ok: boolean;
  checks: number;
  errors: SubmissionIssue[];
  warnings: SubmissionIssue[];
  leaks: SubmissionLeak[];
  manifestVerification: VerifyBenchmarkManifestResult;
  summary?: SubmissionSummary;
}

/* ----------------------------------------------------------------- helpers */

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = ISO_TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const zone = match[8];
  if (zone !== undefined && zone !== "Z") {
    const hour = Number(zone.slice(1, 3));
    const minute = Number(zone.slice(4, 6));
    if (hour > 23 || minute > 59) return false;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed);
}

function isSubmissionProfile(value: unknown): value is SubmissionProfile {
  return (
    typeof value === "string" &&
    (SUBMISSION_PROFILES as readonly string[]).includes(value)
  );
}

function isDiscrepancySeverity(value: unknown): value is DiscrepancySeverity {
  return (
    typeof value === "string" &&
    (DISCREPANCY_SEVERITIES as readonly string[]).includes(value)
  );
}

function pushIssue(
  issues: SubmissionIssue[],
  code: string,
  path: string,
  message: string,
): void {
  issues.push({ code, path, message });
}

function collectLeaks(
  text: string,
  label: string,
): { leaks: SubmissionLeak[]; errors: SubmissionIssue[] } {
  const leaks: SubmissionLeak[] = [];
  const errors: SubmissionIssue[] = [];
  for (const leak of scanManifestLeaks(text)) {
    leaks.push({ kind: leak.kind, match: leak.match, path: label });
    errors.push({
      code: `leak:${leak.kind}`,
      path: label,
      message: `public-safety leak detected (${leak.kind}): ${leak.match}`,
    });
  }
  return { leaks, errors };
}

function validateCommand(
  value: unknown,
  path: string,
  errors: SubmissionIssue[],
): string | null {
  if (isNonEmptyString(value)) return value.trim();
  if (Array.isArray(value)) {
    if (value.length === 0) {
      pushIssue(errors, "command_missing", path, "command array must not be empty");
      return null;
    }
    if (!value.every((part) => isNonEmptyString(part))) {
      pushIssue(
        errors,
        "command_invalid",
        path,
        "command array must contain only non-empty strings",
      );
      return null;
    }
    return value.map((part) => (part as string).trim()).join(" ");
  }
  pushIssue(
    errors,
    "command_missing",
    path,
    "command must be a non-empty string or a non-empty string array",
  );
  return null;
}

function validateHardware(
  hardware: unknown,
  manifest: unknown,
  path: string,
  errors: SubmissionIssue[],
  checks: { value: number },
): void {
  checks.value += 1;
  if (!isRecordValue(hardware)) {
    pushIssue(errors, "hardware_missing", path, "hardware must be an object");
    return;
  }
  for (const field of ["os", "arch"] as const) {
    if (!isNonEmptyString(hardware[field])) {
      pushIssue(
        errors,
        `hardware_${field}_missing`,
        `${path}.${field}`,
        `hardware.${field} must be a non-empty string`,
      );
    }
  }
  if (!isNonNegativeInteger(hardware.cpuCount)) {
    pushIssue(
      errors,
      "hardware_cpu_count_invalid",
      `${path}.cpuCount`,
      "hardware.cpuCount must be a non-negative integer",
    );
  }
  if (!isNonNegativeFiniteNumber(hardware.totalMemoryMb)) {
    pushIssue(
      errors,
      "hardware_memory_invalid",
      `${path}.totalMemoryMb`,
      "hardware.totalMemoryMb must be a non-negative finite number",
    );
  }
  for (const optionalField of ["cpuModel", "disk", "gpu"] as const) {
    if (
      hardware[optionalField] !== undefined &&
      typeof hardware[optionalField] !== "string"
    ) {
      pushIssue(
        errors,
        `hardware_${optionalField}_invalid`,
        `${path}.${optionalField}`,
        `hardware.${optionalField} must be a string when present`,
      );
    }
  }
  if (!isRecordValue(manifest) || !isRecordValue(manifest.environment)) return;
  const env = manifest.environment;
  const comparisons: Array<[string, unknown, unknown]> = [
    ["os", hardware.os, env.os],
    ["arch", hardware.arch, env.arch],
    ["cpuCount", hardware.cpuCount, env.cpuCount],
    ["totalMemoryMb", hardware.totalMemoryMb, env.totalMemoryMb],
  ];
  for (const [field, actual, expected] of comparisons) {
    checks.value += 1;
    if (actual === undefined || expected === undefined) continue;
    const equal =
      field === "totalMemoryMb"
        ? typeof actual === "number" &&
          typeof expected === "number" &&
          Math.abs(actual - expected) <= 1
        : actual === expected;
    if (!equal) {
      pushIssue(
        errors,
        "hardware_manifest_mismatch",
        `${path}.${field}`,
        `hardware.${field} (${String(actual)}) does not match manifest.environment.${field} (${String(expected)})`,
      );
    }
  }
}

function validateRuntime(
  runtime: unknown,
  path: string,
  errors: SubmissionIssue[],
  checks: { value: number },
): void {
  checks.value += 1;
  if (!isRecordValue(runtime)) {
    pushIssue(errors, "runtime_missing", path, "runtime must be an object");
    return;
  }
  if (!isNonEmptyString(runtime.runtime)) {
    pushIssue(
      errors,
      "runtime_runtime_missing",
      `${path}.runtime`,
      "runtime.runtime must be a non-empty string",
    );
  }
  if (!isNonNegativeFiniteNumber(runtime.wallSeconds)) {
    pushIssue(
      errors,
      "runtime_wall_seconds_invalid",
      `${path}.wallSeconds`,
      "runtime.wallSeconds must be a non-negative finite number",
    );
  }
  if (!isIsoTimestamp(runtime.executedAt)) {
    pushIssue(
      errors,
      "runtime_executed_at_invalid",
      `${path}.executedAt`,
      "runtime.executedAt must be a valid ISO-8601 timestamp with timezone",
    );
  }
  if (
    runtime.liveModels !== undefined &&
    typeof runtime.liveModels !== "boolean"
  ) {
    pushIssue(
      errors,
      "runtime_live_models_invalid",
      `${path}.liveModels`,
      "runtime.liveModels must be a boolean when present",
    );
  }
}

function validateDiscrepancies(
  discrepancies: unknown,
  path: string,
  errors: SubmissionIssue[],
  checks: { value: number },
): number | null {
  checks.value += 1;
  if (!Array.isArray(discrepancies)) {
    pushIssue(
      errors,
      "discrepancies_missing",
      path,
      "discrepancies must be an array (use [] when there are none)",
    );
    return null;
  }
  discrepancies.forEach((entry, index) => {
    const label = `${path}[${index}]`;
    checks.value += 1;
    if (!isRecordValue(entry)) {
      pushIssue(
        errors,
        "discrepancy_invalid",
        label,
        "discrepancy entry must be an object",
      );
      return;
    }
    if (!isNonEmptyString(entry.id)) {
      pushIssue(
        errors,
        "discrepancy_id_missing",
        `${label}.id`,
        "discrepancy.id must be a non-empty string",
      );
    }
    if (!isNonEmptyString(entry.area)) {
      pushIssue(
        errors,
        "discrepancy_area_missing",
        `${label}.area`,
        "discrepancy.area must be a non-empty string",
      );
    }
    if (!isDiscrepancySeverity(entry.severity)) {
      pushIssue(
        errors,
        "discrepancy_severity_invalid",
        `${label}.severity`,
        `discrepancy.severity must be one of ${DISCREPANCY_SEVERITIES.join(", ")}`,
      );
    }
    if (!isNonEmptyString(entry.description)) {
      pushIssue(
        errors,
        "discrepancy_description_missing",
        `${label}.description`,
        "discrepancy.description must be a non-empty string",
      );
    }
    for (const field of ["expected", "observed"] as const) {
      const value = entry[field];
      if (
        value !== undefined &&
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean"
      ) {
        pushIssue(
          errors,
          `discrepancy_${field}_invalid`,
          `${label}.${field}`,
          `discrepancy.${field} must be a string, number, boolean or null`,
        );
      }
    }
  });
  return discrepancies.length;
}

function manifestSuiteCount(manifest: unknown): number | null {
  if (!isRecordValue(manifest)) return null;
  if (!Array.isArray(manifest.suites)) return null;
  return manifest.suites.length;
}

/* ------------------------------------------------------------- object check */

/**
 * Validate parsed submission and manifest objects. Pure: no I/O, no network,
 * no environment reads. Used by the directory verifier and embeddable tooling.
 */
export function verifySubmissionObjects(
  submission: unknown,
  manifest: unknown,
  options: SubmissionObjectsOptions = {},
): VerifySubmissionObjectsResult {
  const submissionLabel = options.submissionLabel ?? REPRODUCTION_SUBMISSION_FILENAME;
  const manifestLabel = options.manifestLabel ?? DEFAULT_MANIFEST_FILENAME;
  const errors: SubmissionIssue[] = [];
  const warnings: SubmissionIssue[] = [];
  const leaks: SubmissionLeak[] = [];
  const checks = { value: 0 };

  const manifestVerification = verifyBenchmarkManifest(manifest);
  checks.value += 1;
  for (const message of manifestVerification.errors) {
    pushIssue(errors, "manifest_invalid", manifestLabel, message);
  }
  for (const message of manifestVerification.warnings) {
    pushIssue(warnings, "manifest_warning", manifestLabel, message);
  }

  const suiteCount = manifestSuiteCount(manifest);
  if (suiteCount === 0) {
    checks.value += 1;
    pushIssue(
      errors,
      "manifest_no_suites",
      manifestLabel,
      "manifest.suites must contain at least one suite result",
    );
  }

  if (!isRecordValue(submission)) {
    checks.value += 1;
    pushIssue(
      errors,
      "submission_not_object",
      submissionLabel,
      "submission.json must be a JSON object",
    );
    return {
      ok: false,
      checks: checks.value,
      errors,
      warnings,
      leaks,
      manifestVerification,
    };
  }
  const s = submission;

  checks.value += 1;
  if (s.schema !== REPRODUCTION_SUBMISSION_SCHEMA) {
    pushIssue(
      errors,
      "submission_schema",
      `${submissionLabel}.schema`,
      `schema must be "${REPRODUCTION_SUBMISSION_SCHEMA}" (got ${JSON.stringify(s.schema)})`,
    );
  }

  /* -------------------------------------------------------------- submitter */
  const submitter = s.submitter;
  let submitterName = "";
  let affiliation = "";
  let independent = false;
  checks.value += 1;
  if (!isRecordValue(submitter)) {
    pushIssue(
      errors,
      "submitter_missing",
      `${submissionLabel}.submitter`,
      "submitter must be an object with name, affiliation and independent",
    );
  } else {
    if (!isNonEmptyString(submitter.name)) {
      pushIssue(
        errors,
        "submitter_name_missing",
        `${submissionLabel}.submitter.name`,
        "submitter.name must be a non-empty string",
      );
    } else {
      submitterName = submitter.name.trim();
    }
    if (!isNonEmptyString(submitter.affiliation)) {
      pushIssue(
        errors,
        "submitter_affiliation_missing",
        `${submissionLabel}.submitter.affiliation`,
        "submitter.affiliation must be a non-empty string",
      );
    } else {
      affiliation = submitter.affiliation.trim();
    }
    if (submitter.independent !== true) {
      pushIssue(
        errors,
        "submitter_not_independent",
        `${submissionLabel}.submitter.independent`,
        "submitter.independent must be true for an independent third-party submission",
      );
    } else {
      independent = true;
    }
    if (
      submitter.contact !== undefined &&
      typeof submitter.contact !== "string"
    ) {
      pushIssue(
        errors,
        "submitter_contact_invalid",
        `${submissionLabel}.submitter.contact`,
        "submitter.contact must be a string when present",
      );
    }
  }

  /* ------------------------------------------------ commit/version/profile */
  const manifestRecord = isRecordValue(manifest) ? manifest : null;
  const gitCommit = isNonEmptyString(s.gitCommit) ? s.gitCommit.trim() : "";
  checks.value += 1;
  if (gitCommit.length === 0) {
    pushIssue(
      errors,
      "git_commit_missing",
      `${submissionLabel}.gitCommit`,
      "gitCommit must be a non-empty string",
    );
  } else if (
    manifestRecord &&
    isNonEmptyString(manifestRecord.gitCommit) &&
    manifestRecord.gitCommit !== gitCommit
  ) {
    checks.value += 1;
    pushIssue(
      errors,
      "git_commit_mismatch",
      `${submissionLabel}.gitCommit`,
      `gitCommit ${gitCommit} does not match manifest.gitCommit ${manifestRecord.gitCommit}`,
    );
  }

  checks.value += 1;
  if (!isNonEmptyString(s.cortexVersion)) {
    pushIssue(
      errors,
      "cortex_version_missing",
      `${submissionLabel}.cortexVersion`,
      "cortexVersion must be a non-empty string",
    );
  } else if (
    manifestRecord &&
    isNonEmptyString(manifestRecord.cortexVersion) &&
    manifestRecord.cortexVersion !== s.cortexVersion.trim()
  ) {
    checks.value += 1;
    pushIssue(
      errors,
      "cortex_version_mismatch",
      `${submissionLabel}.cortexVersion`,
      `cortexVersion ${s.cortexVersion.trim()} does not match manifest.cortexVersion ${manifestRecord.cortexVersion}`,
    );
  }

  let profile: SubmissionProfile = "smoke";
  checks.value += 1;
  if (!isSubmissionProfile(s.profile)) {
    pushIssue(
      errors,
      "profile_invalid",
      `${submissionLabel}.profile`,
      `profile must be one of ${SUBMISSION_PROFILES.join(", ")}`,
    );
  } else {
    profile = s.profile;
    if (
      manifestRecord &&
      isSubmissionProfile(manifestRecord.profile) &&
      manifestRecord.profile !== profile
    ) {
      checks.value += 1;
      pushIssue(
        errors,
        "profile_mismatch",
        `${submissionLabel}.profile`,
        `profile ${profile} does not match manifest.profile ${manifestRecord.profile}`,
      );
    }
  }

  validateCommand(s.command, `${submissionLabel}.command`, errors);

  /* ----------------------------------------------------------- manifest sha */
  let manifestSha256 = "";
  checks.value += 1;
  if (!isSha256Hex(s.manifestSha256)) {
    pushIssue(
      errors,
      "manifest_sha256_invalid",
      `${submissionLabel}.manifestSha256`,
      "manifestSha256 must be a 64-character lowercase hex SHA-256 digest",
    );
  } else {
    manifestSha256 = s.manifestSha256;
    if (
      manifestRecord &&
      typeof manifestRecord.manifestSha256 === "string" &&
      manifestRecord.manifestSha256 !== manifestSha256
    ) {
      checks.value += 1;
      pushIssue(
        errors,
        "manifest_sha256_mismatch",
        `${submissionLabel}.manifestSha256`,
        `manifestSha256 ${manifestSha256} does not match manifest.manifestSha256 ${manifestRecord.manifestSha256}`,
      );
    }
  }
  if (
    s.manifestPath !== undefined &&
    s.manifestPath !== DEFAULT_MANIFEST_FILENAME &&
    !isNonEmptyString(s.manifestPath)
  ) {
    pushIssue(
      errors,
      "manifest_path_invalid",
      `${submissionLabel}.manifestPath`,
      "manifestPath must be a non-empty string when present",
    );
  }

  validateHardware(s.hardware, manifest, `${submissionLabel}.hardware`, errors, checks);
  validateRuntime(s.runtime, `${submissionLabel}.runtime`, errors, checks);

  /* ----------------------------------------------- discrepancies/accounting */
  const discrepancyCount = validateDiscrepancies(
    s.discrepancies,
    `${submissionLabel}.discrepancies`,
    errors,
    checks,
  );

  let matching = 0;
  let divergent = 0;
  let failed = 0;
  const accounting = s.discrepancyAccounting;
  checks.value += 1;
  if (!isRecordValue(accounting)) {
    pushIssue(
      errors,
      "discrepancy_accounting_missing",
      `${submissionLabel}.discrepancyAccounting`,
      "discrepancyAccounting must be an object with reviewed, matchingSuites, divergentSuites and failedSuites",
    );
  } else {
    if (accounting.reviewed !== true) {
      pushIssue(
        errors,
        "discrepancy_accounting_unreviewed",
        `${submissionLabel}.discrepancyAccounting.reviewed`,
        "discrepancyAccounting.reviewed must be true",
      );
    }
    let validCounts = true;
    for (const field of [
      "matchingSuites",
      "divergentSuites",
      "failedSuites",
    ] as const) {
      checks.value += 1;
      if (!isNonNegativeInteger(accounting[field])) {
        validCounts = false;
        pushIssue(
          errors,
          "discrepancy_accounting_invalid",
          `${submissionLabel}.discrepancyAccounting.${field}`,
          `${field} must be a non-negative integer`,
        );
      }
    }
    if (validCounts) {
      matching = accounting.matchingSuites as number;
      divergent = accounting.divergentSuites as number;
      failed = accounting.failedSuites as number;
      const counted = matching + divergent + failed;
      checks.value += 1;
      if (suiteCount !== null && counted !== suiteCount) {
        pushIssue(
          errors,
          "discrepancy_accounting_mismatch",
          `${submissionLabel}.discrepancyAccounting`,
          `matchingSuites + divergentSuites + failedSuites = ${counted} does not equal manifest.suites.length = ${suiteCount}`,
        );
      }
      if (divergent + failed > 0 && (discrepancyCount ?? 0) === 0) {
        pushIssue(
          errors,
          "undisclosed_divergence",
          `${submissionLabel}.discrepancies`,
          `${divergent + failed} suite(s) diverged or failed but discrepancies is empty`,
        );
      }
    }
  }

  /* --------------------------------------------------------------- failure */
  checks.value += 1;
  if (typeof s.failureLog !== "string") {
    pushIssue(
      errors,
      "failure_log_missing",
      `${submissionLabel}.failureLog`,
      "failureLog must be a string (use an empty string when there were no failures)",
    );
  } else if (
    (divergent + failed > 0 || manifestVerification.errors.length > 0) &&
    s.failureLog.trim().length === 0
  ) {
    pushIssue(
      errors,
      "failure_log_empty_with_failures",
      `${submissionLabel}.failureLog`,
      "failureLog must describe failures or divergences when any occurred",
    );
  }
  if (s.notes !== undefined && typeof s.notes !== "string") {
    pushIssue(
      errors,
      "notes_invalid",
      `${submissionLabel}.notes`,
      "notes must be a string when present",
    );
  }

  /* ----------------------------------------------------------------- leaks */
  let serializedSubmission: string;
  try {
    serializedSubmission = JSON.stringify(submission);
  } catch {
    serializedSubmission = String(submission);
  }
  const submissionLeaks = collectLeaks(serializedSubmission, submissionLabel);
  leaks.push(...submissionLeaks.leaks);
  errors.push(...submissionLeaks.errors);

  const summary: SubmissionSummary = {
    submitterName,
    affiliation,
    independent,
    gitCommit,
    profile,
    manifestSha256,
    suites: {
      matching,
      divergent,
      failed,
      total: suiteCount ?? 0,
    },
    discrepancyCount: discrepancyCount ?? 0,
  };

  return {
    ok: errors.length === 0,
    checks: checks.value,
    errors,
    warnings,
    leaks,
    manifestVerification,
    summary,
  };
}

/* ---------------------------------------------------------------- directory */

const TEXT_ARTIFACT_EXTENSIONS = [
  ".json",
  ".md",
  ".txt",
  ".log",
  ".ndjson",
  ".csv",
  ".yaml",
  ".yml",
] as const;

function isTextArtifact(name: string): boolean {
  const lower = name.toLowerCase();
  return TEXT_ARTIFACT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function listArtifactFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === "node_modules" || entry === ".git") continue;
      const full = join(current, entry);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function readJsonFile(
  path: string,
  label: string,
  errors: SubmissionIssue[],
): unknown {
  if (!existsSync(path)) {
    pushIssue(errors, "file_missing", label, `${label} is missing`);
    return undefined;
  }
  let stat;
  try {
    stat = statSync(path);
  } catch {
    pushIssue(errors, "file_unreadable", label, `${label} cannot be read`);
    return undefined;
  }
  if (!stat.isFile()) {
    pushIssue(errors, "file_not_regular", label, `${label} is not a regular file`);
    return undefined;
  }
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    pushIssue(errors, "file_unreadable", label, `${label} cannot be read`);
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    pushIssue(errors, "invalid_json", label, `${label} is not valid JSON: ${reason}`);
    return undefined;
  }
}

/**
 * Validate a third-party submission directory on disk. Offline and read-only.
 *
 * `submission.json` and `manifest.json` are required at the directory root;
 * other text artifacts (`.md`, `.txt`, `.log`, `.json`, ...) are also scanned
 * for public-safety leaks.
 */
export function verifySubmissionDirectory(
  dir: string,
): SubmissionVerificationResult {
  const resolved = resolve(dir);
  const errors: SubmissionIssue[] = [];
  const warnings: SubmissionIssue[] = [];
  const leaks: SubmissionLeak[] = [];
  let checks = 0;

  checks += 1;
  let isDir = false;
  try {
    isDir = existsSync(resolved) && statSync(resolved).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    pushIssue(
      errors,
      "submission_dir_missing",
      dir,
      `submission directory not found: ${dir}`,
    );
    return {
      ok: false,
      exitCode: 1,
      dir: resolved,
      submissionPath: null,
      manifestPath: null,
      checks,
      errors,
      warnings,
      leaks,
    };
  }

  const submissionPath = join(resolved, REPRODUCTION_SUBMISSION_FILENAME);
  const manifestPath = join(resolved, DEFAULT_MANIFEST_FILENAME);
  checks += 1;
  const submission = readJsonFile(
    submissionPath,
    REPRODUCTION_SUBMISSION_FILENAME,
    errors,
  );
  checks += 1;
  const manifest = readJsonFile(manifestPath, DEFAULT_MANIFEST_FILENAME, errors);

  if (submission === undefined || manifest === undefined) {
    return {
      ok: false,
      exitCode: 1,
      dir: resolved,
      submissionPath,
      manifestPath,
      checks,
      errors,
      warnings,
      leaks,
    };
  }

  const objectResult = verifySubmissionObjects(submission, manifest, {
    submissionLabel: REPRODUCTION_SUBMISSION_FILENAME,
    manifestLabel: DEFAULT_MANIFEST_FILENAME,
  });
  checks += objectResult.checks;
  errors.push(...objectResult.errors);
  warnings.push(...objectResult.warnings);
  leaks.push(...objectResult.leaks);

  // Scan extra text artifacts, and collect structured leaks from the manifest
  // (its leak errors are already reported by verifyBenchmarkManifest()).
  let manifestText = "";
  try {
    manifestText = readFileSync(manifestPath, "utf8");
  } catch {
    manifestText = "";
  }
  if (manifestText.length > 0) {
    for (const leak of scanManifestLeaks(manifestText)) {
      leaks.push({
        kind: leak.kind,
        match: leak.match,
        path: DEFAULT_MANIFEST_FILENAME,
      });
      const alreadyReported = objectResult.manifestVerification.errors.some(
        (message) =>
          message.includes(`leak detected (${leak.kind})`) &&
          message.includes(leak.match),
      );
      if (!alreadyReported) {
        errors.push({
          code: `leak:${leak.kind}`,
          path: DEFAULT_MANIFEST_FILENAME,
          message: `public-safety leak detected (${leak.kind}): ${leak.match}`,
        });
      }
    }
  }

  for (const file of listArtifactFiles(resolved)) {
    const base = file.slice(resolved.length + 1);
    if (base === REPRODUCTION_SUBMISSION_FILENAME || base === DEFAULT_MANIFEST_FILENAME) {
      continue;
    }
    if (!isTextArtifact(base)) continue;
    checks += 1;
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const found = collectLeaks(text, base);
    leaks.push(...found.leaks);
    errors.push(...found.errors);
  }

  const ok = errors.length === 0;
  return {
    ok,
    exitCode: ok ? 0 : 1,
    dir: resolved,
    submissionPath,
    manifestPath,
    checks,
    errors,
    warnings,
    leaks,
    manifestVerification: objectResult.manifestVerification,
    ...(objectResult.summary !== undefined ? { summary: objectResult.summary } : {}),
  };
}

/* --------------------------------------------------------------------- CLI */

export interface VerifySubmissionCliOptions {
  dir: string;
  json: boolean;
}

export function verifySubmissionUsageText(): string {
  return [
    "Cortex independent reproduction submission verifier (offline)",
    "",
    "  bun run evals/reproduce/verify-submission.ts <submission-dir> [--json]",
    "",
    "  <submission-dir>   directory containing submission.json and manifest.json",
    "  --json             machine-readable output",
    "  --help             this text",
    "",
    "  Exit codes: 0 valid, 1 invalid, 2 usage error.",
  ].join("\n");
}

export function parseVerifySubmissionCliArgs(
  argv: readonly string[],
): VerifySubmissionCliOptions | { help: true } {
  let dir: string | undefined;
  let json = false;
  for (const token of argv) {
    if (token === "--help" || token === "-h") return { help: true };
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token.startsWith("-")) {
      throw new Error(`unknown flag: ${token}`);
    }
    if (dir !== undefined) {
      throw new Error("verify-submission accepts exactly one submission directory");
    }
    dir = token;
  }
  if (dir === undefined || dir.trim().length === 0) {
    throw new Error("verify-submission requires <submission-dir>");
  }
  return { dir: dir.trim(), json };
}

export interface VerifySubmissionCliIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export function runVerifySubmissionCli(
  argv: readonly string[] = process.argv.slice(2),
  io: VerifySubmissionCliIo = {},
): number {
  const out = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  let parsed: VerifySubmissionCliOptions | { help: true };
  try {
    parsed = parseVerifySubmissionCliArgs(argv);
  } catch (error) {
    err(`error: ${error instanceof Error ? error.message : String(error)}`);
    err(verifySubmissionUsageText());
    return 2;
  }
  if ("help" in parsed) {
    out(verifySubmissionUsageText());
    return 0;
  }
  const result = verifySubmissionDirectory(parsed.dir);
  if (parsed.json) {
    out(JSON.stringify(result, null, 2));
    return result.exitCode;
  }
  out(`submission verification: ${parsed.dir}`);
  if (result.summary) {
    const s = result.summary;
    out(
      `submitter: ${s.submitterName} (${s.affiliation}) independent=${String(s.independent)}`,
    );
    out(
      `commit: ${s.gitCommit} · profile: ${s.profile} · manifest SHA-256: ${s.manifestSha256}`,
    );
    out(
      `suites: ${s.suites.matching} matching, ${s.suites.divergent} divergent, ${s.suites.failed} failed of ${s.suites.total}; discrepancies: ${s.discrepancyCount}`,
    );
  }
  for (const warning of result.warnings) {
    out(`warn: ${warning.code}: ${warning.message}`);
  }
  for (const error of result.errors) {
    out(`error: ${error.code}: ${error.message}`);
  }
  out(
    `${result.ok ? "PASS" : "FAIL"}: ${result.checks} checks, ${result.errors.length} error(s), ` +
      `${result.warnings.length} warning(s), ${result.leaks.length} leak(s)`,
  );
  return result.exitCode;
}

/** Convenience alias for callers that only need the boolean verdict. */
export function isSubmissionDirectoryValid(dir: string): boolean {
  return verifySubmissionDirectory(dir).ok;
}

export type { ManifestLeak };

if (import.meta.main) {
  const code = runVerifySubmissionCli();
  if (code !== 0) process.exitCode = code;
}
