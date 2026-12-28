import { describe, expect, test } from "bun:test";

import { verifyReceipts } from "../src/p89-receipts.ts";
import type { Receipt, ReceiptKey } from "../src/p89-receipts.ts";
import {
  ARTIFACT_CONTROL,
  ARTIFACT_TREATMENT,
  BUILD_CONTROL,
  BUILD_TREATMENT,
  makeKey,
  makeReceipt,
} from "./p89-fixtures.ts";

const STATUSES: readonly Receipt["status"][] = ["pass", "pass", "fail", "pass", "timeout", "fail"];

function receiptKey(
  world: string,
  variant: string,
  trial: number,
  overrides: Partial<ReceiptKey> = {},
): ReceiptKey {
  const control = variant === "control";
  return makeKey({
    track: "continuous-learning",
    world,
    cluster: world === "depot-green" ? "cluster-east" : "cluster-west",
    variant,
    budget: 256,
    trial,
    revision: "r1",
    stage: "fresh-restart",
    build: control ? BUILD_CONTROL : BUILD_TREATMENT,
    artifactDigest: control ? ARTIFACT_CONTROL : ARTIFACT_TREATMENT,
    ...overrides,
  });
}

function cleanExpected(): ReceiptKey[] {
  return [
    receiptKey("depot-green", "control", 1),
    receiptKey("depot-green", "control", 2),
    receiptKey("depot-green", "treatment", 1),
    receiptKey("depot-green", "treatment", 2),
    receiptKey("depot-blue", "control", 1),
    receiptKey("depot-blue", "treatment", 1),
  ];
}

function cleanRows(expected: readonly ReceiptKey[]): Receipt[] {
  return expected.map((key, index) =>
    makeReceipt(key, {
      status: STATUSES[index] ?? "fail",
      latencyMs: 10 + index * 1.5,
      tokens: 100 + index * 7,
      calls: 2 + (index % 3),
      costUsd: index === 4 ? null : 0.001 * (index + 1),
    }),
  );
}

function cleanFixture(): { expected: ReceiptKey[]; rows: Receipt[] } {
  const expected = cleanExpected();
  return { expected, rows: cleanRows(expected) };
}

function expectRejected(result: ReturnType<typeof verifyReceipts>): void {
  expect(result.ok).toBe(false);
  expect(Array.isArray(result.errors)).toBe(true);
  expect(result.errors.length).toBeGreaterThan(0);
  for (const error of result.errors) {
    expect(typeof error).toBe("string");
    expect(error.length).toBeGreaterThan(0);
  }
}

describe("p89 receipts negative controls", () => {
  test("valid roster passes and counts linkage outcomes, not product success", () => {
    const { expected, rows } = cleanFixture();
    const passCount = rows.filter((row) => row.status === "pass").length;
    expect(passCount).toBe(3);
    expect(rows.some((row) => row.status === "fail")).toBe(true);
    expect(rows.some((row) => row.status === "timeout")).toBe(true);
    expect(rows.some((row) => row.costUsd === null)).toBe(true);
    expect(verifyReceipts(expected, rows)).toEqual({
      ok: true,
      errors: [],
      total: 6,
      passed: 3,
    });
  });

  test("empty rosters are rejected and invalid pass rows do not count as passed", () => {
    const empty = verifyReceipts([], []);
    expectRejected(empty);
    expect(empty.total).toBe(0);
    expect(empty.passed).toBe(0);

    const key = makeKey();
    const emptyWithRow = verifyReceipts([], [makeReceipt(key)]);
    expectRejected(emptyWithRow);
    expect(emptyWithRow.total).toBe(1);
    expect(emptyWithRow.passed).toBe(0);

    for (const row of [
      makeReceipt(key, { build: "not-a-sha256" }),
      makeReceipt(key, { artifactDigest: "g".repeat(64) }),
      makeReceipt(key, { cluster: "cluster-b" }),
      makeReceipt(key, { latencyMs: Number.NaN }),
      makeReceipt(key, { tokens: -1 }),
    ]) {
      const result = verifyReceipts([key], [row]);
      expectRejected(result);
      expect(result.total).toBe(1);
      expect(result.passed).toBe(0);
    }

    const extraPass = verifyReceipts(
      [key],
      [makeReceipt(key), makeReceipt({ ...key, trial: 2 })],
    );
    expectRejected(extraPass);
    expect(extraPass.total).toBe(2);
    expect(extraPass.passed).toBe(1);
  });

  test("missing expected trial row is rejected for every roster position", () => {
    const { expected, rows } = cleanFixture();
    for (let index = 0; index < rows.length; index += 1) {
      expectRejected(verifyReceipts(expected, rows.filter((_, position) => position !== index)));
    }
  });

  test("empty observed rows and extra unexpected rows are rejected", () => {
    const { expected, rows } = cleanFixture();
    expectRejected(verifyReceipts(expected, []));
    const extra = [...rows, makeReceipt(receiptKey("depot-blue", "control", 99))];
    expectRejected(verifyReceipts(expected, extra));
  });

  test("duplicate identities are rejected even when all expected identities exist", () => {
    const { expected, rows } = cleanFixture();
    const exactDuplicate = [...rows, { ...rows[0]! }];
    expectRejected(verifyReceipts(expected, exactDuplicate));
    const identityOnlyDuplicate = [
      ...rows,
      {
        ...rows[0]!,
        cluster: "cluster-duplicate",
        build: "e5".repeat(32),
        artifactDigest: "f6".repeat(32),
        status: "timeout" as const,
        costUsd: null,
      },
    ];
    expectRejected(verifyReceipts(expected, identityOnlyDuplicate));
  });

  test("swapping arm artifact, build, variant or cluster values is rejected", () => {
    const swap = (
      leftIndex: number,
      rightIndex: number,
      field: "artifactDigest" | "build" | "variant" | "cluster",
    ): void => {
      const { expected, rows } = cleanFixture();
      const left = rows[leftIndex]!;
      const right = rows[rightIndex]!;
      const held = left[field];
      left[field] = right[field];
      right[field] = held;
      expectRejected(verifyReceipts(expected, rows));
    };
    swap(0, 2, "artifactDigest");
    swap(0, 2, "build");
    swap(0, 2, "variant");
    swap(0, 4, "cluster");
  });

  test("tampered and malformed SHA256 digests are rejected for both fields", () => {
    for (const field of ["build", "artifactDigest"] as const) {
      {
        const { expected, rows } = cleanFixture();
        const row = rows[0]!;
        const original = row[field];
        row[field] = original.endsWith("a")
          ? `${original.slice(0, -1)}b`
          : `${original.slice(0, -1)}a`;
        expectRejected(verifyReceipts(expected, rows));
      }
      for (const malformed of [
        "a".repeat(63),
        "a".repeat(65),
        `${"a".repeat(63)}g`,
        `${"a".repeat(32)}-${"a".repeat(31)}`,
        "",
      ]) {
        const { expected, rows } = cleanFixture();
        expected[0]![field] = malformed;
        rows[0]![field] = malformed;
        expectRejected(verifyReceipts(expected, rows));
      }
    }
  });

  test("nonfinite numbers and invalid counts are rejected", () => {
    for (const field of ["latencyMs", "tokens", "calls"] as const) {
      for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const { expected, rows } = cleanFixture();
        rows[1]![field] = value;
        expectRejected(verifyReceipts(expected, rows));
      }
    }
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const { expected, rows } = cleanFixture();
      rows[1]!.costUsd = value;
      expectRejected(verifyReceipts(expected, rows));
      const budgetFixture = cleanFixture();
      budgetFixture.expected[0]!.budget = value;
      budgetFixture.rows[0]!.budget = value;
      expectRejected(verifyReceipts(budgetFixture.expected, budgetFixture.rows));
    }
    const invalidCounts: Array<{
      field: "latencyMs" | "tokens" | "calls" | "budget" | "trial";
      value: number;
    }> = [
      { field: "latencyMs", value: -1 },
      { field: "tokens", value: -1 },
      { field: "calls", value: -1 },
      { field: "tokens", value: 1.5 },
      { field: "calls", value: 0.5 },
      { field: "budget", value: -1 },
      { field: "trial", value: 1.5 },
    ];
    for (const { field, value } of invalidCounts) {
      const { expected, rows } = cleanFixture();
      rows[2]![field] = value;
      if (field === "budget" || field === "trial") expected[2]![field] = value;
      expectRejected(verifyReceipts(expected, rows));
    }
  });
});
