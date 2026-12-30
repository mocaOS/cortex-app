/**
 * Full frozen-corpus wire observation controls for the TypeScript adapter.
 * Calls only public SDK/core APIs through the family observer, checks every
 * row's normalized shape and expected fields, and records explicit diagnostic
 * mismatches for later product waves without suppressing any case.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

import {
  observeWireCase,
  validateWireObservation,
  type WireObservation,
} from "../src/p99-observe-wire.ts";
import { loadWireCases } from "../src/p99-wire.ts";

interface WireCase {
  id: string;
  family: "answer" | "fence" | "resolution" | "restrictions";
  wire: string;
  expected: { ok: boolean; code?: string; rendered?: string };
}

const CORPUS_URL = new URL("../../conformance/fixtures/p99-wire.json", import.meta.url);
const cases: readonly WireCase[] = loadWireCases(readFileSync(CORPUS_URL, "utf8"));
const KNOWN_DIAGNOSTICS: ReadonlySet<string> = new Set();

function assertExpectedShape(entry: WireCase): void {
  if (typeof entry.id !== "string" || entry.id.trim().length === 0) {
    throw new Error("wire case id must be non-empty");
  }
  const expected: unknown = entry.expected;
  if (typeof expected !== "object" || expected === null || Array.isArray(expected)) {
    throw new Error(`wire case ${entry.id} expected must be an object`);
  }
  const record = expected as Record<string, unknown>;
  if (typeof record["ok"] !== "boolean") {
    throw new Error(`wire case ${entry.id} expected.ok must be boolean`);
  }
  if (
    record["code"] !== undefined &&
    (typeof record["code"] !== "string" || record["code"].trim().length === 0)
  ) {
    throw new Error(`wire case ${entry.id} expected.code must be non-empty string`);
  }
  if (record["rendered"] !== undefined && typeof record["rendered"] !== "string") {
    throw new Error(`wire case ${entry.id} expected.rendered must be string`);
  }
}

function compareObservation(entry: WireCase, observation: WireObservation): string[] {
  const mismatches: string[] = [];
  if (observation.ok !== entry.expected.ok) {
    mismatches.push(`ok expected ${entry.expected.ok}, observed ${observation.ok}`);
  }
  if (entry.expected.code !== undefined && observation.code !== entry.expected.code) {
    mismatches.push(
      `code expected ${entry.expected.code}, observed ${String(observation.code)}`,
    );
  }
  if (
    entry.expected.rendered !== undefined &&
    observation.rendered !== entry.expected.rendered
  ) {
    mismatches.push("rendered expected text differs");
  }
  return mismatches;
}

function caseById(id: string): WireCase {
  const found = cases.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`missing wire case ${id}`);
  return found;
}

describe("p99 full frozen wire observation adapter (TS)", () => {
  test("observes all 84 frozen cases with normalized types and explicit diagnostics", () => {
    expect(cases).toHaveLength(84);
    const counts = new Map<string, number>();
    const seenIds = new Set<string>();
    const matched: string[] = [];
    const diagnostics: Array<{ id: string; family: string; mismatches: string[] }> = [];
    for (const entry of cases) {
      assertExpectedShape(entry);
      expect(seenIds.has(entry.id)).toBe(false);
      seenIds.add(entry.id);
      counts.set(entry.family, (counts.get(entry.family) ?? 0) + 1);
      const observation = validateWireObservation(observeWireCase(entry));
      expect(observation.unsupported).not.toBe(true);
      const mismatches = compareObservation(entry, observation);
      if (mismatches.length === 0) {
        matched.push(entry.id);
      } else {
        diagnostics.push({ id: entry.id, family: entry.family, mismatches });
        console.warn(
          `p99 observe-wire diagnostic TS ${entry.id} (${entry.family}): ${mismatches.join("; ")}`,
        );
      }
    }
    expect(seenIds.size).toBe(84);
    expect(counts.get("answer")).toBe(26);
    expect(counts.get("fence")).toBe(15);
    expect(counts.get("resolution")).toBe(19);
    expect(counts.get("restrictions")).toBe(24);
    expect(matched.length + diagnostics.length).toBe(84);
    expect(diagnostics).toEqual([]);
    expect(matched).toHaveLength(84);
    for (const row of diagnostics) {
      expect(KNOWN_DIAGNOSTICS.has(row.id)).toBe(true);
    }
  });

  test("observer ignores case ids and expected metadata", () => {
    for (const entry of cases) {
      const original = observeWireCase(entry);
      const tampered = {
        id: `renamed-${entry.id}`,
        family: entry.family,
        wire: entry.wire,
        expected: { ok: !entry.expected.ok, code: "tampered", rendered: "tampered" },
      };
      expect(observeWireCase(tampered)).toEqual(original);
    }
  });

  test("discriminating family controls observe expected public outcomes", () => {
    expect(observeWireCase(caseById("answer-one"))).toEqual({ ok: true });
    expect(observeWireCase(caseById("answer-four"))).toEqual({
      ok: false,
      code: "calls_recall_invalid",
    });
    const escaped = caseById("fence-open-escape");
    const escapedRendered = escaped.expected.rendered;
    if (escapedRendered === undefined) throw new Error("missing escaped fence rendering");
    expect(observeWireCase(escaped)).toEqual({
      ok: true,
      rendered: escapedRendered,
    });
    expect(observeWireCase(caseById("resolution-clock-pinned-request"))).toEqual({
      ok: false,
      code: "clock_pinned",
    });
    expect(observeWireCase(caseById("restrictions-omit-one-field-receipt"))).toEqual({
      ok: false,
      code: "recall.unsupported",
    });
    expect(observeWireCase(caseById("restrictions-unrestricted-no-receipt"))).toEqual({
      ok: true,
    });
  });

  test("rejects ill-formed observations, cases and changed comparison outcomes", () => {
    const malformedObservations: unknown[] = [
      null,
      [],
      {},
      { ok: "true" },
      { ok: true, code: "" },
      { ok: true, code: 3 },
      { ok: true, rendered: 7 },
      { ok: false, unsupported: "yes" },
      { ok: true, extra: "field" },
    ];
    for (const value of malformedObservations) {
      expect(() => validateWireObservation(value)).toThrow();
    }
    expect(() => observeWireCase(null)).toThrow();
    expect(() => observeWireCase({ family: "unknown", wire: "{}" })).toThrow();
    expect(() => observeWireCase({ family: "answer", wire: "{" })).toThrow();
    expect(() => observeWireCase({ family: "answer", wire: {} })).toThrow();

    const answerOne = caseById("answer-one");
    expect(compareObservation(answerOne, { ok: true })).toEqual([]);
    expect(compareObservation(answerOne, { ok: false, code: "x" }).join(" ")).toContain("ok");
    const answerFour = caseById("answer-four");
    expect(
      compareObservation(answerFour, { ok: false, code: "calls_composition_invalid" }).join(" "),
    ).toContain("code");
    const fence = caseById("fence-open-escape");
    expect(compareObservation(fence, { ok: true, rendered: "changed" }).join(" ")).toContain(
      "rendered",
    );
  });
});
