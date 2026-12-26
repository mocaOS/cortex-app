/**
 * Independent negative controls for p75-pi-proof.
 *
 * Consumes only the frozen contract symbols and proves that tools-only mode,
 * revoked consent and missing consent all block capture, and that empty/null
 * quotes in recall items never survive as verified quotes.
 */

import { describe, expect, test } from "bun:test";

import {
  P75_PI_PROOF_SCHEMA,
  evaluatePiCaptureConsent,
  formatPiRecallProofPayload,
  type PiCaptureConsentDecision,
  type PiRecallProofPayload,
} from "../src/p75-pi-proof.ts";

function expectBlocked(decision: PiCaptureConsentDecision): void {
  expect(decision.allowed).toBe(false);
  expect(decision.mode).not.toBe("consented_capture");
  expect(typeof decision.reason).toBe("string");
  expect(decision.reason.length).toBeGreaterThan(0);
}

describe("p75-pi-proof negative controls", () => {
  test("exposes the canonical schema", () => {
    expect(P75_PI_PROOF_SCHEMA).toBe("cortex/p75-pi-proof@1");
  });

  test("toolsOnly blocks capture even when captureConsentGranted is true", () => {
    const decision: PiCaptureConsentDecision = evaluatePiCaptureConsent({
      toolsOnly: true,
      captureConsentGranted: true,
    });

    expect(decision.allowed).toBe(false);
    expect(decision.mode).toBe("tools_only");
    expectBlocked(decision);
  });

  test("captureConsentRevoked blocks capture even when captureConsentGranted is true", () => {
    for (const options of [
      { captureConsentRevoked: true },
      { captureConsentGranted: true, captureConsentRevoked: true },
    ]) {
      const decision: PiCaptureConsentDecision =
        evaluatePiCaptureConsent(options);

      expect(decision.allowed).toBe(false);
      expect(decision.mode).toBe("refused");
      expectBlocked(decision);
    }
  });

  test("absent capture consent blocks capture", () => {
    for (const options of [
      {},
      { toolsOnly: false },
      { captureConsentGranted: false, captureConsentRevoked: false },
    ]) {
      const decision: PiCaptureConsentDecision =
        evaluatePiCaptureConsent(options);

      expect(decision.allowed).toBe(false);
      expect(decision.mode).toBe("refused");
      expectBlocked(decision);
    }
  });

  test("empty and null quotes in recall items are excluded from verifiedQuotes", () => {
    const items = [
      {
        id: "item-mixed",
        citations: [
          {
            evidenceId: "ev-valid-timestamped",
            quote: "four hours per week",
            verifiedAt: "2026-12-01T00:00:00Z",
          },
          {
            evidenceId: "ev-valid-untimestamped",
            quote: "second verified quote",
          },
          { evidenceId: "ev-empty", quote: "", verifiedAt: "2026-12-01T00:00:00Z" },
          { evidenceId: "ev-null", quote: null, verifiedAt: "2026-12-01T00:00:00Z" },
          { evidenceId: "ev-whitespace", quote: "   \t\n  " },
          { evidenceId: "ev-missing-quote" },
        ],
      },
      {
        id: "item-empty-citations",
        citations: [
          { evidenceId: "ev-second-empty", quote: "" },
          { evidenceId: "ev-second-null", quote: null },
        ],
      },
      {
        id: "item-no-citations",
      },
    ];

    const response = {
      status: "ok",
      items,
      stats: { scopeId: "scope:negative" },
      abstentionReason: null,
      clarificationNeeded: { question: "Which scope?" },
      livingBlocks: { blocks: [] },
    };

    const payload: PiRecallProofPayload = formatPiRecallProofPayload(
      response,
      "scope:negative",
    );

    expect(payload.scope).toBe("scope:negative");
    expect(payload.status).toBe("ok");
    expect(payload.items).toEqual(items);
    expect(payload.verifiedQuotes).toEqual([
      {
        evidenceId: "ev-valid-timestamped",
        quote: "four hours per week",
        verifiedAt: "2026-12-01T00:00:00Z",
      },
      {
        evidenceId: "ev-valid-untimestamped",
        quote: "second verified quote",
        verifiedAt: null,
      },
    ]);

    for (const verified of payload.verifiedQuotes) {
      expect(verified.quote.trim().length).toBeGreaterThan(0);
    }
    const evidenceIds = payload.verifiedQuotes.map((quote) => quote.evidenceId);
    expect(evidenceIds).not.toContain("ev-empty");
    expect(evidenceIds).not.toContain("ev-null");
    expect(evidenceIds).not.toContain("ev-whitespace");
    expect(evidenceIds).not.toContain("ev-missing-quote");
    expect(evidenceIds).not.toContain("ev-second-empty");
    expect(evidenceIds).not.toContain("ev-second-null");
  });
});
