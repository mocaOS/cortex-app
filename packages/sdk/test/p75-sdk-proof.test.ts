/**
 * SDK recall proof normalization across embedded/REST camelCase and MCP
 * snake_case responses, including older servers that omit proof extensions.
 */

import { describe, expect, test } from "bun:test";

import {
  normalizeSdkRecallProof,
  P75_SDK_PROOF_SCHEMA,
  type NormalizedSdkRecallProof,
} from "../src/p75-sdk-proof.ts";

const QUOTE = "Refunds remain decimal under the finance exception.";
const DIGEST = "a".repeat(64);
const VERIFIED_AT = "2026-12-26T00:00:00.000Z";
const SOURCE_URI = "file:///policy/finance.md";

describe("normalizeSdkRecallProof", () => {
  test("maps camelCase embedded/REST evidence responses", () => {
    const raw = {
      status: "ok",
      items: [
        {
          id: "ev_1",
          citations: [
            {
              evidenceId: "ev_1",
              quote: QUOTE,
              quoteDigest: DIGEST,
              verifiedAt: VERIFIED_AT,
              sourceUri: SOURCE_URI,
            },
          ],
        },
      ],
      clarificationNeeded: { needed: true, terms: ["refunds"] },
      livingBlocks: { blocks: [{ id: "lb_1" }] },
    };

    const normalized = normalizeSdkRecallProof(raw);

    expect(normalized).toEqual({
      schema: P75_SDK_PROOF_SCHEMA,
      status: "ok",
      citations: [
        {
          evidenceId: "ev_1",
          quote: QUOTE,
          quoteDigest: DIGEST,
          verifiedAt: VERIFIED_AT,
          sourceUri: SOURCE_URI,
        },
      ],
      clarificationNeeded: { needed: true, terms: ["refunds"] },
      livingBlocks: { blocks: [{ id: "lb_1" }] },
      legacyServerMode: false,
    } satisfies NormalizedSdkRecallProof);
  });

  test("maps snake_case MCP evidence responses", () => {
    const raw = {
      status: "nothing_known",
      items: [
        {
          id: "ev_2",
          citations: [
            {
              evidence_id: "ev_2",
              quote: QUOTE,
              quote_digest: DIGEST,
              verified_at: VERIFIED_AT,
              source_uri: SOURCE_URI,
            },
          ],
        },
      ],
      clarification_needed: { needed: true, question: "Which exporter?" },
      living_blocks: { blocks: [{ id: "lb_2" }] },
    };

    const normalized = normalizeSdkRecallProof(raw);

    expect(normalized.status).toBe("nothing_known");
    expect(normalized.citations).toEqual([
      {
        evidenceId: "ev_2",
        quote: QUOTE,
        quoteDigest: DIGEST,
        verifiedAt: VERIFIED_AT,
        sourceUri: SOURCE_URI,
      },
    ]);
    expect(normalized.clarificationNeeded).toEqual({
      needed: true,
      question: "Which exporter?",
    });
    expect(normalized.livingBlocks).toEqual({ blocks: [{ id: "lb_2" }] });
    expect(normalized.legacyServerMode).toBe(false);
  });

  test("normalizes empty quotes to null and preserves other absent fields", () => {
    const normalized = normalizeSdkRecallProof({
      status: "ok",
      items: [
        {
          citations: [
            { evidence_id: "ev_empty", quote: "", quote_digest: null },
            { evidenceId: "ev_missing", quote: null },
            { evidenceId: "ev_absent" },
          ],
        },
      ],
      livingBlocks: {},
    });

    expect(normalized.citations).toEqual([
      {
        evidenceId: "ev_empty",
        quote: null,
        quoteDigest: null,
        verifiedAt: null,
        sourceUri: null,
      },
      {
        evidenceId: "ev_missing",
        quote: null,
        quoteDigest: null,
        verifiedAt: null,
        sourceUri: null,
      },
      {
        evidenceId: "ev_absent",
        quote: null,
        quoteDigest: null,
        verifiedAt: null,
        sourceUri: null,
      },
    ]);
    expect(normalized.legacyServerMode).toBe(false);
  });

  test("flags legacy server mode when all proof extension keys are absent", () => {
    const normalized = normalizeSdkRecallProof({
      status: "ok",
      items: [
        {
          id: "ev_old",
          citations: [
            {
              evidenceId: "ev_old",
              quote: "Old unverified quote",
              contentHash: DIGEST,
            },
          ],
        },
      ],
    });

    expect(normalized.legacyServerMode).toBe(true);
    expect(normalized.clarificationNeeded).toBeNull();
    expect(normalized.livingBlocks).toBeNull();
    expect(normalized.citations).toEqual([
      {
        evidenceId: "ev_old",
        quote: "Old unverified quote",
        quoteDigest: null,
        verifiedAt: null,
        sourceUri: null,
      },
    ]);
  });

  test("treats any present proof key, even null, as non-legacy", () => {
    const cases: Array<Record<string, unknown>> = [
      { status: "ok", items: [], clarificationNeeded: null },
      { status: "ok", items: [], clarification_needed: null },
      { status: "ok", items: [], livingBlocks: null },
      { status: "ok", items: [], living_blocks: null },
      {
        status: "ok",
        items: [{ citations: [{ evidence_id: "ev_1", verified_at: null }] }],
      },
      {
        status: "ok",
        items: [{ citations: [{ evidenceId: "ev_1", verifiedAt: null }] }],
      },
    ];

    for (const raw of cases) {
      expect(normalizeSdkRecallProof(raw).legacyServerMode).toBe(false);
    }
  });

  test("accepts top-level citations and structuredContent envelopes", () => {
    const direct = normalizeSdkRecallProof({
      status: "ok",
      citations: [
        {
          evidence_id: "ev_top",
          quote: QUOTE,
          quote_digest: DIGEST,
          verified_at: VERIFIED_AT,
          source_uri: SOURCE_URI,
        },
      ],
    });
    expect(direct.citations[0]).toEqual({
      evidenceId: "ev_top",
      quote: QUOTE,
      quoteDigest: DIGEST,
      verifiedAt: VERIFIED_AT,
      sourceUri: SOURCE_URI,
    });
    expect(direct.legacyServerMode).toBe(false);

    const wrapped = normalizeSdkRecallProof({
      structuredContent: {
        status: "ok",
        items: [
          {
            citations: [
              {
                evidence_id: "ev_mcp",
                quote: QUOTE,
                quote_digest: DIGEST,
                verified_at: VERIFIED_AT,
              },
            ],
          },
        ],
        clarification_needed: { needed: true },
      },
    });
    expect(wrapped.citations).toHaveLength(1);
    expect(wrapped.clarificationNeeded).toEqual({ needed: true });
    expect(wrapped.legacyServerMode).toBe(false);

    const resultWrapped = normalizeSdkRecallProof({
      status: "ok",
      result: {
        items: [{ citations: [{ evidenceId: "ev_result", quote: QUOTE }] }],
        livingBlocks: { blocks: [] },
      },
    });
    expect(resultWrapped.status).toBe("ok");
    expect(resultWrapped.citations.map((citation) => citation.evidenceId)).toEqual([
      "ev_result",
    ]);
    expect(resultWrapped.livingBlocks).toEqual({ blocks: [] });
    expect(resultWrapped.legacyServerMode).toBe(false);
  });

  test("survives malformed and omitted fields without throwing", () => {
    const malformed = normalizeSdkRecallProof({});
    expect(malformed).toEqual({
      schema: P75_SDK_PROOF_SCHEMA,
      status: "unknown",
      citations: [],
      clarificationNeeded: null,
      livingBlocks: null,
      legacyServerMode: true,
    });

    const wrongTypes = normalizeSdkRecallProof({
      status: 42,
      items: [
        null,
        "not-an-item",
        {
          citations: [
            null,
            "bare-string",
            {
              evidenceId: 7,
              evidence_id: "ev_snake",
              quote: 12,
              quoteDigest: "",
              verified_at: "",
              source_uri: null,
            },
          ],
        },
      ],
      clarificationNeeded: ["not", "a", "record"],
      livingBlocks: "not-a-record",
    });
    expect(wrongTypes.status).toBe("unknown");
    expect(wrongTypes.citations).toEqual([
      {
        evidenceId: "ev_snake",
        quote: null,
        quoteDigest: null,
        verifiedAt: null,
        sourceUri: null,
      },
    ]);
    expect(wrongTypes.clarificationNeeded).toBeNull();
    expect(wrongTypes.livingBlocks).toBeNull();
    // The proof keys are present even though their values are not records.
    expect(wrongTypes.legacyServerMode).toBe(false);
  });

  test("falls back to nested explanation clarification without marking modern", () => {
    const normalized = normalizeSdkRecallProof({
      status: "nothing_known",
      items: [],
      explanation: { clarificationNeeded: { needed: true } },
    });
    expect(normalized.clarificationNeeded).toEqual({ needed: true });
    expect(normalized.legacyServerMode).toBe(true);
  });

  test("does not mutate the raw response", () => {
    const raw = {
      status: "ok",
      items: [
        {
          citations: [
            {
              evidenceId: "ev_1",
              quote: "",
              quoteDigest: DIGEST,
              verifiedAt: VERIFIED_AT,
              sourceUri: SOURCE_URI,
            },
          ],
        },
      ],
      clarificationNeeded: { needed: true },
    };
    const before = JSON.stringify(raw);
    normalizeSdkRecallProof(raw);
    expect(JSON.stringify(raw)).toBe(before);
  });
});
