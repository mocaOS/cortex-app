/**
 * Wave 109 p109-25 — API declaration drift negative controls (Bun).
 *
 * Independent consumer suite for the Wave 109 API contract verifier
 * (`evals/reproduce/src/p109-api-contract.ts`). It exercises synthetic `.d.ts`
 * declaration trees only (no live core edits) and pairs every mutant with a
 * matched clean control.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  diffDeclarationTrees,
  verifyEmittedDeclarations,
} from "../src/p109-api-contract.ts";

const BASELINE_DTS = [
  "export interface QueryRequest {",
  "  scopeId: string;",
  "}",
  "export declare class CortexEngine {",
  "  query(request: QueryRequest): Promise<string>;",
  "}",
  "export declare const CORTEX_VERSION: string;",
  "",
].join("\n");

const ADDED_EXPORT_DTS = `${BASELINE_DTS}export declare function leakedPublicHelper(input: string): number;\n`;

const REMOVED_EXPORT_DTS = BASELINE_DTS.replace(
  "export declare const CORTEX_VERSION: string;\n",
  "",
);

const CHANGED_METHOD_PARAM_DTS = BASELINE_DTS.replace(
  "  query(request: QueryRequest): Promise<string>;",
  "  query(request: QueryRequest, limit: number): Promise<string>;",
);

function diffTrees(parentText: string, candidateText: string) {
  const root = mkdtempSync(join(tmpdir(), "p109-25-api-neg-"));
  const parentDir = join(root, "parent");
  const candidateDir = join(root, "candidate");
  mkdirSync(parentDir, { recursive: true });
  mkdirSync(candidateDir, { recursive: true });
  writeFileSync(join(parentDir, "index.d.ts"), parentText, "utf8");
  writeFileSync(join(candidateDir, "index.d.ts"), candidateText, "utf8");
  try {
    return diffDeclarationTrees(parentDir, candidateDir);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expectDeclarationFailure(diff: ReturnType<typeof diffDeclarationTrees>): void {
  expect(diff.empty).toBe(false);
  const serialized = JSON.stringify(diff);
  expect(serialized).toContain("index.d.ts");
  for (const key of ["added", "removed", "changed"] as const) {
    const value = (diff as unknown as Record<string, unknown>)[key];
    if (Array.isArray(value)) {
      expect(value.length).toBeGreaterThan(0);
    }
  }
}

describe("p109 API declaration drift negative controls", () => {
  test("matched clean control: identical synthetic declarations PASS", () => {
    const diff = diffTrees(BASELINE_DTS, BASELINE_DTS);
    expect(diff.empty).toBe(true);
    for (const key of ["added", "removed", "changed"] as const) {
      const value = (diff as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        expect(value).toEqual([]);
      }
    }
  });

  test("counterexample 1: injected new public export in .d.ts FAILS", () => {
    const diff = diffTrees(BASELINE_DTS, ADDED_EXPORT_DTS);
    expectDeclarationFailure(diff);
  });

  test("counterexample 2: removed public export in .d.ts FAILS", () => {
    const diff = diffTrees(BASELINE_DTS, REMOVED_EXPORT_DTS);
    expectDeclarationFailure(diff);
  });

  test("counterexample 3: changed method parameter in .d.ts FAILS", () => {
    const diff = diffTrees(BASELINE_DTS, CHANGED_METHOD_PARAM_DTS);
    expectDeclarationFailure(diff);
  });

  test("matched recovery control: reverting each mutation returns PASS", () => {
    for (const mutant of [
      ADDED_EXPORT_DTS,
      REMOVED_EXPORT_DTS,
      CHANGED_METHOD_PARAM_DTS,
    ]) {
      expect(diffTrees(BASELINE_DTS, mutant).empty).toBe(false);
      expect(diffTrees(BASELINE_DTS, BASELINE_DTS).empty).toBe(true);
    }
  });

  test("fail-closed: missing or empty emitted declaration directories FAIL", () => {
    const root = mkdtempSync(join(tmpdir(), "p109-25-api-fail-closed-"));
    try {
      const parentOut = join(root, "parent-dts");
      const candidateOut = join(root, "candidate-dts");
      const missing = verifyEmittedDeclarations(parentOut, candidateOut);
      expect(missing.passed).toBe(false);
      expect(missing.emptyDeclarationDiff).toBe(false);
      expect(missing.parentDeclarationCount).toBe(0);
      expect(missing.candidateDeclarationCount).toBe(0);
      expect(missing.reasons.join("\n")).toContain(
        "missing_emitted_declaration_root",
      );

      mkdirSync(parentOut, { recursive: true });
      mkdirSync(candidateOut, { recursive: true });
      const empty = verifyEmittedDeclarations(parentOut, candidateOut);
      expect(empty.passed).toBe(false);
      expect(empty.emptyDeclarationDiff).toBe(false);
      expect(empty.reasons.join("\n")).toContain(
        "missing_emitted_declaration_root",
      );

      writeFileSync(join(parentOut, "index.d.ts"), BASELINE_DTS, "utf8");
      const oneSided = verifyEmittedDeclarations(parentOut, candidateOut);
      expect(oneSided.passed).toBe(false);
      expect(oneSided.emptyDeclarationDiff).toBe(false);
      expect(oneSided.parentDeclarationCount).toBe(1);
      expect(oneSided.candidateDeclarationCount).toBe(0);
      expect(oneSided.reasons.join("\n")).toContain(
        "missing_emitted_declaration_root",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fail-closed: public .d.ts importing or re-exporting ./internal/ FAILS", () => {
    const root = mkdtempSync(join(tmpdir(), "p109-25-api-internal-ref-"));
    try {
      const parentOut = join(root, "parent-dts");
      const candidateOut = join(root, "candidate-dts");
      mkdirSync(join(parentOut, "internal"), { recursive: true });
      mkdirSync(join(candidateOut, "internal"), { recursive: true });
      writeFileSync(join(parentOut, "index.d.ts"), BASELINE_DTS, "utf8");
      writeFileSync(
        join(parentOut, "internal", "seam.d.ts"),
        "export declare const SEAM_PARITY_ONLY: 1;\n",
        "utf8",
      );
      const candidateWithImport = `${BASELINE_DTS}import type { SEAM_PARITY_ONLY } from "./internal/seam.d.ts";\nexport type Leaked = typeof SEAM_PARITY_ONLY;\n`;
      writeFileSync(
        join(candidateOut, "index.d.ts"),
        candidateWithImport,
        "utf8",
      );
      writeFileSync(
        join(candidateOut, "internal", "seam.d.ts"),
        "export declare const SEAM_PARITY_ONLY: 1;\n",
        "utf8",
      );
      const imported = verifyEmittedDeclarations(parentOut, candidateOut);
      expect(imported.passed).toBe(false);
      expect(imported.emptyDeclarationDiff).toBe(false);
      expect(imported.reasons.join("\n")).toContain(
        "public_declaration_references_internal",
      );
      expect(imported.reasons.join("\n")).toContain("index.d.ts");

      writeFileSync(
        join(candidateOut, "index.d.ts"),
        `${BASELINE_DTS}export * from "./internal/seam.d.ts";\n`,
        "utf8",
      );
      const reexported = verifyEmittedDeclarations(parentOut, candidateOut);
      expect(reexported.passed).toBe(false);
      expect(reexported.emptyDeclarationDiff).toBe(false);
      expect(reexported.reasons.join("\n")).toContain(
        "public_declaration_references_internal",
      );

      writeFileSync(join(candidateOut, "index.d.ts"), BASELINE_DTS, "utf8");
      const clean = verifyEmittedDeclarations(parentOut, candidateOut);
      expect(clean.passed).toBe(true);
      expect(clean.emptyDeclarationDiff).toBe(true);
      expect(clean.parentDeclarationCount).toBe(1);
      expect(clean.candidateDeclarationCount).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("fail-closed: mutated public .d.ts signature FAILS with non-empty diff", () => {
    const root = mkdtempSync(join(tmpdir(), "p109-25-api-mutated-surface-"));
    try {
      const parentOut = join(root, "parent-dts");
      const candidateOut = join(root, "candidate-dts");
      mkdirSync(parentOut, { recursive: true });
      mkdirSync(candidateOut, { recursive: true });
      writeFileSync(join(parentOut, "index.d.ts"), BASELINE_DTS, "utf8");
      writeFileSync(
        join(candidateOut, "index.d.ts"),
        CHANGED_METHOD_PARAM_DTS,
        "utf8",
      );
      const result = verifyEmittedDeclarations(parentOut, candidateOut);
      expect(result.passed).toBe(false);
      expect(result.emptyDeclarationDiff).toBe(false);
      expect(result.declarationDiff.empty).toBe(false);
      expect(result.declarationDiff.changed).toHaveLength(1);
      expect(result.declarationDiff.changed[0]?.path).toBe("index.d.ts");
      expect(result.reasons.join("\n")).toContain("declaration_diff");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
