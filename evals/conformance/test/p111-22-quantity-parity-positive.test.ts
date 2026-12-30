import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "bun:test";

import {
  parseDeclaredQuantities,
  quantityConflict,
  type QuantityRelation,
} from "../../../packages/core/src/quantity-conflict.ts";

const FIXTURE_URL = new URL("../fixtures/p111-quantity-parity.json", import.meta.url);
const FIXTURE_PATH = fileURLToPath(FIXTURE_URL);
const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

const FIXTURE_SCHEMA = "cortex/quantity-parity-vectors@1";
const MIN_VECTORS = 40;
const RELATIONS: readonly QuantityRelation[] = [
  "not_applicable",
  "equivalent",
  "compatible",
  "contested",
  "gap",
];
const RELATION_SET = new Set<string>(RELATIONS);
const CATEGORY_MINIMUMS: Record<string, number> = {
  exact_unit_conversion: 10,
  unit_conversion_contested: 4,
  currency_separation: 5,
  inequality_bounds: 8,
  range_intersection: 6,
  negation_polarity: 5,
  context_comparability: 4,
  malformed_ambiguous_non_conflicts: 6,
};
const OPTION_KEYS = new Set([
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

interface FixtureVector {
  id: string;
  category: string;
  left: string;
  right: string;
  options?: Record<string, unknown>;
  expected: {
    relation: QuantityRelation;
    left_quantity_count: number;
    right_quantity_count: number;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function loadFixture(): FixtureVector[] {
  const parsed: unknown = JSON.parse(readFileSync(FIXTURE_URL, "utf8"));
  if (!isRecord(parsed)) throw new Error("fixture root must be an object");
  if (parsed["schema"] !== FIXTURE_SCHEMA) {
    throw new Error(`fixture schema must be ${FIXTURE_SCHEMA}`);
  }
  const rawCases = parsed["cases"];
  if (!Array.isArray(rawCases)) throw new Error("fixture cases must be an array");
  if (rawCases.length < MIN_VECTORS) {
    throw new Error(`fixture must carry at least ${MIN_VECTORS} vectors`);
  }
  const seen = new Set<string>();
  const vectors: FixtureVector[] = [];
  for (const [index, raw] of rawCases.entries()) {
    if (!isRecord(raw)) throw new Error(`cases[${index}] must be an object`);
    const id = raw["id"];
    if (typeof id !== "string" || id.trim().length === 0) throw new Error(`cases[${index}].id invalid`);
    if (seen.has(id)) throw new Error(`duplicate vector id: ${id}`);
    seen.add(id);
    const category = raw["category"];
    if (typeof category !== "string" || category.length === 0) {
      throw new Error(`cases[${index}].category invalid`);
    }
    const left = raw["left"];
    const right = raw["right"];
    if (typeof left !== "string" || typeof right !== "string") {
      throw new Error(`cases[${index}] left/right must be strings`);
    }
    const expectedRaw = raw["expected"];
    if (!isRecord(expectedRaw)) throw new Error(`cases[${index}].expected must be an object`);
    const relation = expectedRaw["relation"];
    const leftCount = expectedRaw["left_quantity_count"];
    const rightCount = expectedRaw["right_quantity_count"];
    if (typeof relation !== "string" || !RELATION_SET.has(relation)) {
      throw new Error(`cases[${index}].expected.relation invalid`);
    }
    if (!Number.isInteger(leftCount) || !Number.isInteger(rightCount)) {
      throw new Error(`cases[${index}].expected counts must be integers`);
    }
    const optionsRaw = raw["options"];
    let options: Record<string, unknown> | undefined;
    if (optionsRaw !== undefined) {
      if (!isRecord(optionsRaw)) throw new Error(`cases[${index}].options must be an object`);
      for (const key of Object.keys(optionsRaw)) {
        if (!OPTION_KEYS.has(key)) throw new Error(`cases[${index}] unknown option ${key}`);
      }
      options = optionsRaw;
    }
    vectors.push({
      id,
      category,
      left,
      right,
      ...(options !== undefined ? { options } : {}),
      expected: {
        relation: relation as QuantityRelation,
        left_quantity_count: leftCount as number,
        right_quantity_count: rightCount as number,
      },
    });
  }
  return vectors;
}

function evaluateTypeScript(vector: FixtureVector): {
  relation: QuantityRelation;
  leftCount: number;
  rightCount: number;
} {
  const options = vector.options ?? {};
  return {
    relation: quantityConflict(vector.left, vector.right, {
      ...(typeof options["leftSubject"] === "string" ? { leftSubject: options["leftSubject"] } : {}),
      ...(typeof options["rightSubject"] === "string" ? { rightSubject: options["rightSubject"] } : {}),
      ...(typeof options["leftAttribute"] === "string" ? { leftAttribute: options["leftAttribute"] } : {}),
      ...(typeof options["rightAttribute"] === "string" ? { rightAttribute: options["rightAttribute"] } : {}),
      ...(typeof options["leftScopeId"] === "string" ? { leftScopeId: options["leftScopeId"] } : {}),
      ...(typeof options["rightScopeId"] === "string" ? { rightScopeId: options["rightScopeId"] } : {}),
      ...(typeof options["leftValidAt"] === "number" ? { leftValidAt: options["leftValidAt"] } : {}),
      ...(typeof options["leftInvalidAt"] === "number" ? { leftInvalidAt: options["leftInvalidAt"] } : {}),
      ...(typeof options["rightValidAt"] === "number" ? { rightValidAt: options["rightValidAt"] } : {}),
      ...(typeof options["rightInvalidAt"] === "number" ? { rightInvalidAt: options["rightInvalidAt"] } : {}),
    }),
    leftCount: parseDeclaredQuantities(vector.left).length,
    rightCount: parseDeclaredQuantities(vector.right).length,
  };
}

const PYTHON_PROBE = String.raw`
import importlib
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
fixture_path = Path(sys.argv[2])
sys.path.insert(0, str(root))
sys.path.insert(0, str(root / "packages" / "sdk-python"))
quantity_module = importlib.import_module("cortex_memory.answer_session")


def build_side(text, prefix, options):
    kwargs = {}
    mapping = (
        ("Subject", "subject"),
        ("Attribute", "attribute"),
        ("ScopeId", "scope_id"),
        ("ValidAt", "valid_at"),
        ("InvalidAt", "invalid_at"),
    )
    for suffix, key in mapping:
        value = options.get(prefix + suffix)
        if value is not None:
            kwargs[key] = value
    return quantity_module._build_quantity_claim(text, **kwargs)


document = json.loads(fixture_path.read_text(encoding="utf-8"))
results = []
for vector in document["cases"]:
    options = vector.get("options") or {}
    left = build_side(vector["left"], "left", options)
    right = build_side(vector["right"], "right", options)
    results.append({
        "id": vector["id"],
        "relation": quantity_module._compare_quantity_claims(left, right),
        "left_quantity_count": len(left.get("quantities") or []),
        "right_quantity_count": len(right.get("quantities") or []),
    })
print(json.dumps({"count": len(results), "results": results}, sort_keys=True))
`;

function runPythonProbe(): Array<{
  id: string;
  relation: string;
  left_quantity_count: number;
  right_quantity_count: number;
}> {
  const python = spawnSync("python3", ["-B", "-c", PYTHON_PROBE, REPO_ROOT, FIXTURE_PATH], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });
  if (python.error) throw python.error;
  if (python.status !== 0) {
    throw new Error(`quantity parity python probe failed: ${python.stderr}`);
  }
  const lines = python.stdout.trim().split("\n").filter((line) => line.trim().length > 0);
  const parsed = JSON.parse(lines[lines.length - 1] ?? "{}") as {
    count?: number;
    results?: unknown[];
  };
  if (typeof parsed.count !== "number" || !Array.isArray(parsed.results)) {
    throw new Error("quantity parity python probe produced malformed output");
  }
  return parsed.results as Array<{
    id: string;
    relation: string;
    left_quantity_count: number;
    right_quantity_count: number;
  }>;
}

describe("w111 p111-22 quantity golden parity (Bun + Python)", () => {
  test("fixture carries a frozen shared corpus covering every category and verdict", () => {
    const vectors = loadFixture();
    expect(vectors.length).toBeGreaterThanOrEqual(MIN_VECTORS);
    expect(new Set(vectors.map((vector) => vector.id)).size).toBe(vectors.length);
    expect(new Set(vectors.map((vector) => vector.expected.relation)).size).toBe(RELATIONS.length);
    const categoryCounts: Record<string, number> = {};
    for (const vector of vectors) {
      expect(RELATIONS).toContain(vector.expected.relation);
      categoryCounts[vector.category] = (categoryCounts[vector.category] ?? 0) + 1;
    }
    for (const [category, minimum] of Object.entries(CATEGORY_MINIMUMS)) {
      expect(categoryCounts[category] ?? 0).toBeGreaterThanOrEqual(minimum);
    }
  });

  test("TypeScript quantity-conflict matches every golden verdict and count", () => {
    const vectors = loadFixture();
    const mismatches: string[] = [];
    for (const vector of vectors) {
      const observed = evaluateTypeScript(vector);
      if (
        observed.relation !== vector.expected.relation ||
        observed.leftCount !== vector.expected.left_quantity_count ||
        observed.rightCount !== vector.expected.right_quantity_count
      ) {
        mismatches.push(
          `${vector.id}: expected ${vector.expected.relation}/${vector.expected.left_quantity_count}/${vector.expected.right_quantity_count}, TypeScript returned ${observed.relation}/${observed.leftCount}/${observed.rightCount}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  test("Python answer_session matches TypeScript on 100% of golden vectors", () => {
    const vectors = loadFixture();
    const python = runPythonProbe();
    expect(python.length).toBe(vectors.length);
    const mismatches: string[] = [];
    for (const [index, vector] of vectors.entries()) {
      const py = python[index];
      if (py === undefined) {
        mismatches.push(`${vector.id}: missing Python result`);
        continue;
      }
      if (py.id !== vector.id) {
        mismatches.push(`${vector.id}: Python id mismatch ${py.id}`);
        continue;
      }
      const ts = evaluateTypeScript(vector);
      if (ts.relation !== vector.expected.relation || ts.leftCount !== vector.expected.left_quantity_count || ts.rightCount !== vector.expected.right_quantity_count) {
        mismatches.push(`${vector.id}: TypeScript diverges from expected`);
      }
      if (py.relation !== ts.relation || py.left_quantity_count !== ts.leftCount || py.right_quantity_count !== ts.rightCount) {
        mismatches.push(
          `${vector.id}: parity mismatch TS=${ts.relation}/${ts.leftCount}/${ts.rightCount} PY=${py.relation}/${py.left_quantity_count}/${py.right_quantity_count}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });
});
