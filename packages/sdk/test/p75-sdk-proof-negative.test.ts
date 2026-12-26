import { describe, expect, test } from "bun:test";
import {
  P75_SDK_PROOF_SCHEMA,
  normalizeSdkRecallProof,
  type NormalizedSdkCitation,
  type NormalizedSdkRecallProof,
} from "../src/p75-sdk-proof.ts";

function assertProofEnvelope(proof: NormalizedSdkRecallProof): void {
  expect(proof.schema).toBe(P75_SDK_PROOF_SCHEMA);
  expect(typeof proof.status).toBe("string");
  expect(Array.isArray(proof.citations)).toBe(true);
  expect(
    proof.clarificationNeeded === null ||
      (typeof proof.clarificationNeeded === "object" &&
        !Array.isArray(proof.clarificationNeeded)),
  ).toBe(true);
  expect(
    proof.livingBlocks === null ||
      (typeof proof.livingBlocks === "object" &&
        !Array.isArray(proof.livingBlocks)),
  ).toBe(true);
  expect(typeof proof.legacyServerMode).toBe("boolean");
}

describe("p75 SDK recall proof negative controls", () => {
  test("old server omitting clarificationNeeded/livingBlocks/verifiedAt reports legacy mode and null optionals", () => {
    const legacyRaw: Readonly<Record<string, unknown>> = {
      status: "ok",
      items: [
        {
          id: "legacy-item-1",
          type: "evidence",
          scopeId: "scope:legacy",
          content: "legacy server content",
          citations: [
            {
              evidenceId: "ev-legacy-1",
              contentHash: "hash-legacy-1",
              quote: "legacy server quote",
              sourceUri: "doc://legacy#1",
            },
          ],
        },
      ],
    };

    let proof: NormalizedSdkRecallProof | null = null;
    expect(() => {
      proof = normalizeSdkRecallProof(legacyRaw);
    }).not.toThrow();

    expect(proof).not.toBeNull();
    assertProofEnvelope(proof as unknown as NormalizedSdkRecallProof);

    const normalized = proof as unknown as NormalizedSdkRecallProof;
    expect(normalized.legacyServerMode).toBe(true);
    expect(normalized.clarificationNeeded).toBeNull();
    expect(normalized.livingBlocks).toBeNull();
    expect(normalized.status).toBe("ok");
    expect(normalized.citations).toHaveLength(1);

    const citation: NormalizedSdkCitation = normalized.citations[0]!;
    expect(citation.evidenceId).toBe("ev-legacy-1");
    expect(citation.quote).toBe("legacy server quote");
    expect(citation.verifiedAt).toBeNull();
    expect(citation.sourceUri).toBe("doc://legacy#1");
  });

  test("empty quote string citation is normalized to null and never remains an empty string", () => {
    const raw: Readonly<Record<string, unknown>> = {
      status: "ok",
      clarificationNeeded: { query: "ambiguous" },
      livingBlocks: { version: 1 },
      items: [
        {
          id: "item-empty-quote",
          type: "evidence",
          scopeId: "scope:empty-quote",
          content: "content with blank citation",
          citations: [
            {
              evidenceId: "ev-empty-quote",
              contentHash: "hash-empty-quote",
              quote: "",
              verifiedAt: null,
              sourceUri: "doc://empty-quote#1",
            },
          ],
        },
      ],
    };

    let proof: NormalizedSdkRecallProof | null = null;
    expect(() => {
      proof = normalizeSdkRecallProof(raw);
    }).not.toThrow();

    expect(proof).not.toBeNull();
    assertProofEnvelope(proof as unknown as NormalizedSdkRecallProof);

    const normalized = proof as unknown as NormalizedSdkRecallProof;
    expect(normalized.legacyServerMode).toBe(false);
    expect(normalized.citations).toHaveLength(1);

    const citation: NormalizedSdkCitation = normalized.citations[0]!;
    expect(citation.evidenceId).toBe("ev-empty-quote");
    expect(citation.quote).toBeNull();
    expect(citation.quote).not.toBe("");

    for (const each of normalized.citations) {
      expect(each.quote).not.toBe("");
    }
  });

  test("malformed and non-array items do not crash normalization", () => {
    const malformedInputs: ReadonlyArray<Readonly<Record<string, unknown>>> = [
      { status: "ok", items: "not-an-array" },
      { status: "ok", items: 42 },
      { status: "ok", items: null },
      { status: "ok", items: { length: 1, 0: { citations: [] } } },
      { status: "ok", items: true },
      { status: "ok" },
      {
        status: "ok",
        items: [
          null,
          "bad-item",
          42,
          {},
          { id: "bad-citations", citations: "not-an-array" },
          {
            id: "bad-citation-members",
            citations: [null, "bad-citation", 7, { evidenceId: "ev-no-quote", quote: "" }],
          },
        ],
      },
    ];

    for (const raw of malformedInputs) {
      let proof: NormalizedSdkRecallProof | null = null;
      expect(() => {
        proof = normalizeSdkRecallProof(raw);
      }).not.toThrow();

      expect(proof).not.toBeNull();
      assertProofEnvelope(proof as unknown as NormalizedSdkRecallProof);

      const normalized = proof as unknown as NormalizedSdkRecallProof;
      for (const citation of normalized.citations) {
        expect(typeof citation.evidenceId).toBe("string");
        expect(citation.quote === null || typeof citation.quote === "string").toBe(true);
        expect(citation.quote).not.toBe("");
        expect(
          citation.verifiedAt === null || typeof citation.verifiedAt === "string",
        ).toBe(true);
        expect(
          citation.quoteDigest === null || typeof citation.quoteDigest === "string",
        ).toBe(true);
        expect(
          citation.sourceUri === null || typeof citation.sourceUri === "string",
        ).toBe(true);
      }
    }

    const nonArrayProof = normalizeSdkRecallProof({ status: "ok", items: "not-an-array" });
    expect(nonArrayProof.citations).toEqual([]);

    const absentItemsProof = normalizeSdkRecallProof({ status: "ok" });
    expect(absentItemsProof.citations).toEqual([]);
  });
});
