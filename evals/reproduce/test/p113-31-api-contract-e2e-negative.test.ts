/**
 * Wave 113 p113-31 — End-to-end API contract verifier negative controls.
 *
 * Independent Bun suite for the Wave 109 public API contract verifier
 * (`evals/reproduce/src/p109-api-contract.ts`). Each counterexample builds a
 * real disposable copy of `packages/core`, applies exactly one mutation, and
 * runs `runP109ApiContractVerifier()` end-to-end against an unmodified
 * disposable copy. The matched clean control runs the same procedure with no
 * mutation and must pass.
 *
 * Counterexamples:
 *   C1  A single new public export added to `packages/core/src/index.ts`
 *       changes both the declaration surface and runtime export keys.
 *   C2  A new public `.ts` module re-exporting from `./internal/` leaks an
 *       internal declaration reference into the public declaration surface.
 *   C3  A single mutated public method signature changes the emitted public
 *       declaration surface.
 *
 * No module mocking and no TypeScript suppression.
 */
import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  P109_API_CONTRACT_SCHEMA,
  runP109ApiContractVerifier,
  type P109ApiContractResult,
} from "../src/p109-api-contract.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CORE_SOURCE = join(REPO_ROOT, "packages", "core");
const TMP_BASE = existsSync("/tmp/opencode") ? "/tmp/opencode" : "/tmp";
const TEST_TIMEOUT_MS = 300_000;

const ADDED_EXPORT_NAME = "P113_31_LEAKED_PUBLIC_EXPORT";
const PUBLIC_INTERNAL_REEXPORT_FILE = "p113-31-public-internal-leak.ts";
const INTERNAL_REEXPORT_SPECIFIER = "./internal/finalizer-budget-seam.ts";
const MUTATED_METHOD_FILE = "decision.ts";
const METHOD_SIGNATURE_NEEDLE =
  "    return questions;\n  }\n\n  async decide(request: DecisionRequest): Promise<DecisionResponse> {";
const METHOD_SIGNATURE_MUTANT =
  "    return questions;\n  }\n\n  async decide(request: DecisionRequest, audit?: boolean): Promise<DecisionResponse> {";

function findNodeModules(): string {
  let current = REPO_ROOT;
  while (true) {
    const candidate = join(current, "node_modules");
    if (existsSync(join(candidate, "typescript", "bin", "tsc"))) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      throw new Error(`node_modules with typescript not found above ${REPO_ROOT}`);
    }
    current = parent;
  }
}

const NODE_MODULES = findNodeModules();

function makeWritable(dir: string): void {
  chmodSync(dir, 0o755);
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) {
      makeWritable(full);
    } else {
      chmodSync(full, 0o644);
    }
  }
}

function createDisposableCoreCopy(
  mutate?: (coreRoot: string) => void,
): string {
  const root = mkdtempSync(join(TMP_BASE, "p113-31-api-contract-"));
  const coreRoot = join(root, "packages", "core");
  mkdirSync(coreRoot, { recursive: true });
  cpSync(join(CORE_SOURCE, "package.json"), join(coreRoot, "package.json"));
  chmodSync(join(coreRoot, "package.json"), 0o644);
  cpSync(join(CORE_SOURCE, "src"), join(coreRoot, "src"), { recursive: true });
  makeWritable(join(coreRoot, "src"));
  symlinkSync(NODE_MODULES, join(root, "node_modules"), "dir");
  if (mutate) mutate(coreRoot);
  return root;
}

function mutateAddedPublicExport(coreRoot: string): void {
  const indexPath = join(coreRoot, "src", "index.ts");
  const original = readFileSync(indexPath, "utf8");
  writeFileSync(
    indexPath,
    `${original}\nexport const ${ADDED_EXPORT_NAME} = 1;\n`,
    "utf8",
  );
}

function mutatePublicInternalReexport(coreRoot: string): void {
  const publicPath = join(
    coreRoot,
    "src",
    PUBLIC_INTERNAL_REEXPORT_FILE,
  );
  writeFileSync(
    publicPath,
    `export * from "${INTERNAL_REEXPORT_SPECIFIER}";\n`,
    "utf8",
  );
}

function mutatePublicMethodSignature(coreRoot: string): void {
  const decisionPath = join(coreRoot, "src", MUTATED_METHOD_FILE);
  const original = readFileSync(decisionPath, "utf8");
  if (!original.includes(METHOD_SIGNATURE_NEEDLE)) {
    throw new Error(
      `method signature needle not found in ${MUTATED_METHOD_FILE}`,
    );
  }
  writeFileSync(
    decisionPath,
    original.replace(METHOD_SIGNATURE_NEEDLE, METHOD_SIGNATURE_MUTANT),
    "utf8",
  );
}

function runAgainstDisposableCopy(
  mutate?: (coreRoot: string) => void,
): P109ApiContractResult {
  const parentRoot = createDisposableCoreCopy();
  const candidateRoot = createDisposableCoreCopy(mutate);
  try {
    return runP109ApiContractVerifier({ parentRoot, candidateRoot });
  } finally {
    rmSync(parentRoot, { recursive: true, force: true });
    rmSync(candidateRoot, { recursive: true, force: true });
  }
}

describe("p113-31 API contract end-to-end negative controls", () => {
  test(
    "matched clean control: unmodified disposable core copies PASS end-to-end",
    () => {
      const result = runAgainstDisposableCopy();
      expect(result.schema).toBe(P109_API_CONTRACT_SCHEMA);
      expect(result.passed).toBe(true);
      expect(result.emptyDeclarationDiff).toBe(true);
      expect(result.declarationDiff.empty).toBe(true);
      expect(result.declarationDiff.entries).toEqual([]);
      expect(result.runtimeKeysMatch).toBe(true);
      expect(result.runtimeKeyDelta).toEqual({ added: [], removed: [] });
      expect(result.consumerTypecheckPassed).toBe(true);
      expect(result.reasons).toEqual([]);
      expect(result.parentDeclarationCount).toBeGreaterThan(0);
      expect(result.candidateDeclarationCount).toBe(
        result.parentDeclarationCount,
      );
      expect(result.workDirRemoved).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "counterexample C1: one added public export in src/index.ts FAILS end-to-end",
    () => {
      const result = runAgainstDisposableCopy(mutateAddedPublicExport);
      expect(result.schema).toBe(P109_API_CONTRACT_SCHEMA);
      expect(result.passed).toBe(false);
      expect(result.emptyDeclarationDiff).toBe(false);
      expect(result.declarationDiff.empty).toBe(false);
      expect(
        result.declarationDiff.changed.some(
          (entry) => entry.path === "index.d.ts",
        ),
      ).toBe(true);
      expect(result.runtimeKeysMatch).toBe(false);
      expect(result.runtimeKeyDelta.added).toContain(ADDED_EXPORT_NAME);
      const reasons = result.reasons.join("\n");
      expect(reasons).toContain("runtime_export_keys");
      expect(reasons).toContain(ADDED_EXPORT_NAME);
      expect(reasons).toContain("declaration_diff");
      expect(reasons).toContain("index.d.ts");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "counterexample C2: one public .ts re-exporting ./internal/ FAILS end-to-end",
    () => {
      const result = runAgainstDisposableCopy(mutatePublicInternalReexport);
      expect(result.schema).toBe(P109_API_CONTRACT_SCHEMA);
      expect(result.passed).toBe(false);
      expect(result.emptyDeclarationDiff).toBe(false);
      expect(result.candidateDeclarationCount).toBeGreaterThan(
        result.parentDeclarationCount,
      );
      const reasons = result.reasons.join("\n");
      expect(reasons).toContain("public_declaration_references_internal");
      expect(reasons).toContain("p113-31-public-internal-leak");
      expect(reasons).toContain("internal/finalizer-budget-seam");
      expect(result.workDirRemoved).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "counterexample C3: one mutated public method signature FAILS end-to-end",
    () => {
      const result = runAgainstDisposableCopy(mutatePublicMethodSignature);
      expect(result.schema).toBe(P109_API_CONTRACT_SCHEMA);
      expect(result.passed).toBe(false);
      expect(result.emptyDeclarationDiff).toBe(false);
      expect(result.declarationDiff.empty).toBe(false);
      expect(
        result.declarationDiff.changed.some(
          (entry) => entry.path === "decision.d.ts",
        ),
      ).toBe(true);
      const reasons = result.reasons.join("\n");
      expect(reasons).toContain("declaration_diff");
      expect(reasons).toContain("decision.d.ts");
      expect(result.runtimeKeysMatch).toBe(true);
      expect(result.consumerTypecheckPassed).toBe(true);
      expect(result.workDirRemoved).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );
});
