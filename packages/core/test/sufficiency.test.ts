/**
 * W51 — pure packed-evidence sufficiency, anchor exactness and gate eligibility
 * diagnostics. Tests use local values only: no engine, network, clock or env.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  evaluateAbstentionGate,
  explainGateEligibility,
  buildQueryEvidenceProfile,
  type AbstentionCandidate,
  type AbstentionGateEligibilityInput,
  type AbstentionGateInput,
} from "../src/abstention-gate.ts";
import {
  filterOrRepairByAnchor,
  verifyAnchorContainment,
} from "../src/anchor-binding.ts";
import {
  evaluatePackedSufficiency,
  type PackedSufficiencyItem,
} from "../src/sufficiency.ts";

function item(content: string, id = "e1", extra: Partial<PackedSufficiencyItem> = {}): PackedSufficiencyItem {
  return { id, content, ...extra };
}

function candidate(
  id: string,
  content: string,
  score: number,
  extras: Partial<AbstentionCandidate> = {},
): AbstentionCandidate {
  return { id, content, score, denseScore: score, ftsHit: false, ...extras };
}

function baseGateInput(overrides: Partial<AbstentionGateInput> = {}): AbstentionGateInput {
  return {
    query: "",
    candidates: [],
    calibratedEmbedder: true,
    minCosine: 0.5,
    neuralReranked: true,
    ftsTotalCandidates: 0,
    ...overrides,
  };
}

describe("packed sufficiency — entity + property binding", () => {
  test("positive: entity and asked property survive in one packed item", () => {
    const verdict = evaluatePackedSufficiency({
      query: "What is the budget for the Harborlight Bridge inspection?",
      items: [item("The Harborlight Bridge inspection budget is 40,000 euros.")],
    });
    expect(verdict.sufficient).toBe(true);
    expect(verdict.reason).toBeUndefined();
    expect(verdict.diagnostics).toMatchObject({
      rule: "packed_sufficiency",
      applied: true,
      outcome: "sufficient",
      anchorsFound: 1,
      anchorsMatched: 1,
      propertyTermsMatched: 4,
      itemCount: 1,
    });
  });

  test("negative: entity present but asked property absent is insufficient", () => {
    const verdict = evaluatePackedSufficiency({
      query: "What is the budget for the Harborlight Bridge inspection?",
      items: [item("The Harborlight Bridge inspection is scheduled every 60 days.")],
    });
    expect(verdict.sufficient).toBe(false);
    expect(verdict.reason).toBe("insufficient_premise_support");
    expect(verdict.diagnostics.outcome).toBe("insufficient");
    expect(verdict.diagnostics.anchorsMatched).toBe(1);
    // Bounded diagnostic is content-free.
    const serialized = JSON.stringify(verdict.diagnostics);
    expect(serialized).not.toContain("Harborlight");
    expect(serialized).not.toContain("budget");
  });

  test("paraphrase with shared morphological root passes", () => {
    const verdict = evaluatePackedSufficiency({
      query: "Which signature algorithm does Marlin authentication use for session tokens?",
      items: [
        item("The Marlin authentication service signs session tokens with Ed25519."),
      ],
    });
    expect(verdict.sufficient).toBe(true);
    expect(verdict.diagnostics.anchorsMatched).toBe(1);
  });

  test("near-homonym proper name is rejected", () => {
    const verdict = evaluatePackedSufficiency({
      query: "What is the leave allowance for Aurora Payroll?",
      items: [item("Aurora Payments grants 30 leave days to employees.")],
    });
    expect(verdict.sufficient).toBe(false);
    expect(verdict.reason).toBe("near_homonym_mismatch");
  });

  test("missing entity with partial-token content is rejected", () => {
    const verdict = evaluatePackedSufficiency({
      query: "What is the leave allowance for Aurora Payroll?",
      items: [item("The handbook describes a general leave allowance of 30 days.")],
    });
    expect(verdict.sufficient).toBe(false);
    expect(verdict.reason).toBe("missing_entity_anchor");
  });

  test("positive: exact version and code anchors bind verbatim", () => {
    for (const [query, content] of [
      ["What is the SLA for Orion-9?", "Orion-9 has a 99.9% SLA."],
      ["Is release v4.2 supported?", "Release v4.2 is supported until Friday."],
      ["Does SKU-402 ship in the EU?", "SKU-402 ships from the EU warehouse."],
    ] as const) {
      const verdict = evaluatePackedSufficiency({ query, items: [item(content)] });
      expect({ query, sufficient: verdict.sufficient }).toEqual({ query, sufficient: true });
    }
  });

  test("negative: sibling code and extended version collisions are near homonyms", () => {
    for (const [query, content] of [
      ["What is the SLA for Orion-9?", "Orion-7 has a 99.9% SLA."],
      ["Is release v4.2 supported?", "Release v4.2.1 is supported until Friday."],
      ["Does SKU-402 ship in the EU?", "Only SKU-999 and 402 ship from the EU warehouse."],
    ] as const) {
      const verdict = evaluatePackedSufficiency({ query, items: [item(content)] });
      expect({ query, reason: verdict.reason }).toEqual({
        query,
        reason: "near_homonym_mismatch",
      });
    }
  });

  test("short/broad query preserves retrieval and never fires property guard", () => {
    const verdict = evaluatePackedSufficiency({
      query: "What is SLA?",
      items: [item("Quokka sourdough hydration tolerance notes.")],
    });
    expect(verdict.sufficient).toBe(true);
    expect(verdict.diagnostics.propertyTerms).toBe(1);
  });
});

describe("packed sufficiency — language, history, conflicts and scopes", () => {
  test("German query against German evidence passes without lexical translation", () => {
    const verdict = evaluatePackedSufficiency({
      query: "Wie viele Stunden kann ich den Workshop reservieren?",
      items: [item("Der Workshop kann zwei Stunden reserviert werden.")],
    });
    expect(verdict.sufficient).toBe(true);
    expect(verdict.diagnostics.crossLingual).toBe(false);
  });

  test("English query against German evidence is auto-detected as cross-lingual", () => {
    const verdict = evaluatePackedSufficiency({
      query: "How long can I reserve the workshop?",
      items: [item("Der Workshop kann zwei Stunden reserviert werden.")],
    });
    expect(verdict.sufficient).toBe(true);
    expect(verdict.diagnostics.crossLingual).toBe(true);
  });

  test("explicit crossLingualLikely flag skips lexical property rules but exact codes still bind", () => {
    const crossLingual = evaluatePackedSufficiency({
      query: "What is the workshop reservation limit?",
      items: [item("Der Workshop ist auf zwei Stunden begrenzt.")],
      crossLingualLikely: true,
    });
    expect(crossLingual.sufficient).toBe(true);
    expect(crossLingual.diagnostics.crossLingual).toBe(true);

    const wrongCode = evaluatePackedSufficiency({
      query: "What is the SLA for Orion-9?",
      items: [item("Orion-7 hat eine SLA von 99,9 %.")],
      crossLingualLikely: true,
    });
    expect(wrongCode.sufficient).toBe(false);
    expect(wrongCode.reason).toBe("near_homonym_mismatch");
  });

  test("historical question preserves dated evidence", () => {
    const verdict = evaluatePackedSufficiency({
      query: "What was the SLA for Orion-9 in 2024?",
      items: [item("In 2024 the Orion-9 SLA was 99.9%.")],
    });
    expect(verdict.sufficient).toBe(true);
  });

  test("known conflict material bypasses the property guard via flag or contested alternatives", () => {
    const query = "Which conflicting value applies to Orion-9?";
    const content = "Orion-9 has two hours or four hours.";
    const absent = evaluatePackedSufficiency({ query, items: [item(content)] });
    expect(absent.sufficient).toBe(false);
    expect(absent.reason).toBe("insufficient_premise_support");

    const flagged = evaluatePackedSufficiency({
      query,
      items: [item(content)],
      conflictVisible: true,
    });
    expect(flagged.sufficient).toBe(true);
    expect(flagged.diagnostics.conflictVisible).toBe(true);

    const contested = evaluatePackedSufficiency({
      query,
      items: [
        item(content, "e1", {
          contestedAlternatives: [{ beliefId: "b2", content: "four hours" }],
        }),
      ],
    });
    expect(contested.sufficient).toBe(true);
    expect(contested.diagnostics.conflictVisible).toBe(true);
  });

  test("authorized cross-scope packed evidence is evaluated as one permitted set", () => {
    const verdict = evaluatePackedSufficiency({
      query: "What is the SLA for Orion-9?",
      items: [
        item("Quokka sourdough hydration notes.", "e1", { scopeId: "scope-a" }),
        item("Orion-9 has a 99.9% SLA.", "e2", { scopeId: "scope-b" }),
      ],
    });
    expect(verdict.sufficient).toBe(true);
    expect(verdict.diagnostics.itemCount).toBe(2);
  });

  test("empty query and empty evidence carry distinct safe outcomes", () => {
    const emptyQuery = evaluatePackedSufficiency({
      query: "  ",
      items: [item("Orion-9 has a 99.9% SLA.")],
    });
    expect(emptyQuery.sufficient).toBe(false);
    expect(emptyQuery.reason).toBe("empty_query");
    expect(emptyQuery.diagnostics.applied).toBe(false);
    expect(emptyQuery.diagnostics.outcome).toBe("skipped");

    for (const items of [[], [item("   ")]]) {
      const emptyEvidence = evaluatePackedSufficiency({ query: "What is the SLA?", items });
      expect(emptyEvidence.sufficient).toBe(false);
      expect(emptyEvidence.reason).toBe("empty_evidence");
      expect(emptyEvidence.diagnostics.applied).toBe(true);
      expect(emptyEvidence.diagnostics.outcome).toBe("insufficient");
    }
  });
});

describe("anchor exactness and purity", () => {
  test("version/code exact matching rejects punctuated continuations but keeps word boundaries", () => {
    expect(verifyAnchorContainment({ anchor: "v4.2", content: "Release v4.2.1" }).grounded).toBe(false);
    expect(verifyAnchorContainment({ anchor: "v4.2.1", content: "Release v4.2" }).grounded).toBe(false);
    expect(verifyAnchorContainment({ anchor: "Orion-9", content: "Orion-9.1 shipped" }).grounded).toBe(false);
    expect(verifyAnchorContainment({ anchor: "Orion-9", content: "Orion-9 3 times" }).matchKind).toBe("exact");
    expect(verifyAnchorContainment({ anchor: "Aurel Substrate", content: "aurel-substrate sample" }).matchKind).toBe("exact");
    expect(verifyAnchorContainment({ anchor: "SKU-402", content: "SKU-402 ships" }).matchKind).toBe("exact");
  });

  test("anchor repair treats a version collision as drifted", () => {
    const result = filterOrRepairByAnchor({
      candidates: [
        { id: "sibling", content: "Release v4.2.1 is supported.", score: 0.9 },
        { id: "exact", content: "Release v4.2 is supported.", score: 0.8 },
      ],
      anchor: "v4.2",
      missingRelation: "supported",
    });
    expect(result.headDrifted).toBe(true);
    expect(result.grounded.map((entry) => entry.id)).toEqual(["exact"]);
    expect(result.drifted.map((entry) => entry.id)).toEqual(["sibling"]);
    expect(result.repairQuery).toBe("v4.2 supported");
  });

  test("query evidence profile separates language, codes and property tokens", () => {
    const english = buildQueryEvidenceProfile("What is the SLA for Orion-9?");
    expect(english.language).toBe("en");
    expect(english.codeAnchors.map((anchor) => anchor.value)).toEqual(["orion-9"]);
    expect(english.contentTokens).toContain("sla");
    const german = buildQueryEvidenceProfile("Welche SLA gilt für Orion-9?");
    expect(german.language).toBe("de");
    expect(german.codeAnchors.map((anchor) => anchor.value)).toEqual(["orion-9"]);
  });

  test("sufficiency is deterministic, pure, content-free and does not mutate items", () => {
    const items = [
      item("Orion-9 has a 99.9% SLA.", "e1", { scopeId: "s1" }),
      item("Orion-9 expires in 2027.", "e2", { scopeId: "s2" }),
    ];
    const before = JSON.stringify(items);
    const first = evaluatePackedSufficiency({ query: "What is the SLA for Orion-9?", items });
    const second = evaluatePackedSufficiency({ query: "What is the SLA for Orion-9?", items });
    expect(second).toEqual(first);
    expect(JSON.stringify(items)).toBe(before);
    expect(JSON.stringify(first.diagnostics)).not.toContain("Orion");
    expect(JSON.stringify(first.diagnostics)).not.toContain("99.9");

    const source = readFileSync(
      fileURLToPath(new URL("../src/sufficiency.ts", import.meta.url)),
      "utf8",
    );
    for (const [label, pattern] of [
      ["process.env", /process\.env/u],
      ["Date.now", /Date\.now/u],
      ["Math.random", /Math\.random/u],
      ["performance.now", /performance\.now/u],
      ["fetch", /\bfetch\(/u],
    ] as const) {
      expect({ label, hit: pattern.test(source) }).toEqual({ label, hit: false });
    }
  });
});


describe("repair regressions — gate property, false-friend and version rules", () => {
  function verdictFor(query: string, content: string, dense = 0.52, rerank = 0.15, ftsHit = true) {
    return evaluateAbstentionGate(
      baseGateInput({
        query,
        candidates: [
          candidate("c1", content, dense, { denseScore: dense, rerankScore: rerank, ftsHit }),
        ],
        ftsTotalCandidates: ftsHit ? 1 : 0,
      }),
    );
  }

  test("unsupported explicit property target refuses in English, German and cross-lingual", () => {
    const cases: Array<[string, string, boolean]> = [
      ["What is the budget for the workshop?", "The workshop is located in Building B.", true],
      ["Was ist das Budget für die Werkstatt?", "Die Werkstatt befindet sich in Gebäude B.", true],
      [
        "Wie hoch ist das Budget für die Werkstatt?",
        "The workshop is located in Building B.",
        false,
      ],
    ];
    for (const [query, content, ftsHit] of cases) {
      const verdict = verdictFor(query, content, 0.52, 0.15, ftsHit);
      expect({ query, abstain: verdict.abstain, reason: verdict.reason }).toEqual({
        query,
        abstain: true,
        reason: "insufficient_premise_support",
      });
    }
  });

  test("low-confidence cross-lingual false friends refuse; numeral/cognate positives pass", () => {
    const falseFriends: Array<[string, string, boolean]> = [
      ["Was ist das Gift?", "The gift certificate expires on 31 December.", true],
      ["What is the gift?", "Das Gift ist für Menschen tödlich.", true],
      ["Wo ist mein Handy?", "The handy toolbox sits in the shed.", false],
      ["Wer ist der Chef?", "The chef prepares lunch at noon.", false],
    ];
    for (const [query, content, ftsHit] of falseFriends) {
      const verdict = verdictFor(query, content, 0.52, 0.15, ftsHit);
      expect(verdict.diagnostics.crossLingualDetected).toBe(true);
      expect(verdict.abstain).toBe(true);
      expect(verdict.reason).toBeDefined();
    }

    const genuine = verdictFor(
      "Welches Antibiotikum wurde 1928 entdeckt?",
      "Penicillin, the first antibiotic, was discovered in 1928 by Alexander Fleming.",
      0.52,
      0.15,
      false,
    );
    expect(genuine.diagnostics.crossLingualDetected).toBe(true);
    expect(genuine.abstain).toBe(false);

    const zeroOverlap = verdictFor(
      "Wie hoch ist das Budget für die Drohnenlieferung?",
      "The Atlas Corp operates regional freight depots in Munich.",
      0.52,
      0.15,
      false,
    );
    expect(zeroOverlap.diagnostics.crossLingualDetected).toBe(true);
    expect(zeroOverlap.abstain).toBe(false);
  });

  test("bare numeric versions exact-match and collide on longer prefixes", () => {
    for (const [query, content] of [
      ["What changed in release 2.1.5?", "Release notes 2.1.5: the default is two hours."],
      ["What changed in release v2.1.5?", "Release v2.1.5 notes: the default is two hours."],
      ["What is the limit for POL-04.2.1?", "Policy POL-04.2.1: the limit is two hours."],
    ] as const) {
      expect(verdictFor(query, content, 0.6, 0.4).abstain).toBe(false);
    }
    for (const [query, content] of [
      ["What changed in release 2.1.5?", "Release notes 2.1.50: the default is four hours."],
      ["What changed in release v2.1.5?", "Release v2.1.50 notes: the default is four hours."],
      ["What is the limit for POL-04.2.1?", "Policy POL-04.2.10: the limit is four hours."],
      ["What is the limit for POL-04.2.1?", "Policy POL-04-2-1: the limit is ten hours."],
    ] as const) {
      const verdict = verdictFor(query, content, 0.6, 0.4);
      expect({ query, content, abstain: verdict.abstain }).toEqual({
        query,
        content,
        abstain: true,
      });
      expect(verdict.reason).toBeDefined();
    }
  });
});

describe("gate eligibility and bounded rule diagnostics", () => {
  function eligibility(overrides: Partial<AbstentionGateEligibilityInput> = {}): AbstentionGateEligibilityInput {
    return {
      gateEnabled: true,
      alreadyAbstained: false,
      calibratedEmbedder: true,
      ftsCandidates: 0,
      claimKeyPredictions: 0,
      tripleEvidenceHits: 0,
      loneUnrerankedFallback: false,
      singleDocDecisiveRerank: false,
      candidateCount: 3,
      ...overrides,
    };
  }

  test("eligible only when every base-engine precondition holds", () => {
    expect(explainGateEligibility(eligibility())).toEqual({
      rule: "abstention_gate",
      applied: true,
      outcome: "applied",
    });
    expect(explainGateEligibility(eligibility({ gateEnabled: false })).reason).toBe("gate_disabled");
    expect(explainGateEligibility(eligibility({ alreadyAbstained: true })).reason).toBe("already_abstained");
    expect(explainGateEligibility(eligibility({ calibratedEmbedder: false })).reason).toBe("uncalibrated_embedder");
    expect(explainGateEligibility(eligibility({ ftsCandidates: 1 })).reason).toBe("lexical_candidates_present");
    expect(explainGateEligibility(eligibility({ claimKeyPredictions: 1 })).reason).toBe("claim_key_present");
    expect(explainGateEligibility(eligibility({ tripleEvidenceHits: 2 })).reason).toBe("triple_evidence_present");
    expect(explainGateEligibility(eligibility({ loneUnrerankedFallback: true })).reason).toBe("lone_unreranked_fallback");
    expect(explainGateEligibility(eligibility({ singleDocDecisiveRerank: true })).reason).toBe("single_doc_decisive_rerank");
    expect(explainGateEligibility(eligibility({ candidateCount: 0 })).reason).toBe("no_candidates");
    // Precedence follows the base engine's short-circuit order.
    expect(
      explainGateEligibility(
        eligibility({ calibratedEmbedder: false, ftsCandidates: 2, candidateCount: 0 }),
      ).reason,
    ).toBe("uncalibrated_embedder");
  });

  test("triggered verdict records applied/triggered rule and preempts later rules", () => {
    const verdict = evaluateAbstentionGate(
      baseGateInput({
        query: "What is the budget for the Harborlight Bridge inspection?",
        candidates: [
          candidate("c1", "The Harborlight Bridge inspection is scheduled every 60 days.", 0.52, {
            rerankScore: 0.15,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("insufficient_premise_support");
    expect(verdict.diagnostics.rules.map((entry) => entry.rule)).toEqual([
      "code_homonym",
      "name_homonym",
      "missing_entity_anchor",
      "premise_support",
      "ungrounded_dense_ood",
    ]);
    const premise = verdict.diagnostics.rules.find((entry) => entry.rule === "premise_support");
    expect(premise).toEqual({
      rule: "premise_support",
      applied: true,
      outcome: "triggered",
      reason: "insufficient_premise_support",
    });
    const dense = verdict.diagnostics.rules.find((entry) => entry.rule === "ungrounded_dense_ood");
    expect(dense).toEqual({
      rule: "ungrounded_dense_ood",
      applied: false,
      outcome: "skipped",
      reason: "preempted",
    });
    const serialized = JSON.stringify(verdict.diagnostics.rules);
    expect(serialized).not.toContain("Harborlight");
    expect(serialized).not.toContain("budget");
  });

  test("positive and empty verdicts keep five finite rule diagnostics", () => {
    const positive = evaluateAbstentionGate(
      baseGateInput({
        query: "What is the budget for the Harborlight Bridge inspection?",
        candidates: [
          candidate("c1", "The Harborlight Bridge inspection budget is 40,000 euros.", 0.8, {
            rerankScore: 0.8,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(positive.abstain).toBe(false);
    expect(positive.diagnostics.rules).toHaveLength(5);
    expect(positive.diagnostics.rules.every((entry) => entry.applied || entry.outcome === "skipped")).toBe(true);
    expect(positive.diagnostics.rules.some((entry) => entry.outcome === "passed")).toBe(true);

    const empty = evaluateAbstentionGate(baseGateInput({ query: " ", candidates: [] }));
    expect(empty.abstain).toBe(true);
    expect(empty.reason).toBe("ungrounded_dense_ood");
    expect(empty.diagnostics.rules.every((entry) => entry.outcome === "skipped" && entry.reason === "empty_query_or_candidates")).toBe(true);
  });
});
