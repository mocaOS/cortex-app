import { describe, expect, test } from "bun:test";
import { runAnswerSession, validateCortexAnswer } from "../src/answer-session.ts";
import type { CortexAnswer } from "../src/answer-contract.ts";
import type { RecallItem, RecallResponse } from "../src/types.ts";

const HASH = "b".repeat(64);
const NOW = () => Date.parse("2026-12-29T09:00:00Z");
const URI = "file:///fixtures/atlas-operations.md";
const LOCATOR = {
  kind: "document" as const,
  revision: "r1",
  sourceUri: URI,
  contentHash: HASH,
};

function evidenceItem(
  id: string,
  scopeId: string,
  revision: string,
  parent: string,
  quote: string,
): RecallItem {
  const locator = { ...LOCATOR, revision };
  return {
    id,
    type: "evidence",
    scopeId,
    score: 1,
    content: parent,
    instruction: false,
    contentHash: HASH,
    integrity: "verified_internal",
    recordedAt: Date.parse("2026-12-29T08:55:00Z"),
    validAt: Date.parse("2026-12-29T08:50:00Z"),
    sourceUri: URI,
    locator,
    citations: [
      {
        evidenceId: id,
        contentHash: HASH,
        quote,
        quoteDigest: HASH,
        verifiedAt: "2026-12-29T08:55:00Z",
        quoteStatus: "verified",
        sourceUri: URI,
        locator,
      },
    ],
  };
}

function recallResponse(query: string, items: RecallItem[]): RecallResponse {
  return {
    status: "ok",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    stats: {
      scopeId: "atlas-ops",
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

interface ExpectedQuote {
  parent: string;
  quote: string;
}

function assertIndependentlyVerifiedUtf8Quotes(
  answer: CortexAnswer,
  expectedById: ReadonlyMap<string, ExpectedQuote>,
): void {
  expect(answer.sources.length).toBe(expectedById.size);
  for (const source of answer.sources) {
    const expected = expectedById.get(source.evidenceId);
    expect(expected).toBeDefined();
    if (expected === undefined) continue;
    expect(source.quote).toBe(expected.quote);
    const locator = source.locator;
    expect(locator.unit).toBe("utf8_byte");
    const parentBytes = Buffer.from(expected.parent, "utf8");
    const quoteBytes = Buffer.from(expected.quote, "utf8");
    expect(locator.end - locator.start).toBe(quoteBytes.byteLength);
    expect(parentBytes.subarray(locator.start, locator.end).equals(quoteBytes)).toBe(true);
    expect(parentBytes.subarray(locator.start, locator.end).toString("utf8")).toBe(source.quote);
    expect(parentBytes.indexOf(quoteBytes)).toBe(locator.start);
  }
}

describe("p105-17 independent positive facets", () => {
  test("complete single-fact query stops after one recall as supported/covered", async () => {
    const query = "Where do refrigerated parcels go?";
    const quote = "Refrigerated parcels go to Green.";
    const parent = quote;
    const queries: string[] = [];
    const answer = await runAnswerSession({
      query,
      now: NOW,
      recall: async (q) => {
        queries.push(q);
        return recallResponse(q, [evidenceItem("ev-dispatch", "dispatch", "r2", parent, quote)]);
      },
    });

    expect(queries).toEqual([query]);
    expect(answer.calls).toEqual({ recall: 1, composition: 0 });
    expect(answer).toMatchObject({
      schema: "cortex/answer@1",
      instruction: false,
      outcome: "supported",
      stop: "covered",
      missing: [],
      calls: { recall: 1, composition: 0 },
    });
    expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });
    expect(answer.claims.length).toBeGreaterThan(0);
    assertIndependentlyVerifiedUtf8Quotes(
      answer,
      new Map([["ev-dispatch", { parent, quote }]]),
    );
    const refs = new Set(answer.sources.map((source) => source.ref));
    for (const claim of answer.claims) {
      expect(claim.support.length).toBeGreaterThan(0);
      for (const ref of claim.support) expect(refs.has(ref)).toBe(true);
    }
  });

  test("two-facet date and approver query completes in one recall with both independently verified UTF-8 quotes", async () => {
    const query = "When is Atlas maintenance and who approved it?";
    const datePrefix = "Prüfnotiz: ";
    const dateQuote = "Atlas maintenance is scheduled for 2026-03-14.";
    const dateParent = `${datePrefix}${dateQuote}`;
    const approverPrefix = "Genehmigt — ";
    const approverQuote = "Atlas maintenance was approved by Dana Ruiz.";
    const approverParent = `${approverPrefix}${approverQuote}`;
    const queries: string[] = [];
    const items = [
      evidenceItem("ev-date", "atlas-ops", "r3", dateParent, dateQuote),
      evidenceItem("ev-approver", "atlas-ops", "r3", approverParent, approverQuote),
    ];
    const answer = await runAnswerSession({
      query,
      now: NOW,
      recall: async (q) => {
        queries.push(q);
        return recallResponse(q, items);
      },
    });

    expect(queries).toEqual([query]);
    expect(answer.calls).toEqual({ recall: 1, composition: 0 });
    expect(answer).toMatchObject({
      schema: "cortex/answer@1",
      instruction: false,
      outcome: "supported",
      stop: "covered",
      missing: [],
      calls: { recall: 1, composition: 0 },
    });
    expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });
    assertIndependentlyVerifiedUtf8Quotes(
      answer,
      new Map([
        ["ev-date", { parent: dateParent, quote: dateQuote }],
        ["ev-approver", { parent: approverParent, quote: approverQuote }],
      ]),
    );

    const dateSource = answer.sources.find((source) => source.evidenceId === "ev-date");
    const approverSource = answer.sources.find((source) => source.evidenceId === "ev-approver");
    expect(dateSource).toBeDefined();
    expect(approverSource).toBeDefined();
    if (dateSource === undefined || approverSource === undefined) return;

    // Non-ASCII prefixes prove the locator offsets are UTF-8 bytes, not UTF-16 code units.
    expect(dateSource.locator.start).toBe(Buffer.byteLength(datePrefix, "utf8"));
    expect(dateSource.locator.start).toBeGreaterThan(datePrefix.length);
    expect(approverSource.locator.start).toBe(Buffer.byteLength(approverPrefix, "utf8"));
    expect(approverSource.locator.start).toBeGreaterThan(approverPrefix.length);

    expect(dateSource.quote).toContain("2026-03-14");
    expect(approverSource.quote).toContain("Dana Ruiz");
    expect(dateSource.quote).not.toBe(approverSource.quote);
    expect(dateSource.locator.start).not.toBe(approverSource.locator.start);

    const referenced = new Set(answer.claims.flatMap((claim) => claim.support));
    expect(referenced.has(dateSource.ref)).toBe(true);
    expect(referenced.has(approverSource.ref)).toBe(true);
    expect(answer.missing).toEqual([]);
  });
});
