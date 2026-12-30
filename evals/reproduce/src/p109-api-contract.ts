/**
 * Wave 109 Lane 1 — public API declaration, runtime export-key and consumer
 * substitution contract verifier.
 *
 * Compares a parent checkout (seal108) and a candidate checkout without
 * touching either tree: declarations are emitted into fresh temp directories
 * from each public entry, every emitted `.d.ts` file must be byte-identical
 * after canonical CRLF/trailing-blank normalization, runtime export keys must
 * match exactly, and a generated public consumer must typecheck against the
 * candidate package via its package.json exports entry.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const P109_API_CONTRACT_SCHEMA = "cortex/p109-api-contract@1" as const;

export interface P109ApiContractOptions {
  parentRoot: string;
  candidateRoot: string;
  tscBin?: string;
  workDir?: string;
}

export interface P109DeclarationDiffEntry {
  path: string;
  kind: "added" | "removed" | "changed";
  parentDigest?: string;
  candidateDigest?: string;
  symbol?: string;
}

export interface P109DeclarationDiff {
  empty: boolean;
  added: P109DeclarationDiffEntry[];
  removed: P109DeclarationDiffEntry[];
  changed: P109DeclarationDiffEntry[];
  entries: P109DeclarationDiffEntry[];
}

export interface P109RuntimeKeyDelta {
  added: string[];
  removed: string[];
}

export interface P109RuntimeKeyComparison {
  match: boolean;
  added: string[];
  removed: string[];
}

export interface P109PublicConsumerResult {
  ok: boolean;
  output: string;
}

export interface P109DeclarationSurfaceResult {
  passed: boolean;
  emptyDeclarationDiff: boolean;
  declarationDiff: P109DeclarationDiff;
  reasons: string[];
  parentDeclarationDir: string;
  candidateDeclarationDir: string;
  parentDeclarationCount: number;
  candidateDeclarationCount: number;
}

export interface P109ApiContractResult {
  schema: typeof P109_API_CONTRACT_SCHEMA;
  passed: boolean;
  emptyDeclarationDiff: boolean;
  declarationDiff: P109DeclarationDiff;
  runtimeKeysMatch: boolean;
  runtimeKeyDelta: P109RuntimeKeyDelta;
  consumerTypecheckPassed: boolean;
  reasons: string[];
  parentDeclarationDir: string;
  candidateDeclarationDir: string;
  parentDeclarationCount: number;
  candidateDeclarationCount: number;
  workDirRemoved: boolean;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function canonicalizeDeclarationTree(text: string): string {
  const normalized = text.replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

function collectDeclarationFiles(
  root: string,
  current = root,
  out: string[] = [],
): string[] {
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(current).sort()) {
    const full = join(current, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      collectDeclarationFiles(root, full, out);
      continue;
    }
    if (entry.endsWith(".d.ts")) {
      out.push(relative(root, full).split(sep).join("/"));
    }
  }
  return out.sort();
}

function readCanonicalDeclaration(path: string): string {
  return canonicalizeDeclarationTree(readFileSync(path, "utf8"));
}

function isInternalDeclarationPath(path: string): boolean {
  return path.split("/").some((segment) => segment === "internal");
}

export function resolveEmittedDeclarationRoot(outDir: string): string | null {
  const nested = join(outDir, "packages", "core", "src");
  if (existsSync(join(nested, "index.d.ts"))) return nested;
  if (existsSync(join(outDir, "index.d.ts"))) return outDir;
  return null;
}

export function collectPublicDeclarationFiles(root: string): string[] {
  return collectDeclarationFiles(root).filter((path) => !isInternalDeclarationPath(path));
}

export function collectDeclarationModuleSpecifiers(text: string): string[] {
  const specifiers: string[] = [];
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/gu,
    /\bimport\s+["']([^"']+)["']/gu,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/gu,
    /\/\/\/\s*<reference\s+path\s*=\s*["']([^"']+)["']/gu,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier) specifiers.push(specifier);
    }
  }
  return specifiers;
}

export function referencesInternalDeclaration(specifier: string): boolean {
  return specifier
    .replace(/\\/gu, "/")
    .split("/")
    .some((segment) => segment === "internal");
}

function diffDeclarationFileLists(
  parentDir: string,
  candidateDir: string,
  parentPaths: readonly string[],
  candidatePaths: readonly string[],
): P109DeclarationDiff {
  const parentSet = new Set(parentPaths);
  const candidateSet = new Set(candidatePaths);
  const added: P109DeclarationDiffEntry[] = [];
  const removed: P109DeclarationDiffEntry[] = [];
  const changed: P109DeclarationDiffEntry[] = [];
  for (const path of candidatePaths) {
    if (!parentSet.has(path)) {
      const candidateText = readCanonicalDeclaration(join(candidateDir, path));
      added.push({ path, kind: "added", candidateDigest: sha256(candidateText) });
    }
  }
  for (const path of parentPaths) {
    if (!candidateSet.has(path)) {
      const parentText = readCanonicalDeclaration(join(parentDir, path));
      removed.push({ path, kind: "removed", parentDigest: sha256(parentText) });
    }
  }
  for (const path of parentPaths) {
    if (!candidateSet.has(path)) continue;
    const parentText = readCanonicalDeclaration(join(parentDir, path));
    const candidateText = readCanonicalDeclaration(join(candidateDir, path));
    if (parentText !== candidateText) {
      changed.push({
        path,
        kind: "changed",
        parentDigest: sha256(parentText),
        candidateDigest: sha256(candidateText),
      });
    }
  }
  const entries = [...added, ...removed, ...changed];
  const empty = entries.length === 0;
  if (empty) {
    return { empty: true, added: [], removed: [], changed: [], entries: [] };
  }
  const result: P109DeclarationDiff = {
    empty: false,
    added: added.length > 0 ? added : ([] as P109DeclarationDiffEntry[]),
    removed: removed.length > 0 ? removed : ([] as P109DeclarationDiffEntry[]),
    changed: changed.length > 0 ? changed : ([] as P109DeclarationDiffEntry[]),
    entries,
  };
  if (result.added.length === 0) delete (result as Partial<P109DeclarationDiff>).added;
  if (result.removed.length === 0) delete (result as Partial<P109DeclarationDiff>).removed;
  if (result.changed.length === 0) delete (result as Partial<P109DeclarationDiff>).changed;
  return result;
}

export function diffDeclarationTrees(
  parentDir: string,
  candidateDir: string,
): P109DeclarationDiff {
  return diffDeclarationFileLists(
    parentDir,
    candidateDir,
    collectDeclarationFiles(parentDir),
    collectDeclarationFiles(candidateDir),
  );
}

export function verifyEmittedDeclarations(
  parentOutDir: string,
  candidateOutDir: string,
): P109DeclarationSurfaceResult {
  const reasons: string[] = [];
  const parentRoot = resolveEmittedDeclarationRoot(parentOutDir);
  const candidateRoot = resolveEmittedDeclarationRoot(candidateOutDir);
  const parentDeclarationDir =
    parentRoot ?? join(parentOutDir, "packages", "core", "src");
  const candidateDeclarationDir =
    candidateRoot ?? join(candidateOutDir, "packages", "core", "src");
  if (!parentRoot) {
    reasons.push(
      `missing_emitted_declaration_root: parent output ${parentOutDir} has no packages/core/src/index.d.ts or index.d.ts`,
    );
  }
  if (!candidateRoot) {
    reasons.push(
      `missing_emitted_declaration_root: candidate output ${candidateOutDir} has no packages/core/src/index.d.ts or index.d.ts`,
    );
  }
  const parentPublic = parentRoot
    ? collectPublicDeclarationFiles(parentRoot)
    : [];
  const candidatePublic = candidateRoot
    ? collectPublicDeclarationFiles(candidateRoot)
    : [];
  for (const [label, root, paths] of [
    ["parent", parentRoot, parentPublic],
    ["candidate", candidateRoot, candidatePublic],
  ] as const) {
    if (!root) continue;
    if (paths.length === 0) {
      reasons.push(
        `empty_declaration_surface: ${label} ${root} collected 0 public .d.ts files`,
      );
      continue;
    }
    if (!paths.includes("index.d.ts")) {
      reasons.push(
        `missing_index_declaration: ${label} ${root} public surface is missing index.d.ts`,
      );
    }
    for (const path of paths) {
      const text = readFileSync(join(root, path), "utf8");
      for (const specifier of collectDeclarationModuleSpecifiers(text)) {
        if (referencesInternalDeclaration(specifier)) {
          reasons.push(
            `public_declaration_references_internal: ${label}:${path} -> ${specifier}`,
          );
        }
      }
    }
  }
  if (reasons.length > 0) {
    return {
      passed: false,
      emptyDeclarationDiff: false,
      declarationDiff: {
        empty: false,
        added: [],
        removed: [],
        changed: [],
        entries: [],
      },
      reasons,
      parentDeclarationDir,
      candidateDeclarationDir,
      parentDeclarationCount: parentPublic.length,
      candidateDeclarationCount: candidatePublic.length,
    };
  }
  const declarationDiff = diffDeclarationFileLists(
    parentRoot!,
    candidateRoot!,
    parentPublic,
    candidatePublic,
  );
  if (!declarationDiff.empty) {
    reasons.push(
      `declaration_diff: ${declarationDiff.entries
        .map((entry) => `${entry.kind}:${entry.path}`)
        .join(", ")}`,
    );
  }
  const passed = declarationDiff.empty && reasons.length === 0;
  return {
    passed,
    emptyDeclarationDiff: passed,
    declarationDiff,
    reasons,
    parentDeclarationDir: parentRoot!,
    candidateDeclarationDir: candidateRoot!,
    parentDeclarationCount: parentPublic.length,
    candidateDeclarationCount: candidatePublic.length,
  };
}

export function compareRuntimeExportKeys(
  parentKeys: readonly string[],
  candidateKeys: readonly string[],
): P109RuntimeKeyComparison {
  const parentSet = new Set(parentKeys);
  const candidateSet = new Set(candidateKeys);
  const added = candidateKeys.filter((key) => !parentSet.has(key)).sort();
  const removed = parentKeys.filter((key) => !candidateSet.has(key)).sort();
  return { match: added.length === 0 && removed.length === 0, added, removed };
}

export function buildPublicConsumerSource(parentRuntimeKeys: readonly string[]): string {
  const lines = [
    'import * as core from "@mocaos/cortex-core";',
    'type PublicCoreModule = typeof core;',
    "type PublicCoreImport = typeof import('@mocaos/cortex-core');",
  ];
  for (const key of [...new Set(parentRuntimeKeys)].sort()) {
    const safe = JSON.stringify(key);
    lines.push(`const _assert_${sha256(key).slice(0, 12)}: keyof PublicCoreModule = ${safe};`);
    lines.push(`type _Value_${sha256(key).slice(0, 12)} = PublicCoreImport[${safe}];`);
    lines.push(`const _value_${sha256(key).slice(0, 12)} = core[${safe}];`);
  }
  lines.push("export { _assert_" + sha256(parentRuntimeKeys[0] ?? "empty").slice(0, 12) + " };");
  lines.push("void _value_" + sha256(parentRuntimeKeys[0] ?? "empty").slice(0, 12) + ";");
  return `${lines.join("\n")}\n`;
}

function resolveTsc(candidateRoot: string, explicit?: string): string {
  const candidates = [
    explicit,
    join(candidateRoot, "node_modules", ".bin", "tsc"),
    join(candidateRoot, "node_modules", "typescript", "bin", "tsc"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`tsc binary not found; checked ${candidates.join(", ")}`);
}

function runTsc(tscBin: string, args: readonly string[], cwd: string) {
  const isScript =
    tscBin.endsWith(".js") ||
    tscBin.endsWith(".mjs") ||
    tscBin.endsWith(".cjs") ||
    tscBin.endsWith("tsc");
  const command = isScript ? process.execPath : tscBin;
  const commandArgs = isScript ? [tscBin, ...args] : [...args];
  return spawnSync(command, commandArgs, {
    cwd,
    encoding: "utf8",
    timeout: 180_000,
  });
}

export function emitCoreDeclarations(
  coreRoot: string,
  outDir: string,
  tscBin: string,
): void {
  const repoRoot = resolve(coreRoot, "../..");
  const workDir = dirname(outDir);
  mkdirSync(outDir, { recursive: true });
  const configPath = join(workDir, `tsconfig.${sha256(outDir).slice(0, 12)}.json`);
  const tsconfig = {
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      lib: ["ES2022"],
      strict: true,
      noUncheckedIndexedAccess: true,
      esModuleInterop: true,
      skipLibCheck: true,
      resolveJsonModule: true,
      allowImportingTsExtensions: true,
      isolatedModules: true,
      types: ["node", "bun"],
      typeRoots: [join(repoRoot, "node_modules", "@types")],
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      declarationMap: false,
      rootDir: join(coreRoot, "src"),
      outDir,
    },
    include: [join(coreRoot, "src", "**", "*.ts")],
    exclude: [join(coreRoot, "src", "internal", "**")],
  };
  writeFileSync(configPath, JSON.stringify(tsconfig, null, 2), "utf8");
  const run = runTsc(tscBin, ["-p", configPath], workDir);
  if (run.status !== 0) {
    throw new Error(
      `declaration emit failed for ${coreRoot} (status ${String(run.status)}):\n${run.stdout}\n${run.stderr}`,
    );
  }
}

export function readRuntimeExportKeys(coreRoot: string): string[] {
  const indexPath = join(coreRoot, "packages", "core", "src", "index.ts");
  const script = `const mod = await import(${JSON.stringify(pathToFileURL(indexPath).href)}); console.log(JSON.stringify(Object.keys(mod).sort()));`;
  const run = spawnSync(process.execPath, ["-e", script], {
    cwd: resolve(coreRoot),
    encoding: "utf8",
    timeout: 120_000,
  });
  if (run.status !== 0) {
    throw new Error(`runtime export introspection failed for ${coreRoot}:\n${run.stderr}`);
  }
  const line = run.stdout.trim().split("\n").filter(Boolean).pop();
  if (!line) throw new Error(`runtime export introspection produced no output for ${coreRoot}`);
  const parsed = JSON.parse(line) as unknown;
  if (!Array.isArray(parsed) || parsed.some((key) => typeof key !== "string")) {
    throw new Error(`runtime export introspection returned invalid keys for ${coreRoot}`);
  }
  return parsed as string[];
}

export function verifyPublicConsumer(
  candidateCoreRoot: string,
  parentRuntimeKeys: readonly string[],
  tscBin: string,
  workDir: string,
): P109PublicConsumerResult {
  const consumerDir = join(workDir, "consumer");
  const scopeModules = join(consumerDir, "node_modules", "@mocaos");
  mkdirSync(scopeModules, { recursive: true });
  const corePackageRoot = candidateCoreRoot;
  const linkPath = join(scopeModules, "cortex-core");
  if (!existsSync(linkPath)) symlinkSync(corePackageRoot, linkPath, "dir");
  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({ name: "p109-public-consumer", private: true, type: "module" }, null, 2),
    "utf8",
  );
  writeFileSync(
    join(consumerDir, "consumer.ts"),
    buildPublicConsumerSource(parentRuntimeKeys),
    "utf8",
  );
  writeFileSync(
    join(consumerDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          allowImportingTsExtensions: true,
          types: ["node", "bun"],
          typeRoots: [join(resolve(candidateCoreRoot, "../.."), "node_modules", "@types")],
        },
        include: ["consumer.ts"],
      },
      null,
      2,
    ),
    "utf8",
  );
  const run = runTsc(tscBin, ["--noEmit", "-p", join(consumerDir, "tsconfig.json")], consumerDir);
  return {
    ok: run.status === 0,
    output: `${run.stdout ?? ""}${run.stderr ?? ""}`.trim(),
  };
}

export function runP109ApiContractVerifier(
  options: P109ApiContractOptions,
): P109ApiContractResult {
  const reasons: string[] = [];
  const parentRoot = resolve(options.parentRoot);
  const candidateRoot = resolve(options.candidateRoot);
  for (const [label, root] of [
    ["parent", parentRoot],
    ["candidate", candidateRoot],
  ] as const) {
    if (!existsSync(join(root, "packages", "core", "src", "index.ts"))) {
      throw new Error(
        `${label} root ${root} is missing packages/core/src/index.ts`,
      );
    }
    if (!existsSync(join(root, "packages", "core", "package.json"))) {
      throw new Error(
        `${label} root ${root} is missing packages/core/package.json`,
      );
    }
  }
  const tscBin = resolveTsc(candidateRoot, options.tscBin);
  const workDir =
    options.workDir ?? mkdtempSync(join(tmpdir(), "cortex-p109-api-contract-"));
  const ownsWorkDir = options.workDir === undefined;
  const parentOut = join(workDir, "parent-dts");
  const candidateOut = join(workDir, "candidate-dts");
  let result: P109ApiContractResult | undefined;
  try {
    emitCoreDeclarations(join(parentRoot, "packages", "core"), parentOut, tscBin);
    emitCoreDeclarations(join(candidateRoot, "packages", "core"), candidateOut, tscBin);
    const declarationSurface = verifyEmittedDeclarations(parentOut, candidateOut);
    const declarationDiff = declarationSurface.declarationDiff;
    const emptyDeclarationDiff =
      declarationSurface.emptyDeclarationDiff && declarationSurface.passed;
    reasons.push(...declarationSurface.reasons);
    const parentKeys = readRuntimeExportKeys(parentRoot);
    const candidateKeys = readRuntimeExportKeys(candidateRoot);
    const keyComparison = compareRuntimeExportKeys(parentKeys, candidateKeys);
    if (!keyComparison.match) {
      reasons.push(
        `runtime_export_keys: added=[${keyComparison.added.join(",")}] removed=[${keyComparison.removed.join(",")}]`,
      );
    }
    const consumer = verifyPublicConsumer(
      join(candidateRoot, "packages", "core"),
      parentKeys,
      tscBin,
      workDir,
    );
    if (!consumer.ok) {
      reasons.push(`consumer_substitution_typecheck_failed: ${consumer.output}`);
    }
    const passed =
      declarationSurface.passed &&
      emptyDeclarationDiff &&
      keyComparison.match &&
      consumer.ok &&
      reasons.length === 0;
    result = {
      schema: P109_API_CONTRACT_SCHEMA,
      passed,
      emptyDeclarationDiff,
      declarationDiff,
      runtimeKeysMatch: keyComparison.match,
      runtimeKeyDelta: {
        added: keyComparison.added,
        removed: keyComparison.removed,
      },
      consumerTypecheckPassed: consumer.ok,
      reasons,
      parentDeclarationDir: declarationSurface.parentDeclarationDir,
      candidateDeclarationDir: declarationSurface.candidateDeclarationDir,
      parentDeclarationCount: declarationSurface.parentDeclarationCount,
      candidateDeclarationCount: declarationSurface.candidateDeclarationCount,
      workDirRemoved: false,
    };
  } finally {
    if (ownsWorkDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
  result.workDirRemoved = ownsWorkDir ? !existsSync(workDir) : false;
  return result;
}

if (import.meta.main) {
  const parentRoot = process.argv[2] ?? process.env.CORTEX_PARENT_ROOT ?? "";
  const candidateRoot = process.argv[3] ?? process.env.CORTEX_CANDIDATE_ROOT ?? "";
  const result = runP109ApiContractVerifier({ parentRoot, candidateRoot });
  console.log(JSON.stringify(result, null, 2));
  if (!result.passed) process.exit(1);
}
