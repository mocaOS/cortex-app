/**
 * Wave 52 p52-excerpts — global scoped packing, ablation control, measured
 * reader budget, duplicate scoped identities and final excerpt coverage.
 */

import { describe, expect, test } from "bun:test";

import {
  MAX_EXCERPT_POOL,
  packScopedExcerpts,
  requiredQuotesFromSourceRefs,
  type PackScopedExcerptsInput,
  type PackableScopedCandidate,
} from "../src/p52-excerpts.ts";
import { scopedIdentityKey } from "../src/p52-refs.ts";
import type { RequiredQuote } from "../src/p52-spans.ts";
import {
  RESOLUTION_FIXED_CLOCK,
  WORKSHOP_DECISION_FIXTURE,
  makeSourceRefForBelief,
} from "./resolution-contract-fixtures.ts";

const C = RESOLUTION_FIXED_CLOCK;
const F = WORKSHOP_DECISION_FIXTURE;
const PROJECT_A = "project:alpha";
const PROJECT_B = "project:beta";
const QUERY = "How long can I reserve the workshop?";

function candidateForEvidence(
  evidenceId: string,
  overrides: Partial<PackableScopedCandidate> = {},
): PackableScopedCandidate {
  const evidence = F.evidence[evidenceId]!;
  return {
    projectId: PROJECT_A,
    scopeId: evidence.scopeId,
    evidenceId: evidence.id,
    content: evidence.content,
    contentHash: evidence.contentHash,
    ...overrides,
  };
}

function requirementForBelief(
  beliefId: string,
  overrides: Partial<RequiredQuote> = {},
): RequiredQuote {
  const ref = makeSourceRefForBelief(F, beliefId);
  const belief = F.beliefs[beliefId]!;
  return {
    id: `required-${beliefId}`,
    quote: ref.quote,
    scopeId: ref.scopeId,
    evidenceId: ref.evidenceId,
    contentHash: ref.contentHash,
    ...(ref.beliefId !== undefined ? { beliefId: ref.beliefId } : {}),
    ...(belief.statement.value !== undefined
      ? { value: belief.statement.value }
      : {}),
    ...(belief.statement.unit !== undefined
      ? { unit: belief.statement.unit }
      : {}),
    ...overrides,
  };
}

function packInput(
  overrides: Partial<PackScopedExcerptsInput> = {},
): PackScopedExcerptsInput {
  return {
    candidates: [
      candidateForEvidence("ev-handbook-default-2h", { score: 0.9 }),
      candidateForEvidence("ev-grant-alpha-4h", { score: 0.8 }),
    ],
    query: QUERY,
    k: 5,
    maxTokens: 1024,
    ...overrides,
  };
}

function simpleCandidate(
  index: number,
  overrides: Partial<PackableScopedCandidate> = {},
): PackableScopedCandidate {
  return {
    projectId: PROJECT_A,
    scopeId: "scope:a",
    evidenceId: `ev-simple-${index}`,
    content: `Simple candidate ${index} content.`,
    score: 1 - index / 100,
    ...overrides,
  };
}

describe("p52 global scoped excerpt packing", () => {
  test("packs frozen supporting basis quotes and requires returned excerpts to contain them", () => {
    const result = packScopedExcerpts(
      packInput({
        requiredQuotes: [
          requirementForBelief("belief-default-2h"),
          requirementForBelief("belief-grant-alpha-4h"),
        ],
      }),
    );

    expect(result.validRequest).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.demote).toBe(false);
    expect(result.missing).toEqual([]);
    expect(result.reason).toBeUndefined();
    expect(result.poolOverflow).toBe(false);
    expect(result.budgetTrimmed).toBe(false);
    expect(result.items).toHaveLength(2);
    expect(result.items.map((item) => item.evidenceId)).toEqual([
      "ev-handbook-default-2h",
      "ev-grant-alpha-4h",
    ]);
    expect(result.items[0]?.id).toBe(
      scopedIdentityKey({
        scopeId: F.evidence["ev-handbook-default-2h"]!.scopeId,
        evidenceId: "ev-handbook-default-2h",
      }),
    );
    expect(result.items[0]?.contentHash).toBe(
      F.evidence["ev-handbook-default-2h"]!.contentHash,
    );
    expect(result.estimatedTokens).toBeGreaterThan(0);
    expect(result.measuredTokens).toBe(result.estimatedTokens);
    expect(result.coverage?.ok).toBe(true);
    expect(result.coverage?.coveredCount).toBe(2);
    expect(result.coverage?.usedTokens).toBe(result.measuredTokens);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  test("checks basis and alternatives together and counts a repeated returned span once", () => {
    const conflicted = packScopedExcerpts(
      packInput({
        candidates: [
          candidateForEvidence("ev-handbook-default-2h", { score: 0.9 }),
          candidateForEvidence("ev-grant-alpha-4h", { score: 0.8 }),
          candidateForEvidence("ev-grant-alpha-5h-conflict", { score: 0.7 }),
        ],
        maxTokens: 2048,
        requiredQuotes: [requirementForBelief("belief-default-2h")],
        alternativeQuotes: [
          requirementForBelief("belief-grant-alpha-4h"),
          requirementForBelief("belief-grant-alpha-5h-conflict"),
        ],
      }),
    );
    expect(conflicted.ok).toBe(true);
    expect(conflicted.items).toHaveLength(3);
    expect(conflicted.coverage?.coveredCount).toBe(3);
    expect(conflicted.missing).toEqual([]);

    // The same span referenced by basis and alternative is packed and counted once.
    const shared = packScopedExcerpts({
      candidates: [
        {
          projectId: PROJECT_A,
          scopeId: "scope:register",
          evidenceId: "ev-shared-span",
          content: "Grant: four hours for Project Alpha.",
          score: 0.9,
        },
        {
          projectId: PROJECT_A,
          scopeId: "scope:register",
          evidenceId: "ev-shared-span",
          content: "Grant: four hours for Project Alpha.",
          score: 0.4,
        },
      ],
      query: "grant four hours",
      k: 5,
      maxTokens: 100,
      requiredQuotes: [
        {
          id: "basis-grant",
          quote: "four hours for Project Alpha",
          scopeId: "scope:register",
          evidenceId: "ev-shared-span",
          value: "four",
          unit: "hours",
        },
      ],
      alternativeQuotes: [
        {
          id: "alternative-grant",
          quote: "four hours for Project Alpha",
          scopeId: "scope:register",
          evidenceId: "ev-shared-span",
          value: "four",
          unit: "hours",
        },
      ],
    });
    expect(shared.items).toHaveLength(1);
    expect(shared.ok).toBe(true);
    expect(shared.coverage?.coveredCount).toBe(2);
    const itemMeasured = shared.items[0]?.measuredTokens ?? 0;
    expect(shared.measuredTokens).toBe(itemMeasured);
    expect(shared.coverage?.usedTokens).toBe(itemMeasured);
    expect(shared.coverage?.usedTokens).toBeLessThan(itemMeasured * 2);
  });

  test("deduplicates by scoped identity, keeps duplicate evidence ids across scopes and aims the pool at 40", () => {
    const result = packScopedExcerpts({
      candidates: [
        {
          projectId: PROJECT_A,
          scopeId: "scope:shared",
          evidenceId: "ev-shared",
          content: "scope-shared-first",
          score: 0.9,
        },
        {
          projectId: PROJECT_A,
          scopeId: "scope:shared",
          evidenceId: "ev-shared",
          content: "scope-shared-duplicate",
          score: 0.1,
        },
        {
          projectId: PROJECT_A,
          scopeId: "scope:other",
          evidenceId: "ev-shared",
          content: "scope-other",
          score: 0.8,
        },
        {
          projectId: PROJECT_B,
          scopeId: "scope:other",
          evidenceId: "ev-shared",
          content: "project-b-scope-other-duplicate",
          score: 0.7,
        },
        {
          projectId: PROJECT_B,
          scopeId: "scope:beta",
          evidenceId: "ev-shared",
          content: "project-b-beta-scope",
          score: 0.6,
        },
      ],
      query: "scope",
      k: 5,
      maxTokens: 200,
    });

    expect(result.items.map((item) => [item.projectId, item.scopeId, item.content])).toEqual([
      [PROJECT_A, "scope:shared", "scope-shared-first"],
      [PROJECT_A, "scope:other", "scope-other"],
      [PROJECT_B, "scope:beta", "project-b-beta-scope"],
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain("scope-shared-duplicate");
    expect(serialized).not.toContain("project-b-scope-other-duplicate");

    const many = Array.from({ length: MAX_EXCERPT_POOL + 5 }, (_value, index) =>
      simpleCandidate(index, {
        scopeId: index % 2 === 0 ? "scope:a" : "scope:b",
        evidenceId: `ev-pool-${index}`,
        content: `pool-content-${index}`,
      }),
    );
    const capped = packScopedExcerpts({
      candidates: many,
      query: "pool",
      k: 100,
      maxTokens: 100_000,
    });
    expect(capped.items).toHaveLength(MAX_EXCERPT_POOL);
    expect(capped.poolOverflow).toBe(true);
    expect(JSON.stringify(capped)).not.toContain("ev-pool-40");
    expect(JSON.stringify(capped)).not.toContain("pool-content-44");

    const kCapped = packScopedExcerpts({
      candidates: many.slice(0, 10),
      query: "pool",
      k: 3,
      maxTokens: 100_000,
    });
    expect(kCapped.items).toHaveLength(3);
    expect(kCapped.items.map((item) => item.evidenceId)).toEqual([
      "ev-pool-0",
      "ev-pool-1",
      "ev-pool-2",
    ]);
  });

  test("global ranking versus the fixed-allocation ablation switch changes the selected window", () => {
    const candidates: PackableScopedCandidate[] = [
      simpleCandidate(0, { scopeId: "scope:a", score: 0.9, content: "a-high" }),
      simpleCandidate(1, { scopeId: "scope:a", score: 0.8, content: "a-mid" }),
      simpleCandidate(2, { scopeId: "scope:a", score: 0.7, content: "a-low" }),
      simpleCandidate(3, { scopeId: "scope:b", score: 0.1, content: "b-low" }),
      simpleCandidate(4, { scopeId: "scope:b", score: 0.2, content: "b-mid" }),
    ];
    const global = packScopedExcerpts({
      candidates,
      query: "scope",
      k: 2,
      maxTokens: 1000,
    });
    expect(global.items.map((item) => item.content)).toEqual(["a-high", "a-mid"]);

    const fixed = packScopedExcerpts({
      candidates,
      query: "scope",
      k: 2,
      maxTokens: 1000,
      ablation: { globalPacking: false },
    });
    expect(fixed.items.map((item) => item.content)).toEqual(["a-high", "b-low"]);

    const top20 = Array.from({ length: 20 }, (_value, index) =>
      simpleCandidate(index, {
        scopeId: index < 15 ? "scope:a" : "scope:b",
        score: index < 15 ? 1 - index / 100 : 0.01 + index / 1000,
        content: `top20-${index}`,
      }),
    );
    const globalFive = packScopedExcerpts({
      candidates: top20,
      query: "top",
      k: 5,
      maxTokens: 10_000,
    });
    expect(globalFive.items.map((item) => item.content)).toEqual([
      "top20-0",
      "top20-1",
      "top20-2",
      "top20-3",
      "top20-4",
    ]);
    const fixedFive = packScopedExcerpts({
      candidates: top20,
      query: "top",
      k: 5,
      maxTokens: 10_000,
      ablation: { globalPacking: false },
    });
    expect(fixedFive.items.map((item) => item.content)).toEqual([
      "top20-0",
      "top20-15",
      "top20-1",
      "top20-16",
      "top20-2",
    ]);
  });

  test("demotes missing or mismatched returned support and accepts anchored packing", () => {
    const decisiveQuote = "Decision: Project A is allowed 4 hours.";
    const documentText = `Workshop handbook\n\n${"Quarterly archive scheduling note for the winter term. ".repeat(20)}\n${decisiveQuote}\n`;
    const candidate: PackableScopedCandidate = {
      projectId: PROJECT_A,
      scopeId: "scope:register",
      evidenceId: "ev-register",
      content: documentText,
      contentHash: "hash-register",
      score: 0.9,
    };
    const requirement: RequiredQuote = {
      id: "decisive",
      quote: decisiveQuote,
      scopeId: "scope:register",
      evidenceId: "ev-register",
      contentHash: "hash-register",
      sourceContent: documentText,
      value: "4",
      unit: "hours",
    };
    const lost = packScopedExcerpts({
      candidates: [candidate],
      query: "quarterly archive scheduling note",
      k: 1,
      maxTokens: 8,
      requiredQuotes: [requirement],
    });
    expect(lost.ok).toBe(false);
    expect(lost.demote).toBe(true);
    expect(lost.missing).toEqual(["decisive"]);
    expect(lost.reason).toBe("quote_lost_after_packing");
    expect(lost.items).toHaveLength(1);
    expect(lost.items[0]?.content).not.toContain(decisiveQuote);
    expect(lost.measuredTokens).toBeLessThanOrEqual(8);

    const anchored = packScopedExcerpts({
      candidates: [candidate],
      query: "quarterly archive scheduling note",
      k: 1,
      maxTokens: 64,
      requiredQuotes: [requirement],
    });
    expect(anchored.items).toHaveLength(1);
    expect(anchored.items[0]?.content).toContain(decisiveQuote);
    expect(anchored.ok).toBe(true);
    expect(anchored.demote).toBe(false);

    const wrongUnit = packScopedExcerpts({
      candidates: [
        {
          projectId: PROJECT_A,
          scopeId: "scope:register",
          evidenceId: "ev-grant",
          content: "Allowance: 4 days.",
          score: 0.9,
        },
      ],
      query: "allowance",
      k: 5,
      maxTokens: 100,
      requiredQuotes: [
        {
          id: "allowance",
          quote: "Allowance: 4 days.",
          scopeId: "scope:register",
          evidenceId: "ev-grant",
          value: "4",
          unit: "hours",
        },
      ],
    });
    expect(wrongUnit.ok).toBe(false);
    expect(wrongUnit.demote).toBe(true);
    expect(wrongUnit.missing).toEqual(["allowance"]);
    expect(wrongUnit.reason).toBe("value_unit_mismatch");

    const wrongScope = packScopedExcerpts({
      candidates: [
        {
          projectId: PROJECT_A,
          scopeId: "scope:register",
          evidenceId: "ev-grant",
          content: "Grant four hours.",
          score: 0.9,
        },
      ],
      query: "grant",
      k: 5,
      maxTokens: 100,
      requiredQuotes: [
        {
          id: "grant-scope",
          quote: "Grant four hours.",
          scopeId: "scope:other",
          evidenceId: "ev-grant",
        },
      ],
    });
    expect(wrongScope.ok).toBe(false);
    expect(wrongScope.reason).toBe("source_mismatch");
    expect(wrongScope.missing).toEqual(["grant-scope"]);

    const ungrounded = packScopedExcerpts({
      candidates: [
        {
          projectId: PROJECT_A,
          scopeId: "scope:register",
          evidenceId: "ev-grant",
          content: "Allowance: 4 hours",
          score: 0.9,
        },
      ],
      query: "allowance",
      k: 5,
      maxTokens: 100,
      requiredQuotes: [
        {
          id: "fabricated",
          quote: "Allowance: 4 hours",
          scopeId: "scope:register",
          evidenceId: "ev-grant",
          sourceContent: "Allowance: 4 days",
          value: "4",
          unit: "hours",
        },
      ],
    });
    expect(ungrounded.ok).toBe(false);
    expect(ungrounded.reason).toBe("quote_missing_from_source");
    expect(ungrounded.missing).toEqual(["fabricated"]);
  });

  test("measures actual reader tokens separately from the packer estimate and caps both", () => {
    const one = packScopedExcerpts({
      candidates: [
        {
          projectId: PROJECT_A,
          scopeId: "scope:a",
          evidenceId: "ev-measured",
          content: "0123456789",
          score: 0.9,
        },
      ],
      query: "digits",
      k: 5,
      maxTokens: 100,
      measureReaderTokens: () => 7,
    });
    expect(one.ok).toBe(true);
    expect(one.items).toHaveLength(1);
    expect(one.items[0]?.estimatedTokens).toBe(3);
    expect(one.items[0]?.measuredTokens).toBe(7);
    expect(one.estimatedTokens).toBe(3);
    expect(one.measuredTokens).toBe(7);
    expect(one.coverage?.usedTokens).toBe(7);

    const twoMeasured = packScopedExcerpts({
      candidates: [
        {
          projectId: PROJECT_A,
          scopeId: "scope:a",
          evidenceId: "ev-first",
          content: "alpha four hours",
          score: 0.9,
        },
        {
          projectId: PROJECT_A,
          scopeId: "scope:a",
          evidenceId: "ev-second",
          content: "beta four hours",
          score: 0.8,
        },
      ],
      query: "four hours",
      k: 5,
      maxTokens: 100,
      measureReaderTokens: () => 60,
      requiredQuotes: [
        {
          id: "first-quote",
          quote: "alpha four hours",
          scopeId: "scope:a",
          evidenceId: "ev-first",
        },
        {
          id: "second-quote",
          quote: "beta four hours",
          scopeId: "scope:a",
          evidenceId: "ev-second",
        },
      ],
    });
    expect(twoMeasured.budgetTrimmed).toBe(true);
    expect(twoMeasured.items).toHaveLength(1);
    expect(twoMeasured.items[0]?.evidenceId).toBe("ev-first");
    expect(twoMeasured.measuredTokens).toBe(60);
    expect(twoMeasured.measuredTokens).toBeLessThanOrEqual(100);
    expect(twoMeasured.coverage?.usedTokens).toBe(60);
    expect(twoMeasured.ok).toBe(false);
    expect(twoMeasured.missing).toEqual(["second-quote"]);

    const overSingle = packScopedExcerpts({
      candidates: [
        {
          projectId: PROJECT_A,
          scopeId: "scope:a",
          evidenceId: "ev-over",
          content: "short content",
          score: 0.9,
        },
      ],
      query: "short",
      k: 5,
      maxTokens: 20,
      measureReaderTokens: () => 200,
      requiredQuotes: [
        {
          id: "over-quote",
          quote: "short content",
          scopeId: "scope:a",
          evidenceId: "ev-over",
        },
      ],
    });
    expect(overSingle.budgetTrimmed).toBe(true);
    expect(overSingle.items).toEqual([]);
    expect(overSingle.measuredTokens).toBe(0);
    expect(overSingle.estimatedTokens).toBe(0);
    expect(overSingle.ok).toBe(false);
    expect(overSingle.missing).toEqual(["over-quote"]);
  });

  test("builds quote requirements from contract source refs and validates input", () => {
    const refs = [
      makeSourceRefForBelief(F, "belief-default-2h"),
      makeSourceRefForBelief(F, "belief-grant-alpha-4h"),
    ];
    const requirements = requiredQuotesFromSourceRefs(refs, { idPrefix: "basis" });
    expect(requirements).toHaveLength(2);
    expect(requirements[0]).toEqual({
      id: "basis-1",
      quote: refs[0]!.quote,
      scopeId: refs[0]!.scopeId,
      evidenceId: refs[0]!.evidenceId,
      contentHash: refs[0]!.contentHash,
      beliefId: refs[0]!.beliefId,
    });
    expect(requirements[1]?.id).toBe("basis-2");
    expect(requirements[1]?.beliefId).toBe("belief-grant-alpha-4h");

    const invalid = packScopedExcerpts(
      packInput({ maxTokens: Number.NaN, requiredQuotes: requirements }),
    );
    expect(invalid.validRequest).toBe(false);
    expect(invalid.items).toEqual([]);
    expect(invalid.coverage).toBeNull();
    expect(invalid.demote).toBe(true);

    const emptyK = packScopedExcerpts(
      packInput({ k: 0, requiredQuotes: requirements }),
    );
    expect(emptyK.validRequest).toBe(true);
    expect(emptyK.items).toEqual([]);
    expect(emptyK.ok).toBe(false);
    expect(emptyK.demote).toBe(true);
    expect(emptyK.missing).toHaveLength(2);
  });

  test("stops on cancellation/deadline and honors the cancellation ablation", () => {
    const before = packScopedExcerpts(
      packInput({ signal: { cancelled: true } }),
    );
    expect(before.validRequest).toBe(true);
    expect(before.stopped).toBe(true);
    expect(before.cancelled).toBe(true);
    expect(before.items).toEqual([]);

    const midSignal = { cancelled: false };
    const mid = packScopedExcerpts(
      packInput({
        signal: midSignal,
        measureReaderTokens: () => {
          midSignal.cancelled = true;
          return 5;
        },
      }),
    );
    expect(mid.stopped).toBe(true);
    expect(mid.cancelled).toBe(true);
    expect(mid.items).toEqual([]);

    let now = 0;
    const deadline = packScopedExcerpts(
      packInput({
        signal: { deadlineAt: 100, now: () => now },
        measureReaderTokens: () => {
          now = 100;
          return 5;
        },
      }),
    );
    expect(deadline.stopped).toBe(true);
    expect(deadline.deadlineExceeded).toBe(true);
    expect(deadline.items).toEqual([]);

    const ablated = packScopedExcerpts(
      packInput({
        signal: { cancelled: true },
        ablation: { cancellation: false },
      }),
    );
    expect(ablated.stopped).toBe(false);
    expect(ablated.items).toHaveLength(2);
  });
});
