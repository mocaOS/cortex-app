/**
 * Wave 47 / Group E-19 — citation conformance in the core verifier.
 *
 * Pins:
 *  - `evidence_id`-scoped quote verification: a quote pinned to an evidence
 *    record is verified ONLY against that record (misattribution can never
 *    resolve against a sibling parent);
 *  - the full `citations_unresolved` cause taxonomy — `quote_not_found`,
 *    `quote_not_verbatim`, `parent_missing`, `parent_cross_scope`,
 *    `parent_retracted`, `parent_mismatch`;
 *  - legacy bare-string quotes keep matching against the `derived_from`
 *    evidence parents with Unicode NFC + collapsed-whitespace comparison;
 *  - a failed quote rejects the belief and writes nothing.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
} from "../src/index.ts";

function setup() {
  const engine = new CortexEngine({ now: () => 1_700_000_000_000 });
  const human = generateKeypair("human:citation-curator", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function pinned(evidenceId: string, quote: string): string {
  return { evidence_id: evidenceId, quote } as unknown as string;
}

async function errorOf(run: () => Promise<unknown>): Promise<{ code: string; details: Record<string, unknown> }> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(CortexError);
    const thrown = error as CortexError;
    return { code: thrown.code, details: (thrown.details ?? {}) as Record<string, unknown> };
  }
  throw new Error("expected CortexError, but the call succeeded");
}

const RELEASE = "The release is scheduled for Friday afternoon in Berlin.";
const PRICING = "Tier B pricing was approved by A. Weber on 2026-09-12.";

describe("evidence_id-scoped verbatim quote verification", () => {
  test("accepts a quote verified strictly against its pinned evidence parent", async () => {
    const { engine, human, scopeId } = setup();
    const release = await engine.recordEvidence({ scopeId, content: RELEASE, sourceClass: "doc" }, human);
    const pricing = await engine.recordEvidence({ scopeId, content: PRICING, sourceClass: "doc" }, human);
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "release.schedule",
        content: "The release is scheduled for Friday afternoon in Berlin.",
        derivedFrom: [release.id, pricing.id],
        quotes: [pinned(release.id, "scheduled for Friday afternoon")],
      },
      human,
    );
    expect(belief.standing).toBe("accepted");
    expect(belief.metadata?.quotes).toEqual(["scheduled for Friday afternoon"]);
  });

  test("rejects a quote text that only exists in a sibling parent (no misattribution)", async () => {
    const { engine, human, scopeId } = setup();
    const release = await engine.recordEvidence({ scopeId, content: RELEASE, sourceClass: "doc" }, human);
    const pricing = await engine.recordEvidence({ scopeId, content: PRICING, sourceClass: "doc" }, human);
    const before = engine.listBeliefs(scopeId, true).length;
    const failure = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "release.schedule",
          content: "Pricing was approved.",
          derivedFrom: [release.id, pricing.id],
          // The quote exists verbatim in `pricing`, but is pinned to `release`.
          quotes: [pinned(release.id, "Tier B pricing was approved")],
        },
        human,
      ),
    );
    expect(failure.code).toBe("quote_not_found");
    expect(failure.details["cause"]).toBe("quote_not_found");
    expect(failure.details["evidence_id"]).toBe(release.id);
    expect(engine.listBeliefs(scopeId, true).length).toBe(before);
  });

  test("rejects a quote pinned to an active same-scope record that is not a derivation parent (parent_mismatch)", async () => {
    const { engine, human, scopeId } = setup();
    const release = await engine.recordEvidence({ scopeId, content: RELEASE, sourceClass: "doc" }, human);
    const pricing = await engine.recordEvidence({ scopeId, content: PRICING, sourceClass: "doc" }, human);
    const failure = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "release.schedule",
          content: "Pricing was approved.",
          derivedFrom: [release.id],
          quotes: [pinned(pricing.id, "Tier B pricing was approved")],
        },
        human,
      ),
    );
    expect(failure.code).toBe("parent_mismatch");
    expect(failure.details["cause"]).toBe("parent_mismatch");
    expect(failure.details["evidence_id"]).toBe(pricing.id);
    expect(engine.listBeliefs(scopeId, true)).toEqual([]);
  });

  test("rejects a quote pinned to missing evidence (parent_missing)", async () => {
    const { engine, human, scopeId } = setup();
    const release = await engine.recordEvidence({ scopeId, content: RELEASE, sourceClass: "doc" }, human);
    const failure = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "release.schedule",
          content: "The release is scheduled for Friday.",
          derivedFrom: [release.id],
          quotes: [pinned("ev_missing_parent_123456", "scheduled for Friday")],
        },
        human,
      ),
    );
    expect(failure.code).toBe("parent_missing");
    expect(failure.details["cause"]).toBe("parent_missing");
  });

  test("rejects a quote pinned to evidence in another scope (parent_cross_scope)", async () => {
    const { engine, human, scopeId } = setup();
    const otherScope = engine.createScope({ name: "Other Scope", kind: "team" }, human);
    const release = await engine.recordEvidence({ scopeId, content: RELEASE, sourceClass: "doc" }, human);
    const foreign = await engine.recordEvidence({
      scopeId: otherScope.id,
      content: PRICING,
      sourceClass: "doc",
    }, human);
    const failure = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "release.schedule",
          content: "Pricing was approved.",
          derivedFrom: [release.id],
          quotes: [pinned(foreign.id, "Tier B pricing was approved")],
        },
        human,
      ),
    );
    expect(failure.code).toBe("parent_cross_scope");
    expect(failure.details["cause"]).toBe("parent_cross_scope");
  });

  test("rejects a quote pinned to a retracted evidence parent (parent_retracted)", async () => {
    const { engine, human, scopeId } = setup();
    const release = await engine.recordEvidence({ scopeId, content: RELEASE, sourceClass: "doc" }, human);
    const retracted = await engine.recordEvidence({ scopeId, content: PRICING, sourceClass: "doc" }, human);
    engine.forget({ evidenceId: retracted.id, reason: "superseded source", cryptoShred: false }, human);
    expect(engine.getEvidence(retracted.id)?.status).toBe("retracted");
    const failure = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "release.schedule",
          content: "Pricing was approved.",
          derivedFrom: [release.id],
          quotes: [pinned(retracted.id, "Tier B pricing was approved")],
        },
        human,
      ),
    );
    expect(failure.code).toBe("parent_retracted");
    expect(failure.details["cause"]).toBe("parent_retracted");
  });

  test("distinguishes quote_not_verbatim (case/punctuation/paraphrase) from quote_not_found", async () => {
    const { engine, human, scopeId } = setup();
    const release = await engine.recordEvidence({ scopeId, content: RELEASE, sourceClass: "doc" }, human);

    const caseMismatch = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "c1",
          content: "Release schedule.",
          derivedFrom: [release.id],
          quotes: [pinned(release.id, "THE RELEASE IS SCHEDULED FOR FRIDAY AFTERNOON IN BERLIN.")],
        },
        human,
      ),
    );
    expect(caseMismatch.code).toBe("quote_not_verbatim");
    expect(caseMismatch.details["cause"]).toBe("quote_not_verbatim");

    const punctuationMismatch = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "c2",
          content: "Release schedule.",
          derivedFrom: [release.id],
          quotes: [pinned(release.id, "The release is scheduled for Friday, afternoon in Berlin.")],
        },
        human,
      ),
    );
    expect(punctuationMismatch.code).toBe("quote_not_verbatim");

    // High-overlap paraphrase: 4 of 5 significant tokens match, not verbatim.
    const paraphrase = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "c3",
          content: "Release schedule.",
          derivedFrom: [release.id],
          quotes: [pinned(release.id, "The release is scheduled for Friday afternoon in Munich.")],
        },
        human,
      ),
    );
    expect(paraphrase.code).toBe("quote_not_verbatim");

    const absent = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "c4",
          content: "Release schedule.",
          derivedFrom: [release.id],
          quotes: [pinned(release.id, "Nobody said this sentence.")],
        },
        human,
      ),
    );
    expect(absent.code).toBe("quote_not_found");
  });
});

describe("legacy bare-string quotes keep working with NFC + whitespace normalization", () => {
  test("accepts a whitespace-collapsed substring and stores the trimmed string", async () => {
    const { engine, human, scopeId } = setup();
    const release = await engine.recordEvidence(
      { scopeId, content: "The release is scheduled for   Friday\nafternoon.", sourceClass: "doc" },
      human,
    );
    const belief = await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "legacy.whitespace",
        content: "Release is Friday afternoon.",
        derivedFrom: [release.id],
        quotes: ["scheduled  for Friday afternoon"],
      },
      human,
    );
    expect(belief.metadata?.quotes).toEqual(["scheduled  for Friday afternoon"]);
  });

  test("classifies a bare-string near-match as quote_not_verbatim and an absent quote as quote_not_found", async () => {
    const { engine, human, scopeId } = setup();
    const release = await engine.recordEvidence({ scopeId, content: RELEASE, sourceClass: "doc" }, human);
    const near = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "legacy.near",
          content: "Release schedule.",
          derivedFrom: [release.id],
          quotes: ["the release is scheduled for friday afternoon in berlin."],
        },
        human,
      ),
    );
    expect(near.code).toBe("quote_not_verbatim");
    const absent = await errorOf(() =>
      engine.assertBelief(
        {
          scopeId,
          kind: "fact",
          claimKey: "legacy.absent",
          content: "Release schedule.",
          derivedFrom: [release.id],
          quotes: ["Release is Monday."],
        },
        human,
      ),
    );
    expect(absent.code).toBe("quote_not_found");
  });
});
