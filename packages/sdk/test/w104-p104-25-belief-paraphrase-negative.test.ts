import { describe, expect, test } from "bun:test";

import { runAnswerSession, type AnswerReader } from "../src/answer-session.ts";
import {
  verifyAnswerGrounding,
  type GroundingAnswer,
  type ParentContent,
} from "../src/answer-grounding.ts";
import {
  checkExcerptCoverage,
  findQuoteSpans,
} from "@mocaos/cortex-core";
import type {
  RecallItem,
  RecallResponse,
} from "../src/types.ts";

const SCOPE = "scope:w104-p104-25";
const REV = "rev-w104-p104-25-a";
const HASH = "a".repeat(64);
const AT = Date.UTC(2026, 11, 28, 18, 12, 0);
const QUERY = "Where are refrigerated parcels routed?";
const utf8 = new TextEncoder();
const len = (value: string) => utf8.encode(value).length;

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

function parentMap(
  evidenceId: string,
  content: string,
  revision = REV,
): Map<string, ParentContent> {
  return new Map([
    [
      `${SCOPE}::${evidenceId}`,
      { scopeId: SCOPE, revision, content, evidenceId },
    ],
  ]);
}

function evidenceItem(
  id: string,
  content: string,
  revision = REV,
): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId: SCOPE,
    score: 1,
    content,
    instruction: false,
    contentHash: HASH,
    integrity: "verified_internal",
    recordedAt: AT,
    validAt: AT,
    sourceUri: "note://w104-p104-25",
    locator: {
      kind: "document",
      revision,
      contentHash: HASH,
      sourceUri: "note://w104-p104-25",
    },
  };
}

// ---------------------------------------------------------------------------
// 1. A belief paraphrase is not a parent quote.
// ---------------------------------------------------------------------------

describe("p104-25 counterexample 1: belief paraphrase is not a parent quote", () => {
  const PARENT = "Refrigerated parcels are routed to the Green depot.";
  const PARAPHRASE = "Refrigerated parcels routed to the Green depot.";
  const EVIDENCE_ID = "ev-parent-route";

  const beliefItem: RecallItem = {
    id: "belief-route-1",
    type: "belief",
    scopeId: SCOPE,
    score: 1,
    content: PARAPHRASE,
    instruction: false,
    contentHash: HASH,
    integrity: "verified_internal",
    recordedAt: AT,
    validAt: AT,
    kind: "fact",
    claimKey: "route.refrigerated",
    standing: "accepted",
    citations: [
      {
        evidenceId: EVIDENCE_ID,
        contentHash: HASH,
        quote: PARENT,
        quoteDigest: HASH,
        verifiedAt: new Date(AT).toISOString(),
        quoteStatus: "verified",
        locator: {
          kind: "document",
          revision: REV,
          contentHash: HASH,
          sourceUri: "note://w104-p104-25",
        },
      },
    ],
    locator: {
      kind: "document",
      revision: REV,
      contentHash: HASH,
      sourceUri: "note://w104-p104-25",
    },
  };

  function groundingAnswer(quote: string): GroundingAnswer {
    return {
      schema: "cortex/answer@1",
      instruction: false,
      outcome: "supported",
      stop: "covered",
      claims: [{ text: quote, support: ["s1"] }],
      sources: [
        {
          ref: "s1",
          scopeId: SCOPE,
          evidenceId: EVIDENCE_ID,
          revision: REV,
          quote,
          locator: { unit: "utf8_byte", start: 0, end: len(quote) },
        },
      ],
      missing: [],
      calls: { recall: 1, composition: 0 },
    };
  }

  test("verifyAnswerGrounding rejects a belief paraphrase but accepts the exact parent bytes", () => {
    const parents = parentMap(EVIDENCE_ID, PARENT);

    const paraphrase = verifyAnswerGrounding(groundingAnswer(PARAPHRASE), parents);
    expect(paraphrase.ok).toBe(false);
    expect(paraphrase.errors.length).toBeGreaterThan(0);
    expect(paraphrase.errors.join("\n")).toMatch(
      /quote does not match parent bytes at locator|locator out of range|splits an invalid UTF-8 sequence/i,
    );

    const exact = verifyAnswerGrounding(groundingAnswer(PARENT), parents);
    expect(exact).toEqual({ ok: true, errors: [] });
  });

  test("runAnswerSession never emits the belief paraphrase as the parent quote", async () => {
    const parents = parentMap(EVIDENCE_ID, PARENT);
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, [beliefItem]),
      query: QUERY,
      now: () => AT,
    });

    for (const source of answer.sources) {
      expect(source.evidenceId).toBe(EVIDENCE_ID);
      expect(source.quote).not.toBe(PARAPHRASE);
      expect(source.quote).toBe(PARENT);
      expect(source.locator.unit).toBe("utf8_byte");
      const sliced = Buffer.from(PARENT, "utf8")
        .subarray(source.locator.start, source.locator.end)
        .toString("utf8");
      expect(sliced).toBe(source.quote);
    }
    expect(
      verifyAnswerGrounding(answer as unknown as GroundingAnswer, parents),
    ).toEqual({ ok: true, errors: [] });

    // Matched recovery control: a plain evidence recall yields a byte-verified
    // claim and packet so the negative is not a blanket refusal.
    const live = await runAnswerSession({
      recall: async (query) =>
        reply(query, [evidenceItem(EVIDENCE_ID, PARENT)]),
      query: QUERY,
      now: () => AT,
    });
    expect(live.outcome).toBe("supported");
    expect(live.stop).toBe("covered");
    expect(live.claims.length).toBeGreaterThan(0);
    expect(live.sources.length).toBeGreaterThan(0);
    expect(
      verifyAnswerGrounding(live as unknown as GroundingAnswer, parents),
    ).toEqual({ ok: true, errors: [] });
    for (const source of live.sources) {
      expect(source.quote).toBe(PARENT);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Excerpt relabeled at offset 0 after multibyte text fails verification.
// ---------------------------------------------------------------------------

describe("p104-25 counterexample 2: offset-zero excerpt relabel after multibyte text", () => {
  const PREFIX = "Prüfvermerk für die Geschäftsstelle: 東京支店 😀 — ";
  const QUOTE = "Die Freigabe erfolgt am 14. März 2026 für 4 Stunden.";
  const PARENT = `${PREFIX}${QUOTE} ✅`;
  const EVIDENCE_ID = "ev-multibyte-parent";
  const expectedStart = Buffer.byteLength(PREFIX, "utf8");
  const expectedEnd = expectedStart + Buffer.byteLength(QUOTE, "utf8");

  function groundingAnswer(quote: string, start: number, end: number): GroundingAnswer {
    return {
      schema: "cortex/answer@1",
      instruction: false,
      outcome: "supported",
      stop: "covered",
      claims: [{ text: quote, support: ["s1"] }],
      sources: [
        {
          ref: "s1",
          scopeId: SCOPE,
          evidenceId: EVIDENCE_ID,
          revision: REV,
          quote,
          locator: { unit: "utf8_byte", start, end },
        },
      ],
      missing: [],
      calls: { recall: 1, composition: 0 },
    };
  }

  test("verifyAnswerGrounding rejects offset 0 and accepts the UTF-8 byte span after multibyte text", () => {
    const parents = parentMap(EVIDENCE_ID, PARENT);
    const spans = findQuoteSpans(PARENT, QUOTE);
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.utf8ByteStart).toBe(expectedStart);
    expect(span.utf8ByteStart).toBeGreaterThan(PREFIX.length);
    expect(span.utf8ByteEnd).toBe(expectedEnd);
    expect(
      Buffer.from(PARENT, "utf8")
        .subarray(span.utf8ByteStart, span.utf8ByteEnd)
        .toString("utf8"),
    ).toBe(QUOTE);

    const relabeled = verifyAnswerGrounding(
      groundingAnswer(QUOTE, 0, len(QUOTE)),
      parents,
    );
    expect(relabeled.ok).toBe(false);
    expect(relabeled.errors.length).toBeGreaterThan(0);
    expect(relabeled.errors.join("\n")).toMatch(/quote does not match|splits an invalid UTF-8 sequence/i);

    const exact = verifyAnswerGrounding(
      groundingAnswer(QUOTE, expectedStart, expectedEnd),
      parents,
    );
    expect(exact).toEqual({ ok: true, errors: [] });

    const coverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "multibyte-quote",
          quote: QUOTE,
          scopeId: SCOPE,
          evidenceId: EVIDENCE_ID,
          contentHash: HASH,
          sourceContent: PARENT,
        },
      ],
      excerpts: [
        {
          id: EVIDENCE_ID,
          scopeId: SCOPE,
          evidenceId: EVIDENCE_ID,
          contentHash: HASH,
          content: PARENT,
        },
      ],
    });
    expect(coverage.ok).toBe(true);
    expect(coverage.requirements[0]?.match?.utf8ByteStart).toBe(expectedStart);
  });

  test("runAnswerSession does not relabel an excerpt at offset 0 against the full parent bytes", async () => {
    const parents = parentMap(EVIDENCE_ID, PARENT);
    // Two recall items for the same evidence revision: the full parent and a
    // suffix excerpt whose real match starts after the multibyte preamble.
    const items: RecallItem[] = [
      evidenceItem(EVIDENCE_ID, PARENT),
      evidenceItem(EVIDENCE_ID, QUOTE),
    ];
    const answer = await runAnswerSession({
      recall: async (query) => reply(query, items),
      query: "Wann ist die Freigabe für 4 Stunden?",
      now: () => AT,
    });

    for (const source of answer.sources) {
      expect(source.evidenceId).toBe(EVIDENCE_ID);
      expect(source.locator.unit).toBe("utf8_byte");
      const sliced = Buffer.from(PARENT, "utf8")
        .subarray(source.locator.start, source.locator.end)
        .toString("utf8");
      expect(sliced).toBe(source.quote);
      if (source.quote === QUOTE) {
        expect(source.locator.start).toBe(expectedStart);
        expect(source.locator.start).toBeGreaterThan(0);
        expect(source.locator.end).toBe(expectedEnd);
      }
    }
    expect(
      answer.sources.some(
        (source) => source.quote === QUOTE && source.locator.start === 0,
      ),
    ).toBe(false);
    expect(
      verifyAnswerGrounding(answer as unknown as GroundingAnswer, parents),
    ).toEqual({ ok: true, errors: [] });

    // Matched recovery control: a reader that preserves the nonzero byte span
    // is accepted, while the offset-zero relabel is discarded.
    const reader: AnswerReader = async (input) => {
      const source = input.sources[0]!;
      return {
        outcome: "supported",
        claims: [{ text: QUOTE, support: [source.ref] }],
        sources: [
          {
            ...source,
            quote: QUOTE,
            locator: { unit: "utf8_byte", start: expectedStart, end: expectedEnd },
          },
        ],
      };
    };
    const accepted = await runAnswerSession({
      recall: async (query) => reply(query, [evidenceItem(EVIDENCE_ID, PARENT)]),
      query: "Wann ist die Freigabe für 4 Stunden?",
      reader,
      now: () => AT,
    });
    expect(accepted.outcome).toBe("supported");
    expect(accepted.stop).toBe("covered");
    expect(accepted.claims.some((claim) => claim.text === QUOTE)).toBe(true);

    const badReader: AnswerReader = async (input) => {
      const source = input.sources[0]!;
      return {
        outcome: "supported",
        claims: [{ text: QUOTE, support: [source.ref] }],
        sources: [
          {
            ...source,
            quote: QUOTE,
            locator: { unit: "utf8_byte", start: 0, end: len(QUOTE) },
          },
        ],
      };
    };
    const rejected = await runAnswerSession({
      recall: async (query) => reply(query, [evidenceItem(EVIDENCE_ID, PARENT)]),
      query: "Wann ist die Freigabe für 4 Stunden?",
      reader: badReader,
      now: () => AT,
    });
    expect(rejected.stop).toBe("invalid_generation");
    expect(
      rejected.sources.some(
        (source) => source.quote === QUOTE && source.locator.start === 0,
      ),
    ).toBe(false);
    expect(rejected.claims.some((claim) => claim.text === QUOTE)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. Unavailable / forgotten parent evidence omits the dependent claim.
// ---------------------------------------------------------------------------

describe("p104-25 counterexample 3: unavailable parent omits the dependent claim", () => {
  const BELIEF_TEXT = "Refrigerated parcels are routed to the Blue depot.";
  const EVIDENCE_ID = "ev-forgotten-parent";

  const withdrawnItem: RecallItem = {
    id: "belief-forgotten-1",
    type: "belief",
    scopeId: SCOPE,
    score: 1,
    content: BELIEF_TEXT,
    instruction: false,
    contentHash: HASH,
    integrity: "verified_internal",
    recordedAt: AT,
    validAt: AT,
    kind: "fact",
    claimKey: "route.blue",
    standing: "accepted",
    citations: [
      {
        evidenceId: EVIDENCE_ID,
        contentHash: HASH,
        quoteStatus: "withdrawn",
        quoteDigest: null,
        verifiedAt: null,
        locator: {
          kind: "document",
          revision: REV,
          contentHash: HASH,
          sourceUri: "note://w104-p104-25",
        },
      },
    ],
    locator: {
      kind: "document",
      revision: REV,
      contentHash: HASH,
      sourceUri: "note://w104-p104-25",
    },
  };

  const noCitationItem: RecallItem = {
    id: "belief-nocite-1",
    type: "belief",
    scopeId: SCOPE,
    score: 1,
    content: BELIEF_TEXT,
    instruction: false,
    contentHash: HASH,
    integrity: "verified_internal",
    recordedAt: AT,
    validAt: AT,
    kind: "fact",
    claimKey: "route.blue",
    standing: "accepted",
    locator: {
      kind: "document",
      revision: REV,
      contentHash: HASH,
      sourceUri: "note://w104-p104-25",
    },
  };

  test("verifyAnswerGrounding fails closed when the parent content is missing", () => {
    const answer: GroundingAnswer = {
      schema: "cortex/answer@1",
      instruction: false,
      outcome: "supported",
      stop: "covered",
      claims: [{ text: BELIEF_TEXT, support: ["s1"] }],
      sources: [
        {
          ref: "s1",
          scopeId: SCOPE,
          evidenceId: EVIDENCE_ID,
          revision: REV,
          quote: BELIEF_TEXT,
          locator: { unit: "utf8_byte", start: 0, end: len(BELIEF_TEXT) },
        },
      ],
      missing: [],
      calls: { recall: 1, composition: 0 },
    };
    const missing = verifyAnswerGrounding(answer, new Map());
    expect(missing.ok).toBe(false);
    expect(missing.errors.join("\n")).toMatch(/missing parent content/i);

    const recovered = verifyAnswerGrounding(
      answer,
      parentMap(EVIDENCE_ID, BELIEF_TEXT),
    );
    expect(recovered).toEqual({ ok: true, errors: [] });
  });

  test("runAnswerSession omits claims whose parent is withdrawn or unresolvable", async () => {
    const withdrawn = await runAnswerSession({
      recall: async (query) => reply(query, [withdrawnItem]),
      query: QUERY,
      now: () => AT,
    });
    expect(withdrawn.sources.some((source) => source.evidenceId === EVIDENCE_ID)).toBe(false);
    expect(withdrawn.claims.some((claim) => claim.text.includes("Blue depot"))).toBe(false);
    expect(withdrawn.claims.length).toBe(0);
    expect(withdrawn.outcome).not.toBe("supported");

    const uncited = await runAnswerSession({
      recall: async (query) => reply(query, [noCitationItem]),
      query: QUERY,
      now: () => AT,
    });
    expect(uncited.sources.some((source) => source.evidenceId === "belief-nocite-1")).toBe(false);
    expect(uncited.claims.some((claim) => claim.text.includes("Blue depot"))).toBe(false);
    expect(uncited.claims.length).toBe(0);
    expect(uncited.outcome).not.toBe("supported");

    // Matched recovery control: when the live parent evidence is available,
    // the same query emits a verified claim and a verifiable packet.
    const liveText = "Refrigerated parcels are routed to the Green depot.";
    const live = await runAnswerSession({
      recall: async (query) =>
        reply(query, [evidenceItem("ev-live-parent", liveText)]),
      query: QUERY,
      now: () => AT,
    });
    expect(live.outcome).toBe("supported");
    expect(live.stop).toBe("covered");
    expect(live.claims.length).toBeGreaterThan(0);
    expect(live.sources.length).toBeGreaterThan(0);
    expect(
      verifyAnswerGrounding(
        live as unknown as GroundingAnswer,
        parentMap("ev-live-parent", liveText),
      ),
    ).toEqual({ ok: true, errors: [] });
  });
});
