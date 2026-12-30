import { describe, expect, test } from "bun:test";

import { runAnswerSession } from "../src/answer-session.ts";
import { nextFollowUpStep } from "../src/answer-planner.ts";
import type {
  RecallItem,
  RecallResponse,
} from "../src/types.ts";

const SCOPE = "scope:w105-p105-26";
const AT = Date.UTC(2026, 11, 28, 18, 12, 0);
const HASH_A = "a".repeat(64);
const HASH_C = "c".repeat(64);

function normalizeQuery(query: string): string {
  return query.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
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
      k: 5,
      fts: { candidates: items.length, bestScore: items.length > 0 ? 1 : 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained: items.length === 0,
      elapsedMs: 0,
    },
  };
}

function evidence(
  id: string,
  content: string,
  options: { hash?: string; revision?: string } = {},
): RecallItem {
  const hash = options.hash ?? HASH_A;
  const revision = options.revision ?? "r1";
  return {
    id,
    type: "evidence",
    scopeId: SCOPE,
    score: 1,
    content,
    instruction: false,
    contentHash: hash,
    integrity: "verified_internal",
    recordedAt: AT,
    validAt: AT,
    sourceUri: "note://w105-p105-26",
    locator: {
      kind: "document",
      revision,
      contentHash: hash,
      sourceUri: "note://w105-p105-26",
    },
  };
}

function assertAllowedStop(stop: string): void {
  expect(["no_gain", "repeated_support"]).toContain(stop);
}

describe("p105-26 counterexample 1: duplicate follow-up query must stop before recall", () => {
  const QUERY = "  Where  is APPROVAL Authority   Deadline?  ";

  test("matched control: an initial recall that covers the query stops covered after one call", async () => {
    const queries: string[] = [];
    const answer = await runAnswerSession({
      query: "Where is the approval authority deadline?",
      now: () => AT,
      recall: async (query) => {
        queries.push(query);
        return reply(
          query,
          [evidence("e-covered", "Approval authority deadline is Friday.")],
        );
      },
    });

    expect(queries).toHaveLength(1);
    expect(answer.calls.recall).toBe(1);
    expect(answer.outcome).toBe("supported");
    expect(answer.stop).toBe("covered");
    expect(answer.claims.length).toBeGreaterThan(0);
    expect(answer.sources.length).toBeGreaterThan(0);
  });

  test("matched control: the planner still emits a distinct targeted query when the missing fact is absent from the question", () => {
    const query = "Where do refrigerated parcels go?";
    const decision = nextFollowUpStep({
      query,
      missing: ["approval authority"],
      seenSupportIds: new Set(["s1"]),
      prevSupportDigest: null,
      currentSupportDigest: "digest-1",
      followUpsUsed: 0,
      maxFollowUps: 2,
      deadlineMs: 10_000,
      nowMs: 1_000,
    });
    expect(decision.stop).toBeNull();
    expect(decision.step).not.toBeNull();
    expect(normalizeQuery(decision.step!.query)).not.toBe(normalizeQuery(query));
  });

  test("counterexample: normalized-identical follow-up query is not dispatched a second time", async () => {
    const queries: string[] = [];
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => AT,
      recall: async (query) => {
        queries.push(query);
        return reply(query, [evidence("e-partial", "Archive opens at nine.")]);
      },
    });

    expect(queries).toHaveLength(1);
    expect(answer.calls.recall).toBe(1);
    expect(queries.map(normalizeQuery)).toEqual([
      "where is approval authority deadline?",
    ]);
    expect(new Set(queries.map(normalizeQuery)).size).toBe(queries.length);
    expect(answer.missing.length).toBeGreaterThan(0);
    assertAllowedStop(answer.stop);
  });
});

describe("p105-26 counterexample 2: duplicate follow-up evidence stops before a third recall", () => {
  const QUERY = "Where is the \uFB01le approval deadline?"; // "ﬁle" normalizes to "file"

  test("matched control: a follow-up with new evidence is accepted and stops covered after two calls", async () => {
    const queries: string[] = [];
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => AT,
      recall: async (query) => {
        queries.push(query);
        if (queries.length === 1) {
          return reply(query, [evidence("e-file", "Archive opens at nine.")]);
        }
        return reply(query, [
          evidence("e-file-answer", "The file approval deadline is Friday.", {
            hash: HASH_C,
            revision: "r2",
          }),
        ]);
      },
    });

    expect(queries).toHaveLength(2);
    expect(new Set(queries.map(normalizeQuery)).size).toBe(2);
    expect(answer.calls.recall).toBe(2);
    expect(answer.stop).toBe("covered");
    expect(answer.outcome).toBe("supported");
    expect(answer.claims.length).toBeGreaterThan(0);
    expect(answer.sources.some((source) => source.evidenceId === "e-file-answer"))
      .toBe(true);
  });

  test("counterexample: a follow-up returning only already-seen evidence stops without a third recall", async () => {
    const queries: string[] = [];
    const seen = evidence("e-file", "Archive opens at nine.");
    const answer = await runAnswerSession({
      query: QUERY,
      now: () => AT,
      recall: async (query) => {
        queries.push(query);
        if (queries.length === 1) {
          return reply(query, [seen]);
        }
        // Two copies of the exact already-seen item: no new scope/id/
        // revision/content/citation support exists, yet the raw response
        // signature changes because the item line is repeated. A session
        // that tracks response signatures instead of the support set (or
        // de-duplicated support digest) therefore wastes a third recall.
        return reply(query, [seen, seen]);
      },
    });

    expect(queries).toHaveLength(2);
    expect(answer.calls.recall).toBe(2);
    expect(answer.sources).toHaveLength(1);
    expect(answer.sources.every((source) => source.evidenceId === "e-file"))
      .toBe(true);
    assertAllowedStop(answer.stop);
  });
});
