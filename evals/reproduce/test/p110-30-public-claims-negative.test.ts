/**
 * Wave 110 p110-30 — Public claims negative controls (lane 6).
 *
 * Independent consumer suite for evals/reproduce/src/p110-public-claims.ts.
 * Every counterexample mutates ONE public claim in a disposable tampered copy
 * of the repository and requires a STRICT failure from the verifier; each
 * mutant is paired with a byte-identical clean-copy control that must PASS.
 *
 * Counterexamples:
 *   CE1  One numeric prose score in apps/docs/pages/guides/models-and-tiers.mdx
 *        is shifted by ~0.1% -> strict FAIL.
 *   CE1b One numeric prose score in apps/docs/pages/benchmarks/authored.mdx is
 *        shifted by ~0.1% -> strict FAIL.
 *   CE2a The historical label is stripped from a labeled historical benchmark
 *        row/block while its non-canonical numbers stay -> strict FAIL.
 *   CE2b apps/docs/apis/openapi.yaml info.version drifts from the manifest and
 *        package version -> strict FAIL (OpenAPI/manifest agreement broken).
 *   CE2c apps/skills-portal/public/index.json (and its generated catalogue
 *        metadata) disagrees with OpenAPI/package version and published
 *        SKILL.md bytes -> strict FAIL.
 *
 * No module mocking, no TypeScript suppression, no live repo mutations.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import * as publicClaimsModule from "../src/p110-public-claims.ts";

type AnyRecord = { [key: string]: any };

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");

const MODELS_DOC = "apps/docs/pages/guides/models-and-tiers.mdx";
const AUTHORED_DOC = "apps/docs/pages/benchmarks/authored.mdx";
const RELEASE_COMPARISONS_DOC = "apps/docs/pages/benchmarks/release-comparisons.mdx";
const OVERVIEW_DOC = "apps/docs/pages/benchmarks/overview.mdx";
const README_MD = "README.md";
const SKILL_MD = "apps/skills-portal/public/cortex/SKILL.md";
const OPENAPI = "apps/docs/apis/openapi.yaml";
const MANIFEST = "apps/skills-portal/public/index.json";
const GENERATED_MANIFEST_TS = "apps/skills-portal/src/data/skills.generated.ts";
const PACKAGE_JSON = "package.json";
const TIER_RECEIPT = "evals/tier-ladder/results/tier-comparison.json";
const LIVE_REPORT = "evals/live-benchmark/results/live-4model-report.json";
const RECON_MD = "evals/tier-ladder/results/reconciliation-2026-12-11-vs-17.md";

const MUTABLE_FILES = [
  MODELS_DOC,
  AUTHORED_DOC,
  RELEASE_COMPARISONS_DOC,
  OVERVIEW_DOC,
  README_MD,
  SKILL_MD,
  OPENAPI,
  MANIFEST,
  GENERATED_MANIFEST_TS,
];

let tempRoot: string | null = null;

afterAll(() => {
  if (tempRoot) {
    rmSync(tempRoot, { recursive: true, force: true });
    tempRoot = null;
  }
});

function copyTree(sourceDir: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true });
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === ".cortex") {
      continue;
    }
    const source = join(sourceDir, entry.name);
    const target = join(targetDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(source, target);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      writeFileSync(target, readFileSync(source));
    }
  }
}

function getRoot(): string {
  if (tempRoot === null) {
    tempRoot = mkdtempSync(join(tmpdir(), "p110-30-public-claims-"));
    copyTree(REPO_ROOT, tempRoot);
  }
  return tempRoot;
}

function resetMutableFiles(root: string, extra: readonly string[] = []): void {
  for (const rel of new Set([...MUTABLE_FILES, ...extra])) {
    const source = join(REPO_ROOT, rel);
    const target = join(root, rel);
    try {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, readFileSync(source));
    } catch {
      // A file absent in the snapshot remains absent in the clean control.
    }
  }
}

const VERIFIER_NAMES = [
  "verifyPublicClaims",
  "auditPublicClaims",
  "checkPublicClaims",
  "validatePublicClaims",
  "evaluatePublicClaims",
  "evaluateP110PublicClaims",
  "verifyP110PublicClaims",
  "auditP110PublicClaims",
  "checkP110PublicClaims",
  "verifyPublicClaimsParity",
  "auditPublicClaimsParity",
  "verifyPublicClaimParity",
  "runPublicClaimsAudit",
  "evaluatePublicClaimsGate",
];

function scoreName(name: string): number {
  const lower = name.toLowerCase();
  const preferred = VERIFIER_NAMES.findIndex((entry) => entry.toLowerCase() === lower);
  if (preferred >= 0) return preferred;
  if (/(verify|audit|check|validate|evaluate|gate|inspect|assess|review)/i.test(name) && /(public|claim|parity|doc)/i.test(name)) {
    return 100;
  }
  if (/(verify|audit|check|validate|evaluate|gate|inspect|assess|review)/i.test(name)) return 200;
  if (/(public|claim|parity)/i.test(name)) return 300;
  return 500;
}

function exportedFunctions(): Array<{ name: string; fn: (...args: any[]) => any }> {
  const mod = publicClaimsModule as unknown as AnyRecord;
  const entries: Array<{ name: string; fn: (...args: any[]) => any }> = [];
  for (const [name, value] of Object.entries(mod)) {
    if (typeof value === "function") {
      entries.push({ name, fn: value as (...args: any[]) => any });
    }
  }
  entries.sort((a, b) => scoreName(a.name) - scoreName(b.name) || a.name.localeCompare(b.name));
  return entries;
}

interface CallShape {
  id: string;
  args: (root: string) => any[];
}

const CALL_SHAPES: CallShape[] = [
  { id: "rootDir-option", args: (root) => [{ rootDir: root, strict: true }] },
  { id: "root-option", args: (root) => [{ root, strict: true }] },
  {
    id: "super-options",
    args: (root) => [
      {
        rootDir: root,
        root,
        repoRoot: root,
        repo: root,
        baseDir: root,
        directory: root,
        workspaceRoot: root,
        cwd: root,
        strict: true,
        mode: "strict",
        failOnWarning: true,
        requireHistoricalLabels: true,
      },
    ],
  },
  {
    id: "explicit-paths",
    args: (root) => [
      {
        rootDir: root,
        root,
        repoRoot: root,
        strict: true,
        mode: "strict",
        docsRoot: join(root, "apps/docs"),
        pagesRoot: join(root, "apps/docs/pages"),
        modelsPath: join(root, MODELS_DOC),
        modelsAndTiersPath: join(root, MODELS_DOC),
        authoredPath: join(root, AUTHORED_DOC),
        openapiPath: join(root, OPENAPI),
        manifestPath: join(root, MANIFEST),
        tierReceiptPath: join(root, TIER_RECEIPT),
        liveReceiptPath: join(root, LIVE_REPORT),
        reconciliationPath: join(root, RECON_MD),
        packageJsonPath: join(root, PACKAGE_JSON),
      },
    ],
  },
  {
    id: "two-arg-root-options",
    args: (root) => [
      root,
      { strict: true, mode: "strict", failOnWarning: true, requireHistoricalLabels: true },
    ],
  },
  {
    id: "two-arg-options-strict",
    args: (root) => [{ rootDir: root, root, strict: true }, { strict: true, mode: "strict" }],
  },
  { id: "repoRoot-option", args: (root) => [{ repoRoot: root, strict: true }] },
  { id: "baseDir-option", args: (root) => [{ baseDir: root, strict: true }] },
  { id: "rootDir-require-strict", args: (root) => [{ rootDir: root, strict: true, requireStrict: true }] },
  { id: "root-string", args: (root) => [root] },
  { id: "root-plus-true", args: (root) => [root, true] },
];

interface Verdict {
  passed: boolean;
  errors: string[];
  warnings: string[];
  raw: any;
}

interface SelectedInvocation {
  name: string;
  fn: (...args: any[]) => any;
  shape: CallShape;
}

let selectedInvocation: SelectedInvocation | undefined;

function stringifyFinding(value: any): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const rec = value as AnyRecord;
    const parts: string[] = [];
    for (const key of ["severity", "check", "code", "file", "path", "line", "label", "message", "detail", "reason", "description"]) {
      const field = rec[key];
      if (typeof field === "string" && field.length > 0) {
        parts.push(key === "severity" ? `[${field}]` : field);
      } else if (typeof field === "number" && key === "line") {
        parts.push(`line ${field}`);
      }
    }
    if (parts.length > 0) return parts.join(" ");
    if (Array.isArray(rec.errors)) return rec.errors.map(stringifyFinding).join("; ");
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function collectFindingArray(
  value: any,
  errors: string[],
  warnings: string[],
  defaultSeverity: "error" | "info",
): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        if (defaultSeverity === "error") errors.push(item);
        else warnings.push(item);
        continue;
      }
      if (!item || typeof item !== "object") {
        errors.push(String(item));
        continue;
      }
      const rec = item as AnyRecord;
      const severity = String(
        rec.severity ?? rec.level ?? rec.kind ?? rec.type ?? defaultSeverity,
      ).toLowerCase();
      const okField = rec.ok ?? rec.passed ?? rec.valid ?? rec.success;
      const status = String(rec.status ?? rec.verdict ?? "").toLowerCase();
      if (severity.includes("warn") || severity === "info" || severity === "note") {
        warnings.push(stringifyFinding(item));
        continue;
      }
      if (
        severity.includes("error") ||
        severity.includes("fatal") ||
        severity.includes("fail") ||
        severity.includes("violation") ||
        severity.includes("block") ||
        okField === false ||
        /fail|error|reject|invalid|drift|mismatch|block/.test(status)
      ) {
        errors.push(stringifyFinding(item));
        continue;
      }
      if (rec.errors !== undefined) {
        const nested: string[] = [];
        collectFindingArray(rec.errors, nested, warnings, "error");
        if (nested.length > 0) {
          errors.push(...nested);
          continue;
        }
      }
      if (okField === true) continue;
      if (severity === "" && defaultSeverity === "error") errors.push(stringifyFinding(item));
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as AnyRecord)) {
      if (Array.isArray(nested)) {
        for (const item of nested) errors.push(`${key}: ${stringifyFinding(item)}`);
      } else if (nested) {
        errors.push(`${key}: ${stringifyFinding(nested)}`);
      }
    }
  }
}

function extractVerdict(raw: any): Verdict {
  if (typeof raw === "boolean") {
    return {
      passed: raw,
      errors: raw ? [] : ["verifier returned false"],
      warnings: [],
      raw,
    };
  }
  if (!raw || typeof raw !== "object") {
    throw new Error(`public-claims verifier returned non-verdict value ${String(raw)}`);
  }
  const rec = raw as AnyRecord;
  const errors: string[] = [];
  const warnings: string[] = [];

  for (const key of [
    "errors",
    "failures",
    "violations",
    "problems",
    "breaches",
    "mismatches",
    "drifts",
    "rejections",
    "blockingErrors",
    "errorFindings",
  ]) {
    if (!(key in rec)) continue;
    const value = rec[key];
    if (Array.isArray(value)) collectFindingArray(value, errors, warnings, "error");
    else if (value && typeof value === "object") collectFindingArray(value, errors, warnings, "error");
    else if (typeof value === "string" && value.length > 0) errors.push(value);
  }

  for (const key of ["warnings", "softWarnings", "notes"]) {
    if (!(key in rec)) continue;
    const value = rec[key];
    if (Array.isArray(value)) collectFindingArray(value, warnings, errors, "info");
    else if (typeof value === "string" && value.length > 0) warnings.push(value);
  }

  for (const key of ["findings", "issues", "claimChecks", "checks", "results", "surfaces"]) {
    const value = rec[key];
    if (!Array.isArray(value)) continue;
    const defaultSeverity: "error" | "info" =
      key === "findings" || key === "issues" || key === "claimChecks" ? "error" : "info";
    for (const item of value) {
      if (!item || typeof item !== "object") continue;
      const check = item as AnyRecord;
      const okField = check.ok ?? check.passed ?? check.valid ?? check.success;
      const status = String(check.status ?? check.verdict ?? "").toLowerCase();
      const failed =
        okField === false ||
        /fail|error|reject|invalid|drift|mismatch|block/.test(status);
      if (defaultSeverity === "info" && !failed) continue;
      collectFindingArray([item], errors, warnings, defaultSeverity);
    }
  }

  for (const key of ["errorCount", "failureCount", "violationCount", "mismatchCount", "driftCount"]) {
    if (typeof rec[key] === "number" && rec[key] > 0) {
      errors.push(`${key}=${rec[key]}`);
    }
  }

  const boolKeys = [
    "ok",
    "valid",
    "passed",
    "pass",
    "strictPassed",
    "strictOk",
    "gatePassed",
    "accepted",
    "success",
    "allPass",
    "inSync",
    "agrees",
    "compliant",
    "clean",
  ];
  let explicit: boolean | undefined;
  let sawBool = false;
  for (const key of boolKeys) {
    if (typeof rec[key] === "boolean") {
      sawBool = true;
      const value = rec[key] as boolean;
      explicit = explicit === undefined ? value : explicit && value;
    }
  }

  let decisionPass: boolean | undefined;
  for (const key of ["decision", "verdict", "status", "outcome"]) {
    if (typeof rec[key] !== "string") continue;
    const decision = rec[key].toLowerCase();
    if (/^(pass|passed|ok|accept|accepted|allow|allowed|clean|valid|compatible|in_sync|sync|success|succeeded|consistent)$/.test(decision)) {
      decisionPass = decisionPass === undefined ? true : decisionPass && true;
    } else if (/fail|failed|reject|retain|block|error|drift|mismatch|invalid|dirty|out_of_sync|stale|inconsistent|warn/.test(decision)) {
      decisionPass = false;
    }
  }

  const recognizedShape =
    sawBool ||
    decisionPass !== undefined ||
    "errors" in rec ||
    "failures" in rec ||
    "findings" in rec ||
    "checks" in rec ||
    "results" in rec;
  if (!recognizedShape) {
    throw new Error(`unrecognized public-claims verdict shape: ${Object.keys(rec).join(",")}`);
  }

  const reasonStrings: string[] = [];
  for (const key of ["reasons", "messages", "details"]) {
    const value = rec[key];
    if (Array.isArray(value)) for (const item of value) reasonStrings.push(stringifyFinding(item));
    else if (typeof value === "string" && value.length > 0) reasonStrings.push(value);
  }
  if (explicit === false || decisionPass === false) errors.push(...reasonStrings);

  const base = explicit !== undefined ? explicit : decisionPass !== undefined ? decisionPass : errors.length === 0;
  const passed = base === true && errors.length === 0;
  if (!passed && errors.length === 0) {
    errors.push(reasonStrings.length > 0 ? reasonStrings.join("; ") : "strict verifier reported failure without message");
  }
  return { passed, errors, warnings, raw };
}

async function callVerifier(root: string): Promise<Verdict> {
  if (!selectedInvocation) {
    const functions = exportedFunctions();
    if (functions.length === 0) {
      throw new Error("p110-public-claims.ts must export a public-claims verifier function");
    }
    const attempts: string[] = [];
    for (const candidate of functions) {
      for (const shape of CALL_SHAPES) {
        try {
          const raw = await Promise.resolve(candidate.fn(...shape.args(root)));
          const verdict = extractVerdict(raw);
          if (verdict.passed) {
            selectedInvocation = { name: candidate.name, fn: candidate.fn, shape };
            return verdict;
          }
          attempts.push(`${candidate.name}/${shape.id}: failed clean control (${verdict.errors.slice(0, 2).join("; ")})`);
        } catch (error) {
          attempts.push(`${candidate.name}/${shape.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    throw new Error(
      `clean public-claims control was accepted by no exported verifier or input shape: ${attempts.slice(0, 16).join(" | ")}`,
    );
  }
  const raw = await Promise.resolve(selectedInvocation.fn(...selectedInvocation.shape.args(root)));
  return extractVerdict(raw);
}

function readRel(root: string, rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function writeRel(root: string, rel: string, text: string): void {
  writeFileSync(join(root, rel), text);
}

function replaceProseScore(
  root: string,
  rel: string,
  tokens: readonly string[],
): { rel: string; oldToken: string; newToken: string } {
  const source = readRel(root, rel);
  const lines = source.split("\n");
  for (const oldToken of tokens) {
    const decimals = oldToken.includes(".") ? (oldToken.split(".")[1] ?? "").length : 0;
    const numeric = Number(oldToken);
    if (!Number.isFinite(numeric) || decimals === 0) continue;
    const newToken = (numeric * 1.001).toFixed(decimals);
    if (newToken === oldToken) continue;
    const lineIndex = lines.findIndex((line) => !line.trim().startsWith("|") && line.includes(oldToken));
    const targetIndex = lineIndex >= 0 ? lineIndex : lines.findIndex((line) => line.includes(oldToken));
    if (targetIndex < 0) continue;
    lines[targetIndex] = (lines[targetIndex] ?? "").replace(oldToken, newToken);
    writeRel(root, rel, lines.join("\n"));
    return { rel, oldToken, newToken };
  }
  throw new Error(`${rel} does not contain any expected canonical score token (${tokens.join(", ")})`);
}

function receiptDerivedTokens(root: string, options: { includeComposites: boolean; includeSuites: boolean }): string[] {
  const receipt = JSON.parse(readRel(root, TIER_RECEIPT)) as AnyRecord;
  const tiers = Array.isArray(receipt.tiers) ? receipt.tiers : [];
  const tierD = tiers.find((tier: AnyRecord) => tier?.tier === "D");
  const tokens: string[] = [];
  if (!tierD) return tokens;
  if (options.includeComposites) {
    for (const value of [tierD.macroComposite, tierD.allSuitesComposite]) {
      if (typeof value === "number" && Number.isFinite(value)) tokens.push(value.toFixed(2));
    }
  }
  if (options.includeSuites) {
    for (const suite of Array.isArray(tierD.suites) ? tierD.suites : []) {
      if (typeof suite?.score === "number" && Number.isFinite(suite.score)) {
        tokens.push(suite.score.toFixed(3));
      }
    }
  }
  return [...new Set(tokens)];
}

function mutateGuideScore(root: string): { rel: string; oldToken: string; newToken: string } {
  const tokens = receiptDerivedTokens(root, { includeComposites: true, includeSuites: true });
  return replaceProseScore(root, MODELS_DOC, tokens);
}

function mutateAuthoredScore(root: string): { rel: string; oldToken: string; newToken: string } {
  const tokens = receiptDerivedTokens(root, { includeComposites: false, includeSuites: true });
  return replaceProseScore(root, AUTHORED_DOC, tokens);
}

const HISTORICAL_MARKER_SOURCE =
  "\\b(?:historical(?:ly)?|archived|superseded|non-?canonical|not\\s+canonical|prior\\s+(?:run|receipt|ladder|report)|earlier\\s+(?:run|receipt|report|baseline)|previous\\s+(?:run|receipt)|Dec(?:ember)?\\s+1[12]|2f7e6bd|9a21ead|old\\s+run)\\b";

function stripHistoricalLabel(root: string): { rel: string; removed: string[] } {
  const stalePairs: Array<[string, string]> = [
    ["0.911", "0.820"],
    ["0.650", "0.369"],
    ["0.865", "0.847"],
  ];
  const benchDir = join(root, "apps/docs/pages/benchmarks");
  let benchPages: string[] = [];
  try {
    benchPages = readdirSync(benchDir)
      .filter((name) => name.endsWith(".mdx"))
      .sort()
      .map((name) => `apps/docs/pages/benchmarks/${name}`);
  } catch {
    benchPages = [];
  }
  const candidateFiles = Array.from(
    new Set([
      MODELS_DOC,
      AUTHORED_DOC,
      ...benchPages,
      RELEASE_COMPARISONS_DOC,
      OVERVIEW_DOC,
      README_MD,
      SKILL_MD,
    ]),
  );
  const hasMarker = (text: string): boolean =>
    new RegExp(HISTORICAL_MARKER_SOURCE, "i").test(text);

  const stripWindow = (
    lines: string[],
    start: number,
    end: number,
  ): { lines: string[]; removed: string[] } => {
    const removed: string[] = [];
    const output = lines.slice();
    for (let index = start; index <= end; index += 1) {
      output[index] = (output[index] ?? "").replace(
        new RegExp(HISTORICAL_MARKER_SOURCE, "gi"),
        (match) => {
          removed.push(match);
          return "";
        },
      );
    }
    return { lines: output, removed };
  };

  for (const rel of candidateFiles) {
    const source = readRel(root, rel);
    const lines = source.split("\n");

    // Prefer a historical benchmark table row (tau rows / historical tables),
    // stripping its label and the nearby table preamble label together.
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!line.trim().startsWith("|")) continue;
      if (!/\d+\.\d+|\d+%/.test(line)) continue;
      if (!hasMarker(line)) continue;
      const start = Math.max(0, index - 12);
      const end = Math.min(lines.length - 1, index + 4);
      const stripped = stripWindow(lines, start, end);
      if (stripped.removed.length === 0) continue;
      writeRel(root, rel, stripped.lines.join("\n"));
      return { rel, removed: stripped.removed };
    }

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!stalePairs.some(([left, right]) => line.includes(left) && line.includes(right))) continue;
      let start = Math.max(0, index - 40);
      const end = Math.min(lines.length - 1, index + 10);
      for (let headingIndex = index; headingIndex >= Math.max(0, index - 60); headingIndex -= 1) {
        if (/^#{1,6}\s/.test(lines[headingIndex] ?? "")) {
          start = Math.min(start, headingIndex);
          break;
        }
      }
      if (!hasMarker(lines.slice(start, end + 1).join("\n"))) continue;
      const stripped = stripWindow(lines, start, end);
      if (stripped.removed.length === 0) continue;
      writeRel(root, rel, stripped.lines.join("\n"));
      return { rel, removed: stripped.removed };
    }

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!/\d+\.\d+|\d+%/.test(line)) continue;
      if (!hasMarker(line)) continue;
      const stripped = stripWindow(lines, index, index);
      if (stripped.removed.length === 0) continue;
      writeRel(root, rel, stripped.lines.join("\n"));
      return { rel, removed: stripped.removed };
    }
  }
  throw new Error(
    "no explicitly labeled historical benchmark row/block found in the public docs to strip",
  );
}

function bumpPatch(version: string): string {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) return `${version}.1`;
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function breakOpenApiAgreement(root: string): { rel: string; oldVersion: string; newVersion: string } {
  const source = readRel(root, OPENAPI);
  const match = /^(\s*)version:\s*([0-9]+\.[0-9]+\.[0-9]+[^\s#]*)\s*$/m.exec(source);
  if (!match) throw new Error(`${OPENAPI} has no numeric info.version line`);
  const oldVersion = match[2]!;
  const newVersion = bumpPatch(oldVersion);
  const mutated = source.replace(match[0], `${match[1]!}version: ${newVersion}`);
  writeRel(root, OPENAPI, mutated);
  return { rel: OPENAPI, oldVersion, newVersion };
}

function breakManifestAgreement(root: string): {
  rels: string[];
  oldVersion: string;
  newVersion: string;
  oldSha: string;
  newSha: string;
} {
  const raw = readRel(root, MANIFEST);
  const manifest = JSON.parse(raw) as AnyRecord;
  const rootMeta = manifest.root as AnyRecord | undefined;
  if (!rootMeta || typeof rootMeta !== "object") {
    throw new Error(`${MANIFEST} has no root manifest entry`);
  }
  const oldVersion = String(rootMeta.version ?? "");
  const newVersion = bumpPatch(oldVersion);
  const oldSha = String(rootMeta.sha256 ?? "");
  if (oldSha.length === 0) throw new Error(`${MANIFEST} root has no sha256 to break`);
  const newSha = (oldSha.startsWith("0") ? "1" : "0") + oldSha.slice(1);
  rootMeta.version = newVersion;
  rootMeta.sha256 = newSha;
  writeRel(root, MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);

  let generatedRel = GENERATED_MANIFEST_TS;
  try {
    const generated = readRel(root, GENERATED_MANIFEST_TS);
    if (generated.includes(`rootVersion: "${oldVersion}"`) && oldVersion.length > 0) {
      writeRel(
        root,
        GENERATED_MANIFEST_TS,
        generated.replace(`rootVersion: "${oldVersion}"`, `rootVersion: "${newVersion}"`),
      );
    } else {
      generatedRel = "";
    }
  } catch {
    generatedRel = "";
  }
  return {
    rels: generatedRel ? [MANIFEST, generatedRel] : [MANIFEST],
    oldVersion,
    newVersion,
    oldSha,
    newSha,
  };
}

async function expectStrictFailure(root: string, context: string): Promise<void> {
  const verdict = await callVerifier(root);
  expect(
    verdict.passed,
    `${context}: strict public-claims verifier must reject the mutated tree`,
  ).toBe(false);
  expect(
    verdict.errors.length,
    `${context}: strict failure must name at least one violated claim`,
  ).toBeGreaterThan(0);
}

describe("p110-30 public claims negative controls", () => {
  test(
    "matched clean control: unmodified temp repo copy passes strict public-claims verification",
    async () => {
      const root = getRoot();
      resetMutableFiles(root);
      const verdict = await callVerifier(root);
      expect(
        verdict.passed,
        `clean control must pass, errors: ${verdict.errors.join(" | ")}`,
      ).toBe(true);
      expect(verdict.errors).toEqual([]);
    },
    60_000,
  );

  test(
    "CE1: shifting one numeric score in models-and-tiers.mdx by ~0.1% fails strictly, then clean recovery passes",
    async () => {
      const root = getRoot();
      resetMutableFiles(root);
      const mutation = mutateGuideScore(root);
      expect(mutation.newToken).not.toBe(mutation.oldToken);
      const delta = Math.abs(Number(mutation.newToken) - Number(mutation.oldToken)) / Number(mutation.oldToken);
      expect(delta).toBeGreaterThan(0.0005);
      expect(delta).toBeLessThan(0.002);
      try {
        await expectStrictFailure(root, `CE1 ${mutation.rel} ${mutation.oldToken}->${mutation.newToken}`);
      } finally {
        resetMutableFiles(root, [mutation.rel]);
      }
      const recovered = await callVerifier(root);
      expect(recovered.passed, `CE1 recovery failed: ${recovered.errors.join(" | ")}`).toBe(true);
    },
    60_000,
  );

  test(
    "CE1b: shifting one numeric prose score in authored.mdx by ~0.1% fails strictly, then clean recovery passes",
    async () => {
      const root = getRoot();
      resetMutableFiles(root);
      const mutation = mutateAuthoredScore(root);
      expect(mutation.newToken).not.toBe(mutation.oldToken);
      try {
        await expectStrictFailure(root, `CE1b ${mutation.rel} ${mutation.oldToken}->${mutation.newToken}`);
      } finally {
        resetMutableFiles(root, [mutation.rel]);
      }
      const recovered = await callVerifier(root);
      expect(recovered.passed, `CE1b recovery failed: ${recovered.errors.join(" | ")}`).toBe(true);
    },
    60_000,
  );

  test(
    "CE2a: stripping the historical label from a historical benchmark row fails strictly, then clean recovery passes",
    async () => {
      const root = getRoot();
      resetMutableFiles(root);
      const mutation = stripHistoricalLabel(root);
      expect(mutation.removed.length).toBeGreaterThan(0);
      try {
        await expectStrictFailure(root, `CE2a ${mutation.rel} removed labels: ${mutation.removed.join(", ")}`);
      } finally {
        resetMutableFiles(root, [mutation.rel]);
      }
      const recovered = await callVerifier(root);
      expect(recovered.passed, `CE2a recovery failed: ${recovered.errors.join(" | ")}`).toBe(true);
    },
    60_000,
  );

  test(
    "CE2b: OpenAPI info.version drifting from the manifest/package version fails strictly, then clean recovery passes",
    async () => {
      const root = getRoot();
      resetMutableFiles(root);
      const mutation = breakOpenApiAgreement(root);
      expect(mutation.newVersion).not.toBe(mutation.oldVersion);
      try {
        await expectStrictFailure(root, `CE2b ${mutation.rel} ${mutation.oldVersion}->${mutation.newVersion}`);
      } finally {
        resetMutableFiles(root, [mutation.rel]);
      }
      const recovered = await callVerifier(root);
      expect(recovered.passed, `CE2b recovery failed: ${recovered.errors.join(" | ")}`).toBe(true);
    },
    60_000,
  );

  test(
    "CE2c: manifest version/hash disagreeing with OpenAPI/package and published SKILL.md bytes fails strictly, then clean recovery passes",
    async () => {
      const root = getRoot();
      resetMutableFiles(root);
      const mutation = breakManifestAgreement(root);
      expect(mutation.newVersion).not.toBe(mutation.oldVersion);
      expect(mutation.newSha).not.toBe(mutation.oldSha);
      try {
        await expectStrictFailure(
          root,
          `CE2c ${mutation.rels.join(",")} version ${mutation.oldVersion}->${mutation.newVersion} sha ${mutation.oldSha}->${mutation.newSha}`,
        );
      } finally {
        resetMutableFiles(root, mutation.rels);
      }
      const recovered = await callVerifier(root);
      expect(recovered.passed, `CE2c recovery failed: ${recovered.errors.join(" | ")}`).toBe(true);
    },
    60_000,
  );
});
