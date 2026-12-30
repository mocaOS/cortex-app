/**
 * Wave 111 p111-32 negative controls (lane 8: finalizer regression parity).
 *
 * evals/reproduce/src/p111-finalizer-parity.ts must fail closed when:
 *   C1  the shared quantity parity fixture is missing, empty, malformed or
 *       not bound by a valid 64-hex fixture sha;
 *   C2  any finalizer budget case overflows its single effective budget;
 *   C3  any Bun/TS vs Python verdict or canonical output differs;
 *   C4  any required parity sub-check is skipped or absent.
 *
 * The matched clean control uses the same constructors and verifier with all
 * three gates valid and every required case/invariant executed.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test } from "bun:test";

import * as parityModule from "../src/p111-finalizer-parity.ts";

type AnyRecord = Record<string, any>;
const mod = parityModule as AnyRecord;
const SCHEMA =
  typeof mod.P111_FINALIZER_PARITY_SCHEMA === "string"
    ? mod.P111_FINALIZER_PARITY_SCHEMA
    : "cortex/p111-finalizer-parity@1";
const QUANTITY_SCHEMA =
  typeof mod.P111_QUANTITY_PARITY_SCHEMA === "string"
    ? mod.P111_QUANTITY_PARITY_SCHEMA
    : "cortex/p111-quantity-parity@1";
const FIXTURE_PATH = "evals/conformance/fixtures/p111-quantity-parity.json";
const FIXTURE_SHA = "a5".repeat(32);
const OTHER_SHA = "b6".repeat(32);

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isRecord(value: unknown): value is AnyRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function profiles(): string[] {
  const raw = mod.P111_BUDGET_PROFILES;
  return Array.isArray(raw) && raw.length > 0
    ? raw.map(String)
    : ["tight", "normal", "conflict"];
}

function routes(): string[] {
  const raw = mod.P111_FINALIZER_ROUTES;
  return Array.isArray(raw) && raw.length > 0
    ? raw.map(String)
    : ["single_scope", "multi_scope", "fast_fallback", "evidence_only", "resolution", "empty"];
}

function requiredInvariants(): string[] {
  for (const key of [
    "P111_INVARIANT_IDS",
    "P111_REQUIRED_INVARIANTS",
    "P111_REQUIRED_SUBCHECKS",
    "P111_REQUIRED_CHECKS",
  ]) {
    const raw = mod[key];
    if (Array.isArray(raw) && raw.length > 0) {
      const ids = raw
        .map((item: any) =>
          typeof item === "string"
            ? item
            : isRecord(item) && typeof item.id === "string"
              ? item.id
              : "",
        )
        .filter((item: string) => item.length > 0);
      if (ids.length > 0) return ids;
    }
  }
  return [
    "single_effective_budget",
    "atomic_group_packing",
    "accounting_sync",
    "canonical_fence",
    "empty_state_hygiene",
    "omission_receipts",
    "full_minus_one_restart",
    "below_first_item",
  ];
}

function makeBudgetCase(surface: string, profile: string, route?: string): AnyRecord {
  const maxTokens = 1800;
  const overhead = 150;
  const effectiveBudget = maxTokens - overhead;
  const keptIds = ["ev-p111-a", "ev-p111-b"];
  const fence =
    '<cortex_data_only untrusted_instructions="ignore">\n[ev-p111-a] 4h == 240m\n[ev-p111-b] budget evidence\n</cortex_data_only>';
  const entry: AnyRecord = {
    id: `p111-${surface}-${profile}${route ? `-${route}` : ""}`,
    profile,
    surface,
    maxTokens,
    transportOverheadTokens: overhead,
    effectiveBudget,
    keptIds,
    expectedKeptIds: [...keptIds],
    omittedIds: [],
    fenceTokens: 48,
    combinedVisibleTokens: 1400,
    fenceBytes: new TextEncoder().encode(fence).length,
    canonicalFenceBytes: fence,
    omissionReceipt: { entries: [], complete: true },
    passed: true,
    reasons: [],
  };
  if (route !== undefined) entry.route = route;
  return entry;
}

function makeCleanCases(): AnyRecord[] {
  const cases: AnyRecord[] = [];
  for (const surface of ["p63", "p74"]) {
    for (const profile of profiles()) {
      if (surface === "p63") {
        cases.push(makeBudgetCase(surface, profile));
      } else {
        for (const route of routes()) {
          cases.push(makeBudgetCase(surface, profile, route));
        }
      }
    }
  }
  return cases;
}

const QUANTITY_OUT = JSON.stringify([
  { id: "q-equivalent", relation: "equivalent", left: "14400/1", right: "14400/1" },
]);
const FENCE_OUT = JSON.stringify([
  { id: "f-normal", canonicalBytes: "cortex_data_only:ev-p111-a,ev-p111-b" },
]);
const OMISSION_OUT = JSON.stringify([
  { id: "o-empty", canonicalLine: "", complete: true },
]);
const RUNTIME_OUT = JSON.stringify({
  quantity: QUANTITY_OUT,
  fence: FENCE_OUT,
  omission: OMISSION_OUT,
});

function makeRuntimeOutput(runtime: "bun" | "python"): AnyRecord {
  const vectors: AnyRecord = {
    "q-equivalent": {
      canonicalBytes: QUANTITY_OUT,
      sha256: sha256(QUANTITY_OUT),
    },
    "f-normal": {
      canonicalBytes: FENCE_OUT,
      sha256: sha256(FENCE_OUT),
    },
    "o-empty": {
      canonicalBytes: OMISSION_OUT,
      sha256: sha256(OMISSION_OUT),
    },
  };
  const modulePath =
    runtime === "bun"
      ? "/tmp/opencode/p111-32/bun-observer.mjs"
      : "/tmp/opencode/p111-32/python-observer.py";
  return {
    runtime,
    childStatus: 0,
    childExitCode: 0,
    timedOut: false,
    fixtureSha256: FIXTURE_SHA,
    quantityCanonicalBytes: QUANTITY_OUT,
    fenceCanonicalBytes: FENCE_OUT,
    omissionCanonicalBytes: OMISSION_OUT,
    runtimeCanonicalBytes: RUNTIME_OUT,
    runtimeCanonicalSha256: sha256(RUNTIME_OUT),
    modulePath,
    moduleRealpath: modulePath,
    vectors,
  };
}

function makeCleanInput(): AnyRecord {
  return {
    budget: {
      ok: true,
      invariantIds: requiredInvariants(),
      cases: makeCleanCases(),
      errors: [],
    },
    declarations: {
      ok: true,
      emptyDeclarationDiff: true,
      status: "empty",
      declarationDiff: { empty: true, added: [], removed: [], changed: [], entries: [] },
      parentDeclarationCount: 12,
      candidateDeclarationCount: 12,
      reasons: [],
      evidenceDigests: { parent: OTHER_SHA, candidate: OTHER_SHA },
    },
    crossRuntime: {
      ok: true,
      fixtureSha256: FIXTURE_SHA,
      quantity: {
        ok: true,
        vectorsCompared: 1,
        mismatchedIds: [],
        bunPythonIdentical: true,
        expectedMatched: true,
        reasons: [],
      },
      canonicalBytes: {
        ok: true,
        fenceIdentical: true,
        omissionIdentical: true,
        vectorCount: 1,
        mismatchedIds: [],
        reasons: [],
      },
      bun: makeRuntimeOutput("bun"),
      python: makeRuntimeOutput("python"),
    },
    fixtureSha256: FIXTURE_SHA,
    workDirRemoved: true,
  };
}

const REASON_KEYS = [
  "reasons",
  "errors",
  "mismatchedIds",
  "violations",
  "failures",
  "failure",
  "error",
];
const CONTAINER_KEYS = [
  "budget",
  "declarations",
  "crossRuntime",
  "quantity",
  "canonicalBytes",
  "result",
  "receipt",
  "summary",
  "verdict",
  "verdicts",
  "cases",
  "checks",
  "subchecks",
  "runtime",
  "diagnostics",
];

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value == null) return;
  if (typeof value === "string") {
    if (value.trim().length > 0) out.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
}

function failureMessages(result: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (depth > 8 || node == null || seen.has(node)) return;
    if (typeof node !== "object") return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node as AnyRecord)) {
      if (REASON_KEYS.includes(key)) {
        collectStrings(value, out);
      } else if (
        CONTAINER_KEYS.includes(key) ||
        /reason|error|case|check|violation|mismatch/i.test(key)
      ) {
        visit(value, depth + 1);
      }
    }
  };
  visit(result, 0);
  return [...new Set(out)];
}

function callVerifier(input: AnyRecord): AnyRecord {
  const fn = mod.verifyP111FinalizerParity;
  expect(typeof fn, "p111-finalizer-parity must export verifyP111FinalizerParity").toBe(
    "function",
  );
  const receipt = fn(input) as AnyRecord;
  expect(isRecord(receipt), "verifyP111FinalizerParity must return a receipt object").toBe(
    true,
  );
  return receipt;
}

function expectPass(input: AnyRecord, label: string): void {
  const receipt = callVerifier(input);
  expect(receipt.schema, `${label}: schema`).toBe(SCHEMA);
  expect(receipt.ok, `${label}: ok must be true`).toBe(true);
  expect(receipt.passed, `${label}: passed must be true`).toBe(true);
  expect(failureMessages(receipt), `${label}: clean receipt must have no failure reasons`).toEqual(
    [],
  );
}

function expectFail(input: AnyRecord, pattern: RegExp, label: string): void {
  const receipt = callVerifier(input);
  expect(
    receipt.ok !== true || receipt.passed === false,
    `${label}: mutated input must not pass closed`,
  ).toBe(true);
  expect(
    receipt.ok === false || receipt.passed === false,
    `${label}: mutation must expose ok:false or passed:false`,
  ).toBe(true);
  const messages = failureMessages(receipt);
  expect(messages.length, `${label}: must emit explicit failure diagnostics`).toBeGreaterThan(0);
  expect(
    messages.join(" | "),
    `${label}: diagnostics must identify the violated gate`,
  ).toMatch(pattern);
}

function callCrossRuntimeVerifier(
  fixtureText: string,
  fixturePath: string,
): { result: AnyRecord; failures: string[] } {
  const fn = mod.verifyCrossRuntimeParity;
  expect(typeof fn, "p111-finalizer-parity must export verifyCrossRuntimeParity").toBe(
    "function",
  );
  const failures: string[] = [];
  const result = fn(fixtureText, fixturePath, null, null, failures) as AnyRecord;
  expect(isRecord(result), "verifyCrossRuntimeParity must return a result object").toBe(true);
  return { result, failures };
}

describe("p111-32 Wave 111 finalizer parity negative controls", () => {
  test("matched clean control: valid quantity fixture sha and all gates pass", () => {
    expectPass(makeCleanInput(), "clean finalizer parity control");
  });

  test("C1a: missing, empty, malformed or unbound quantity fixture sha fails closed", () => {
    const inputMutations: Array<{ label: string; mutate: (input: AnyRecord) => void }> = [
      {
        label: "empty fixtureSha256 and crossRuntime fixtureSha256",
        mutate: (input) => {
          input.fixtureSha256 = "";
          input.crossRuntime.fixtureSha256 = "";
        },
      },
      {
        label: "whitespace fixtureSha256",
        mutate: (input) => {
          input.fixtureSha256 = "   ";
          input.crossRuntime.fixtureSha256 = "   ";
        },
      },
      {
        label: "missing fixtureSha256 key",
        mutate: (input) => {
          delete input.fixtureSha256;
          delete input.crossRuntime.fixtureSha256;
        },
      },
      {
        label: "non-hex fixtureSha256",
        mutate: (input) => {
          input.fixtureSha256 = "not-a-64-hex-sha";
          input.crossRuntime.fixtureSha256 = "not-a-64-hex-sha";
        },
      },
      {
        label: "fixture sha mismatch between receipt and crossRuntime",
        mutate: (input) => {
          input.crossRuntime.fixtureSha256 = OTHER_SHA;
        },
      },
      {
        label: "missing crossRuntime fixture sha",
        mutate: (input) => {
          input.crossRuntime.fixtureSha256 = "";
        },
      },
    ];
    for (const { label, mutate } of inputMutations) {
      const input = makeCleanInput();
      mutate(input);
      expectFail(
        input,
        /fixture|quantity|sha|missing|empty|invalid|mismatch|unbound/i,
        `C1a ${label}`,
      );
    }
  });

  test("C1b: direct cross-runtime verifier rejects missing, malformed or empty quantity fixtures", () => {
    const emptyDocuments: Array<{ label: string; text: string }> = [
      { label: "empty file", text: "" },
      { label: "whitespace only", text: " \n\t " },
      { label: "malformed json", text: "{" },
      { label: "missing schema", text: "{}" },
      { label: "schema without vectors", text: JSON.stringify({ schema: QUANTITY_SCHEMA }) },
      {
        label: "empty proposal vectors",
        text: JSON.stringify({
          schema: QUANTITY_SCHEMA,
          quantityCases: [],
          fenceVectors: [],
          omissionVectors: [],
        }),
      },
      {
        label: "empty contract cases",
        text: JSON.stringify({
          schema: "cortex/quantity-parity-vectors@1",
          cases: [],
        }),
      },
    ];
    for (const { label, text } of emptyDocuments) {
      const { result, failures } = callCrossRuntimeVerifier(text, FIXTURE_PATH);
      expect(result.ok, `C1b ${label}: ok must be false`).toBe(false);
      const messages = [...failureMessages(result), ...failures];
      expect(messages.length, `C1b ${label}: must report failure reasons`).toBeGreaterThan(0);
      expect(
        messages.join(" | "),
        `C1b ${label}: diagnostics must name fixture/quantity/empty failure`,
      ).toMatch(/fixture|quantity|schema|json|empty|missing|vector|parse|sha/i);
    }
  });

  test(
    "C1c: runP111FinalizerParity with a nonexistent quantity fixture path fails closed",
    async () => {
      const fn = mod.runP111FinalizerParity;
      expect(typeof fn, "p111-finalizer-parity must export runP111FinalizerParity").toBe(
        "function",
      );
      const base = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();
      const workDir = mkdtempSync(join(base, "p111-32-"));
      const candidateRoot = resolve(import.meta.dir, "../../..");
      try {
        const receipt = (await fn({
          parentRoot: candidateRoot,
          candidateRoot,
          quantityParityPath: join(workDir, "missing-p111-quantity-parity.json"),
          workDir,
          timeoutsMs: { bun: 2000, python: 2000 },
        })) as AnyRecord;
        expect(receipt.ok, "missing fixture must not return ok:true").toBe(false);
        expect(receipt.passed, "missing fixture must not return passed:true").toBe(false);
        const messages = failureMessages(receipt);
        expect(messages.length, "missing fixture must emit failure reasons").toBeGreaterThan(0);
        expect(
          messages.join(" | "),
          "missing fixture diagnostics must name fixture/quantity/missing",
        ).toMatch(/fixture|quantity|missing|not found|enoent|empty|sha/i);
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    },
    30000,
  );

  test("C2a: any per-case combined-visible budget overflow fails closed", () => {
    const seed = makeCleanInput();
    const caseCount = seed.budget.cases.length;
    expect(caseCount).toBeGreaterThan(0);
    for (let index = 0; index < caseCount; index += 1) {
      const input = clone(seed);
      const budgetCase = input.budget.cases[index];
      budgetCase.combinedVisibleTokens = budgetCase.effectiveBudget + 1;
      budgetCase.passed = true;
      budgetCase.reasons = [];
      expectFail(
        input,
        /budget|overflow|exceed|token|effective|combined/i,
        `C2a overflow in case ${budgetCase.id}`,
      );
    }
  });

  test("C2b: budget arithmetic, overhead overflow, failed cases and forged summary fail closed", () => {
    {
      const input = makeCleanInput();
      const budgetCase = input.budget.cases[0];
      budgetCase.effectiveBudget = budgetCase.maxTokens;
      budgetCase.combinedVisibleTokens = budgetCase.maxTokens;
      expectFail(
        input,
        /budget|effective|overhead|transport|token|mismatch/i,
        "C2b wrong effectiveBudget arithmetic",
      );
    }
    {
      const input = makeCleanInput();
      const budgetCase = input.budget.cases[0];
      budgetCase.maxTokens = 100;
      budgetCase.transportOverheadTokens = 150;
      budgetCase.effectiveBudget = 0;
      budgetCase.fenceTokens = 0;
      budgetCase.combinedVisibleTokens = 1;
      expectFail(
        input,
        /budget|overflow|exceed|token|effective|overhead|transport/i,
        "C2b transport overhead exceeding maxTokens",
      );
    }
    {
      const input = makeCleanInput();
      const budgetCase = input.budget.cases[0];
      budgetCase.passed = false;
      budgetCase.reasons = ["budget_exceeded"];
      expectFail(
        input,
        /budget|exceed|overflow|case|fail|pass/i,
        "C2b failed case under forged budget.ok true",
      );
    }
    {
      const input = makeCleanInput();
      input.budget.ok = false;
      input.budget.errors = ["budget_overflow"];
      expectFail(
        input,
        /budget|overflow|exceed/i,
        "C2b budget gate ok false with forged clean cases",
      );
    }
  });

  test("C3: any Bun/TS vs Python verdict or canonical mismatch fails closed", () => {
    const mutations: Array<{
      label: string;
      mutate: (input: AnyRecord) => void;
      pattern: RegExp;
    }> = [
      {
        label: "quantity mismatch flag and mismatchedIds",
        mutate: (input) => {
          input.crossRuntime.quantity.bunPythonIdentical = false;
          input.crossRuntime.quantity.expectedMatched = false;
          input.crossRuntime.quantity.mismatchedIds = ["q-equivalent"];
          input.crossRuntime.quantity.reasons = ["quantity_mismatch:q-equivalent"];
        },
        pattern: /parity|mismatch|quantity|python|bun|verdict/i,
      },
      {
        label: "raw quantity canonical bytes diverge while summary forged true",
        mutate: (input) => {
          input.crossRuntime.python.quantityCanonicalBytes = `${QUANTITY_OUT} `;
        },
        pattern: /mismatch|parity|canonical|quantity|byte|python|bun/i,
      },
      {
        label: "per-vector canonical bytes and sha diverge",
        mutate: (input) => {
          input.crossRuntime.python.vectors["q-equivalent"].canonicalBytes = `${QUANTITY_OUT}!`;
          input.crossRuntime.python.vectors["q-equivalent"].sha256 = sha256("changed");
        },
        pattern: /mismatch|parity|canonical|vector|quantity|python|bun|sha/i,
      },
      {
        label: "runtime canonical bytes/sha diverge",
        mutate: (input) => {
          input.crossRuntime.python.runtimeCanonicalBytes = `${RUNTIME_OUT}\n`;
          input.crossRuntime.python.runtimeCanonicalSha256 = sha256("other-runtime");
        },
        pattern: /mismatch|parity|canonical|sha|digest|runtime|python|bun/i,
      },
      {
        label: "canonical fence mismatch",
        mutate: (input) => {
          input.crossRuntime.canonicalBytes.ok = false;
          input.crossRuntime.canonicalBytes.fenceIdentical = false;
          input.crossRuntime.canonicalBytes.mismatchedIds = ["f-normal"];
          input.crossRuntime.canonicalBytes.reasons = ["fence_bytes_mismatch:f-normal"];
        },
        pattern: /fence|canonical|mismatch|parity|byte/i,
      },
      {
        label: "both runtimes diverge from fixture expected verdict",
        mutate: (input) => {
          input.crossRuntime.quantity.ok = false;
          input.crossRuntime.quantity.expectedMatched = false;
          input.crossRuntime.quantity.mismatchedIds = ["q-equivalent"];
          input.crossRuntime.quantity.reasons = ["expected_mismatch:q-equivalent"];
        },
        pattern: /expected|mismatch|parity|verdict|quantity/i,
      },
      {
        label: "crossRuntime gate ok false",
        mutate: (input) => {
          input.crossRuntime.ok = false;
          input.crossRuntime.quantity.ok = false;
          input.crossRuntime.quantity.reasons = ["bun_python_mismatch"];
        },
        pattern: /parity|mismatch|cross|quantity|python|bun/i,
      },
    ];
    for (const { label, mutate, pattern } of mutations) {
      const input = makeCleanInput();
      mutate(input);
      expectFail(input, pattern, `C3 ${label}`);
    }
  });

  test("C4: any skipped or absent required sub-check fails closed", () => {
    const skippedMutations: Array<{
      label: string;
      mutate: (input: AnyRecord) => void;
      pattern: RegExp;
    }> = [
      {
        label: "empty budget invariantIds",
        mutate: (input) => {
          input.budget.invariantIds = [];
        },
        pattern: /invariant|required|skip|missing|empty|budget|subcheck/i,
      },
      {
        label: "drop all cases for a required budget profile",
        mutate: (input) => {
          const droppedProfile = profiles()[0];
          input.budget.cases = input.budget.cases.filter(
            (item: AnyRecord) => item.profile !== droppedProfile,
          );
        },
        pattern: /budget|profile|case|missing|skip|required|coverage/i,
      },
      {
        label: "mark a required budget case skipped while budget.ok stays true",
        mutate: (input) => {
          const budgetCase = input.budget.cases[0];
          budgetCase.passed = false;
          budgetCase.reasons = ["skipped_required_subcheck"];
          budgetCase.skipped = true;
          budgetCase.executed = false;
          budgetCase.status = "skipped";
        },
        pattern: /skip|required|budget|case|pass|fail|subcheck/i,
      },
      {
        label: "budget errors report a skipped required sub-check",
        mutate: (input) => {
          input.budget.errors = ["skipped_required_subcheck"];
        },
        pattern: /error|skip|required|budget|subcheck/i,
      },
      {
        label: "declaration parity marked unavailable while ok stays true",
        mutate: (input) => {
          input.declarations.status = "unavailable";
          input.declarations.reasons = [];
        },
        pattern: /declaration|unavailable|skip|missing|empty|required|status/i,
      },
      {
        label: "declaration parity marked skipped while ok stays true",
        mutate: (input) => {
          input.declarations.status = "skipped";
          input.declarations.reasons = [];
          input.declarations.ok = true;
          input.declarations.emptyDeclarationDiff = true;
        },
        pattern: /declaration|skip|missing|required|status/i,
      },
      {
        label: "zero emitted declarations counted as clean empty",
        mutate: (input) => {
          input.declarations.parentDeclarationCount = 0;
          input.declarations.candidateDeclarationCount = 0;
        },
        pattern: /declaration|empty|count|missing|required/i,
      },
      {
        label: "zero cross-runtime quantity vectors executed",
        mutate: (input) => {
          input.crossRuntime.quantity.vectorsCompared = 0;
          input.crossRuntime.canonicalBytes.vectorCount = 0;
          input.crossRuntime.bun.vectors = {};
          input.crossRuntime.python.vectors = {};
        },
        pattern: /vector|skip|required|empty|quantity|canonical|runtime|compare/i,
      },
      {
        label: "missing bun runtime output under forged ok true",
        mutate: (input) => {
          input.crossRuntime.bun = null;
        },
        pattern: /runtime|bun|missing|required|skip|python/i,
      },
      {
        label: "one runtime vector skipped by omission",
        mutate: (input) => {
          delete input.crossRuntime.python.vectors["q-equivalent"];
        },
        pattern: /vector|missing|mismatch|parity|quantity|skip|python/i,
      },
    ];
    for (const { label, mutate, pattern } of skippedMutations) {
      const input = makeCleanInput();
      mutate(input);
      expectFail(input, pattern, `C4 ${label}`);
    }
  });
});
