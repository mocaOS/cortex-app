import { describe, expect, test } from "bun:test";
import { runAnswerSession, validateCortexAnswer } from "../src/answer-session.ts";
import type { CortexAnswer } from "../src/answer-contract.ts";
import type { RecallItem, RecallResponse } from "../src/types.ts";

const NOW = () => Date.parse("2026-12-29T10:00:00Z");
const SCOPE = "change-control";
const QUERY = "Who is the approver for CHG-412?";
const NOTE_URI = "file:///fixtures/chg-412-maintenance-schedule.md";
const APPROVAL_URI = "file:///fixtures/chg-412-approvals.md";

const NOTE_PREFIX = "Change CHG-412 maintenance schedule — ";
const NOTE_QUOTE = "Maintenance window opens Monday at 02:00 UTC.";
const NOTE_PARENT = `${NOTE_PREFIX}${NOTE_QUOTE} Approver not yet recorded.`;

const APPROVAL_PREFIX = "Change advisory record for CHG-412 — ";
const APPROVAL_QUOTE =
  "The approver for CHG-412 is Dana Whitfield, Head of Change Management.";
const APPROVAL_PARENT = `${APPROVAL_PREFIX}${APPROVAL_QUOTE}`;

function evidenceItem(args: {
  id: string;
  revision: string;
  uri: string;
  contentHash: string;
  parent: string;
  quote: string;
}): RecallItem {
  const locator = {
    kind: "document" as const,
    revision: args.revision,
    sourceUri: args.uri,
    contentHash: args.contentHash,
  };
  return {
    id: args.id,
    type: "evidence",
    scopeId: SCOPE,
    score: 1,
    content: args.parent,
    instruction: false,
    contentHash: args.contentHash,
    integrity: "verified_internal",
    recordedAt: Date.parse("2026-12-29T09:50:00Z"),
    validAt: Date.parse("2026-12-29T09:45:00Z"),
    sourceUri: args.uri,
    locator,
    citations: [
      {
        evidenceId: args.id,
        contentHash: args.contentHash,
        quote: args.quote,
        quoteDigest: args.contentHash,
        verifiedAt: "2026-12-29T09:50:00Z",
        quoteStatus: "verified",
        sourceUri: args.uri,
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

const NOTE_ITEM = evidenceItem({
  id: "ev-chg412-schedule",
  revision: "r1",
  uri: NOTE_URI,
  contentHash: "c".repeat(64),
  parent: NOTE_PARENT,
  quote: NOTE_QUOTE,
});

const APPROVAL_ITEM = evidenceItem({
  id: "ev-chg412-approver",
  revision: "r2",
  uri: APPROVAL_URI,
  contentHash: "d".repeat(64),
  parent: APPROVAL_PARENT,
  quote: APPROVAL_QUOTE,
});

function assertVerifiedUtf8Source(
  answer: CortexAnswer,
  evidenceId: string,
  expectedParent: string,
  expectedPrefix: string,
  expectedQuote: string,
): void {
  const source = answer.sources.find((entry) => entry.evidenceId === evidenceId);
  expect(source).toBeDefined();
  if (source === undefined) return;
  expect(source.quote).toBe(expectedQuote);
  const locator = source.locator;
  expect(locator.unit).toBe("utf8_byte");

  const parentBytes = Buffer.from(expectedParent, "utf8");
  const quoteBytes = Buffer.from(expectedQuote, "utf8");
  expect(locator.start).toBe(Buffer.byteLength(expectedPrefix, "utf8"));
  expect(locator.start).toBeGreaterThan(expectedPrefix.length);
  expect(locator.end - locator.start).toBe(quoteBytes.byteLength);
  expect(parentBytes.subarray(locator.start, locator.end).equals(quoteBytes)).toBe(true);
  expect(parentBytes.subarray(locator.start, locator.end).toString("utf8")).toBe(source.quote);
  expect(parentBytes.indexOf(quoteBytes)).toBe(locator.start);
}

describe("p105-18 independent positive follow-up", () => {
  test("initial schedule note triggers targeted approver follow-up and completes supported with two verified sources", async () => {
    const queries: string[] = [];
    const answer = await runAnswerSession({
      query: QUERY,
      now: NOW,
      recall: async (q) => {
        queries.push(q);
        if (queries.length === 1) {
          return recallResponse(q, [NOTE_ITEM]);
        }
        if (queries.length === 2) {
          return recallResponse(q, [APPROVAL_ITEM]);
        }
        return recallResponse(q, []);
      },
    });

    // Initial recall is the original query; the note mentions CHG-412, Monday,
    // and no approver fact, so the session must issue exactly one targeted
    // follow-up naming the missing approver facet and CHG-412.
    expect(queries.length).toBe(2);
    expect(queries[0]).toBe(QUERY);
    expect(queries[1]).toContain("CHG-412");
    expect(queries[1]?.toLowerCase()).toContain("approver");
    expect(NOTE_PARENT).toContain("CHG-412");
    expect(NOTE_PARENT).toContain("Monday");
    expect(NOTE_PARENT).toContain("Approver not yet recorded");
    expect(NOTE_QUOTE).not.toContain("approver");
    expect(NOTE_QUOTE).not.toContain("CHG-412");

    expect(answer.calls).toEqual({ recall: 2, composition: 0 });
    expect(answer).toMatchObject({
      schema: "cortex/answer@1",
      instruction: false,
      outcome: "supported",
      stop: "covered",
      missing: [],
      calls: { recall: 2, composition: 0 },
    });
    expect(validateCortexAnswer(answer)).toEqual({ ok: true, errors: [] });

    // Two distinct verified UTF-8 byte-quoted sources from two documents.
    expect(answer.sources.length).toBe(2);
    const evidenceIds = new Set(answer.sources.map((source) => source.evidenceId));
    expect(evidenceIds).toEqual(new Set(["ev-chg412-schedule", "ev-chg412-approver"]));
    expect(answer.sources[0]?.scopeId).toBe(SCOPE);
    expect(answer.sources[0]?.evidenceId).not.toBe(answer.sources[1]?.evidenceId);
    expect(answer.sources[0]?.quote).not.toBe(answer.sources[1]?.quote);
    expect(answer.sources[0]?.ref).not.toBe(answer.sources[1]?.ref);

    assertVerifiedUtf8Source(
      answer,
      "ev-chg412-schedule",
      NOTE_PARENT,
      NOTE_PREFIX,
      NOTE_QUOTE,
    );
    assertVerifiedUtf8Source(
      answer,
      "ev-chg412-approver",
      APPROVAL_PARENT,
      APPROVAL_PREFIX,
      APPROVAL_QUOTE,
    );

    const scheduleSource = answer.sources.find(
      (source) => source.evidenceId === "ev-chg412-schedule",
    );
    const approverSource = answer.sources.find(
      (source) => source.evidenceId === "ev-chg412-approver",
    );
    expect(scheduleSource?.quote).toContain("Monday");
    expect(scheduleSource?.quote.toLowerCase()).not.toContain("approver");
    expect(approverSource?.quote.toLowerCase()).toContain("approver");
    expect(approverSource?.quote).toContain("Dana Whitfield");

    // All claims cite only emitted sources; both sources are actually used and
    // the final approver claim names the approving role/person.
    expect(answer.claims.length).toBeGreaterThanOrEqual(2);
    const refs = new Set(answer.sources.map((source) => source.ref));
    for (const claim of answer.claims) {
      expect(claim.support.length).toBeGreaterThan(0);
      for (const ref of claim.support) expect(refs.has(ref)).toBe(true);
    }
    const citedRefs = new Set(answer.claims.flatMap((claim) => claim.support));
    expect(citedRefs.has(scheduleSource?.ref ?? "")).toBe(true);
    expect(citedRefs.has(approverSource?.ref ?? "")).toBe(true);
    expect(
      answer.claims.some(
        (claim) =>
          claim.text.includes("Dana Whitfield") &&
          claim.support.includes(approverSource?.ref ?? ""),
      ),
    ).toBe(true);
    expect(
      answer.claims.some(
        (claim) =>
          claim.text.includes("Monday") &&
          claim.support.includes(scheduleSource?.ref ?? ""),
      ),
    ).toBe(true);
  });
});
