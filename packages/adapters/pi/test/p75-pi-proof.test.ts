import { describe, expect, test } from "bun:test";

import {
  P75_PI_PROOF_SCHEMA,
  evaluatePiCaptureConsent,
  formatPiRecallProofPayload,
  type PiCaptureConsentDecision,
  type PiRecallProofPayload,
} from "../src/p75-pi-proof.ts";

describe("p75 pi proof", () => {
  test("exposes canonical schema", () => {
    expect(P75_PI_PROOF_SCHEMA).toBe("cortex/p75-pi-proof@1");
  });

  test("projects recall proof fields and verified quotes", () => {
    const stats = { scopeId: "scope:workshop", counts: { items: 1 } };
    const explanationClarification = { question: "Which workshop?" };
    const livingBlocks = { blocks: [{ id: "block-1" }] };
    const response = {
      status: "ok",
      items: [
        {
          id: "item-1",
          citations: [
            { evidenceId: "ev_1", quote: "four hours", verifiedAt: "2026-12-01T00:00:00Z" },
            { evidenceId: "ev_2", quote: "" },
            { evidenceId: "ev_3", quote: null },
            { evidenceId: "ev_4", quote: "   " },
            { evidenceId: "ev_5", quote: "no timestamp", verified_at: "2026-12-02T00:00:00Z" },
            { evidenceId: "ev_6", quote: "missing timestamp" },
          ],
        },
        { id: "item-2", citations: [{ evidenceId: "ev_7", quote: "second item quote" }] },
      ],
      stats,
      abstentionReason: "partial_coverage",
      explanation: { clarificationNeeded: explanationClarification },
      livingBlocks,
    };

    const payload: PiRecallProofPayload = formatPiRecallProofPayload(
      response,
      "scope:workshop",
    );

    expect(payload).toEqual({
      status: "ok",
      scope: "scope:workshop",
      items: response.items,
      stats,
      abstentionReason: "partial_coverage",
      clarificationNeeded: explanationClarification,
      livingBlocks,
      verifiedQuotes: [
        { evidenceId: "ev_1", quote: "four hours", verifiedAt: "2026-12-01T00:00:00Z" },
        { evidenceId: "ev_5", quote: "no timestamp", verifiedAt: "2026-12-02T00:00:00Z" },
        { evidenceId: "ev_6", quote: "missing timestamp", verifiedAt: null },
        { evidenceId: "ev_7", quote: "second item quote", verifiedAt: null },
      ],
    });
  });

  test("prefers top-level clarificationNeeded and defaults missing fields", () => {
    const topLevel = { question: "top level" };
    const nested = { question: "nested" };
    const payload = formatPiRecallProofPayload(
      {
        status: "nothing_known",
        clarificationNeeded: topLevel,
        explanation: { clarificationNeeded: nested },
      },
      "scope:empty",
    );

    expect(payload.status).toBe("nothing_known");
    expect(payload.scope).toBe("scope:empty");
    expect(payload.items).toEqual([]);
    expect(payload.stats).toBeNull();
    expect(payload.abstentionReason).toBeNull();
    expect(payload.clarificationNeeded).toEqual(topLevel);
    expect(payload.livingBlocks).toBeNull();
    expect(payload.verifiedQuotes).toEqual([]);
  });

  test("evaluates capture consent precedence", () => {
    const toolsOnly = evaluatePiCaptureConsent({
      toolsOnly: true,
      captureConsentGranted: true,
      captureConsentRevoked: true,
    });
    expect(toolsOnly).toEqual({
      allowed: false,
      mode: "tools_only",
      reason: "tools_only_mode",
    } satisfies PiCaptureConsentDecision);

    const revoked = evaluatePiCaptureConsent({
      captureConsentGranted: true,
      captureConsentRevoked: true,
    });
    expect(revoked).toEqual({
      allowed: false,
      mode: "refused",
      reason: "consent_revoked",
    });

    const granted = evaluatePiCaptureConsent({ captureConsentGranted: true });
    expect(granted).toEqual({
      allowed: true,
      mode: "consented_capture",
      reason: "explicit_consent",
    });

    const missing = evaluatePiCaptureConsent({});
    expect(missing).toEqual({
      allowed: false,
      mode: "refused",
      reason: "consent_required",
    });

    const onlyTools = evaluatePiCaptureConsent({ toolsOnly: false });
    expect(onlyTools).toEqual({
      allowed: false,
      mode: "refused",
      reason: "consent_required",
    });
  });
});
