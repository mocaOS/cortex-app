/**
 * p99 wire-case loader negative controls.
 *
 * Independent consumer of `loadWireCases`, the public answer validator and
 * the public recall-restriction receipt helper. A matched valid corpus is
 * accepted while raw wire bytes and expectations are preserved. Corrupt
 * corpora throw, a changed recall bound is caught by the answer validator,
 * and an omitted restriction receipt is caught by the receipt helper.
 */
import { describe, expect, test } from "bun:test";

import {
  RECALL_RESTRICTION_RECEIPT_SCHEMA,
  recallRestrictionReceiptMatches,
  requestedRecallRestrictionFields,
} from "../../../packages/core/src/source-filter.ts";
import { validateCortexAnswer } from "../../../packages/sdk/src/answer-contract.ts";
import { loadWireCases } from "../src/p99-wire.ts";

type WireCase = {
  id: string;
  family: "answer" | "fence" | "resolution" | "restrictions";
  wire: string;
  expected: { ok: boolean; code?: string; rendered?: string };
};

type WireCorpus = { schema: string; cases: WireCase[] };

function answerWire(recall: string): string {
  return `{"schema":"cortex/answer@1","instruction":false,"outcome":"supported","stop":"covered","claims":[{"text":"Atlas maintenance is Monday.","support":["s1"]}],"sources":[{"ref":"s1","scopeId":"scope:atlas","evidenceId":"ev-atlas","revision":"rev-1","quote":"Atlas maintenance is Monday.","locator":{"unit":"utf8_byte","start":0,"end":28},"validAt":1700000000000,"recordedAt":1700000001000}],"missing":[],"calls":{"recall":${recall},"composition":0}}`;
}

const EMPTY_SUPPORT_WIRE =
  '{"schema":"cortex/answer@1","instruction":false,"outcome":"supported","stop":"covered","claims":[],"sources":[],"missing":[],"calls":{"recall":1,"composition":0}}';
const OMITTED_RECEIPT_WIRE =
  '{"status":"ok","items":[],"request":{"labels":{"all":{"team":"ops"}}}}';
const FULL_RECEIPT_WIRE =
  '{"status":"ok","items":[],"recallRestrictions":{"schema":"cortex/recall-restrictions@1","fields":["labels"]}}';

function baseCorpus(): WireCorpus {
  const cases: WireCase[] = [
    { id: "answer-one", family: "answer", wire: answerWire("1"), expected: { ok: true } },
    {
      id: "answer-float-one",
      family: "answer",
      wire: answerWire("1.0"),
      expected: { ok: true },
    },
    {
      id: "answer-empty-support",
      family: "answer",
      wire: EMPTY_SUPPORT_WIRE,
      expected: { ok: false, code: "no_claims" },
    },
    {
      id: "answer-four",
      family: "answer",
      wire: answerWire("4"),
      expected: { ok: false, code: "calls_recall_invalid" },
    },
    {
      id: "restrictions-omitted-receipt",
      family: "restrictions",
      wire: OMITTED_RECEIPT_WIRE,
      expected: { ok: false, code: "recall.unsupported" },
    },
    {
      id: "restrictions-full-receipt",
      family: "restrictions",
      wire: FULL_RECEIPT_WIRE,
      expected: { ok: true },
    },
  ];
  for (let index = 1; index <= 16; index += 1) {
    const suffix = String(index).padStart(2, "0");
    cases.push({
      id: `answer-extra-${suffix}`,
      family: "answer",
      wire: answerWire("1"),
      expected: { ok: true },
    });
  }
  for (let index = 1; index <= 10; index += 1) {
    const suffix = String(index).padStart(2, "0");
    cases.push({
      id: `fence-extra-${suffix}`,
      family: "fence",
      wire: `{"vector":"fence-${suffix}"}`,
      expected: { ok: true },
    });
    cases.push({
      id: `resolution-extra-${suffix}`,
      family: "resolution",
      wire: `{"vector":"resolution-${suffix}"}`,
      expected: { ok: true },
    });
  }
  for (let index = 1; index <= 12; index += 1) {
    const suffix = String(index).padStart(2, "0");
    cases.push({
      id: `restrictions-extra-${suffix}`,
      family: "restrictions",
      wire: `{"vector":"restrictions-${suffix}"}`,
      expected: { ok: true },
    });
  }
  return { schema: "cortex/wire-cases@1", cases };
}

function corpusText(corpus: WireCorpus): string {
  return JSON.stringify(corpus);
}

function cloneCorpus(): WireCorpus {
  return JSON.parse(corpusText(baseCorpus())) as WireCorpus;
}

function loadCases(text: string): WireCase[] {
  return loadWireCases(text) as unknown as WireCase[];
}

function expectThrow(text: string): void {
  expect(() => loadWireCases(text)).toThrow();
}

function caseById(cases: readonly WireCase[], id: string): WireCase {
  const found = cases.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`missing case ${id}`);
  return found;
}

describe("p99 wire-case loader negative controls", () => {
  test("matched valid corpus loads and preserves raw wire bytes and expectations", () => {
    const cases = loadCases(corpusText(baseCorpus()));
    expect(cases).toHaveLength(54);
    const ids = cases.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ["answer-one", "answer-float-one", "answer-empty-support", "answer-four"]) {
      expect(ids).toContain(id);
    }
    expect(caseById(cases, "answer-one").wire).toBe(answerWire("1"));
    expect(caseById(cases, "answer-float-one").wire).toBe(answerWire("1.0"));
    expect(caseById(cases, "answer-four").wire).toBe(answerWire("4"));
    expect(caseById(cases, "answer-four").expected).toEqual({
      ok: false,
      code: "calls_recall_invalid",
    });
    expect(caseById(cases, "answer-empty-support").expected.ok).toBe(false);
    expect(caseById(cases, "restrictions-omitted-receipt").wire).toBe(OMITTED_RECEIPT_WIRE);
    expect(caseById(cases, "restrictions-omitted-receipt").expected).toEqual({
      ok: false,
      code: "recall.unsupported",
    });
    expect(caseById(cases, "restrictions-full-receipt").expected).toEqual({ ok: true });
  });

  test("rejects duplicate case id", () => {
    const corpus = cloneCorpus();
    const duplicate = corpus.cases.find((entry) => entry.id === "answer-four");
    if (duplicate === undefined) throw new Error("missing answer-four");
    corpus.cases.push({ ...duplicate });
    expectThrow(corpusText(corpus));
  });

  test("rejects invalid wire syntax, non-string wire and malformed corpus JSON", () => {
    const syntax = cloneCorpus();
    syntax.cases[0]!.wire = "{";
    expectThrow(corpusText(syntax));
    const nonString = cloneCorpus();
    (nonString.cases[0] as unknown as { wire: unknown }).wire = { calls: 1 };
    expectThrow(corpusText(nonString));
    expectThrow("{");
  });

  test("rejects absent, non-object or non-boolean expected.ok", () => {
    const absent = cloneCorpus();
    delete (absent.cases[0]!.expected as { ok?: boolean }).ok;
    expectThrow(corpusText(absent));
    const nonBoolean = cloneCorpus();
    (nonBoolean.cases[0]!.expected as unknown as { ok: unknown }).ok = "false";
    expectThrow(corpusText(nonBoolean));
    const missingExpected = cloneCorpus();
    (missingExpected.cases[0] as unknown as { expected?: unknown }).expected = undefined;
    expectThrow(corpusText(missingExpected));
    const omitted = cloneCorpus();
    const omittedCase = omitted.cases.find((entry) => entry.id === "restrictions-omitted-receipt");
    if (omittedCase === undefined) throw new Error("missing restrictions-omitted-receipt");
    omittedCase.expected = { code: "recall.unsupported" } as unknown as WireCase["expected"];
    expectThrow(corpusText(omitted));
  });

  test("rejects wrong schema, non-array cases and unknown family", () => {
    const wrongSchema = cloneCorpus();
    wrongSchema.schema = "cortex/wire-cases@0";
    expectThrow(corpusText(wrongSchema));
    expectThrow(JSON.stringify({ schema: "cortex/wire-cases@1", cases: {} }));
    const unknownFamily = cloneCorpus();
    (unknownFamily.cases[0] as unknown as { family: string }).family = "other";
    expectThrow(corpusText(unknownFamily));
  });

  test("catches one changed bound: recall four rejected while recall three control passes", () => {
    const cases = loadCases(corpusText(baseCorpus()));
    const four = validateCortexAnswer(JSON.parse(caseById(cases, "answer-four").wire));
    expect(four.ok).toBe(false);
    expect(four.errors).toContain("calls_recall_invalid");

    const control = JSON.parse(caseById(cases, "answer-one").wire) as {
      calls: { recall: number; composition: number };
    };
    control.calls.recall = 3;
    expect(validateCortexAnswer(control)).toEqual({ ok: true, errors: [] });
  });

  test("catches one omitted restriction receipt with matched receipt control", () => {
    const requested = requestedRecallRestrictionFields({
      labels: { all: { team: "ops" } },
    });
    expect(requested).toEqual(["labels"]);
    expect(recallRestrictionReceiptMatches(requested, JSON.parse(OMITTED_RECEIPT_WIRE))).toBe(false);
    expect(
      recallRestrictionReceiptMatches(requested, {
        recallRestrictions: { schema: RECALL_RESTRICTION_RECEIPT_SCHEMA, fields: [] },
      }),
    ).toBe(false);
    expect(recallRestrictionReceiptMatches(requested, JSON.parse(FULL_RECEIPT_WIRE))).toBe(true);
  });
});
