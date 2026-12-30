import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { RecallResponse } from "../src/index.ts";
import { validateCortexAnswer } from "../src/answer-contract.ts";
import { runAnswerSession } from "../src/answer-session.ts";

const SDK_PYTHON = resolve(import.meta.dir, "../../sdk-python");
const CORPUS_PATH = resolve(
  import.meta.dir,
  "../../../evals/conformance/fixtures/p99-wire.json",
);

const PY_VALIDATE_SCRIPT = String.raw`
import json, sys
sys.path.insert(0, sys.argv[1])
from cortex_memory import validate_cortex_answer
wires = json.load(sys.stdin)
results = [validate_cortex_answer(json.loads(wire)) for wire in wires]
json.dump(results, sys.stdout)
`;

function validatePython(wires: readonly string[]): Array<{ ok: boolean; errors: string[] }> {
  const run = spawnSync("python3", ["-B", "-c", PY_VALIDATE_SCRIPT, SDK_PYTHON], {
    input: JSON.stringify(wires),
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  expect(run.stderr).toBe("");
  expect(run.status).toBe(0);
  return JSON.parse(String(run.stdout)) as Array<{ ok: boolean; errors: string[] }>;
}

function validateBoth(wire: string): {
  ts: { ok: boolean; errors: string[] };
  py: { ok: boolean; errors: string[] };
} {
  const ts = validateCortexAnswer(JSON.parse(wire));
  const [py] = validatePython([wire]);
  if (py === undefined) throw new Error("python validator returned no result");
  return { ts, py };
}

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const SCOPE = "board";
const QUERY = "board approved argo merger";
const CONTENT_A = "Board approved the Argo merger.";
const CONTENT_B = "Board rejected the Argo merger.";

type RecallItem = RecallResponse["items"][number];

function belief(
  id: string,
  content: string,
  extra: Record<string, unknown> = {},
): RecallItem {
  return {
    id,
    type: "belief",
    scopeId: SCOPE,
    score: 1,
    content,
    instruction: false,
    contentHash: (id.length % 2 === 0 ? "a" : "b").repeat(64),
    integrity: "verified_internal",
    recordedAt: NOW,
    validAt: NOW,
    kind: "fact",
    claimKey: "argo.merger",
    standing: "contested",
    ...extra,
  } as unknown as RecallItem;
}

function opposingAlternative(id: string, content: string) {
  return {
    beliefId: id,
    content,
    standing: "contested",
    authorPrincipalId: `agent:${id}`,
  };
}

function recallResponse(items: RecallItem[]): RecallResponse {
  return {
    status: items.length > 0 ? "ok" : "nothing_known",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    stats: {
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      fts: { candidates: items.length, bestScore: items.length > 0 ? 1 : 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained: items.length === 0,
      elapsedMs: 0,
    },
  } as unknown as RecallResponse;
}

const estimateTokens = (text: string): number => Math.max(1, Math.ceil(text.length / 4));
const mainSideCost = estimateTokens(CONTENT_A) + estimateTokens(CONTENT_A);
const opposingSideCost = estimateTokens(CONTENT_B) + estimateTokens(CONTENT_B);

type SessionAnswer = Awaited<ReturnType<typeof runAnswerSession>>;

function assertIncomplete(answer: SessionAnswer): void {
  expect(["partial", "unknown"]).toContain(answer.outcome);
  expect(answer.stop).not.toBe("covered");
  expect(answer.stop).not.toBe("contested");
  expect([
    "missing_authority",
    "budget_exhausted",
    "no_gain",
    "repeated_support",
  ]).toContain(answer.stop);
  expect(answer.alternatives ?? []).toHaveLength(0);
  expect(validateCortexAnswer(answer).ok).toBe(true);
  const normalizedClaims = answer.claims.map((claim) =>
    claim.text.trim().replace(/\s+/g, " ").toLowerCase(),
  );
  expect(new Set(normalizedClaims).size).toBe(normalizedClaims.length);
  if (answer.outcome === "partial") expect(answer.missing.length).toBeGreaterThan(0);
}

function assertTwoDistinctContestedSides(answer: SessionAnswer): void {
  expect(answer.outcome).toBe("contested");
  expect(answer.stop).toBe("contested");
  expect(answer.alternatives).toHaveLength(2);
  const alternatives = answer.alternatives ?? [];
  const normalizedTexts = alternatives.map((alt) =>
    alt.text.trim().replace(/\s+/g, " ").toLowerCase(),
  );
  expect(new Set(normalizedTexts).size).toBe(2);
  const supportRefs = alternatives.flatMap((alt) => alt.support);
  expect(new Set(supportRefs).size).toBe(2);
  const byRef = new Map(answer.sources.map((source) => [source.ref, source] as const));
  const quotes = supportRefs.map((ref) => byRef.get(ref)?.quote);
  expect(new Set(quotes)).toEqual(new Set([CONTENT_A, CONTENT_B]));
  for (const alt of alternatives) {
    expect(alt.support.length).toBeGreaterThan(0);
    for (const ref of alt.support) expect(byRef.has(ref)).toBe(true);
  }
  expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });
}

describe("p104-28 conflict proof negative controls", () => {
  test("singleton contested fixture with only a standing side stops incomplete and never clones it", async () => {
    let recalls = 0;
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: async () => {
        recalls += 1;
        return recallResponse([belief("b-approved", CONTENT_A)]);
      },
    });
    expect(recalls).toBeGreaterThanOrEqual(1);
    expect(recalls).toBeLessThanOrEqual(3);
    assertIncomplete(answer);
  });

  test("blank filtered alternative cannot turn a singleton contest into two cloned alternatives", async () => {
    const item = belief("b-approved", CONTENT_A, {
      contestedAlternatives: [
        {
          beliefId: "b-blank",
          content: "   ",
          standing: "contested",
          authorPrincipalId: "agent:b-blank",
        },
      ],
    });
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: async () => recallResponse([item]),
    });
    assertIncomplete(answer);
  });

  test("underpacked budget fitting only one of an anchor-plus-opponent contest stops incomplete", async () => {
    const item = belief("b-approved", CONTENT_A, {
      contestedAlternatives: [opposingAlternative("b-rejected", CONTENT_B)],
    });
    expect(opposingSideCost).toBeGreaterThan(1);
    for (const maxTokens of [mainSideCost, mainSideCost + 1]) {
      expect(maxTokens).toBeLessThan(mainSideCost + opposingSideCost);
      const answer = await runAnswerSession({
        query: QUERY,
        now: () => NOW,
        maxTokens,
        recall: async () => recallResponse([item]),
      });
      assertIncomplete(answer);
    }
  });

  test("underpacked budget fitting only one of two top-level contested items stops incomplete", async () => {
    const items = [
      belief("b-approved", CONTENT_A),
      belief("b-rejected", CONTENT_B),
    ];
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      maxTokens: mainSideCost,
      recall: async () => recallResponse(items),
    });
    assertIncomplete(answer);
  });

  test("matched control: two independently supported opposing sides remain distinct and cited", async () => {
    const item = belief("b-approved", CONTENT_A, {
      contestedAlternatives: [opposingAlternative("b-rejected", CONTENT_B)],
    });
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      maxTokens: 256,
      recall: async () => recallResponse([item]),
    });
    assertTwoDistinctContestedSides(answer);
  });

  test("matched control: two top-level contested items with enough budget remain distinct and cited", async () => {
    const items = [
      belief("b-approved", CONTENT_A),
      belief("b-rejected", CONTENT_B),
    ];
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      maxTokens: 256,
      recall: async () => recallResponse(items),
    });
    assertTwoDistinctContestedSides(answer);
  });

  test("matched control: contest-free singleton is supported once with no alternatives", async () => {
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: async () =>
        recallResponse([belief("b-approved", CONTENT_A, { standing: "accepted" })]),
    });
    expect(answer.outcome).toBe("supported");
    expect(answer.stop).toBe("covered");
    expect(answer.claims).toHaveLength(1);
    expect(answer.sources).toHaveLength(1);
    expect(answer.alternatives ?? []).toHaveLength(0);
    expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });
  });
});

function sourceFor(ref: string, quote: string) {
  return {
    ref,
    scopeId: SCOPE,
    evidenceId: `ev-${ref}`,
    revision: "rev-1",
    quote,
    locator: {
      unit: "utf8_byte" as const,
      start: 0,
      end: new TextEncoder().encode(quote).byteLength,
    },
  };
}

function baseAnswer() {
  return {
    schema: "cortex/answer@1",
    instruction: false,
    outcome: "supported",
    stop: "covered",
    claims: [{ text: CONTENT_A, support: ["s1"] }],
    sources: [sourceFor("s1", CONTENT_A)],
    missing: [],
    calls: { recall: 1, composition: 0 },
  };
}

function answerWithCalls(recall: unknown, composition: unknown) {
  const answer = baseAnswer();
  (answer as { calls: unknown }).calls = { recall, composition };
  return answer;
}

function answerWireWithCalls(recallJson: string, compositionJson: string): string {
  const serialized = JSON.stringify(baseAnswer());
  const target = '"calls":{"recall":1,"composition":0}';
  if (!serialized.includes(target)) throw new Error("base answer calls shape changed");
  return serialized.replace(
    target,
    `"calls":{"recall":${recallJson},"composition":${compositionJson}}`,
  );
}

describe("p104-28 answer-contract TS/Python parity negative controls", () => {
  test("answer-empty-support is rejected identically in TS and Python", () => {
    const wire = JSON.stringify({
      ...baseAnswer(),
      claims: [],
      sources: [],
      missing: [],
      calls: { recall: 0, composition: 0 },
    });
    const { ts, py } = validateBoth(wire);
    expect(ts.ok).toBe(false);
    expect(py.ok).toBe(false);
    expect(ts.errors.length).toBeGreaterThan(0);
    expect(py.errors.length).toBeGreaterThan(0);
    expect(py.errors).toEqual(ts.errors);
  });

  test("boolean, fractional and out-of-range call counts are rejected identically in TS and Python", () => {
    const cases: Array<{ id: string; wire: string; code: string }> = [
      { id: "boolean-recall", wire: JSON.stringify(answerWithCalls(true, 0)), code: "calls_recall_invalid" },
      { id: "boolean-composition", wire: JSON.stringify(answerWithCalls(1, false)), code: "calls_composition_invalid" },
      { id: "fraction-recall", wire: JSON.stringify(answerWithCalls(1.5, 0)), code: "calls_recall_invalid" },
      { id: "fraction-composition", wire: JSON.stringify(answerWithCalls(1, 1.5)), code: "calls_composition_invalid" },
      { id: "recall-four", wire: JSON.stringify(answerWithCalls(4, 0)), code: "calls_recall_invalid" },
      { id: "composition-two", wire: JSON.stringify(answerWithCalls(1, 2)), code: "calls_composition_invalid" },
    ];
    for (const entry of cases) {
      const { ts, py } = validateBoth(entry.wire);
      expect(ts.ok).toBe(false);
      expect(py.ok).toBe(false);
      expect(ts.errors).toContain(entry.code);
      expect(py.errors).toContain(entry.code);
      expect(py.errors).toEqual(ts.errors);
    }
  });

  test("matched controls: exact-bound integers and JSON 1.0/0.0 counts are accepted identically in TS and Python", () => {
    const cases: Array<{ id: string; wire: string }> = [
      { id: "minimum-integers", wire: JSON.stringify(answerWithCalls(0, 0)) },
      { id: "one-recall", wire: JSON.stringify(answerWithCalls(1, 0)) },
      { id: "maximum-integers", wire: JSON.stringify(answerWithCalls(3, 1)) },
      { id: "json-float-one", wire: answerWireWithCalls("1.0", "0") },
      { id: "json-float-zero-composition", wire: answerWireWithCalls("1", "0.0") },
    ];
    for (const entry of cases) {
      const { ts, py } = validateBoth(entry.wire);
      expect(ts).toEqual({ ok: true, errors: [] });
      expect(py).toEqual({ ok: true, errors: [] });
    }
  });

  test("84-case frozen wire corpus: all 26 answer-family verdicts match expected and agree TS/Python", () => {
    const corpus = JSON.parse(readFileSync(CORPUS_PATH, "utf8")) as {
      schema: string;
      cases: Array<{
        id: string;
        family: string;
        wire: string;
        expected: { ok: boolean; code?: string };
      }>;
    };
    expect(corpus.schema).toBe("cortex/wire-cases@1");
    expect(corpus.cases).toHaveLength(84);
    const answerCases = corpus.cases.filter((entry) => entry.family === "answer");
    expect(answerCases).toHaveLength(26);
    const pythonResults = validatePython(answerCases.map((entry) => entry.wire));
    answerCases.forEach((entry, index) => {
      const ts = validateCortexAnswer(JSON.parse(entry.wire));
      const py = pythonResults[index];
      if (py === undefined) throw new Error(`python result missing for ${entry.id}`);
      expect(ts.ok).toBe(entry.expected.ok);
      expect(py.ok).toBe(entry.expected.ok);
      expect(py.ok).toBe(ts.ok);
      if (entry.expected.ok) {
        expect(ts.errors).toEqual([]);
        expect(py.errors).toEqual([]);
      } else {
        expect(ts.errors.length).toBeGreaterThan(0);
        expect(py.errors.length).toBeGreaterThan(0);
        expect(py.errors).toEqual(ts.errors);
        if (entry.expected.code !== undefined) {
          const expectedCode = entry.expected.code;
          const matches = (error: string): boolean =>
            error === expectedCode || error.startsWith(`${expectedCode}:`);
          expect(ts.errors.some(matches)).toBe(true);
          expect(py.errors.some(matches)).toBe(true);
        }
      }
    });
  });
});
