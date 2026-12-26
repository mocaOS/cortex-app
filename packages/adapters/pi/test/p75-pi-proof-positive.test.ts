/**
 * Independent positive controls for Wave 75 Pi recall proof and capture consent.
 *
 * Consumes only the frozen symbols from ../src/p75-pi-proof.ts. Proves that a
 * compacted task resumed from Hermes keeps clarificationNeeded, livingBlocks
 * and verified quotes through Pi's recall payload, and that Pi capture consent
 * allows capture only with explicit consent when neither tools-only nor
 * revoked.
 */

import { describe, expect, test } from "bun:test";

import {
  P75_PI_PROOF_SCHEMA,
  evaluatePiCaptureConsent,
  formatPiRecallProofPayload,
  type PiCaptureConsentDecision,
  type PiRecallProofPayload,
} from "../src/p75-pi-proof.ts";

const SCOPE_ID = "scope:hermes-resume-75";

describe("p75-pi-proof positive control", () => {
  test("exports the frozen proof schema", () => {
    expect(P75_PI_PROOF_SCHEMA).toBe("cortex/p75-pi-proof@1");
  });

  test("resuming a compacted Hermes task preserves clarificationNeeded, livingBlocks and verified quotes", () => {
    const clarificationNeeded = {
      question: "Which rollout window should the resumed task apply?",
      terms: ["rollout", "window"],
    };
    const livingBlocks = {
      schema: "cortex/living-recall@1",
      blocks: [
        {
          id: "block:rollout-policy",
          title: "Rollout policy",
          dependencies: [{ evidenceId: "ev_hermes_1", version: 3 }],
        },
      ],
    };
    const stats = {
      scopeId: SCOPE_ID,
      candidateCount: 2,
      returnedCount: 2,
    };
    const response = {
      status: "ok",
      items: [
        {
          id: "item:hermes-checkpoint",
          type: "evidence",
          citations: [
            {
              evidenceId: "ev_hermes_1",
              quote: "Deploy only after the canary window closes.",
              verifiedAt: "2026-12-20T09:30:00Z",
            },
            {
              evidenceId: "ev_hermes_2",
              quote: "Canary window is four hours.",
              verified_at: "2026-12-20T09:31:00Z",
            },
            {
              evidenceId: "ev_hermes_3",
              quote: "Undated quote remains visibly unverified.",
            },
          ],
        },
        {
          id: "item:hermes-followup",
          citations: [
            { evidence_id: "ev_hermes_4", quote: "Rollback uses the previous signed build." },
            { evidenceId: "ev_empty_quote", quote: "   " },
            { evidenceId: "ev_null_quote", quote: null },
            { quote: "Missing evidence id is not citable." },
          ],
        },
      ],
      stats,
      abstentionReason: null,
      clarificationNeeded,
      livingBlocks,
    };

    const payload: PiRecallProofPayload = formatPiRecallProofPayload(
      response,
      SCOPE_ID,
    );

    expect(payload.status).toBe("ok");
    expect(payload.scope).toBe(SCOPE_ID);
    expect(payload.items).toEqual(response.items);
    expect(payload.stats).toEqual(stats);
    expect(payload.clarificationNeeded).toEqual(clarificationNeeded);
    expect(payload.livingBlocks).toEqual(livingBlocks);
    expect(payload.verifiedQuotes).toEqual([
      {
        evidenceId: "ev_hermes_1",
        quote: "Deploy only after the canary window closes.",
        verifiedAt: "2026-12-20T09:30:00Z",
      },
      {
        evidenceId: "ev_hermes_2",
        quote: "Canary window is four hours.",
        verifiedAt: "2026-12-20T09:31:00Z",
      },
      {
        evidenceId: "ev_hermes_3",
        quote: "Undated quote remains visibly unverified.",
        verifiedAt: null,
      },
      {
        evidenceId: "ev_hermes_4",
        quote: "Rollback uses the previous signed build.",
        verifiedAt: null,
      },
    ]);
  });

  test("preserves nested explanation clarification and defaults absent proof fields", () => {
    const nestedClarification = { question: "Which Hermes session?" };
    const nestedPayload = formatPiRecallProofPayload(
      {
        status: "nothing_known",
        abstentionReason: "ambiguous_subject",
        explanation: { clarificationNeeded: nestedClarification },
      },
      "scope:empty-hermes",
    );

    expect(nestedPayload.status).toBe("nothing_known");
    expect(nestedPayload.scope).toBe("scope:empty-hermes");
    expect(nestedPayload.abstentionReason).toBe("ambiguous_subject");
    expect(nestedPayload.clarificationNeeded).toEqual(nestedClarification);
    expect(nestedPayload.livingBlocks).toBeNull();
    expect(nestedPayload.items).toEqual([]);
    expect(nestedPayload.stats).toBeNull();
    expect(nestedPayload.verifiedQuotes).toEqual([]);

    const topLevel = { question: "Top level clarification" };
    const preferred = formatPiRecallProofPayload(
      {
        status: "nothing_known",
        clarificationNeeded: topLevel,
        explanation: { clarificationNeeded: { question: "Nested duplicate" } },
      },
      "scope:preferred",
    );
    expect(preferred.clarificationNeeded).toEqual(topLevel);
  });

  test("capture is allowed only with explicit consent and neither tools-only nor revoked", () => {
    const hasReason = (decision: PiCaptureConsentDecision) =>
      typeof decision.reason === "string" && decision.reason.length > 0;

    const cases: Array<{
      label: string;
      options: Parameters<typeof evaluatePiCaptureConsent>[0];
      allowed: boolean;
      mode: PiCaptureConsentDecision["mode"];
    }> = [
      { label: "no options", options: {}, allowed: false, mode: "refused" },
      {
        label: "toolsOnly false without consent",
        options: { toolsOnly: false },
        allowed: false,
        mode: "refused",
      },
      {
        label: "explicit false consent",
        options: { captureConsentGranted: false },
        allowed: false,
        mode: "refused",
      },
      {
        label: "explicit consent",
        options: { captureConsentGranted: true },
        allowed: true,
        mode: "consented_capture",
      },
      {
        label: "explicit consent with toolsOnly and revoked both false",
        options: {
          toolsOnly: false,
          captureConsentGranted: true,
          captureConsentRevoked: false,
        },
        allowed: true,
        mode: "consented_capture",
      },
      {
        label: "toolsOnly overrides explicit consent",
        options: { toolsOnly: true, captureConsentGranted: true },
        allowed: false,
        mode: "tools_only",
      },
      {
        label: "revoked overrides explicit consent",
        options: { captureConsentGranted: true, captureConsentRevoked: true },
        allowed: false,
        mode: "refused",
      },
    ];

    for (const current of cases) {
      const decision = evaluatePiCaptureConsent(current.options);
      expect(decision.allowed, current.label).toBe(current.allowed);
      expect(decision.mode, current.label).toBe(current.mode);
      expect(hasReason(decision), current.label).toBe(true);
    }

    const bothBlocked = evaluatePiCaptureConsent({
      toolsOnly: true,
      captureConsentGranted: true,
      captureConsentRevoked: true,
    });
    expect(bothBlocked.allowed).toBe(false);
    expect(bothBlocked.mode).not.toBe("consented_capture");
    expect(hasReason(bothBlocked)).toBe(true);
  });
});
