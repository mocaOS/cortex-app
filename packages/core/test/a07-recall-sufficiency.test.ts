/**
 * W51 a07 — integrated engine recall sufficiency controls.
 *
 * Exercises the wired `explainGateEligibility` + final packed sufficiency on
 * the real default-route `CortexEngine`: the literal quickstart positive and
 * parental-leave negative, bilingual retrieval, unsupported premise, near
 * homonyms, and bounded content-free diagnostics in `stats` / `explanation`.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  evaluateAbstentionGate,
  evaluatePackedSufficiency,
  generateKeypair,
  recallAcrossScopes,
  tokensAreMorphologicallyEqual,
  type MultiScopeRecallAdapter,
} from "../src/index.ts";

const NOW = Date.UTC(2026, 0, 15);
const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup() {
  const engine = new CortexEngine({ now: () => NOW });
  engines.push(engine);
  const human = generateKeypair("human:a07", "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { id: "scope:a07", name: "a07 sufficiency", kind: "team" },
    human,
  ).id;
  const record = async (
    key: string,
    content: string,
    sourceUri = `doc://a07/${key}`,
  ): Promise<string> => {
    const evidence = await engine.recordEvidence(
      { scopeId, content, sourceUri },
      human,
    );
    return evidence.id;
  };
  return { engine, scopeId, record };
}

describe("a07 engine final sufficiency", () => {
  test("quickstart positive release query answers with cited policy and bounded diagnostics", async () => {
    const { engine, scopeId, record } = setup();
    const evidenceId = await record(
      "release-policy",
      "Release trains leave on Friday at 14:00 UTC. Rollback requires a second approver.",
      "note://release-policy",
    );
    const query = "when do releases ship, and who can roll back?";
    const response = await engine.recall({ scopeId, query, k: 5 });

    expect(response.status).toBe("ok");
    expect(response.items.map((item) => item.id)).toContain(evidenceId);
    expect(response.fencedContext).toContain("Release trains leave on Friday at 14:00 UTC.");
    expect(response.stats.abstained).toBe(false);
    expect(response.stats.sufficiency?.rule).toBe("packed_sufficiency");
    expect(response.stats.sufficiency?.outcome).toBe("sufficient");
    expect(response.stats.gateEligibility?.rule).toBe("abstention_gate");
    expect(response.stats.gateEligibility?.outcome).toBe("skipped");
    expect(response.stats.gateEligibility?.reason).toBe("uncalibrated_embedder");
    expect(response.explanation?.sufficiency).toEqual(response.stats.sufficiency);

    const diagnostics = JSON.stringify({
      statsSuff: response.stats.sufficiency,
      statsGate: response.stats.gateEligibility,
      explanation: response.explanation,
    });
    expect(diagnostics).not.toContain(query);
    expect(diagnostics).not.toContain("Release trains");
    expect(diagnostics).not.toContain("note://release-policy");
  });

  test("literal parental leave question abstains honestly with no answer-bearing items", async () => {
    const { engine, scopeId, record } = setup();
    await record(
      "release-policy",
      "Release trains leave on Friday at 14:00 UTC. Rollback requires a second approver.",
      "note://release-policy",
    );
    const query = "what is the parental leave policy?";
    const response = await engine.recall({ scopeId, query, k: 5 });

    expect(response.status).toBe("nothing_known");
    expect(response.items).toEqual([]);
    expect(response.fencedContext).toBe("");
    expect(response.stats.abstained).toBe(true);
    expect(response.stats.returned).toBe(0);
    expect(response.abstentionReason).toBe("insufficient_premise_support");
    expect(response.stats.sufficiency?.outcome).toBe("insufficient");
    expect(response.stats.sufficiency?.reason).toBe("insufficient_premise_support");
    const diagnostics = JSON.stringify({
      reason: response.abstentionReason,
      sufficiency: response.stats.sufficiency,
      explanation: response.explanation,
    });
    expect(diagnostics).not.toContain(query);
    expect(diagnostics).not.toContain("parental");
    expect(diagnostics).not.toContain("Release trains");
  });

  test("unsupported property on a grounded entity and near homonym code both abstain", async () => {
    const { engine, scopeId, record } = setup();
    await record(
      "inspection",
      "The Harborlight Bridge inspection is scheduled every 60 days.",
    );
    await record("orion-7", "Orion-7 has a 99.9% SLA.");

    const budget = await engine.recall({
      scopeId,
      query: "What is the budget for the Harborlight Bridge inspection?",
      k: 5,
    });
    expect(budget.status).toBe("nothing_known");
    expect(budget.items).toEqual([]);
    expect(budget.abstentionReason).toBe("insufficient_premise_support");

    const homonym = await engine.recall({
      scopeId,
      query: "What is the SLA for Orion-9?",
      k: 5,
    });
    expect(homonym.status).toBe("nothing_known");
    expect(homonym.items).toEqual([]);
    expect(homonym.abstentionReason).toBe("near_homonym_mismatch");
  });

  test("bilingual engine recall preserves a German match and German-target property refusal", async () => {
    const { engine, scopeId, record } = setup();
    await record(
      "nordwerkstatt",
      "Die Nordwerkstatt bleibt am Montag wegen Wartung geschlossen.",
    );
    const positive = await engine.recall({
      scopeId,
      query: "Warum ist die Nordwerkstatt am Montag geschlossen?",
      k: 5,
    });
    expect(positive.status).toBe("ok");
    expect(positive.fencedContext).toContain("Nordwerkstatt");

    await record(
      "werkstatt-location",
      "Die Werkstatt befindet sich in Gebäude B.",
    );
    const negative = await engine.recall({
      scopeId,
      query: "Was ist das Budget für die Werkstatt?",
      k: 5,
    });
    expect(negative.status).toBe("nothing_known");
    expect(negative.items).toEqual([]);
    expect(negative.abstentionReason).toBe("insufficient_premise_support");
  });

  test("explicit version and point-in-time history survive engine sufficiency", async () => {
    const { engine, scopeId, record } = setup();
    const v1 = await record(
      "policy-v1",
      "Policy POL-04.2.1 version 1: workshop reservation is two hours.",
    );
    await record(
      "policy-v2",
      "Policy POL-04.2.1 version 2: workshop reservation is four hours.",
    );
    const versionThree = await engine.recall({
      scopeId,
      query: "What does POL-04.2.1 version 3 say?",
      k: 5,
    });
    expect(versionThree.status).toBe("nothing_known");
    expect(versionThree.items).toEqual([]);
    // v1/v2 recorded at NOW without explicit validAt remain live; version 1
    // still grounds via its explicit version phrase.
    const one = await engine.recall({
      scopeId,
      query: "What does POL-04.2.1 version 1 say?",
      k: 5,
    });
    expect(one.status).toBe("ok");
    expect(one.items.map((item) => item.id)).toContain(v1);
  });
});

describe("a07 Attempt 2 — general sufficiency and grounding repairs", () => {
  test("a rank-4 contested distractor does not disable sufficiency; a top contested grounding item is visible", () => {
    const query = "What is the budget for the Harborlight Bridge inspection?";
    const distractor = evaluatePackedSufficiency({
      query,
      lexicalOnly: true,
      items: [
        { id: "e1", content: "The Harborlight Bridge inspection budget is 40,000 euros." },
        { id: "e2", content: "Neutral note about scheduling." },
        { id: "e3", content: "Another neutral note." },
        {
          id: "e4",
          content: "The quarterly team dinner budget is 1,200 euros.",
          type: "belief",
          standing: "contested",
          contestedAlternatives: [{ beliefId: "b2", content: "2,500 euros" }],
        },
      ],
    });
    expect(distractor.sufficient).toBe(true);
    expect(distractor.diagnostics.conflictVisible).toBe(false);

    const topContested = evaluatePackedSufficiency({
      query,
      lexicalOnly: true,
      items: [
        {
          id: "e1",
          content: "The Harborlight Bridge inspection budget is 40,000 euros.",
          contestedAlternatives: [{ beliefId: "b2", content: "45,000 euros" }],
        },
      ],
    });
    expect(topContested.sufficient).toBe(true);
    expect(topContested.diagnostics.conflictVisible).toBe(true);
  });

  test("morphological equality and lowercase near-homonyms keep bounded roots and rejecting prefixes", () => {
    expect(tokensAreMorphologicallyEqual("sign", "signature")).toBe(true);
    expect(tokensAreMorphologicallyEqual("authorize", "authorization")).toBe(true);
    expect(tokensAreMorphologicallyEqual("workshop", "workshops")).toBe(true);
    expect(tokensAreMorphologicallyEqual("north", "northwind")).toBe(false);
    expect(tokensAreMorphologicallyEqual("solar", "solaris")).toBe(false);
    expect(tokensAreMorphologicallyEqual("audit", "auditor")).toBe(false);

    const prefix = evaluatePackedSufficiency({
      query: "northgate logistics contract terms",
      lexicalOnly: true,
      items: [
        {
          id: "e1",
          content: "Northwind Logistics contract terms apply to regional freight.",
        },
      ],
    });
    expect(prefix.sufficient).toBe(false);
    expect(prefix.reason).toBe("near_homonym_mismatch");

    const lowercasePhrase = evaluatePackedSufficiency({
      query: "aurora payroll settle invoices",
      lexicalOnly: true,
      items: [
        { id: "e1", content: "Aurora Payments settles invoices every Friday." },
        { id: "e2", content: "The Quarryman payroll runs on the 25th." },
      ],
    });
    expect(lowercasePhrase.sufficient).toBe(false);
    expect(lowercasePhrase.reason).toBe("near_homonym_mismatch");

    const lowercaseCode = evaluatePackedSufficiency({
      query: "meridian 99 gateway audit logs",
      lexicalOnly: true,
      items: [
        {
          id: "e1",
          content: "The Meridian-9 gateway retains audit logs for 30 days.",
        },
      ],
    });
    expect(lowercaseCode.sufficient).toBe(false);
    expect(lowercaseCode.reason).toBe("near_homonym_mismatch");
  });

  test("bag-of-docs union coverage is refused unless one item or a genuinely linked pair covers >= 0.70", () => {
    const query = "harborlight bridge inspection budget";
    const split = [
      { id: "e1", content: "The Harborlight Bridge inspection is scheduled every 60 days." },
      { id: "e2", content: "Policy ledger entry catering.dinner.budget: team dinner budget is 1200 EUR." },
    ];
    const bag = evaluatePackedSufficiency({
      query,
      lexicalOnly: true,
      items: split,
    });
    expect(bag.sufficient).toBe(false);
    expect(bag.reason).toBe("insufficient_premise_support");

    const linked = evaluatePackedSufficiency({
      query,
      lexicalOnly: true,
      items: split.map((entry) => ({ ...entry, sourceUri: "doc://harborlight/plan#chunk1" })),
    });
    expect(linked.sufficient).toBe(true);

    const single = evaluatePackedSufficiency({
      query,
      lexicalOnly: true,
      items: [
        { id: "e1", content: "The Harborlight Bridge inspection budget is 40,000 euros." },
      ],
    });
    expect(single.sufficient).toBe(true);

    const lowercaseTarget = evaluatePackedSufficiency({
      query: "budget harborlight bridge inspection",
      lexicalOnly: true,
      items: split,
    });
    expect(lowercaseTarget.sufficient).toBe(false);
    expect(lowercaseTarget.reason).toBe("insufficient_premise_support");
  });

  test("short unanchored multi-source queries refuse as ambiguous while focused short queries pass", () => {
    const ambiguous = evaluatePackedSufficiency({
      query: "p95 latency target",
      lexicalOnly: true,
      items: [
        { id: "e1", content: "The Nimbus-4 billing service targets a p95 latency of 180ms.", score: 0.06 },
        { id: "e2", content: "Windrose Observatory targets a p95 latency of 240ms.", score: 0.058 },
        { id: "e3", content: "Mosswick Gateway targets a p95 latency of 95ms.", score: 0.055 },
      ],
    });
    expect(ambiguous.sufficient).toBe(false);
    expect(ambiguous.reason).toBe("ambiguous_query");

    const focused = evaluatePackedSufficiency({
      query: "orchid budget approval",
      lexicalOnly: true,
      items: [
        { id: "e1", content: "Orchid budget approval memo 0 for the platform team.", score: 0.05 },
        { id: "e2", content: "Orchid budget approval memo 1 for the platform team.", score: 0.049 },
        { id: "e3", content: "Orchid budget approval memo 2 for the platform team.", score: 0.048 },
      ],
    });
    expect(focused.sufficient).toBe(true);
  });

  test("default uncalibrated route boosts the passage covering the query over partial lexical overlap", async () => {
    const { engine, scopeId, record } = setup();
    await record(
      "partial",
      "Workshop sensors calibration workshop sensors calibration notes.",
      "note://partial",
    );
    const full = await record(
      "full",
      "Quarterly calibration procedure for workshop sensors runs every 30 days.",
      "note://full",
    );
    const response = await engine.recall({
      scopeId,
      query: "quarterly calibration procedure for workshop sensors",
      k: 5,
    });
    expect(response.status).toBe("ok");
    expect(response.items[0]?.id).toBe(full);
    expect(response.items[0]!.score).toBeGreaterThan(response.items[1]?.score ?? 0);
  });

  test("F1: equivalent version spellings (bare, v-prefixed, version N) match while collisions still refuse", async () => {
    const pairs: Array<[string, string]> = [
      ["What changed in release 7.3.2?", "Release v7.3.2 notes change the default to two hours."],
      ["What changed in release version 7.3.2?", "Release v7.3.2 notes change the default to two hours."],
      ["What changed in release v7.3.2?", "Release version 7.3.2 notes change the default to two hours."],
      ["What is the limit for release v4.2?", "Release 4.2 limit is five units."],
    ];
    for (const [query, content] of pairs) {
      const suf = evaluatePackedSufficiency({
        query,
        lexicalOnly: true,
        items: [{ id: "e1", content }],
      });
      expect({ query, sufficient: suf.sufficient, reason: suf.reason }).toEqual({
        query,
        sufficient: true,
        reason: undefined,
      });
      const gate = evaluateAbstentionGate({
        query,
        candidates: [{ id: "c1", content, score: 0.65, denseScore: 0.65, rerankScore: 0.45, ftsHit: true }],
        calibratedEmbedder: true,
        minCosine: 0.5,
        neuralReranked: true,
        ftsTotalCandidates: 1,
      });
      expect({ query, abstain: gate.abstain }).toEqual({ query, abstain: false });
    }

    // Discriminating negative: extended version suffix still collides.
    const collision = evaluatePackedSufficiency({
      query: "What changed in release 7.3.2?",
      lexicalOnly: true,
      items: [{ id: "e1", content: "Release v7.3.20 notes change the default to four hours." }],
    });
    expect(collision.sufficient).toBe(false);
    expect(collision.reason).toBe("near_homonym_mismatch");

    const { engine, scopeId, record } = setup();
    await record("v732", "Release v7.3.2 notes change the default to two hours.", "note://v732");
    const hit = await engine.recall({ scopeId, query: "What changed in release 7.3.2?", k: 5 });
    expect(hit.status).toBe("ok");
    expect(hit.items.length).toBeGreaterThan(0);
  });

  test("F2: same-source linked chunks satisfy explicit-target capitalized queries while unlinked bags still refuse", async () => {
    const query = "What is the mooring fee for Wren Pier?";
    const linked = evaluatePackedSufficiency({
      query,
      lexicalOnly: true,
      items: [
        { id: "e1", content: "The Wren Pier inspection occurs every month.", sourceUri: "doc://wren1" },
        { id: "e2", content: "Harbor ledger: mooring fee is 900 EUR for visiting vessels.", sourceUri: "doc://wren1" },
      ],
    });
    expect(linked.sufficient).toBe(true);

    const unlinked = evaluatePackedSufficiency({
      query,
      lexicalOnly: true,
      items: [
        { id: "e1", content: "The Wren Pier inspection occurs every month.", sourceUri: "doc://wren1" },
        { id: "e2", content: "Harbor ledger: mooring fee is 900 EUR for visiting vessels.", sourceUri: "doc://other-harbor" },
      ],
    });
    expect(unlinked.sufficient).toBe(false);
    expect(unlinked.reason).toBe("insufficient_premise_support");

    const { engine, scopeId, record } = setup();
    await record("w1", "The Wren Pier inspection occurs every month.", "doc://wren1");
    await record("w2", "Harbor ledger: mooring fee is 900 EUR for visiting vessels.", "doc://wren1");
    const hit = await engine.recall({ scopeId, query, k: 5 });
    expect(hit.status).toBe("ok");
    expect(hit.items.length).toBe(2);
  });

  test("F3: short property synonym paraphrases pass while unrelated property substitutions still refuse", async () => {
    const feeOverCost = evaluatePackedSufficiency({
      query: "What is the fee for the Oslo ferry?",
      lexicalOnly: true,
      items: [{ id: "e1", content: "The Oslo ferry costs 40 EUR per trip." }],
    });
    expect(feeOverCost.sufficient).toBe(true);

    const costOverFee = evaluatePackedSufficiency({
      query: "What is the cost for the Oslo ferry?",
      lexicalOnly: true,
      items: [{ id: "e1", content: "The Oslo ferry fee is 40 EUR per trip." }],
    });
    expect(costOverFee.sufficient).toBe(true);

    const unrelated = evaluatePackedSufficiency({
      query: "What is the fee for the Oslo ferry?",
      lexicalOnly: true,
      items: [{ id: "e1", content: "The Oslo ferry departs from Dock 3." }],
    });
    expect(unrelated.sufficient).toBe(false);
    expect(unrelated.reason).toBe("insufficient_premise_support");

    const { engine, scopeId, record } = setup();
    await record("ferry", "The Oslo ferry costs 40 EUR per trip.", "note://oslo-ferry");
    const hit = await engine.recall({ scopeId, query: "What is the fee for the Oslo ferry?", k: 5 });
    expect(hit.status).toBe("ok");
    expect(hit.items.length).toBe(1);
  });

  test("F6: federated scope_empty response carries bounded explanation diagnostics without probing adapters", async () => {
    let calls = 0;
    const adapter: MultiScopeRecallAdapter = {
      recallSingleScope: async () => {
        calls += 1;
        throw new Error("must not probe when authorized scope set is empty");
      },
      hasReranker: () => false,
      isCalibratedEmbedder: () => false,
      embedQueryVector: async () => new Float32Array([1, 0, 0, 0]),
      prescreenScopes: async () => [],
      rerankCandidates: async () => [],
      lexicalScores: async () => new Map(),
      denseScores: async () => new Map(),
      now: () => NOW,
    };
    const res = await recallAcrossScopes(adapter, { query: "novel query", k: 5 }, []);
    expect(calls).toBe(0);
    expect(res.status).toBe("nothing_known");
    expect(res.abstentionReason).toBe("scope_empty");
    expect(res.explanation?.gateEligibility).toEqual({
      rule: "abstention_gate",
      applied: false,
      outcome: "skipped",
      reason: "already_abstained",
    });
    expect(res.explanation?.sufficiency?.rule).toBe("packed_sufficiency");
    expect(res.explanation?.sufficiency?.reason).toBe("empty_evidence");
    expect(res.stats.gateEligibility).toEqual(res.explanation?.gateEligibility);
    expect(res.stats.sufficiency).toEqual(res.explanation?.sufficiency);
    expect(JSON.stringify(res.explanation)).not.toContain("novel query");
  });
});
