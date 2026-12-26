import { describe, expect, test } from "bun:test";
import {
  CortexEngine,
  buildLosslessEvidenceWindows,
  classifySufficiencyQueryIntent,
  generateKeypair,
  verifyPackedRecallSufficiency,
  type RecallItem,
} from "../src/index.ts";

function makeItem(id: string, content: string): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId: "scope:test",
    score: 0.9,
    content,
    instruction: false,
    contentHash: `hash-${id}`,
    integrity: "trusted_human",
    recordedAt: 1_700_000_000_000,
  };
}

describe("Wave 84: opt-in lossless sufficiency verifier and preference routing", () => {
  test("classifies open-ended preference/advice prompts separately from factual lookups", () => {
    expect(
      classifySufficiencyQueryIntent(
        "I was thinking about rearranging the furniture in my bedroom this weekend. Any tips?",
      ),
    ).toBe("open_advice_or_preference");
    expect(
      classifySufficiencyQueryIntent("Can you recommend a camera lens for street photography?"),
    ).toBe("open_advice_or_preference");
    expect(
      classifySufficiencyQueryIntent("How many months ago did I attend the photography workshop?"),
    ).toBe("factual_lookup");
    expect(
      classifySufficiencyQueryIntent("What degree did I graduate with?"),
    ).toBe("factual_lookup");
  });

  test("lossless windowing covers 100% of long transcripts including turns past 15,000 chars", () => {
    const prefix = "user: casual chat\n".repeat(900); // ~16,200 chars
    const decisive = "user: I attended the photography workshop three months ago and paid $5,000 for the vintage diamond necklace.";
    const full = `${prefix}${decisive}`;
    const windows = buildLosslessEvidenceWindows([makeItem("ev-long", full)], {
      windowChars: 6000,
      overlapChars: 600,
    });
    expect(windows.length).toBeGreaterThanOrEqual(3);
    expect(windows[0]!.startOffset).toBe(0);
    expect(windows[windows.length - 1]!.endOffset).toBe(full.length);
    expect(windows.some((w) => w.text.includes("photography workshop three months ago"))).toBe(true);
    expect(windows.some((w) => w.text.includes("$5,000 for the vintage diamond necklace"))).toBe(true);
  });

  test("per-window aggregation preserves answers when ANY window supports the query and obeys minAbstainConfidence", async () => {
    const longItem = makeItem(
      "ev-1",
      `${"filler ".repeat(2000)}The vintage diamond necklace minimum sale price is $5,000.`,
    );
    const res = await verifyPackedRecallSufficiency({
      query: "What is the minimum price for the vintage diamond necklace?",
      items: [longItem],
      verifier: {
        windowChars: 4000,
        overlapChars: 400,
        judgeWindow: ({ window }) =>
          window.text.includes("$5,000")
            ? { route: "answer", confidence: 0.95 }
            : { route: "abstain", confidence: 0.9 },
      },
    });
    expect(res.diagnostic.abstainOverride).toBe(false);
    expect(res.diagnostic.route).toBe("answer");

    // Low-confidence abstain must NOT override ok -> nothing_known
    const lowConf = await verifyPackedRecallSufficiency({
      query: "Where did I park my bike?",
      items: [makeItem("ev-2", "I rode my bike last summer.")],
      verifier: {
        minAbstainConfidence: 0.8,
        judge: () => ({ route: "abstain", confidence: 0.6 }),
      },
    });
    expect(lowConf.diagnostic.abstainOverride).toBe(false);
    expect(lowConf.diagnostic.reason).toBe("below_abstain_confidence");
  });

  test("CortexEngine.recall applies opt-in verifier cleanly without affecting default offline recall", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:" });
    const signer = generateKeypair("human:w84", "human");
    engine.registerPrincipal(signer);
    engine.createScope({ id: "scope:w84", name: "w84", kind: "team" }, signer);
    await engine.recordEvidence(
      {
        scopeId: "scope:w84",
        content:
          "User plans to rearrange their bedroom furniture around a mid-century dresser and prefers minimalist bedroom layouts.",
        sourceUri: "sess://1",
        sourceClass: "human_document",
        integrity: "trusted_human",
      },
      signer,
    );

    // 1. Default recall (verifier omitted) unchanged
    const base = await engine.recall({
      scopeId: "scope:w84",
      query: "What brand is my bedroom dresser?",
      k: 5,
    });
    expect(base.status).toBe("ok");
    expect(base.items.length).toBe(1);
    expect(base.explanation?.optionalSufficiencyVerification).toBeUndefined();

    // 2. Opt-in verifier confirms factual absence -> strict empty nothing_known
    const verifiedAbs = await engine.recall({
      scopeId: "scope:w84",
      query: "What brand is my bedroom dresser?",
      k: 5,
      sufficiencyVerifier: {
        minAbstainConfidence: 0.75,
        judge: ({ windows }) =>
          windows.some((w) => /brand|ikea|west elm/i.test(w.text))
            ? { route: "answer", confidence: 0.9 }
            : { route: "abstain", confidence: 0.92 },
      },
    });
    expect(verifiedAbs.status).toBe("nothing_known");
    expect(verifiedAbs.items.length).toBe(0);
    expect(verifiedAbs.fencedContext).toBe("");
    expect(verifiedAbs.explanation?.optionalSufficiencyVerification?.abstainOverride).toBe(true);

    // 3. Opt-in verifier preserves open-ended preference/advice query without calling abstain
    let judgeCalled = false;
    const pref = await engine.recall({
      scopeId: "scope:w84",
      query: "I was thinking about rearranging the furniture in my bedroom this weekend. Any tips?",
      k: 5,
      sufficiencyVerifier: {
        judge: () => {
          judgeCalled = true;
          return { route: "abstain", confidence: 0.99 };
        },
      },
    });
    expect(judgeCalled).toBe(false);
    expect(pref.status).toBe("ok");
    expect(pref.items.length).toBe(1);
    expect(pref.explanation?.optionalSufficiencyVerification?.intent).toBe(
      "open_advice_or_preference",
    );
    engine.close();
  });
});
