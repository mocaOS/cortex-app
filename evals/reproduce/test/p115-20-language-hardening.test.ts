import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  P110_QUANTITY_PARITY_CATEGORY_COUNTS,
  P110_QUANTITY_PARITY_SHA256,
  P110_QUANTITY_PARITY_TOTAL,
  verifyQuantityParityGate,
} from "../src/p110-language.ts";
import {
  P111_FINALIZER_PARITY_SCHEMA,
  P111_INVARIANT_IDS,
  P111_QUANTITY_PARITY_PATH,
  P111_QUANTITY_PARITY_SCHEMA,
} from "../src/p111-finalizer-parity.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const FIXTURE_PATH = join(REPO_ROOT, P111_QUANTITY_PARITY_PATH);
const fixtureText = readFileSync(FIXTURE_PATH, "utf8");

const sha = (value: string): string => createHash("sha256").update(value).digest("hex");

function makePassingReceipt(): Record<string, unknown> {
  const fixtureSha = P110_QUANTITY_PARITY_SHA256;
  const budgetCase = (id: string, profile: string, surface: string) => ({
    id,
    profile,
    surface,
    maxTokens: 0,
    transportOverheadTokens: 0,
    effectiveBudget: 0,
    keptIds: [],
    expectedKeptIds: [],
    omittedIds: [],
    fenceTokens: 0,
    combinedVisibleTokens: 0,
    fenceBytes: 0,
    canonicalFenceBytes: "",
    omissionReceipt: null,
    passed: true,
    reasons: [],
  });
  const runtime = (name: "bun" | "python") => ({
    runtime: name,
    childStatus: 0,
    childExitCode: 0,
    timedOut: false,
    fixtureSha256: fixtureSha,
    quantityCanonicalBytes: "quantity",
    fenceCanonicalBytes: "fence",
    omissionCanonicalBytes: "omission",
    runtimeCanonicalBytes: "canonical",
    runtimeCanonicalSha256: sha("canonical"),
    modulePath: "module.ts",
    moduleRealpath: "/module.ts",
    vectors: { v1: { canonicalBytes: "vector", sha256: sha("vector") } },
  });
  return {
    schema: P111_FINALIZER_PARITY_SCHEMA,
    ok: true,
    passed: true,
    reasons: [],
    fixtureSha256: fixtureSha,
    workDirRemoved: true,
    budget: {
      ok: true,
      invariantIds: [...P111_INVARIANT_IDS],
      errors: [],
      cases: [
        budgetCase("tight-p63", "tight", "p63"),
        budgetCase("normal-p74", "normal", "p74"),
        budgetCase("conflict-p63", "conflict", "p63"),
      ],
    },
    declarations: {
      ok: true,
      emptyDeclarationDiff: true,
      status: "empty",
      declarationDiff: { empty: true, added: [], removed: [], changed: [], entries: [] },
      parentDeclarationCount: 223,
      candidateDeclarationCount: 223,
      reasons: [],
      evidenceDigests: {},
    },
    crossRuntime: {
      ok: true,
      fixtureSha256: fixtureSha,
      quantity: {
        ok: true,
        vectorsCompared: 91,
        mismatchedIds: [],
        bunPythonIdentical: true,
        expectedMatched: true,
        reasons: [],
      },
      canonicalBytes: {
        ok: true,
        fenceIdentical: true,
        omissionIdentical: true,
        vectorCount: 8,
        mismatchedIds: [],
        reasons: [],
      },
      bun: runtime("bun"),
      python: runtime("python"),
      reasons: [],
    },
  };
}

describe("p115-20 language p111 quantity parity fixture and finalizer receipt binding", () => {
  test("pins the frozen 91-vector quantity parity corpus and category counts", () => {
    expect(createHash("sha256").update(fixtureText).digest("hex")).toBe(P110_QUANTITY_PARITY_SHA256);
    expect(P110_QUANTITY_PARITY_TOTAL).toBe(91);
    expect(P111_QUANTITY_PARITY_SCHEMA).toBe("cortex/quantity-parity-vectors@1");
    expect(P111_FINALIZER_PARITY_SCHEMA).toBe("cortex/p111-finalizer-parity@1");
    const parsed = JSON.parse(fixtureText) as { cases: Array<{ category: string }> };
    const counts: Record<string, number> = {};
    for (const entry of parsed.cases) counts[entry.category] = (counts[entry.category] ?? 0) + 1;
    expect(counts).toEqual(P110_QUANTITY_PARITY_CATEGORY_COUNTS);
  });

  test("missing, truncated, legacy-schema or missing-receipt p111 quantity parity fails closed", () => {
    const missing = verifyQuantityParityGate({ quantityParityPath: FIXTURE_PATH });
    expect(missing.passed).toBe(false);
    expect(missing.reasons.join(" ")).toMatch(/missing|empty/i);

    const truncated = verifyQuantityParityGate({
      quantityParityText: fixtureText.slice(0, 200),
      quantityParityPath: FIXTURE_PATH,
      p111Receipt: null,
    });
    expect(truncated.passed).toBe(false);
    expect(truncated.reasons.length).toBeGreaterThan(0);

    const parsed = JSON.parse(fixtureText) as Record<string, unknown>;
    const legacy = { ...parsed, schema: "cortex/legacy-quantity@1" };
    const legacyText = JSON.stringify(legacy);
    const legacyGate = verifyQuantityParityGate({
      quantityParityText: legacyText,
      quantityParityPath: FIXTURE_PATH,
      p111Receipt: { schema: P111_FINALIZER_PARITY_SCHEMA },
    });
    expect(legacyGate.passed).toBe(false);
    expect(legacyGate.reasons.join(" ")).toMatch(/sha256|schema/i);

    const lessThan91 = {
      ...parsed,
      cases: (parsed["cases"] as unknown[]).slice(0, 90),
    };
    const shortGate = verifyQuantityParityGate({
      quantityParityText: JSON.stringify(lessThan91),
      quantityParityPath: FIXTURE_PATH,
      p111Receipt: null,
    });
    expect(shortGate.passed).toBe(false);
    expect(shortGate.reasons.join(" ")).toMatch(/90|91|receipt/i);
  });

  test("accepts a passing p111 receipt and rejects a single failed vector even with forged top-level ok", () => {
    const valid = verifyQuantityParityGate({
      quantityParityText: fixtureText,
      quantityParityPath: FIXTURE_PATH,
      p111Receipt: makePassingReceipt(),
    });
    expect(valid.passed).toBe(true);
    expect(valid.reasons).toEqual([]);
    expect(valid.quantityMismatchedIds).toEqual([]);
    expect(valid.quantityExpectedMatched).toBe(true);

    const forgedMismatch = makePassingReceipt();
    const forgedQuantity = (forgedMismatch["crossRuntime"] as Record<string, unknown>)["quantity"] as Record<string, unknown>;
    forgedQuantity["mismatchedIds"] = ["q-single-failed-vector"];
    expect(forgedMismatch["ok"]).toBe(true);
    expect(forgedMismatch["passed"]).toBe(true);
    const rejectedMismatch = verifyQuantityParityGate({
      quantityParityText: fixtureText,
      quantityParityPath: FIXTURE_PATH,
      p111Receipt: forgedMismatch,
    });
    expect(rejectedMismatch.passed).toBe(false);
    expect(rejectedMismatch.quantityMismatchedIds).toEqual(["q-single-failed-vector"]);
    expect(rejectedMismatch.reasons.join(" ")).toMatch(/mismatched|failed verification/i);

    const forgedExpected = makePassingReceipt();
    const forgedExpectedQuantity = (forgedExpected["crossRuntime"] as Record<string, unknown>)["quantity"] as Record<string, unknown>;
    forgedExpectedQuantity["expectedMatched"] = false;
    forgedExpectedQuantity["mismatchedIds"] = ["q-single-failed-vector"];
    const rejectedExpected = verifyQuantityParityGate({
      quantityParityText: fixtureText,
      quantityParityPath: FIXTURE_PATH,
      p111Receipt: forgedExpected,
    });
    expect(rejectedExpected.passed).toBe(false);
    expect(rejectedExpected.quantityExpectedMatched).toBe(false);
    expect(rejectedExpected.reasons.join(" ")).toMatch(/expectedMatched|mismatched/i);

    const forgedCount = makePassingReceipt();
    const forgedCountQuantity = (forgedCount["crossRuntime"] as Record<string, unknown>)["quantity"] as Record<string, unknown>;
    forgedCountQuantity["expectedMatched"] = 90;
    const rejectedCount = verifyQuantityParityGate({
      quantityParityText: fixtureText,
      quantityParityPath: FIXTURE_PATH,
      p111Receipt: forgedCount,
    });
    expect(rejectedCount.passed).toBe(false);
    expect(rejectedCount.reasons.join(" ")).toMatch(/expectedMatched/i);
  });
});
