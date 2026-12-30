/**
 * Wave 111 p111-30 lane 6 negative controls: shared quantity golden fixture.
 * Independent Bun test for evals/conformance/fixtures/p111-quantity-parity.json.
 * No module mocking and no TypeScript check suppression.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseDeclaredQuantities,
  quantityConflict,
  type QuantityRelation,
} from "../../../packages/core/src/quantity-conflict.ts";

const FIXTURE_PATH = fileURLToPath(
  new URL("../fixtures/p111-quantity-parity.json", import.meta.url),
);
const P99_WIRE_PATH = fileURLToPath(
  new URL("../fixtures/p99-wire.json", import.meta.url),
);
const P99_WIRE_SHA256 =
  "aa61a1c2b3530f578615c050acc1717e3a6039446df69f86d21f3c4365c2811d";
const P99_WIRE_SCHEMA = "cortex/wire-cases@1";
const P99_WIRE_VECTOR_COUNT = 84;
const P99_WIRE_FAMILY_COUNTS: Record<string, number> = {
  answer: 26,
  fence: 15,
  resolution: 19,
  restrictions: 24,
};
const QUANTITY_PARITY_SCHEMA = "cortex/quantity-parity-vectors@1";
const MINIMUM_VECTOR_COUNT = 40;
const ALLOWED_RELATIONS: readonly QuantityRelation[] = [
  "not_applicable",
  "equivalent",
  "compatible",
  "contested",
  "gap",
];
const ALLOWED_OPTION_KEYS = new Set<string>([
  "leftSubject",
  "rightSubject",
  "leftAttribute",
  "rightAttribute",
  "leftScopeId",
  "rightScopeId",
  "leftValidAt",
  "leftInvalidAt",
  "rightValidAt",
  "rightInvalidAt",
]);

interface QuantityExpected {
  relation: QuantityRelation;
  left_quantity_count: number;
  right_quantity_count: number;
}

interface QuantityVector {
  id: string;
  category: string;
  left: string;
  right: string;
  options?: Record<string, unknown>;
  expected: QuantityExpected;
}

interface ObservedVector {
  id: string;
  relation: QuantityRelation | "error";
  leftCount: number;
  rightCount: number;
  expectedMatched: boolean;
  detail?: string;
}

interface ParityReceipt {
  ok: boolean;
  passed: boolean;
  schema: string | null;
  vectorsTotal: number;
  categoryCounts: Record<string, number>;
  minimumVectors: number;
  reasons: string[];
  observed: ObservedVector[];
  expectedMismatches: Array<{
    id: string;
    expected: QuantityExpected;
    observed: {
      relation: QuantityRelation | "error";
      leftCount: number;
      rightCount: number;
      detail?: string;
    };
  }>;
}

interface VerifyOptions {
  minimumVectors?: number;
}

interface MutableVector {
  id?: unknown;
  category?: unknown;
  left?: unknown;
  right?: unknown;
  options?: unknown;
  expected?: {
    relation?: unknown;
    left_quantity_count?: unknown;
    right_quantity_count?: unknown;
  };
}

interface MutableFixture {
  schema?: unknown;
  cases: MutableVector[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function isQuantityRelation(value: unknown): value is QuantityRelation {
  return (
    typeof value === "string" &&
    (ALLOWED_RELATIONS as readonly string[]).includes(value)
  );
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function quantityOptions(
  raw: Record<string, unknown> | undefined,
): NonNullable<Parameters<typeof quantityConflict>[2]> {
  if (raw === undefined) return {};
  const options: NonNullable<Parameters<typeof quantityConflict>[2]> = {};
  if (typeof raw["leftSubject"] === "string") {
    options.leftSubject = raw["leftSubject"];
  }
  if (typeof raw["rightSubject"] === "string") {
    options.rightSubject = raw["rightSubject"];
  }
  if (typeof raw["leftAttribute"] === "string") {
    options.leftAttribute = raw["leftAttribute"];
  }
  if (typeof raw["rightAttribute"] === "string") {
    options.rightAttribute = raw["rightAttribute"];
  }
  if (typeof raw["leftScopeId"] === "string") {
    options.leftScopeId = raw["leftScopeId"];
  }
  if (typeof raw["rightScopeId"] === "string") {
    options.rightScopeId = raw["rightScopeId"];
  }
  for (const key of [
    "leftValidAt",
    "leftInvalidAt",
    "rightValidAt",
    "rightInvalidAt",
  ] as const) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      options[key] = value;
    }
  }
  return options;
}

function evaluateVector(entry: QuantityVector): {
  relation: QuantityRelation | "error";
  leftCount: number;
  rightCount: number;
  detail?: string;
} {
  try {
    const leftQuantities = parseDeclaredQuantities(entry.left);
    const rightQuantities = parseDeclaredQuantities(entry.right);
    const relation = quantityConflict(
      entry.left,
      entry.right,
      quantityOptions(entry.options),
    );
    return {
      relation,
      leftCount: leftQuantities.length,
      rightCount: rightQuantities.length,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { relation: "error", leftCount: -1, rightCount: -1, detail };
  }
}

function verifyQuantityParity(
  fixtureText: string,
  verifyOptions: VerifyOptions = {},
): ParityReceipt {
  const minimumVectors = verifyOptions.minimumVectors ?? MINIMUM_VECTOR_COUNT;
  const reasons: string[] = [];
  const observed: ObservedVector[] = [];
  const expectedMismatches: ParityReceipt["expectedMismatches"] = [];
  const categoryCounts: Record<string, number> = {};

  const finish = (
    schema: string | null,
    vectorsTotal: number,
  ): ParityReceipt => {
    const ok = reasons.length === 0 && expectedMismatches.length === 0;
    return {
      ok,
      passed: ok,
      schema,
      vectorsTotal,
      categoryCounts,
      minimumVectors,
      reasons,
      observed,
      expectedMismatches,
    };
  };

  let parsed: unknown;
  try {
    parsed = JSON.parse(fixtureText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    reasons.push(`fixture_invalid_json: ${detail}`);
    return finish(null, 0);
  }
  if (!isRecord(parsed)) {
    reasons.push("fixture_root_must_be_object");
    return finish(null, 0);
  }

  const schemaValue = parsed["schema"];
  let schema: string | null = null;
  if (schemaValue === QUANTITY_PARITY_SCHEMA) {
    schema = QUANTITY_PARITY_SCHEMA;
  } else {
    reasons.push(
      `fixture_schema_invalid: expected ${QUANTITY_PARITY_SCHEMA}, got ${String(schemaValue)}`,
    );
  }

  const rawCases = parsed["cases"];
  if (!Array.isArray(rawCases)) {
    reasons.push("fixture_cases_must_be_array");
    return finish(schema, 0);
  }
  const vectorsTotal = rawCases.length;
  if (vectorsTotal < minimumVectors) {
    reasons.push(
      `vector_count_below_minimum: ${vectorsTotal} < ${minimumVectors} vectors`,
    );
  }

  const seenIds = new Set<string>();
  const validCases: QuantityVector[] = [];
  for (let index = 0; index < rawCases.length; index += 1) {
    const raw = rawCases[index];
    if (!isRecord(raw)) {
      reasons.push(`case_${index}_must_be_object`);
      continue;
    }
    const idValue = raw["id"];
    if (typeof idValue !== "string" || idValue.trim().length === 0) {
      reasons.push(`case_${index}_id_invalid`);
      continue;
    }
    const id = idValue;
    if (seenIds.has(id)) {
      reasons.push(`duplicate_case_id: ${id}`);
      continue;
    }
    seenIds.add(id);

    const categoryValue = raw["category"];
    const categoryValid =
      typeof categoryValue === "string" && categoryValue.trim().length > 0;
    if (!categoryValid) {
      reasons.push(`case_${id}_category_invalid`);
    } else {
      const category = categoryValue as string;
      categoryCounts[category] = (categoryCounts[category] ?? 0) + 1;
    }

    const leftValue = raw["left"];
    const rightValue = raw["right"];
    const leftValid = typeof leftValue === "string";
    const rightValid = typeof rightValue === "string";
    if (!leftValid) reasons.push(`case_${id}_left_must_be_string`);
    if (!rightValid) reasons.push(`case_${id}_right_must_be_string`);

    let options: Record<string, unknown> | undefined;
    const rawOptions = raw["options"];
    if (rawOptions !== undefined) {
      if (!isRecord(rawOptions)) {
        reasons.push(`case_${id}_options_must_be_object`);
      } else {
        options = rawOptions;
        for (const key of Object.keys(rawOptions)) {
          if (!ALLOWED_OPTION_KEYS.has(key)) {
            reasons.push(`case_${id}_unknown_option: ${key}`);
          }
        }
      }
    }

    const rawExpected = raw["expected"];
    let expected: QuantityExpected | null = null;
    if (!isRecord(rawExpected)) {
      reasons.push(`case_${id}_expected_must_be_object`);
    } else {
      const relationValue = rawExpected["relation"];
      const leftCountValue = rawExpected["left_quantity_count"];
      const rightCountValue = rawExpected["right_quantity_count"];
      if (!isQuantityRelation(relationValue)) {
        reasons.push(
          `case_${id}_expected_relation_invalid: ${String(relationValue)}`,
        );
      }
      if (!isNonNegativeInteger(leftCountValue)) {
        reasons.push(`case_${id}_expected_left_quantity_count_invalid`);
      }
      if (!isNonNegativeInteger(rightCountValue)) {
        reasons.push(`case_${id}_expected_right_quantity_count_invalid`);
      }
      if (
        isQuantityRelation(relationValue) &&
        isNonNegativeInteger(leftCountValue) &&
        isNonNegativeInteger(rightCountValue)
      ) {
        expected = {
          relation: relationValue,
          left_quantity_count: leftCountValue,
          right_quantity_count: rightCountValue,
        };
      }
    }

    if (
      leftValid &&
      rightValid &&
      expected !== null &&
      typeof categoryValue === "string"
    ) {
      validCases.push({
        id,
        category: categoryValue,
        left: leftValue as string,
        right: rightValue as string,
        ...(options !== undefined ? { options } : {}),
        expected,
      });
    }
  }

  for (const entry of validCases) {
    const observation = evaluateVector(entry);
    const expectedMatched =
      observation.relation === entry.expected.relation &&
      observation.leftCount === entry.expected.left_quantity_count &&
      observation.rightCount === entry.expected.right_quantity_count;
    const observedEntry: ObservedVector = {
      id: entry.id,
      relation: observation.relation,
      leftCount: observation.leftCount,
      rightCount: observation.rightCount,
      expectedMatched,
      ...(observation.detail !== undefined
        ? { detail: observation.detail }
        : {}),
    };
    observed.push(observedEntry);
    if (!expectedMatched) {
      reasons.push(
        `expected_verdict_mismatch: ${entry.id} expected relation=${entry.expected.relation} counts=${entry.expected.left_quantity_count}/${entry.expected.right_quantity_count} observed relation=${observation.relation} counts=${observation.leftCount}/${observation.rightCount}${observation.detail !== undefined ? ` error=${observation.detail}` : ""}`,
      );
      expectedMismatches.push({
        id: entry.id,
        expected: entry.expected,
        observed: {
          relation: observation.relation,
          leftCount: observation.leftCount,
          rightCount: observation.rightCount,
          ...(observation.detail !== undefined
            ? { detail: observation.detail }
            : {}),
        },
      });
    }
  }

  return finish(schema, vectorsTotal);
}

function p99WireSummary(): {
  sha256: string;
  schema: unknown;
  count: number;
  families: Record<string, number>;
} {
  const bytes = readFileSync(P99_WIRE_PATH);
  const parsed: unknown = JSON.parse(bytes.toString("utf8"));
  if (!isRecord(parsed) || !Array.isArray(parsed["cases"])) {
    throw new Error("p99-wire.json must be an object with a cases array");
  }
  const families: Record<string, number> = {};
  for (const entry of parsed["cases"]) {
    if (isRecord(entry) && typeof entry["family"] === "string") {
      const family = entry["family"];
      families[family] = (families[family] ?? 0) + 1;
    }
  }
  return {
    sha256: sha256Hex(bytes),
    schema: parsed["schema"],
    count: parsed["cases"].length,
    families,
  };
}

const fixtureText = readFileSync(FIXTURE_PATH, "utf8");
const fixtureSha256AtLoad = sha256Hex(Buffer.from(fixtureText, "utf8"));
const cleanDocument = JSON.parse(fixtureText) as MutableFixture;
if (!Array.isArray(cleanDocument.cases)) {
  throw new Error("p111-quantity-parity.json must contain a cases array");
}
const cleanCaseCount = cleanDocument.cases.length;
if (cleanCaseCount === 0) {
  throw new Error("p111-quantity-parity.json must contain at least one case");
}
const p99AtLoad = p99WireSummary();

let tempRoot: string | undefined;
function tempFixtureFile(name: string, content: string): string {
  if (tempRoot === undefined) {
    tempRoot = mkdtempSync(join(tmpdir(), "p111-30-quantity-"));
  }
  const path = join(tempRoot, name);
  writeFileSync(path, content, "utf8");
  return path;
}

afterAll(() => {
  if (tempRoot !== undefined) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

function assertStrictFailure(
  receipt: ParityReceipt,
  label: string,
  requiredTokens: readonly string[],
): void {
  expect({ label, ok: receipt.ok, passed: receipt.passed }).toEqual({
    label,
    ok: false,
    passed: false,
  });
  expect({
    label,
    reasonCountPositive: receipt.reasons.length > 0,
  }).toEqual({ label, reasonCountPositive: true });
  const haystack = `${receipt.reasons.join("\n")}\n${JSON.stringify(receipt)}`
    .toLowerCase();
  const matched = requiredTokens.some((token) =>
    haystack.includes(token.toLowerCase()),
  );
  expect({ label, tokenMatched: matched, reasons: receipt.reasons }).toEqual({
    label,
    tokenMatched: true,
    reasons: receipt.reasons,
  });
}

function flipRelation(relation: QuantityRelation): QuantityRelation {
  for (const candidate of ALLOWED_RELATIONS) {
    if (candidate !== relation) return candidate;
  }
  throw new Error(`no alternative relation for ${relation}`);
}

describe("p111-30 quantity parity golden fixture negative controls", () => {
  test("matched clean control: frozen quantity fixture passes strict parity and minimum checks", () => {
    const receipt = verifyQuantityParity(fixtureText, {
      minimumVectors: cleanCaseCount,
    });
    expect({
      ok: receipt.ok,
      passed: receipt.passed,
      reasons: receipt.reasons,
    }).toEqual({ ok: true, passed: true, reasons: [] });
    expect(receipt.schema).toBe(QUANTITY_PARITY_SCHEMA);
    expect(receipt.vectorsTotal).toBe(cleanCaseCount);
    expect(receipt.vectorsTotal).toBeGreaterThanOrEqual(MINIMUM_VECTOR_COUNT);
    expect(receipt.expectedMismatches).toEqual([]);
    expect(receipt.observed).toHaveLength(cleanCaseCount);
    expect(
      receipt.observed.every((entry) => entry.expectedMatched === true),
    ).toBe(true);
    expect(
      verifyQuantityParity(fixtureText, {
        minimumVectors: MINIMUM_VECTOR_COUNT,
      }).ok,
    ).toBe(true);
  });

  test("counterexample 1: flipping 1 expected verdict in a temp copy STRICTLY FAILS", () => {
    const clean = verifyQuantityParity(fixtureText, {
      minimumVectors: cleanCaseCount,
    });
    expect(clean.ok).toBe(true);

    const mutated = JSON.parse(fixtureText) as MutableFixture;
    const target = mutated.cases[0];
    if (target === undefined) throw new Error("fixture has no first vector");
    const targetId = typeof target.id === "string" ? target.id : "unknown";
    const targetExpected = target.expected;
    if (targetExpected === undefined) {
      throw new Error("fixture first vector has no expected object");
    }
    const originalRelation = targetExpected.relation;
    if (!isQuantityRelation(originalRelation)) {
      throw new Error(
        `fixture first vector expected relation is invalid: ${String(originalRelation)}`,
      );
    }
    const flippedRelation = flipRelation(originalRelation);
    targetExpected.relation = flippedRelation;

    const mutatedText = `${JSON.stringify(mutated, null, 2)}\n`;
    const tempPath = tempFixtureFile("flipped-expected-verdict.json", mutatedText);
    const fromTemp = readFileSync(tempPath, "utf8");
    expect(fromTemp).toBe(mutatedText);

    const receipt = verifyQuantityParity(fromTemp, {
      minimumVectors: cleanCaseCount,
    });
    assertStrictFailure(receipt, "flip-one-expected-verdict", [
      targetId,
      "expected_verdict_mismatch",
      "expected",
      "verdict",
      "mismatch",
      flippedRelation,
    ]);
    expect(receipt.expectedMismatches.length).toBeGreaterThan(0);
    expect(receipt.expectedMismatches[0]?.id).toBe(targetId);
    expect(receipt.expectedMismatches[0]?.expected.relation).toBe(
      flippedRelation,
    );
    expect(receipt.expectedMismatches[0]?.observed.relation).toBe(
      originalRelation,
    );

    // The original fixture file was never edited and still passes.
    expect(sha256Hex(readFileSync(FIXTURE_PATH))).toBe(fixtureSha256AtLoad);
    expect(
      verifyQuantityParity(fixtureText, {
        minimumVectors: cleanCaseCount,
      }).ok,
    ).toBe(true);
  });

  test("counterexample 2: dropping 1 vector below the minimum fails closed", () => {
    const clean = verifyQuantityParity(fixtureText, {
      minimumVectors: cleanCaseCount,
    });
    expect(clean.ok).toBe(true);

    const mutated = JSON.parse(fixtureText) as MutableFixture;
    const dropped = mutated.cases.pop();
    if (dropped === undefined) throw new Error("fixture has no vectors to drop");
    const droppedId = typeof dropped.id === "string" ? dropped.id : "unknown";
    const mutatedText = `${JSON.stringify(mutated, null, 2)}\n`;
    const tempPath = tempFixtureFile("dropped-one-vector.json", mutatedText);

    const receipt = verifyQuantityParity(readFileSync(tempPath, "utf8"), {
      minimumVectors: cleanCaseCount,
    });
    expect(receipt.vectorsTotal).toBe(cleanCaseCount - 1);
    expect(
      receipt.reasons.some((reason) =>
        reason.includes("vector_count_below_minimum"),
      ),
    ).toBe(true);
    assertStrictFailure(receipt, "drop-one-vector-below-frozen-minimum", [
      "vector_count_below_minimum",
      "count",
      "minimum",
      "vector",
      "missing",
      "drop",
    ]);
    expect(receipt.vectorsTotal).toBeLessThan(cleanCaseCount);

    // Also exercise the absolute contract floor: 39/40 vectors must fail closed.
    const truncated = JSON.parse(fixtureText) as MutableFixture;
    truncated.cases = truncated.cases.slice(0, MINIMUM_VECTOR_COUNT - 1);
    const floorReceipt = verifyQuantityParity(
      JSON.stringify(truncated, null, 2),
      { minimumVectors: MINIMUM_VECTOR_COUNT },
    );
    expect(floorReceipt.vectorsTotal).toBe(MINIMUM_VECTOR_COUNT - 1);
    expect(floorReceipt.vectorsTotal).toBeLessThan(MINIMUM_VECTOR_COUNT);
    expect(
      floorReceipt.reasons.some((reason) =>
        reason.includes("vector_count_below_minimum"),
      ),
    ).toBe(true);
    assertStrictFailure(floorReceipt, "drop-below-contract-minimum-40", [
      "vector_count_below_minimum",
      "count",
      "minimum",
      "vector",
      "40",
    ]);

    // Restored clean fixture remains accepted.
    expect(
      verifyQuantityParity(fixtureText, {
        minimumVectors: cleanCaseCount,
      }).ok,
    ).toBe(true);
    expect(droppedId.length).toBeGreaterThan(0);
  });

  test("matched recovery control: clean fixture and untouched p99 bytes pass after mutations", () => {
    expect(sha256Hex(readFileSync(FIXTURE_PATH))).toBe(fixtureSha256AtLoad);
    const restored = verifyQuantityParity(fixtureText, {
      minimumVectors: cleanCaseCount,
    });
    expect({
      ok: restored.ok,
      passed: restored.passed,
      reasons: restored.reasons,
    }).toEqual({ ok: true, passed: true, reasons: [] });

    const p99Now = p99WireSummary();
    expect(p99Now).toEqual(p99AtLoad);
    expect(p99Now.sha256).toBe(P99_WIRE_SHA256);
    expect(p99Now.schema).toBe(P99_WIRE_SCHEMA);
    expect(p99Now.count).toBe(P99_WIRE_VECTOR_COUNT);
    expect(p99Now.count).toBe(84);
    expect(p99Now.families).toEqual(P99_WIRE_FAMILY_COUNTS);
  });

  test("guard: p99-wire.json stays untouched with exact 84 vectors and distinct fixture path", () => {
    expect(FIXTURE_PATH).not.toBe(P99_WIRE_PATH);
    const before = p99AtLoad;
    const after = p99WireSummary();
    expect(before).toEqual(after);
    expect(after.sha256).toBe(P99_WIRE_SHA256);
    expect(after.schema).toBe(P99_WIRE_SCHEMA);
    expect(after.count).toBe(P99_WIRE_VECTOR_COUNT);
    expect(after.families).toEqual(P99_WIRE_FAMILY_COUNTS);

    const quantityDocument = JSON.parse(fixtureText) as {
      schema?: unknown;
    };
    expect(quantityDocument.schema).toBe(QUANTITY_PARITY_SCHEMA);
  });
});
