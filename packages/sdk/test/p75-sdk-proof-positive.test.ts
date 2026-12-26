import { describe, expect, test } from "bun:test";

import {
  P75_SDK_PROOF_SCHEMA,
  normalizeSdkRecallProof,
  type NormalizedSdkCitation,
  type NormalizedSdkRecallProof,
} from "../src/p75-sdk-proof.ts";

const QUOTE_DIGEST_ONE =
  "1111111111111111111111111111111111111111111111111111111111111111";
const QUOTE_DIGEST_TWO =
  "2222222222222222222222222222222222222222222222222222222222222222";
const VERIFIED_AT_ONE = "2026-12-26T00:00:00.000Z";
const VERIFIED_AT_TWO = "2026-12-26T00:01:00.000Z";

const EXPECTED_CITATIONS: NormalizedSdkCitation[] = [
  {
    evidenceId: "ev-release-train",
    quote: "The release train departs every Tuesday at 09:00 UTC.",
    quoteDigest: QUOTE_DIGEST_ONE,
    verifiedAt: VERIFIED_AT_ONE,
    sourceUri: "doc://handbook/release-train#departure",
  },
  {
    evidenceId: "ev-signed-artifacts",
    quote: "Artifacts are signed before the release train departs.",
    quoteDigest: QUOTE_DIGEST_TWO,
    verifiedAt: VERIFIED_AT_TWO,
    sourceUri: "doc://handbook/release-train#signing",
  },
];

const CLARIFICATION_NEEDED: Record<string, unknown> = {
  question: "Which release train do you mean?",
  candidates: ["tuesday-0900", "friday-1700"],
  reason: "ambiguous_query",
};

const LIVING_BLOCKS: Record<string, unknown> = {
  schema: "cortex/p74-living-recall@1",
  activeBlocks: [
    {
      blockId: "block-release-cadence",
      scopeId: "scope:p75-sdk-proof",
      slug: "release-cadence",
      heading: "Release cadence",
      status: "active",
      text: "The release train departs every Tuesday at 09:00 UTC.",
      supportIds: ["ev-release-train"],
      invalidatedSupportIds: [],
      repairPaused: false,
      overlayApplied: false,
    },
  ],
  withheldBlocks: [],
  blockedBlocks: [],
  wroteToStorage: false,
};

const REST_CAMEL_CASE_PAYLOAD: Readonly<Record<string, unknown>> = {
  status: "ok",
  scope: "scope:p75-sdk-proof",
  items: [
    {
      id: "item-release-train",
      type: "evidence",
      scopeId: "scope:p75-sdk-proof",
      content: "The release train departs every Tuesday at 09:00 UTC.",
      citations: [
        {
          evidenceId: "ev-release-train",
          contentHash: QUOTE_DIGEST_ONE,
          quote: "The release train departs every Tuesday at 09:00 UTC.",
          quoteDigest: QUOTE_DIGEST_ONE,
          verifiedAt: VERIFIED_AT_ONE,
          sourceUri: "doc://handbook/release-train#departure",
        },
        {
          evidenceId: "ev-signed-artifacts",
          contentHash: QUOTE_DIGEST_TWO,
          quote: "Artifacts are signed before the release train departs.",
          quoteDigest: QUOTE_DIGEST_TWO,
          verifiedAt: VERIFIED_AT_TWO,
          sourceUri: "doc://handbook/release-train#signing",
        },
      ],
    },
  ],
  clarificationNeeded: CLARIFICATION_NEEDED,
  livingBlocks: LIVING_BLOCKS,
};

const MCP_SNAKE_CASE_PAYLOAD: Readonly<Record<string, unknown>> = {
  status: "ok",
  scope: "scope:p75-sdk-proof",
  items: [
    {
      id: "item-release-train",
      type: "evidence",
      scope_id: "scope:p75-sdk-proof",
      text: "The release train departs every Tuesday at 09:00 UTC.",
      citations: [
        {
          evidence_id: "ev-release-train",
          quote: "The release train departs every Tuesday at 09:00 UTC.",
          quote_digest: QUOTE_DIGEST_ONE,
          verified_at: VERIFIED_AT_ONE,
          source_uri: "doc://handbook/release-train#departure",
        },
        {
          evidence_id: "ev-signed-artifacts",
          quote: "Artifacts are signed before the release train departs.",
          quote_digest: QUOTE_DIGEST_TWO,
          verified_at: VERIFIED_AT_TWO,
          source_uri: "doc://handbook/release-train#signing",
        },
      ],
    },
  ],
  clarification_needed: CLARIFICATION_NEEDED,
  living_blocks: LIVING_BLOCKS,
};

function expectExactNormalizedProof(
  proof: NormalizedSdkRecallProof,
  expectedCitations: NormalizedSdkCitation[],
): void {
  expect(proof).toEqual({
    schema: P75_SDK_PROOF_SCHEMA,
    status: "ok",
    citations: expectedCitations,
    clarificationNeeded: CLARIFICATION_NEEDED,
    livingBlocks: LIVING_BLOCKS,
    legacyServerMode: false,
  });
  expect(Object.keys(proof).sort()).toEqual([
    "citations",
    "clarificationNeeded",
    "legacyServerMode",
    "livingBlocks",
    "schema",
    "status",
  ]);
  expect(proof.schema).toBe("cortex/p75-sdk-proof@1");
  expect(proof.legacyServerMode).toBe(false);
  expect(proof.citations).toHaveLength(2);
  for (const citation of proof.citations) {
    expect(Object.keys(citation).sort()).toEqual([
      "evidenceId",
      "quote",
      "quoteDigest",
      "sourceUri",
      "verifiedAt",
    ]);
  }
}

describe("SDK recall proof independent positive control", () => {
  test("camelCase REST payload normalizes verified citations, clarificationNeeded and livingBlocks", () => {
    const proof: NormalizedSdkRecallProof =
      normalizeSdkRecallProof(REST_CAMEL_CASE_PAYLOAD);

    expectExactNormalizedProof(proof, EXPECTED_CITATIONS);
    expect(proof.citations[0]).toEqual({
      evidenceId: "ev-release-train",
      quote: "The release train departs every Tuesday at 09:00 UTC.",
      quoteDigest: QUOTE_DIGEST_ONE,
      verifiedAt: VERIFIED_AT_ONE,
      sourceUri: "doc://handbook/release-train#departure",
    });
    expect(proof.citations[1]).toEqual({
      evidenceId: "ev-signed-artifacts",
      quote: "Artifacts are signed before the release train departs.",
      quoteDigest: QUOTE_DIGEST_TWO,
      verifiedAt: VERIFIED_AT_TWO,
      sourceUri: "doc://handbook/release-train#signing",
    });
  });

  test("snake_case MCP payload normalizes verified citations, clarificationNeeded and livingBlocks", () => {
    const proof: NormalizedSdkRecallProof = normalizeSdkRecallProof(
      MCP_SNAKE_CASE_PAYLOAD,
    );

    expectExactNormalizedProof(proof, EXPECTED_CITATIONS);
    expect(proof.citations).toEqual(EXPECTED_CITATIONS);
    expect(proof.clarificationNeeded).toEqual(CLARIFICATION_NEEDED);
    expect(proof.livingBlocks).toEqual(LIVING_BLOCKS);
  });

  test("camelCase REST and snake_case MCP payloads produce exact field parity", () => {
    const restProof = normalizeSdkRecallProof(REST_CAMEL_CASE_PAYLOAD);
    const mcpProof = normalizeSdkRecallProof(MCP_SNAKE_CASE_PAYLOAD);
    const wrappedMcpProof = normalizeSdkRecallProof({
      structuredContent: MCP_SNAKE_CASE_PAYLOAD,
    });

    expect(mcpProof).toEqual(restProof);
    expect(wrappedMcpProof).toEqual(restProof);
    expect(JSON.stringify(mcpProof)).toBe(JSON.stringify(restProof));
    expect(restProof.legacyServerMode).toBe(false);
    expect(mcpProof.legacyServerMode).toBe(false);
    expect(wrappedMcpProof.legacyServerMode).toBe(false);
  });
});
