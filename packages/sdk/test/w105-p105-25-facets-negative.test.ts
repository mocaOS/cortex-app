import { describe, expect, test } from "bun:test";

import type { RecallItem, RecallResponse } from "../src/types.ts";
import { validateCortexAnswer } from "../src/answer-contract.ts";
import { runAnswerSession } from "../src/answer-session.ts";

const NOW = Date.UTC(2026, 11, 29, 12, 0, 0);
const QUERY = "When is Atlas maintenance and who approved it?";
const SCOPE = "project:atlas-north";
const OTHER_SCOPE = "project:atlas-south";
const DATE_TEXT = "Atlas maintenance is Monday.";
const APPROVAL_TEXT = "Atlas maintenance is approved by Priya Raman.";
const HASH = "a".repeat(64);

type SessionAnswer = Awaited<ReturnType<typeof runAnswerSession>>;

function evidence(
  id: string,
  scopeId: string,
  content: string,
  extra: Record<string, unknown> = {},
): RecallItem {
  const locator = {
    kind: "document" as const,
    revision: "rev-1",
    sourceUri: `note://${scopeId}/${id}`,
    contentHash: HASH,
  };
  return {
    id,
    type: "evidence",
    scopeId,
    score: 1,
    content,
    instruction: false,
    contentHash: HASH,
    integrity: "verified_internal",
    recordedAt: NOW,
    validAt: NOW,
    sourceUri: locator.sourceUri,
    locator,
    citations: [
      {
        evidenceId: id,
        scopeId,
        contentHash: HASH,
        quote: content,
        quoteDigest: HASH,
        verifiedAt: new Date(NOW).toISOString(),
        quoteStatus: "verified",
        sourceUri: locator.sourceUri,
        locator,
      },
    ],
    ...extra,
  } as unknown as RecallItem;
}

function reply(query: string, items: RecallItem[]): RecallResponse {
  return {
    status: items.length > 0 ? "ok" : "nothing_known",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    stats: {
      scopeId: SCOPE,
      query,
      k: 8,
      fts: { candidates: items.length, bestScore: items.length > 0 ? 1 : 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained: items.length === 0,
      elapsedMs: 1,
    },
  };
}

function scriptedRecall(
  steps: RecallItem[][],
  onCall?: (query: string, call: number) => void,
): { recall: (query: string) => Promise<RecallResponse>; calls: () => number } {
  let calls = 0;
  const recall = async (query: string): Promise<RecallResponse> => {
    const index = calls < steps.length ? calls : steps.length - 1;
    calls += 1;
    onCall?.(query, calls);
    return reply(query, steps[index] ?? []);
  };
  return { recall, calls: () => calls };
}

function normalizedMissing(answer: SessionAnswer): string[] {
  return answer.missing.flatMap((entry) => entry.toLowerCase().match(/[a-z]+/gu) ?? []);
}

function expectPartialApproverGap(
  answer: SessionAnswer,
  forbiddenClaim: RegExp,
): void {
  expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });
  expect(answer.outcome).toBe("partial");
  expect(answer.stop).not.toBe("covered");
  expect(normalizedMissing(answer)).toContain("approver");
  expect(answer.claims.length).toBeGreaterThan(0);

  const refs = new Map(answer.sources.map((source) => [source.ref, source] as const));
  const mondayClaim = answer.claims.find((claim) => /monday/i.test(claim.text));
  expect(mondayClaim).toBeDefined();
  for (const ref of mondayClaim?.support ?? []) expect(refs.has(ref)).toBe(true);
  expect(answer.sources.some((source) => /monday/i.test(source.quote))).toBe(true);
  expect(answer.claims.some((claim) => forbiddenClaim.test(claim.text))).toBe(false);
  expect(answer.calls.recall).toBeGreaterThanOrEqual(1);
  expect(answer.calls.recall).toBeLessThanOrEqual(3);
}

function expectSupportedWithBoth(answer: SessionAnswer): void {
  expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });
  expect(answer.outcome).toBe("supported");
  expect(answer.stop).toBe("covered");
  expect(normalizedMissing(answer)).toEqual([]);

  const refs = new Map(answer.sources.map((source) => [source.ref, source] as const));
  const claimText = answer.claims.map((claim) => claim.text).join("\n");
  const quoteText = answer.sources.map((source) => source.quote).join("\n");
  expect(claimText).toMatch(/monday/i);
  expect(claimText).toMatch(/priya|approved/i);
  expect(quoteText).toMatch(/monday/i);
  expect(quoteText).toMatch(/priya|approved/i);
  for (const claim of answer.claims) {
    expect(claim.support.length).toBeGreaterThan(0);
    for (const ref of claim.support) expect(refs.has(ref)).toBe(true);
  }
  expect(answer.calls.recall).toBeGreaterThanOrEqual(2);
}

describe("p105-25 counterexample 1: date-only evidence must not cover the approver facet", () => {
  test("date-only note returns partial and names approver in missing", async () => {
    const dateOnly = evidence("ev-atlas-date", SCOPE, DATE_TEXT);
    const script = scriptedRecall([[dateOnly]]);
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: script.recall,
    });
    expectPartialApproverGap(answer, /priya/i);
  });

  test("matched control: same query with a same-project approval document is supported/covered", async () => {
    const dateItem = evidence("ev-atlas-date", SCOPE, DATE_TEXT);
    const approvalItem = evidence("ev-atlas-approval", SCOPE, APPROVAL_TEXT);
    const script = scriptedRecall([[dateItem], [dateItem, approvalItem]]);
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: script.recall,
    });
    expectSupportedWithBoth(answer);
  });
});

describe("p105-25 counterexample 2: a note author is not the approver", () => {
  test("a note authored by Alice stays partial with approver missing", async () => {
    const aliceNote = evidence("ev-atlas-date-alice", SCOPE, DATE_TEXT, {
      authorPrincipalId: "human:alice",
      authorName: "Alice",
      author: "Alice",
      createdBy: "human:alice",
    });
    const script = scriptedRecall([[aliceNote]]);
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: script.recall,
    });
    expectPartialApproverGap(answer, /\balice\b.*\bapprov|approv.*\balice\b/i);
  });

  test("matched control: the Alice-authored date plus a separate same-project approval document is supported/covered", async () => {
    const aliceNote = evidence("ev-atlas-date-alice", SCOPE, DATE_TEXT, {
      authorPrincipalId: "human:alice",
      authorName: "Alice",
      author: "Alice",
      createdBy: "human:alice",
    });
    const approvalItem = evidence("ev-atlas-approval", SCOPE, APPROVAL_TEXT);
    const script = scriptedRecall([[aliceNote], [aliceNote, approvalItem]]);
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: script.recall,
    });
    expectSupportedWithBoth(answer);
    expect(
      answer.claims.some((claim) => /\balice\b.*\bapprov|approv.*\balice\b/i.test(claim.text)),
    ).toBe(false);
  });
});

describe("p105-25 counterexample 3: a same-named note from another project cannot fill the gap", () => {
  test("cross-project Atlas approval stays partial with approver missing in the target scope", async () => {
    const targetDate = evidence("ev-atlas-date", SCOPE, DATE_TEXT);
    const otherProjectApproval = evidence(
      "ev-atlas-approval-other",
      OTHER_SCOPE,
      APPROVAL_TEXT,
    );
    const script = scriptedRecall([[targetDate], [targetDate, otherProjectApproval]]);
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: script.recall,
    });
    expectPartialApproverGap(answer, /priya|\bapproved\b/i);
  });

  test("matched control: moving the same approval document into the target scope is supported/covered", async () => {
    const targetDate = evidence("ev-atlas-date", SCOPE, DATE_TEXT);
    const sameScopeApproval = evidence(
      "ev-atlas-approval",
      SCOPE,
      APPROVAL_TEXT,
    );
    const script = scriptedRecall([[targetDate], [targetDate, sameScopeApproval]]);
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => NOW,
      recall: script.recall,
    });
    expectSupportedWithBoth(answer);
  });
});
