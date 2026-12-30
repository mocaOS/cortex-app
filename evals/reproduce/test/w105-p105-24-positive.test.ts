/**
 * Wave 105 p105-24 independent positive control — reopened answer-world gold
 * recovery at 1,024 and 4,096 token budgets with separated quality stages.
 *
 * The fixture seeds two evidence documents into SQLite, closes the engine, and
 * verifies the store reopens before calling the answer-world evaluator. Each
 * budget row must recover the same matched two-document gold answer with two
 * UTF-8 byte-verified citations while reporting candidate hit, complete
 * support, post-filter recall, final proof survival, and reader decision as
 * distinct stages. A guess-only reader twin proves reader correctness is not
 * collapsed into proof survival.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import { ANSWER_WORLD_SCHEMA, evaluateAnswerWorld } from "../src/p105-answer-world.ts";

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const SCOPE = "scope:p105-24-atlas";
const QUERY = "When is Atlas maintenance and who approved it?";

const DATE_PREFIX = "Prüfnotiz — ";
const DATE_QUOTE = "Atlas maintenance is scheduled for Monday, 2026-12-07.";
const DATE_PARENT =
  `${DATE_PREFIX}${DATE_QUOTE}\n` +
  "Source: facilities calendar. Project Atlas maintenance window.";

const APPROVER_PREFIX = "Genehmigung — ";
const APPROVER_QUOTE =
  "Approved by: Priya Nair, Facilities Lead, for Atlas maintenance (CHG-2041).";
const APPROVER_PARENT =
  `${APPROVER_PREFIX}${APPROVER_QUOTE}\n` +
  "Register: change log. Atlas maintenance approval record.";

const DATE_EVIDENCE_ID = "ev-atlas-schedule";
const APPROVER_EVIDENCE_ID = "ev-atlas-approval";
const GOLD = `${DATE_QUOTE} ${APPROVER_QUOTE}`;
const REQUIRED = [
  { claim: DATE_QUOTE, quote: DATE_QUOTE, evidenceId: DATE_EVIDENCE_ID },
  { claim: APPROVER_QUOTE, quote: APPROVER_QUOTE, evidenceId: APPROVER_EVIDENCE_ID },
] as const;

const PARENTS = new Map<string, string>([
  [DATE_EVIDENCE_ID, DATE_PARENT],
  [APPROVER_EVIDENCE_ID, APPROVER_PARENT],
]);

const QUOTES = new Map<string, string>([
  [DATE_EVIDENCE_ID, DATE_QUOTE],
  [APPROVER_EVIDENCE_ID, APPROVER_QUOTE],
]);

function fixedReader(input: {
  sources: ReadonlyArray<{ ref: string; evidenceId: string; quote: string }>;
}) {
  const refFor = (evidenceId: string): string => {
    const source = input.sources.find((entry) => entry.evidenceId === evidenceId);
    if (!source) throw new Error(`missing delivered source ${evidenceId}`);
    return source.ref;
  };
  return {
    decision: "answer" as const,
    answer: GOLD,
    missing: [] as string[],
    claims: [
      { text: DATE_QUOTE, support: [refFor(DATE_EVIDENCE_ID)] },
      { text: APPROVER_QUOTE, support: [refFor(APPROVER_EVIDENCE_ID)] },
    ],
  };
}

function guessOnlyReader(_input: {
  sources: ReadonlyArray<{ ref: string; evidenceId: string; quote: string }>;
}) {
  return {
    decision: "answer" as const,
    answer: GOLD,
    missing: [] as string[],
    claims: [] as Array<{ text: string; support: string[] }>,
  };
}

function utf8Span(parent: string, quote: string): { start: number; end: number } {
  const charIndex = parent.indexOf(quote);
  if (charIndex < 0) throw new Error(`fixture quote missing from parent: ${quote}`);
  const start = Buffer.byteLength(parent.slice(0, charIndex), "utf8");
  const end = start + Buffer.byteLength(quote, "utf8");
  return { start, end };
}

async function seedStore(dbPath: string): Promise<void> {
  const engine = new CortexEngine({ dbPath, now: () => NOW });
  try {
    const human = generateKeypair("human:p105-24-positive", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { id: SCOPE, name: "p105-24 answer-world positive", kind: "team" },
      human,
    );
    expect(scope.id).toBe(SCOPE);
    const dateEvidence = await engine.recordEvidence(
      {
        scopeId: SCOPE,
        evidenceId: DATE_EVIDENCE_ID,
        content: DATE_PARENT,
        sourceUri: "cortex://p105-24/atlas-schedule",
      },
      human,
    );
    const approverEvidence = await engine.recordEvidence(
      {
        scopeId: SCOPE,
        evidenceId: APPROVER_EVIDENCE_ID,
        content: APPROVER_PARENT,
        sourceUri: "cortex://p105-24/atlas-approval",
      },
      human,
    );
    expect(dateEvidence.id).toBe(DATE_EVIDENCE_ID);
    expect(approverEvidence.id).toBe(APPROVER_EVIDENCE_ID);
    expect(dateEvidence.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(approverEvidence.contentHash).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    engine.close();
  }
}

function assertReopened(dbPath: string): void {
  const reopened = new CortexEngine({ dbPath, now: () => NOW });
  try {
    expect(reopened.getEvidence(DATE_EVIDENCE_ID)?.content).toBe(DATE_PARENT);
    expect(reopened.getEvidence(APPROVER_EVIDENCE_ID)?.content).toBe(APPROVER_PARENT);
  } finally {
    reopened.close();
  }
}

function assertVerifiedTwoDocumentSources(row: {
  sources: ReadonlyArray<{
    ref: string;
    scopeId: string;
    evidenceId: string;
    revision: string;
    quote: string;
    locator: { unit: string; start: number; end: number };
  }>;
}): void {
  expect(Array.isArray(row.sources)).toBe(true);
  expect(row.sources).toHaveLength(2);
  expect(new Set(row.sources.map((source) => source.ref)).size).toBe(2);
  expect(new Set(row.sources.map((source) => source.evidenceId))).toEqual(
    new Set([DATE_EVIDENCE_ID, APPROVER_EVIDENCE_ID]),
  );
  for (const fact of REQUIRED) {
    const source = row.sources.find((entry) => entry.evidenceId === fact.evidenceId);
    expect(source).toBeDefined();
    if (source === undefined) continue;
    const parent = PARENTS.get(fact.evidenceId);
    if (parent === undefined) throw new Error(`missing fixture parent for ${fact.evidenceId}`);
    const expectedSpan = utf8Span(parent, fact.quote);
    const parentBytes = Buffer.from(parent, "utf8");
    const quoteBytes = Buffer.from(fact.quote, "utf8");

    expect(source.scopeId).toBe(SCOPE);
    expect(source.revision.length).toBeGreaterThan(0);
    expect(source.quote).toBe(fact.quote);
    expect(source.locator.unit).toBe("utf8_byte");
    expect(source.locator).toEqual({ unit: "utf8_byte", ...expectedSpan });
    expect(source.locator.end - source.locator.start).toBe(quoteBytes.byteLength);
    expect(parentBytes.subarray(source.locator.start, source.locator.end).equals(quoteBytes)).toBe(true);
    expect(parentBytes.subarray(source.locator.start, source.locator.end).toString("utf8")).toBe(
      fact.quote,
    );
    // Both fixture parents have multibyte prefixes, so byte offset must exceed
    // the UTF-16 code-unit index and prove real UTF-8 byte locators.
    expect(source.locator.start).toBeGreaterThan(parent.indexOf(fact.quote));
  }
}

describe("wave105 p105-24 reopened answer-world positive control", () => {
  test("reopened store recovers matched two-document gold at 1,024 and 4,096 budgets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p105-24-positive-"));
    const dbPath = join(dir, "answer-world.db");
    try {
      await seedStore(dbPath);
      assertReopened(dbPath);

      const evaluation = await evaluateAnswerWorld({
        dbPath,
        scopeId: SCOPE,
        query: QUERY,
        goldAnswer: GOLD,
        required: REQUIRED,
        budgets: [1024, 4096],
        reader: fixedReader,
      });

      expect(evaluation.schema).toBe(ANSWER_WORLD_SCHEMA);
      expect(evaluation.budgets.map((row) => row.budget)).toEqual([1024, 4096]);

      const byBudget = new Map(evaluation.budgets.map((row) => [row.budget, row]));
      for (const budget of [1024, 4096] as const) {
        const row = byBudget.get(budget);
        expect(row).toBeDefined();
        if (row === undefined) continue;

        expect(row.budget).toBe(budget);
        expect(Number.isFinite(row.deliveredTokens)).toBe(true);
        expect(row.deliveredTokens).toBeGreaterThan(0);
        expect(row.deliveredTokens).toBeLessThanOrEqual(budget);

        // Stage 1: candidate hit in the eligible text pool.
        expect([...row.poolEvidenceIds].sort()).toEqual(
          [APPROVER_EVIDENCE_ID, DATE_EVIDENCE_ID].sort(),
        );
        expect(row.candidateHit).toBe(true);

        // Stage 3: post-filter recall over the filtered eligible pool.
        expect([...row.filteredEvidenceIds].sort()).toEqual(
          [APPROVER_EVIDENCE_ID, DATE_EVIDENCE_ID].sort(),
        );
        expect(row.postFilterRecall).toBe(1);

        // Stage 2: complete support links every required claim to its source.
        expect(row.completeSupport).toBe(true);

        // Stage 4: final proof survives byte-exact UTF-8 re-slicing.
        expect(row.finalProofSurvival).toBe(true);
        expect(row.proof).toEqual({ ok: true, missing: [] });
        assertVerifiedTwoDocumentSources(row);

        // Stage 5: reader decision is correct and grounded in the proof.
        expect(row.recoveredAnswer).toBe(GOLD);
        expect(row.readerDecision).toEqual({ decision: "answer", correct: true, grounded: true });
      }

      const small = byBudget.get(1024);
      const large = byBudget.get(4096);
      expect(small?.recoveredAnswer).toBe(large?.recoveredAnswer);
      expect(small?.sources.map((source) => source.evidenceId).sort()).toEqual(
        large?.sources.map((source) => source.evidenceId).sort(),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("guess-only reader is separated from complete support and proof survival", async () => {
    const dir = mkdtempSync(join(tmpdir(), "p105-24-guess-"));
    const dbPath = join(dir, "answer-world.db");
    try {
      await seedStore(dbPath);
      assertReopened(dbPath);

      const evaluation = await evaluateAnswerWorld({
        dbPath,
        scopeId: SCOPE,
        query: QUERY,
        goldAnswer: GOLD,
        required: REQUIRED,
        budgets: [1024, 4096],
        reader: guessOnlyReader,
      });

      expect(evaluation.schema).toBe(ANSWER_WORLD_SCHEMA);
      expect(evaluation.budgets).toHaveLength(2);
      for (const row of evaluation.budgets) {
        // Retrieval still saw and retained both documents.
        expect(row.candidateHit).toBe(true);
        expect(row.postFilterRecall).toBe(1);
        expect([...row.poolEvidenceIds].sort()).toEqual(
          [APPROVER_EVIDENCE_ID, DATE_EVIDENCE_ID].sort(),
        );
        expect([...row.filteredEvidenceIds].sort()).toEqual(
          [APPROVER_EVIDENCE_ID, DATE_EVIDENCE_ID].sort(),
        );
        // But the answer value is correct without a complete, byte-verified proof.
        expect(row.completeSupport).toBe(false);
        expect(row.finalProofSurvival).toBe(false);
        expect(row.proof.ok).toBe(false);
        expect(row.proof.missing.length).toBeGreaterThan(0);
        expect(row.recoveredAnswer).toBe(GOLD);
        expect(row.readerDecision.decision).toBe("answer");
        expect(row.readerDecision.correct).toBe(true);
        expect(row.readerDecision.grounded).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
