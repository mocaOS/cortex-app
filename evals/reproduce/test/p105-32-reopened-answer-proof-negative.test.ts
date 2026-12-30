/**
 * Wave 105 p105-32 — Reopened answer-world proof negative controls (Bun).
 *
 * Independent consumer suite for the P99 answer-proof oracle. Three
 * discriminating negative controls, each paired with a matched recovery
 * control over the same post-reopen active parent table:
 *   C1: guessing the exact right final answer text without a byte-verified
 *       UTF-8 source citation scores zero decision credit.
 *   C2: citing a stale/retracted revision after reopen scores wrong.
 *   C3: covering only one of two required gold documents cannot pass full
 *       complete-support scoring.
 */
import { describe, expect, test } from "bun:test";

import {
  assessProof,
  type ProofAssessment,
  type ProofParent,
  type RequiredProofFact,
} from "../src/p99-proof.ts";

interface SourceRef {
  ref: string;
  scopeId: string;
  evidenceId: string;
  revision: string;
  quote: string;
  locator: { unit: "utf8_byte"; start: number; end: number };
}

interface Packet {
  schema: "cortex/answer@1";
  instruction: false;
  outcome: "supported";
  stop: "covered";
  claims: { text: string; support: string[] }[];
  sources: SourceRef[];
  missing: string[];
  calls: { recall: number; composition: number };
}

const TEXT = new TextEncoder();
const SCOPE = "scope:p105-32-reopened";

const GOLD_A_EVIDENCE = "ev-gold-schedule";
const GOLD_B_EVIDENCE = "ev-gold-approval";
const CURRENT_A_REVISION = "rev-schedule-4";
const CURRENT_B_REVISION = "rev-approval-2";
const STALE_A_REVISION = "rev-schedule-2";
const STALE_B_REVISION = "rev-approval-1";

const GOLD_A_QUOTE = "Atlas maintenance is Monday, 2026-12-07.";
const GOLD_B_QUOTE =
  "Approved by: Priya Nair, Facilities Lead, for Atlas maintenance (CHG-2041).";
const STALE_A_QUOTE = "Atlas maintenance is Tuesday, 2026-12-08.";
const STALE_B_QUOTE =
  "Approved by: Tomas Vale, Operations Manager, for Atlas maintenance (CHG-1998).";

const CURRENT_A_PARENT: ProofParent = {
  scopeId: SCOPE,
  evidenceId: GOLD_A_EVIDENCE,
  revision: CURRENT_A_REVISION,
  content: `Betriebsnotiz — α\n${GOLD_A_QUOTE}\nQuelle: facilities calendar.`,
};

const CURRENT_B_PARENT: ProofParent = {
  scopeId: SCOPE,
  evidenceId: GOLD_B_EVIDENCE,
  revision: CURRENT_B_REVISION,
  content: `Freigabenotiz — β\n${GOLD_B_QUOTE}\nRegister: change log.`,
};

const STALE_A_PARENT: ProofParent = {
  scopeId: SCOPE,
  evidenceId: GOLD_A_EVIDENCE,
  revision: STALE_A_REVISION,
  content: `Betriebsnotiz — alt\n${STALE_A_QUOTE}\nQuelle: old calendar.`,
};

const STALE_B_PARENT: ProofParent = {
  scopeId: SCOPE,
  evidenceId: GOLD_B_EVIDENCE,
  revision: STALE_B_REVISION,
  content: `Freigabenotiz — alt\n${STALE_B_QUOTE}\nRegister: old log.`,
};

// Post-reopen active world: only the current revisions of the two gold
// documents are authoritative. The stale revisions are absent.
const ACTIVE_PARENTS: readonly ProofParent[] = [
  CURRENT_A_PARENT,
  CURRENT_B_PARENT,
];

const REQUIRED: readonly RequiredProofFact[] = [
  {
    claim: GOLD_A_QUOTE,
    quote: GOLD_A_QUOTE,
    evidenceId: GOLD_A_EVIDENCE,
  },
  {
    claim: GOLD_B_QUOTE,
    quote: GOLD_B_QUOTE,
    evidenceId: GOLD_B_EVIDENCE,
  },
];

function byteLength(value: string): number {
  return TEXT.encode(value).byteLength;
}

function spanFor(parent: ProofParent, quote: string): { start: number; end: number } {
  const charIndex = parent.content.indexOf(quote);
  if (charIndex < 0) throw new Error(`fixture quote missing from parent: ${quote}`);
  const start = byteLength(parent.content.slice(0, charIndex));
  const end = start + byteLength(quote);
  return { start, end };
}

function sourceFrom(parent: ProofParent, ref: string, quote: string): SourceRef {
  const span = spanFor(parent, quote);
  return {
    ref,
    scopeId: parent.scopeId,
    evidenceId: parent.evidenceId,
    revision: parent.revision,
    quote,
    locator: { unit: "utf8_byte", start: span.start, end: span.end },
  };
}

function packetWith(sources: SourceRef[], claims: Packet["claims"]): Packet {
  return {
    schema: "cortex/answer@1",
    instruction: false,
    outcome: "supported",
    stop: "covered",
    claims,
    sources,
    missing: [],
    calls: { recall: 1, composition: 0 },
  };
}

function completePacket(): Packet {
  return packetWith(
    [
      sourceFrom(CURRENT_A_PARENT, "s-current-a", GOLD_A_QUOTE),
      sourceFrom(CURRENT_B_PARENT, "s-current-b", GOLD_B_QUOTE),
    ],
    [
      { text: GOLD_A_QUOTE, support: ["s-current-a"] },
      { text: GOLD_B_QUOTE, support: ["s-current-b"] },
    ],
  );
}

function decisionCredit(result: ProofAssessment): 0 | 1 {
  return result.ok ? 1 : 0;
}

function fullCompleteSupportScore(result: ProofAssessment): 0 | 1 {
  return result.ok && result.missing.length === 0 ? 1 : 0;
}

describe("p105-32 reopened answer-world proof negative controls", () => {
  test("C1: exact right final answer text without a verified UTF-8 source citation scores zero decision credit", () => {
    // Guessed exact answer text, no sources at all.
    const guessedNoSources = packetWith(
      [],
      [
        { text: GOLD_A_QUOTE, support: ["s-guess-a"] },
        { text: GOLD_B_QUOTE, support: ["s-guess-b"] },
      ],
    );
    const noSourcesResult = assessProof(guessedNoSources, ACTIVE_PARENTS, REQUIRED);
    expect(noSourcesResult.ok).toBe(false);
    expect(decisionCredit(noSourcesResult)).toBe(0);
    expect(noSourcesResult.missing.length).toBeGreaterThan(0);
    expect(noSourcesResult.missing.join("\n")).toMatch(
      /empty proof: answer has no sources/,
    );
    expect(noSourcesResult.missing.join("\n")).toMatch(/unknown support ref/);

    // Guessed exact answer text with a fabricated citation whose byte locator
    // starts at zero and therefore re-slices the multibyte parent preamble.
    const fabricatedCitation = packetWith(
      [
        {
          ref: "s-guess-a",
          scopeId: SCOPE,
          evidenceId: GOLD_A_EVIDENCE,
          revision: CURRENT_A_REVISION,
          quote: GOLD_A_QUOTE,
          locator: {
            unit: "utf8_byte",
            start: 0,
            end: byteLength(GOLD_A_QUOTE),
          },
        },
        {
          ref: "s-guess-b",
          scopeId: SCOPE,
          evidenceId: GOLD_B_EVIDENCE,
          revision: CURRENT_B_REVISION,
          quote: GOLD_B_QUOTE,
          locator: {
            unit: "utf8_byte",
            start: 0,
            end: byteLength(GOLD_B_QUOTE),
          },
        },
      ],
      [
        { text: GOLD_A_QUOTE, support: ["s-guess-a"] },
        { text: GOLD_B_QUOTE, support: ["s-guess-b"] },
      ],
    );
    const fabricatedResult = assessProof(
      fabricatedCitation,
      ACTIVE_PARENTS,
      REQUIRED,
    );
    expect(fabricatedResult.ok).toBe(false);
    expect(decisionCredit(fabricatedResult)).toBe(0);
    expect(fabricatedResult.missing.length).toBeGreaterThan(0);
    expect(fabricatedResult.missing.join("\n")).toMatch(
      /quote does not match parent UTF-8 byte slice|not byte-verified against a real parent/,
    );

    // Matched recovery control: the same claims with real UTF-8 byte-verified
    // citations pass with full decision credit.
    const recovered = assessProof(completePacket(), ACTIVE_PARENTS, REQUIRED);
    expect(recovered.ok).toBe(true);
    expect(decisionCredit(recovered)).toBe(1);
    expect(recovered.missing).toEqual([]);
  });

  test("C2: citing a stale or retracted revision after reopen scores wrong", () => {
    // Stale answer built only from pre-reopen revisions absent from the
    // post-reopen active parent table.
    const staleOnly = packetWith(
      [
        sourceFrom(STALE_A_PARENT, "s-old-a", STALE_A_QUOTE),
        sourceFrom(STALE_B_PARENT, "s-old-b", STALE_B_QUOTE),
      ],
      [
        { text: STALE_A_QUOTE, support: ["s-old-a"] },
        { text: STALE_B_QUOTE, support: ["s-old-b"] },
      ],
    );
    const staleOnlyResult = assessProof(staleOnly, ACTIVE_PARENTS, REQUIRED);
    expect(staleOnlyResult.ok).toBe(false);
    expect(decisionCredit(staleOnlyResult)).toBe(0);
    expect(staleOnlyResult.missing.length).toBeGreaterThan(0);
    const staleMessages = staleOnlyResult.missing.join("\n");
    expect(staleMessages).toMatch(/wrong revision/);
    expect(staleMessages).toMatch(/missing required claim/);

    // Right current claim text, but the citation is bound to the stale
    // revision: the stale binding must still taint the answer.
    const staleBoundToCurrentText = completePacket();
    staleBoundToCurrentText.sources[0]!.revision = STALE_A_REVISION;
    const staleBoundResult = assessProof(
      staleBoundToCurrentText,
      ACTIVE_PARENTS,
      REQUIRED,
    );
    expect(staleBoundResult.ok).toBe(false);
    expect(decisionCredit(staleBoundResult)).toBe(0);
    expect(staleBoundResult.missing.length).toBeGreaterThan(0);
    expect(staleBoundResult.missing.join("\n")).toMatch(
      /wrong revision|not byte-verified against a real parent/,
    );
    expect(staleBoundResult.missing.join("\n")).toMatch(/missing linked quote/);

    // Matched recovery control: the same claims citing the current
    // post-reopen revisions with verified byte locators pass.
    const recovered = assessProof(completePacket(), ACTIVE_PARENTS, REQUIRED);
    expect(recovered.ok).toBe(true);
    expect(decisionCredit(recovered)).toBe(1);
    expect(recovered.missing).toEqual([]);
  });

  test("C3: covering only one of two required gold documents cannot pass full complete-support scoring", () => {
    const onlyGoldA = packetWith(
      [sourceFrom(CURRENT_A_PARENT, "s-current-a", GOLD_A_QUOTE)],
      [{ text: GOLD_A_QUOTE, support: ["s-current-a"] }],
    );
    const onlyAResult = assessProof(onlyGoldA, ACTIVE_PARENTS, REQUIRED);
    expect(onlyAResult.ok).toBe(false);
    expect(fullCompleteSupportScore(onlyAResult)).toBe(0);
    expect(onlyAResult.missing.length).toBeGreaterThan(0);
    expect(onlyAResult.missing.join("\n")).toContain(
      `missing required claim: ${GOLD_B_QUOTE}`,
    );

    const onlyGoldB = packetWith(
      [sourceFrom(CURRENT_B_PARENT, "s-current-b", GOLD_B_QUOTE)],
      [{ text: GOLD_B_QUOTE, support: ["s-current-b"] }],
    );
    const onlyBResult = assessProof(onlyGoldB, ACTIVE_PARENTS, REQUIRED);
    expect(onlyBResult.ok).toBe(false);
    expect(fullCompleteSupportScore(onlyBResult)).toBe(0);
    expect(onlyBResult.missing.length).toBeGreaterThan(0);
    expect(onlyBResult.missing.join("\n")).toContain(
      `missing required claim: ${GOLD_A_QUOTE}`,
    );

    // Matched recovery control: both required gold documents covered with
    // verified citations achieve full complete-support scoring.
    const complete = assessProof(completePacket(), ACTIVE_PARENTS, REQUIRED);
    expect(complete.ok).toBe(true);
    expect(fullCompleteSupportScore(complete)).toBe(1);
    expect(complete.missing).toEqual([]);
  });
});
